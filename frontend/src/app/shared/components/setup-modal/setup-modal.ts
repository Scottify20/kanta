import { HttpErrorResponse } from '@angular/common/http';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LucideChevronLeft, LucideCpu, LucideDownload, LucideFolderOpen, LucideMinus } from '@lucide/angular';
import { firstValueFrom } from 'rxjs';
import { Tooltip } from '../../directives/tooltip';
import { DeviceId, SettingsService } from '../../services/settings.service';
import { SetupService } from '../../services/setup.service';

type Step = 'folder' | 'models';
type OutputQuality = 'high' | 'standard' | 'low';

const DEVICE_LABELS: Record<DeviceId, string> = {
  cuda: 'NVIDIA GPU (CUDA)',
  mps: 'Apple GPU (Metal)',
  directml: 'DirectML GPU',
  vulkan: 'Vulkan GPU',
  cpu: 'CPU',
};

@Component({
  selector: 'app-setup-modal',
  imports: [FormsModule, LucideChevronLeft, LucideCpu, LucideDownload, LucideFolderOpen, LucideMinus, Tooltip],
  templateUrl: './setup-modal.html',
  styleUrl: './setup-modal.scss',
})
export class SetupModal {
  readonly setup = inject(SetupService);
  private readonly settings = inject(SettingsService);

  readonly job = computed(() => this.setup.status()?.job);
  readonly percent = computed(() => Math.round(this.job()?.progress ?? 0));
  readonly folder = signal('');
  readonly full = signal(false);
  readonly quality = signal<OutputQuality>('standard');
  readonly saving = signal(false);
  readonly error = signal('');

  private initializedFromStatus = false;
  private readonly chosenStep = signal<Step>('folder');

  readonly step = computed<Step>(() => (this.setup.status()?.output_configured ? this.chosenStep() : 'folder'));
  readonly downloading = computed(() => !!this.job()?.running);

  readonly deviceLabel = computed(() => {
    const dev = this.setup.status()?.inference_device;
    return dev ? (DEVICE_LABELS[dev] ?? dev.toUpperCase()) : null;
  });

  readonly qualityOptions: readonly { id: OutputQuality; label: string; detail: string }[] = [
    { id: 'standard', label: 'Standard', detail: '320 kbps MP3' },
    { id: 'high', label: 'Lossless', detail: 'FLAC' },
    { id: 'low', label: 'Compact', detail: '128 kbps MP3' },
  ];

  constructor() {
    effect(() => {
      const status = this.setup.status();
      if (!status || this.initializedFromStatus) return;
      untracked(() => {
        this.initializedFromStatus = true;
        this.folder.set(status.output_configured ? status.output_dir : status.suggested_output_dir);
        this.full.set(status.output_mode === 'full');
        if (status.output_quality) this.quality.set(status.output_quality);
        this.chosenStep.set(status.output_configured ? 'models' : 'folder');
      });
    });
  }

  backToFolder(): void {
    this.error.set('');
    this.chosenStep.set('folder');
  }

  async browse(): Promise<void> {
    const picked = await this.settings.pickFolder('Choose where processed songs are saved', this.folder());
    if (picked) this.folder.set(picked);
  }

  async saveFolder(): Promise<void> {
    const path = this.folder().trim();
    if (!path) {
      this.error.set('Choose a folder for your processed songs.');
      return;
    }
    this.saving.set(true);
    this.error.set('');
    try {
      await firstValueFrom(
        this.settings.patchSettings({ output_dirs: [path], default_output_dir: path }),
      );
      this.chosenStep.set('models');
      await this.setup.refresh();
    } catch (err) {
      const detail =
        err instanceof HttpErrorResponse && typeof err.error?.detail === 'string'
          ? err.error.detail
          : err instanceof Error
            ? err.message
            : 'Could not use that folder.';
      this.error.set(detail);
    } finally {
      this.saving.set(false);
    }
  }

  async download(): Promise<void> {
    this.error.set('');
    try {
      await firstValueFrom(
        this.settings.patchSettings({
          output_mode: this.full() ? 'full' : 'basic',
          output_quality: this.quality(),
        }),
      );
    } catch {
      // Proceed with asset download even if saving preferences fails transiently.
    }
    void this.setup.install(this.full());
  }
}