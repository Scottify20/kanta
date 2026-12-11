import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  LucideChevronRight,
  LucideCpu,
  LucideDownload,
  LucideHardDrive,
  LucideRefreshCw,
  LucideTrash2,
  LucideX,
} from '@lucide/angular';
import { EMPTY, catchError, exhaustMap, interval, switchMap, takeWhile } from 'rxjs';
import { ModalShell } from '../../../../shared/ui/modal-shell/modal-shell';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import {
  DeviceId,
  ManagedModelInfo,
  ModelsInventoryResponse,
  SeparationQuality,
  SettingsService,
} from '../../../../core/api/settings.service';
import { ToastService } from '../../../../core/shell/toast.service';

const ROLE_ORDER: readonly { key: ManagedModelInfo['role']; label: string }[] = [
  { key: 'primary_vocal', label: 'Primary Vocal / Instrumental' },
  { key: 'karaoke_split', label: 'Lead / Backing Split' },
  { key: 'multi_stem', label: 'Multi-Instrument (Full Mode)' },
  { key: 'other', label: 'Other Cached Files' },
];

@Component({
  selector: 'app-model-manager',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ModalShell,
    Tooltip,
    LucideChevronRight,
    LucideCpu,
    LucideDownload,
    LucideHardDrive,
    LucideRefreshCw,
    LucideTrash2,
    LucideX,
  ],
  template: `
    <button
      type="button"
      class="mm-trigger"
      aria-haspopup="dialog"
      (click)="openDialog()"
    >
      <span class="mm-trigger-left">
        <span class="mm-trigger-icon" aria-hidden="true">
          <svg lucideHardDrive [size]="16"></svg>
        </span>
        <span class="mm-trigger-copy">
          <strong>Installed AI Models</strong>
          @if (inventory(); as inv) {
            <small>{{ inv.installed_count }} installed · {{ formatBytes(inv.total_bytes) }}</small>
          } @else {
            <small>Download, inspect, or remove cached checkpoints</small>
          }
        </span>
      </span>

      <span class="mm-trigger-right">
        <span class="mm-manage-pill">Manage</span>
        <svg lucideChevronRight [size]="15" class="mm-chevron" aria-hidden="true"></svg>
      </span>
    </button>

    <app-modal-shell
      [open]="dialogOpen()"
      maxWidth="44rem"
      ariaLabel="Installed AI Models"
      (closed)="closeDialog()"
    >
      <header class="mm-modal-header">
        <div class="mm-modal-title">
          <span class="mm-modal-icon" aria-hidden="true">
            <svg lucideHardDrive [size]="18"></svg>
          </span>
          <div>
            <h2>Installed AI Models</h2>
            @if (inventory(); as inv) {
              <p>{{ inv.installed_count }} installed · {{ formatBytes(inv.total_bytes) }} on disk</p>
            } @else {
              <p>Manage local stem separation checkpoints</p>
            }
          </div>
        </div>

        <div class="mm-modal-actions">
          <button
            type="button"
            class="icon-btn"
            appTooltip="Refresh model list"
            aria-label="Refresh model list"
            [disabled]="loading()"
            (click)="refresh()"
          >
            <svg lucideRefreshCw [size]="14" [class.spin]="loading()" aria-hidden="true"></svg>
          </button>
          <button
            type="button"
            class="icon-btn"
            aria-label="Close"
            (click)="closeDialog()"
          >
            <svg lucideX [size]="15" aria-hidden="true"></svg>
          </button>
        </div>
      </header>

      <div class="mm-modal-body">
        @if (inventory(); as inv) {
          <div class="mm-hw-bar">
            <span class="mm-hw-item">
              <svg lucideCpu [size]="13" aria-hidden="true"></svg>
              <span>
                {{ inv.system_resources.cpu_threads }} threads ·
                {{ formatRam(inv.system_resources.ram_total_mb) }} RAM
                ({{ formatRam(inv.system_resources.ram_available_mb) }} free)
              </span>
            </span>
            <span class="mm-hw-badge">
              Idle batch: {{ inv.system_resources.batch_cpu_workers_idle }} CPU ·
              {{ inv.system_resources.batch_gpu_workers_idle }} ONNX
            </span>
          </div>

          @if (inv.separation_active) {
            <p class="mm-notice">Model deletion is disabled while stem separation is running.</p>
          }

          @for (group of groupedModels(); track group.key) {
            <div class="mm-group">
              <span class="mm-group-label">{{ group.label }}</span>
              <div class="mm-list">
                @for (model of group.items; track model.id) {
                  <div class="mm-row" [class.is-installed]="model.installed">
                    <div class="mm-info">
                      <div class="mm-name-line">
                        <strong>{{ model.label }}</strong>
                        @if (model.in_active_preset) {
                          <span class="tag tag-active">Active preset</span>
                        }
                        @if (model.legacy) {
                          <span class="tag tag-legacy">Legacy</span>
                        }
                        @if (model.installed) {
                          <span class="tag tag-size">{{ formatBytes(model.size_bytes) }}</span>
                        }
                      </div>
                      <p class="mm-desc">{{ model.description }}</p>
                      <small class="mm-used">Used for: {{ model.used_for }}</small>
                    </div>

                    <div class="mm-actions">
                      @if (model.installed) {
                        @if (confirmDeleteId() === model.id) {
                          <button
                            type="button"
                            class="mini-btn danger"
                            [disabled]="busyId() === model.id || inv.separation_active"
                            (click)="confirmDelete(model)"
                          >
                            Delete
                          </button>
                          <button
                            type="button"
                            class="mini-btn"
                            (click)="confirmDeleteId.set(null)"
                          >
                            Cancel
                          </button>
                        } @else {
                          <button
                            type="button"
                            class="icon-btn danger"
                            appTooltip="Delete model from disk"
                            aria-label="Delete model from disk"
                            [disabled]="busyId() === model.id || inv.separation_active"
                            (click)="confirmDeleteId.set(model.id)"
                          >
                            <svg lucideTrash2 [size]="14" aria-hidden="true"></svg>
                          </button>
                        }
                      } @else if (model.role !== 'other') {
                        <button
                          type="button"
                          class="mini-btn"
                          [disabled]="downloadingId() === model.id"
                          (click)="startDownload(model)"
                        >
                          @if (downloadingId() === model.id) {
                            <svg lucideRefreshCw [size]="12" class="spin" aria-hidden="true"></svg>
                            <span>Downloading…</span>
                          } @else {
                            <svg lucideDownload [size]="12" aria-hidden="true"></svg>
                            <span>Download</span>
                          }
                        </button>
                      }
                    </div>
                  </div>
                }
              </div>
            </div>
          }
        } @else if (loading()) {
          <p class="mm-muted">Scanning models folder…</p>
        }
      </div>

      @if (inventory(); as inv) {
        <footer class="mm-modal-footer">
          <small class="mm-path" [title]="inv.model_dir">{{ inv.model_dir }}</small>
          <button type="button" class="mini-btn" (click)="closeDialog()">Done</button>
        </footer>
      }
    </app-modal-shell>
  `,
  styles: `
    :host {
      display: block;
    }

    .mm-trigger {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      width: 100%;
      padding: 0.72rem 0.9rem;
      border: 0;
      border-radius: 0.9rem;
      background: rgba(255, 255, 255, 0.042);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.92);
      font: inherit;
      text-align: left;
      cursor: pointer;
      transition: background-color 150ms ease, box-shadow 150ms ease;

      &:hover {
        background: rgba(255, 255, 255, 0.08);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
      }

      &:focus-visible {
        outline: 2px solid color-mix(in srgb, var(--cat-accent, #e5c260) 70%, #ffffff);
        outline-offset: 2px;
      }
    }

    .mm-trigger-left {
      display: flex;
      align-items: center;
      gap: 0.65rem;
      min-width: 0;
    }

    .mm-trigger-icon {
      display: grid;
      place-items: center;
      flex: none;
      width: 2rem;
      height: 2rem;
      border-radius: 0.62rem;
      background: color-mix(in srgb, var(--cat-accent, #e5c260) 18%, rgba(255, 255, 255, 0.06));
      color: color-mix(in srgb, var(--cat-accent, #e5c260) 90%, #ffffff);
    }

    .mm-trigger-copy {
      display: grid;
      gap: 0.12rem;
      min-width: 0;

      strong {
        font-size: 0.85rem;
        font-weight: 620;
        color: #fff;
      }

      small {
        color: rgba(255, 255, 255, 0.56);
        font-size: 0.74rem;
        font-variant-numeric: tabular-nums;
      }
    }

    .mm-trigger-right {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      flex: none;
    }

    .mm-manage-pill {
      padding: 0.22rem 0.65rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.09);
      color: rgba(255, 255, 255, 0.86);
      font-size: 0.74rem;
      font-weight: 600;
    }

    .mm-chevron {
      opacity: 0.6;
    }

    .mm-modal-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      flex: 0 0 auto;
      padding: 1.05rem 1.2rem 0.9rem;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }

    .mm-modal-title {
      display: flex;
      align-items: center;
      gap: 0.7rem;
      min-width: 0;

      h2 {
        margin: 0;
        font-size: 1rem;
        font-weight: 660;
        color: #fff;
        letter-spacing: -0.015em;
      }

      p {
        margin: 0.1rem 0 0;
        color: rgba(255, 255, 255, 0.56);
        font-size: 0.76rem;
        font-variant-numeric: tabular-nums;
      }
    }

    .mm-modal-icon {
      display: grid;
      place-items: center;
      flex: none;
      width: 2.25rem;
      height: 2.25rem;
      border-radius: 0.72rem;
      background: rgba(229, 194, 96, 0.18);
      color: #f6df9d;
    }

    .mm-modal-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      flex: none;
    }

    .mm-modal-body {
      display: grid;
      gap: 0.9rem;
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 0.95rem 1.2rem 1.15rem;
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, 0.24) transparent;
    }

    .mm-modal-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      flex: 0 0 auto;
      padding: 0.75rem 1.2rem;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      background: rgba(0, 0, 0, 0.16);
    }

    .mm-path {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: rgba(255, 255, 255, 0.45);
      font-size: 0.72rem;
    }

    .mm-hw-bar {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.45rem 0.65rem;
      padding: 0.58rem 0.78rem;
      border-radius: 0.78rem;
      background: rgba(255, 255, 255, 0.04);
      font-size: 0.74rem;
      color: rgba(255, 255, 255, 0.7);
    }

    .mm-hw-item {
      display: inline-flex;
      align-items: center;
      gap: 0.38rem;
      margin-right: auto;
    }

    .mm-hw-badge {
      padding: 0.12rem 0.5rem;
      border-radius: 99rem;
      background: rgba(229, 194, 96, 0.16);
      color: #f6df9d;
      font-size: 0.69rem;
      font-weight: 600;
    }

    .mm-notice {
      margin: 0;
      padding: 0.5rem 0.75rem;
      border-radius: 0.68rem;
      background: rgba(229, 194, 96, 0.14);
      color: #f4dc95;
      font-size: 0.75rem;
    }

    .mm-group {
      display: grid;
      gap: 0.42rem;
    }

    .mm-group-label {
      color: rgba(255, 255, 255, 0.48);
      font-size: 0.69rem;
      font-weight: 650;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }

    .mm-list {
      display: grid;
      gap: 0.4rem;
    }

    .mm-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.8rem;
      padding: 0.68rem 0.78rem;
      border-radius: 0.82rem;
      background: rgba(0, 0, 0, 0.2);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);

      &.is-installed {
        background: rgba(255, 255, 255, 0.05);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
      }
    }

    .mm-info {
      display: grid;
      gap: 0.18rem;
      min-width: 0;
    }

    .mm-name-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.34rem;

      strong {
        color: #fff;
        font-size: 0.82rem;
        font-weight: 620;
      }
    }

    .tag {
      padding: 0.06rem 0.42rem;
      border-radius: 99rem;
      font-size: 0.64rem;
      font-weight: 640;
      font-variant-numeric: tabular-nums;
    }

    .tag-active {
      background: rgba(113, 207, 169, 0.22);
      color: #a9ebd0;
    }

    .tag-legacy {
      background: rgba(232, 166, 98, 0.18);
      color: #f4c68f;
    }

    .tag-size {
      background: rgba(255, 255, 255, 0.09);
      color: rgba(255, 255, 255, 0.74);
    }

    .mm-desc {
      margin: 0;
      color: rgba(255, 255, 255, 0.64);
      font-size: 0.74rem;
      line-height: 1.4;
    }

    .mm-used {
      color: rgba(255, 255, 255, 0.44);
      font-size: 0.7rem;
    }

    .mm-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
      flex: none;
    }

    .icon-btn,
    .mini-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.32rem;
      height: 1.9rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.09);
      color: rgba(255, 255, 255, 0.86);
      font: inherit;
      font-size: 0.74rem;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;

      &:hover:not(:disabled) {
        color: #fff;
        background: rgba(255, 255, 255, 0.16);
      }

      &:disabled {
        opacity: 0.38;
        cursor: not-allowed;
      }

      &.danger {
        color: #efb2aa;
        background: rgba(220, 92, 92, 0.15);

        &:hover:not(:disabled) {
          color: #ffd8d2;
          background: rgba(220, 92, 92, 0.28);
        }
      }
    }

    .icon-btn {
      width: 1.9rem;
      padding: 0;
    }

    .mini-btn {
      padding: 0 0.75rem;
    }

    .mm-muted {
      margin: 0.4rem 0;
      color: rgba(255, 255, 255, 0.5);
      font-size: 0.78rem;
    }

    .spin {
      animation: mm-spin 0.9s linear infinite;
    }

    @keyframes mm-spin {
      to {
        transform: rotate(360deg);
      }
    }
  `,
})
export class ModelManager {
  private readonly settings = inject(SettingsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly activeDevice = input<DeviceId>('cpu');
  readonly separationQuality = input<SeparationQuality>('balanced');
  readonly vocalModel = input<string>('auto');
  readonly modelDir = input<string>('');
  readonly modelsChanged = output<void>();

  readonly dialogOpen = signal(false);
  readonly loading = signal(false);
  readonly inventory = signal<ModelsInventoryResponse | null>(null);
  readonly confirmDeleteId = signal<string | null>(null);
  readonly busyId = signal<string | null>(null);
  readonly downloadingId = signal<string | null>(null);

  readonly groupedModels = computed(() => {
    const inv = this.inventory();
    if (!inv) return [];
    const all = [...inv.models, ...inv.untracked_files];
    return ROLE_ORDER.map((group) => ({
      ...group,
      items: all
        .filter((m) => m.role === group.key)
        .sort(
          (a, b) =>
            Number(b.installed) - Number(a.installed) ||
            Number(b.in_active_preset) - Number(a.in_active_preset),
        ),
    })).filter((g) => g.items.length > 0);
  });

  constructor() {
    effect(() => {
      this.activeDevice();
      this.separationQuality();
      this.vocalModel();
      this.modelDir();
      this.refresh();
    });
  }

  openDialog(): void {
    this.confirmDeleteId.set(null);
    this.dialogOpen.set(true);
    this.refresh();
  }

  closeDialog(): void {
    this.confirmDeleteId.set(null);
    this.dialogOpen.set(false);
  }

  refresh(): void {
    this.loading.set(true);
    this.settings
      .getModelsInventory()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          this.inventory.set(data);
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
        },
      });
  }

  confirmDelete(model: ManagedModelInfo): void {
    if (this.busyId()) return;
    this.busyId.set(model.id);
    this.settings
      .deleteModel(model.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.busyId.set(null);
          this.confirmDeleteId.set(null);
          this.toast.success(
            `Removed ${model.label} (${this.formatBytes(res.freed_bytes)} freed).`,
            undefined,
            { category: 'error' },
          );
          this.refresh();
          this.modelsChanged.emit();
        },
        error: (err) => {
          this.busyId.set(null);
          this.toast.error(err?.error?.detail ?? `Could not delete ${model.label}.`);
        },
      });
  }

  startDownload(model: ManagedModelInfo): void {
    if (this.downloadingId()) return;
    this.downloadingId.set(model.id);
    this.settings
      .downloadModel(model.id)
      .pipe(
        switchMap((res) => {
          if (res.status === 'already_installed' || !res.task_id) {
            this.downloadingId.set(null);
            this.refresh();
            this.modelsChanged.emit();
            return EMPTY;
          }
          const taskId = res.task_id;
          return interval(1200).pipe(
            exhaustMap(() => this.settings.getModelTaskStatus(taskId)),
            takeWhile((st) => st.status !== 'completed' && st.status !== 'failed', true),
          );
        }),
        catchError((err) => {
          this.downloadingId.set(null);
          this.toast.error(err?.error?.detail ?? `Could not download ${model.label}.`);
          return EMPTY;
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((st) => {
        if (st.status === 'completed') {
          this.downloadingId.set(null);
          this.toast.success(`Downloaded ${model.label}.`, undefined, { category: 'error' });
          this.refresh();
          this.modelsChanged.emit();
        } else if (st.status === 'failed') {
          this.downloadingId.set(null);
          this.toast.error(st.error || `Failed to download ${model.label}.`);
        }
      });
  }

  formatBytes(bytes: number): string {
    if (!bytes || !Number.isFinite(bytes)) return '0 MB';
    const units = ['B', 'KB', 'MB', 'GB'];
    let val = bytes;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
  }

  formatRam(mb: number): string {
    if (!mb) return '—';
    return `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`;
  }
}