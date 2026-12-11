import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  LucideCheck,
  LucideChevronRight,
  LucideDownload,
  LucideMusic,
  LucideRefreshCw,
  LucideTrash2,
  LucideUpload,
  LucideX,
} from '@lucide/angular';
import { EMPTY, catchError, exhaustMap, interval, switchMap, takeWhile } from 'rxjs';

import { ModalShell } from '../../../../shared/ui/modal-shell/modal-shell';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { MidiKaraokePlayerService } from '../../../../core/audio/midi-karaoke-player.service';
import {
  SoundFontInfo,
  SoundFontsInventoryResponse,
  SoundFontsService,
} from '../../../../core/api/soundfonts.service';
import { ToastService } from '../../../../core/shell/toast.service';

@Component({
  selector: 'app-soundfont-manager',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ModalShell,
    Tooltip,
    LucideCheck,
    LucideChevronRight,
    LucideDownload,
    LucideMusic,
    LucideRefreshCw,
    LucideTrash2,
    LucideUpload,
    LucideX,
  ],
  template: `
    <input
      #sfUploadInput
      class="visually-hidden"
      type="file"
      accept=".sf2,.sf3,.dls"
      tabindex="-1"
      aria-hidden="true"
      (change)="onUploadSelected(sfUploadInput)"
    />

    <button
      type="button"
      class="sf-trigger"
      aria-haspopup="dialog"
      (click)="openDialog()"
    >
      <span class="sf-trigger-left">
        <span class="sf-trigger-icon" aria-hidden="true">
          <svg lucideMusic [size]="16"></svg>
        </span>
        <span class="sf-trigger-copy">
          <strong>SoundFont Bank</strong>
          @if (activeLabel(); as active) {
            <small>{{ active }} · {{ installedSummary() }}</small>
          } @else {
            <small>Auto-downloads MuseScore General (.sf3) on first MIDI play</small>
          }
        </span>
      </span>

      <span class="sf-trigger-right">
        <span class="sf-manage-pill">Manage</span>
        <svg lucideChevronRight [size]="15" class="sf-chevron" aria-hidden="true"></svg>
      </span>
    </button>

    <app-modal-shell
      [open]="dialogOpen()"
      maxWidth="42rem"
      ariaLabel="SoundFont Manager"
      (closed)="closeDialog()"
    >
      <header class="sf-modal-header">
        <div class="sf-modal-title">
          <span class="sf-modal-icon" aria-hidden="true">
            <svg lucideMusic [size]="18"></svg>
          </span>
          <div>
            <h2>SoundFont Banks (.sf2 / .sf3)</h2>
            <p>Instrument banks used to synthesize .mid and .kar karaoke tracks live</p>
          </div>
        </div>

        <div class="sf-modal-actions">
          <button
            type="button"
            class="mini-btn primary"
            [disabled]="uploading()"
            (click)="sfUploadInput.click()"
          >
            @if (uploading()) {
              <svg lucideRefreshCw [size]="13" class="spin" aria-hidden="true"></svg>
              <span>Uploading…</span>
            } @else {
              <svg lucideUpload [size]="13" aria-hidden="true"></svg>
              <span>Upload .sf2 / .sf3</span>
            }
          </button>
          <button
            type="button"
            class="icon-btn"
            appTooltip="Refresh SoundFonts"
            aria-label="Refresh SoundFonts"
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

      <div class="sf-modal-body">
        @if (inventory(); as inv) {
          <div class="sf-list">
            @for (sf of inv.soundfonts; track sf.id) {
              @let isActive = sf.installed && activeId() === sf.id;
              <div class="sf-row" [class.is-installed]="sf.installed" [class.is-active]="isActive">
                <div class="sf-info">
                  <div class="sf-name-line">
                    <strong>{{ sf.label }}</strong>
                    @if (isActive) {
                      <span class="tag tag-active">Active</span>
                    }
                    @if (sf.recommended && !isActive) {
                      <span class="tag tag-rec">Recommended</span>
                    }
                    @if (sf.custom) {
                      <span class="tag tag-custom">Custom</span>
                    }
                    <span class="tag tag-size">
                      {{ sf.installed ? formatBytes(sf.size_bytes) : '~' + sf.approx_mb + ' MB' }}
                    </span>
                  </div>
                  <p class="sf-desc">{{ sf.description }}</p>
                </div>

                <div class="sf-actions">
                  @if (sf.installed) {
                    @if (!isActive) {
                      <button
                        type="button"
                        class="mini-btn primary"
                        [disabled]="switchingId() === sf.id"
                        (click)="selectSoundFont(sf)"
                      >
                        {{ switchingId() === sf.id ? 'Loading…' : 'Use' }}
                      </button>
                    } @else {
                      <span class="active-check" aria-label="Active SoundFont">
                        <svg lucideCheck [size]="14" aria-hidden="true"></svg>
                      </span>
                    }

                    @if (confirmDeleteId() === sf.id) {
                      <button
                        type="button"
                        class="mini-btn danger"
                        [disabled]="busyId() === sf.id"
                        (click)="confirmDelete(sf)"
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
                        appTooltip="Delete SoundFont from disk"
                        aria-label="Delete SoundFont from disk"
                        [disabled]="busyId() === sf.id"
                        (click)="confirmDeleteId.set(sf.id)"
                      >
                        <svg lucideTrash2 [size]="14" aria-hidden="true"></svg>
                      </button>
                    }
                  } @else {
                    <button
                      type="button"
                      class="mini-btn"
                      [disabled]="downloadingId() === sf.id"
                      (click)="startDownload(sf)"
                    >
                      @if (downloadingId() === sf.id) {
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
        } @else if (loading()) {
          <p class="sf-muted">Scanning SoundFonts folder…</p>
        }
      </div>

      @if (inventory(); as inv) {
        <footer class="sf-modal-footer">
          <small class="sf-path" [title]="inv.soundfonts_dir">{{ inv.soundfonts_dir }}</small>
          <button type="button" class="mini-btn" (click)="closeDialog()">Done</button>
        </footer>
      }
    </app-modal-shell>
  `,
  styles: `
    :host {
      display: block;
    }

    .visually-hidden {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .sf-trigger {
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
        outline: 2px solid color-mix(in srgb, var(--cat-accent, #6fd3e3) 70%, #ffffff);
        outline-offset: 2px;
      }
    }

    .sf-trigger-left {
      display: flex;
      align-items: center;
      gap: 0.65rem;
      min-width: 0;
    }

    .sf-trigger-icon {
      display: grid;
      place-items: center;
      flex: none;
      width: 2rem;
      height: 2rem;
      border-radius: 0.62rem;
      background: color-mix(in srgb, var(--cat-accent, #6fd3e3) 18%, rgba(255, 255, 255, 0.06));
      color: color-mix(in srgb, var(--cat-accent, #6fd3e3) 90%, #ffffff);
    }

    .sf-trigger-copy {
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
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .sf-trigger-right {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      flex: none;
    }

    .sf-manage-pill {
      padding: 0.22rem 0.65rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.09);
      color: rgba(255, 255, 255, 0.86);
      font-size: 0.74rem;
      font-weight: 600;
    }

    .sf-chevron {
      opacity: 0.6;
    }

    .sf-modal-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.75rem;
      flex: 0 0 auto;
      padding: 1.05rem 1.2rem 0.9rem;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }

    .sf-modal-title {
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
        font-size: 0.75rem;
      }
    }

    .sf-modal-icon {
      display: grid;
      place-items: center;
      flex: none;
      width: 2.25rem;
      height: 2.25rem;
      border-radius: 0.72rem;
      background: rgba(111, 211, 227, 0.18);
      color: #a9ebf5;
    }

    .sf-modal-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      flex: none;
    }

    .sf-modal-body {
      display: grid;
      gap: 0.8rem;
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 0.95rem 1.2rem 1.15rem;
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, 0.24) transparent;
    }

    .sf-modal-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      flex: 0 0 auto;
      padding: 0.75rem 1.2rem;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      background: rgba(0, 0, 0, 0.16);
    }

    .sf-path {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: rgba(255, 255, 255, 0.45);
      font-size: 0.72rem;
    }

    .sf-list {
      display: grid;
      gap: 0.45rem;
    }

    .sf-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.85rem;
      padding: 0.72rem 0.82rem;
      border-radius: 0.85rem;
      background: rgba(0, 0, 0, 0.2);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);

      &.is-installed {
        background: rgba(255, 255, 255, 0.048);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
      }

      &.is-active {
        background: rgba(111, 211, 227, 0.12);
        box-shadow:
          inset 0 1px 0 rgba(169, 235, 245, 0.26),
          inset 0 0 0 1px rgba(111, 211, 227, 0.28);
      }
    }

    .sf-info {
      display: grid;
      gap: 0.2rem;
      min-width: 0;
    }

    .sf-name-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.34rem;

      strong {
        color: #fff;
        font-size: 0.83rem;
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
      background: rgba(113, 207, 169, 0.24);
      color: #a9ebd0;
    }

    .tag-rec {
      background: rgba(111, 211, 227, 0.18);
      color: #a9ebf5;
    }

    .tag-custom {
      background: rgba(245, 194, 107, 0.22);
      color: #fde68a;
    }

    .tag-size {
      background: rgba(255, 255, 255, 0.09);
      color: rgba(255, 255, 255, 0.74);
    }

    .sf-desc {
      margin: 0;
      color: rgba(255, 255, 255, 0.64);
      font-size: 0.74rem;
      line-height: 1.4;
    }

    .sf-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.34rem;
      flex: none;
    }

    .active-check {
      display: grid;
      place-items: center;
      width: 1.9rem;
      height: 1.9rem;
      border-radius: 50%;
      background: rgba(113, 207, 169, 0.22);
      color: #a9ebd0;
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

      &.primary {
        color: #fff;
        background: rgba(111, 211, 227, 0.22);
        box-shadow: inset 0 1px 0 rgba(169, 235, 245, 0.3);

        &:hover:not(:disabled) {
          background: rgba(111, 211, 227, 0.32);
        }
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

    .sf-muted {
      margin: 0.4rem 0;
      color: rgba(255, 255, 255, 0.5);
      font-size: 0.78rem;
    }

    .spin {
      animation: sf-spin 0.9s linear infinite;
    }

    @keyframes sf-spin {
      to {
        transform: rotate(360deg);
      }
    }
  `,
})
export class SoundFontManager implements OnInit {
  private readonly soundFonts = inject(SoundFontsService);
  private readonly midiPlayer = inject(MidiKaraokePlayerService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly uploadInput = viewChild<ElementRef<HTMLInputElement>>('sfUploadInput');

  readonly dialogOpen = signal(false);
  readonly loading = signal(false);
  readonly uploading = signal(false);
  readonly inventory = signal<SoundFontsInventoryResponse | null>(null);
  readonly confirmDeleteId = signal<string | null>(null);
  readonly busyId = signal<string | null>(null);
  readonly switchingId = signal<string | null>(null);
  readonly downloadingId = signal<string | null>(null);

  readonly activeId = computed(
    () => this.soundFonts.activeSoundFontId() ?? this.inventory()?.default_soundfont ?? null,
  );

  readonly activeLabel = computed(() => {
    const inv = this.inventory();
    const id = this.activeId();
    if (!inv || !id) return null;
    const hit = inv.soundfonts.find((s) => s.id === id && s.installed);
    return hit ? hit.label : null;
  });

  readonly installedSummary = computed(() => {
    const inv = this.inventory();
    if (!inv) return '';
    return `${inv.installed_count} installed · ${this.formatBytes(inv.total_bytes)}`;
  });

  ngOnInit(): void {
    this.refresh();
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
    this.soundFonts
      .getInventory()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          this.inventory.set(data);
          this.soundFonts.inventory.set(data);
          if (!this.soundFonts.activeSoundFontId() && data.default_soundfont) {
            this.soundFonts.setActiveSoundFont(data.default_soundfont);
          }
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
        },
      });
  }

  async selectSoundFont(sf: SoundFontInfo): Promise<void> {
    if (!sf.installed || this.switchingId()) return;
    this.switchingId.set(sf.id);
    this.soundFonts.setActiveSoundFont(sf.id);
    try {
      await this.midiPlayer.reloadSoundFont();
      this.toast.success(`Active SoundFont set to ${sf.label}.`, undefined, { category: 'error' });
    } catch {
      this.toast.show(`Selected ${sf.label} for next MIDI track.`, 'info', 4200, {
        category: 'error',
      });
    } finally {
      this.switchingId.set(null);
    }
  }

  onUploadSelected(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.uploading()) return;
    this.uploading.set(true);
    this.soundFonts
      .uploadSoundFont(file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: async (res) => {
          this.uploading.set(false);
          this.soundFonts.setActiveSoundFont(res.installed);
          this.toast.success(
            `Uploaded ${res.installed} (${this.formatBytes(res.size_bytes)}).`,
            undefined,
            { category: 'error' },
          );
          this.refresh();
          await this.midiPlayer.reloadSoundFont().catch(() => undefined);
        },
        error: (err) => {
          this.uploading.set(false);
          this.toast.error(err?.error?.detail ?? `Could not upload ${file.name}.`);
        },
      });
  }

  startDownload(sf: SoundFontInfo): void {
    if (this.downloadingId()) return;
    this.downloadingId.set(sf.id);
    this.soundFonts
      .downloadSoundFont(sf.id)
      .pipe(
        switchMap((res) => {
          if (res.status === 'already_installed' || !res.task_id) {
            this.downloadingId.set(null);
            this.refresh();
            return EMPTY;
          }
          const taskId = res.task_id;
          return interval(1000).pipe(
            exhaustMap(() => this.soundFonts.getDownloadStatus(taskId)),
            takeWhile((st) => st.status !== 'completed' && st.status !== 'failed', true),
          );
        }),
        catchError((err) => {
          this.downloadingId.set(null);
          this.toast.error(err?.error?.detail ?? `Could not download ${sf.label}.`);
          return EMPTY;
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((st) => {
        if (st.status === 'completed') {
          this.downloadingId.set(null);
          this.soundFonts.setActiveSoundFont(sf.id);
          this.toast.success(`Downloaded ${sf.label}.`, undefined, { category: 'error' });
          this.refresh();
          void this.midiPlayer.reloadSoundFont().catch(() => undefined);
        } else if (st.status === 'failed') {
          this.downloadingId.set(null);
          this.toast.error(st.error || `Failed to download ${sf.label}.`);
        }
      });
  }

  confirmDelete(sf: SoundFontInfo): void {
    if (this.busyId()) return;
    this.busyId.set(sf.id);
    this.soundFonts
      .deleteSoundFont(sf.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.busyId.set(null);
          this.confirmDeleteId.set(null);
          if (this.soundFonts.activeSoundFontId() === sf.id) {
            this.soundFonts.setActiveSoundFont(null);
          }
          this.toast.success(
            `Removed ${sf.label} (${this.formatBytes(res.freed_bytes)} freed).`,
            undefined,
            { category: 'error' },
          );
          this.refresh();
        },
        error: (err) => {
          this.busyId.set(null);
          this.toast.error(err?.error?.detail ?? `Could not delete ${sf.label}.`);
        },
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
}