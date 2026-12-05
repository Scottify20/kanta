import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { LucideCheck, LucideHardDrive, LucideRefreshCw, LucideX } from '@lucide/angular';
import { Subscription } from 'rxjs';
import { ModalShell } from '../../../../shared/components/modal-shell/modal-shell';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { SettingsService, StorageDevice } from '../../../../shared/services/settings.service';

@Component({
  selector: 'app-settings-storage-devices',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalShell, LucideCheck, LucideHardDrive, LucideRefreshCw, LucideX, Tooltip],
  templateUrl: './storage-devices.html',
  styleUrl: './storage-devices.scss',
})
export class StorageDevices {
  readonly configuredPaths = input<string[]>([]);
  readonly addPath = output<string>();

  readonly devices = signal<StorageDevice[]>([]);
  readonly modalOpen = signal(false);
  readonly loading = signal(false);
  readonly unavailable = signal(false);

  readonly writableDevices = computed(() =>
    this.devices().filter((device) => device.mounted && device.writable),
  );

  private readonly settings = inject(SettingsService);
  private readonly destroyRef = inject(DestroyRef);
  private activeRequest: Subscription | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => this.activeRequest?.unsubscribe());
  }

  openModal(): void {
    this.modalOpen.set(true);
    this.refresh();
  }

  closeModal(): void {
    this.modalOpen.set(false);
    this.activeRequest?.unsubscribe();
    this.activeRequest = null;
  }

  refresh(): void {
    this.activeRequest?.unsubscribe();
    this.loading.set(true);
    this.unavailable.set(false);
    this.activeRequest = this.settings.getStorageDevices().subscribe({
      next: (devices) => {
        this.devices.set(devices);
        this.loading.set(false);
      },
      error: () => {
        this.devices.set([]);
        this.unavailable.set(true);
        this.loading.set(false);
      },
    });
  }

  targetPath(device: StorageDevice): string {
    const separator = /[\\]/.test(device.path) || /^[A-Za-z]:/.test(device.path) ? '\\' : '/';
    const base = device.path.replace(/[\\/]+$/, '');
    return `${base}${separator}Kanta`;
  }

  isAlreadyConfigured(device: StorageDevice): boolean {
    const candidate = this.targetPath(device).toLowerCase();
    return this.configuredPaths().some((p) => p.toLowerCase() === candidate);
  }

  add(device: StorageDevice): void {
    if (!device.mounted || !device.writable) return;
    this.addPath.emit(this.targetPath(device));
    this.closeModal();
  }

  usage(device: StorageDevice): number {
    if (!device.total_bytes || !Number.isFinite(device.free_bytes)) return 0;
    return Math.max(
      0,
      Math.min(100, (100 * (device.total_bytes - (device.free_bytes ?? 0))) / device.total_bytes),
    );
  }

  formatBytes(bytes: number | null): string {
    if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return 'Space unavailable';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${value.toFixed(unit ? 1 : 0)} ${units[unit]} free`;
  }
}