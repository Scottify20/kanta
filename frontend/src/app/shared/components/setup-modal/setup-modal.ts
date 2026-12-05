import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideChevronLeft,
  LucideCpu,
  LucideDownload,
  LucideFolderOpen,
  LucideMinus,
  LucideSparkles,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';
import { Tooltip } from '../../directives/tooltip';
import {
  DeviceId,
  InferenceDevice,
  OutputMode,
  OutputQuality,
  SeparationQuality,
  SeparationQualityOption,
  SettingsService,
} from '../../services/settings.service';
import { ModeAssetEstimate, SetupService } from '../../services/setup.service';

type Step = 'folder' | 'models';

const DEVICE_ORDER: readonly DeviceId[] = ['cuda', 'mps', 'directml', 'vulkan', 'cpu'];

const DEVICE_LABELS: Record<DeviceId, string> = {
  cuda: 'NVIDIA GPU (CUDA)',
  mps: 'Apple GPU (Metal)',
  directml: 'DirectML GPU',
  vulkan: 'Vulkan GPU',
  cpu: 'CPU',
};

interface SetupModeOption {
  id: OutputMode;
  label: string;
  badge?: string;
  description: string;
}

interface SetupFormatOption {
  id: OutputQuality;
  label: string;
  detail: string;
  recommended?: boolean;
}

@Component({
  selector: 'app-setup-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    LucideCheck,
    LucideChevronLeft,
    LucideCpu,
    LucideDownload,
    LucideFolderOpen,
    LucideMinus,
    LucideSparkles,
    Tooltip,
  ],
  templateUrl: './setup-modal.html',
  styleUrl: './setup-modal.scss',
})
export class SetupModal {
  readonly setup = inject(SetupService);
  private readonly settings = inject(SettingsService);

  readonly job = computed(() => this.setup.status()?.job);
  readonly percent = computed(() => Math.round(this.job()?.progress ?? 0));

  readonly folder = signal('');
  readonly mode = signal<OutputMode>('karaoke');
  readonly separationQuality = signal<SeparationQuality>('balanced');
  readonly outputQuality = signal<OutputQuality>('opus_high');
  readonly inferenceDevice = signal<DeviceId>('cpu');

  readonly saving = signal(false);
  readonly finishing = signal(false);
  readonly error = signal('');

  private initializedFromStatus = false;
  private readonly chosenStep = signal<Step>('folder');

  readonly step = computed<Step>(() =>
    this.setup.status()?.output_configured ? this.chosenStep() : 'folder',
  );
  readonly downloading = computed(() => !!this.job()?.running);

  readonly modeOptions: readonly SetupModeOption[] = [
    {
      id: 'basic',
      label: 'Basic',
      description: 'Vocals + Instrumental. Smallest footprint.',
    },
    {
      id: 'karaoke',
      label: 'Karaoke',
      badge: 'Recommended',
      description: 'Keeps backing harmonies while muting lead vocals.',
    },
    {
      id: 'full',
      label: 'Full',
      description: 'Adds Drums, Bass, Guitar, Piano & Other stems.',
    },
  ];

  readonly formatOptions: readonly SetupFormatOption[] = [
    { id: 'opus_high', label: 'Opus 192k', detail: 'Best balance', recommended: true },
    { id: 'opus_compact', label: 'Opus 128k', detail: 'Space saver' },
    { id: 'standard', label: 'MP3 320k', detail: 'Universal' },
    { id: 'high', label: 'FLAC', detail: 'Lossless' },
  ];

  readonly availableDevices = computed<InferenceDevice[]>(() => {
    const caps = this.setup.status()?.device_capabilities;
    if (!caps) return [];
    return DEVICE_ORDER.map((id) => caps[id]).filter(
      (dev): dev is InferenceDevice => Boolean(dev && dev.available),
    );
  });

  readonly activeDeviceInfo = computed<InferenceDevice | null>(() => {
    const devId = this.inferenceDevice();
    return this.setup.status()?.device_capabilities?.[devId] ?? null;
  });

  readonly deviceSummary = computed(() => {
    const info = this.activeDeviceInfo();
    if (info?.name) {
      const vram = info.vram_mb && info.vram_mb > 0 ? ` · ${(info.vram_mb / 1024).toFixed(1)} GB` : '';
      return `${info.name}${vram}`;
    }
    const dev = this.inferenceDevice();
    return DEVICE_LABELS[dev] ?? dev.toUpperCase();
  });

  readonly qualityPresets = computed<SeparationQualityOption[]>(() => {
    const fromBackend = this.setup.status()?.separation_qualities;
    if (fromBackend?.length) return fromBackend;
    return [
      {
        id: 'fast',
        label: 'Fast',
        summary: 'Quickest turnaround',
        description: 'Fastest hardware-tuned separation preset.',
        recommended: this.inferenceDevice() === 'cpu' || this.inferenceDevice() === 'directml',
      },
      {
        id: 'balanced',
        label: 'Balanced',
        summary: 'Best daily quality',
        description: 'Balances fidelity and speed for your device.',
        recommended: this.inferenceDevice() !== 'cpu' && this.inferenceDevice() !== 'directml',
      },
      {
        id: 'studio',
        label: 'Studio',
        summary: 'Archival precision',
        description: 'Maximum isolation with higher overlap.',
        recommended: false,
      },
    ];
  });

  readonly selectedEstimate = computed<ModeAssetEstimate | null>(() => {
    return this.setup.status()?.mode_estimates?.[this.mode()] ?? null;
  });

  readonly totalDownloadBytes = computed(() => {
    const status = this.setup.status();
    if (!status) return 0;
    const modelBytes = this.selectedEstimate()?.missing_bytes ?? 0;
    const ffmpegBytes = !status.ffmpeg && status.ffmpeg_downloadable ? (status.ffmpeg_bytes ?? 100_000_000) : 0;
    return modelBytes + ffmpegBytes;
  });

  readonly readyWithoutDownload = computed(() => {
    const status = this.setup.status();
    if (!status) return false;
    const modelsReady = this.selectedEstimate()?.ready ?? status.models;
    return status.ffmpeg && modelsReady;
  });

  readonly activeModelsLabel = computed(() => {
    const status = this.setup.status();
    if (!status) return '';
    const parts: string[] = [];
    if (status.resolved_primary_model) parts.push(status.resolved_primary_model);
    if (this.mode() === 'karaoke' || this.mode() === 'full') {
      parts.push(this.shortModelLabel(status.resolved_karaoke_model));
    }
    if (this.mode() === 'full') {
      parts.push(this.shortModelLabel(status.resolved_demucs_model));
    }
    return parts.filter(Boolean).join(' + ');
  });

  constructor() {
    effect(() => {
      const status = this.setup.status();
      if (!status || this.initializedFromStatus) return;
      untracked(() => {
        this.initializedFromStatus = true;
        this.folder.set(status.output_configured ? status.output_dir : status.suggested_output_dir);

        const activeDev = status.inference_device ?? 'cpu';
        this.inferenceDevice.set(activeDev);
        this.mode.set(status.output_mode || 'karaoke');
        this.outputQuality.set(status.output_quality || 'opus_high');

        const devRecQuality = status.device_capabilities?.[activeDev]?.recommended_quality;
        const initialQuality: SeparationQuality = !status.output_configured && devRecQuality
          ? devRecQuality
          : (status.separation_quality || 'balanced');
        this.separationQuality.set(initialQuality);

        this.chosenStep.set(status.output_configured ? 'models' : 'folder');

        if (initialQuality !== status.separation_quality) {
          void this.setup.refresh({
            device: activeDev,
            quality: initialQuality,
            mode: this.mode(),
          });
        }
      });
    });
  }

  selectDevice(device: DeviceId): void {
    if (this.inferenceDevice() === device) return;
    this.inferenceDevice.set(device);
    const rec = this.setup.status()?.device_capabilities?.[device]?.recommended_quality;
    if (rec) {
      this.separationQuality.set(rec);
    }
    void this.setup.refresh({
      device,
      quality: this.separationQuality(),
      mode: this.mode(),
    });
  }

  selectMode(mode: OutputMode): void {
    this.mode.set(mode);
    void this.setup.refresh({
      device: this.inferenceDevice(),
      quality: this.separationQuality(),
      mode,
    });
  }

  selectSeparationQuality(quality: SeparationQuality): void {
    this.separationQuality.set(quality);
    void this.setup.refresh({
      device: this.inferenceDevice(),
      quality,
      mode: this.mode(),
    });
  }

  modeSizeLabel(mode: OutputMode): string {
    const est = this.setup.status()?.mode_estimates?.[mode];
    if (!est) return '';
    if (est.ready) return 'Ready';
    return `~${this.formatBytes(est.missing_bytes)}`;
  }

  modeIsReady(mode: OutputMode): boolean {
    return !!this.setup.status()?.mode_estimates?.[mode]?.ready;
  }

  backToFolder(): void {
    this.error.set('');
    this.chosenStep.set('folder');
  }

  async browse(): Promise<void> {
    const picked = await this.settings.pickFolder(
      'Choose where processed songs are saved',
      this.folder(),
    );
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
      await this.setup.refresh({
        device: this.inferenceDevice(),
        quality: this.separationQuality(),
        mode: this.mode(),
      });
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

  async applyAndDownload(): Promise<void> {
    if (this.finishing()) return;
    this.error.set('');
    this.finishing.set(true);
    try {
      await firstValueFrom(
        this.settings.patchSettings({
          output_mode: this.mode(),
          output_quality: this.outputQuality(),
          separation_quality: this.separationQuality(),
          inference_device: this.inferenceDevice(),
          vocal_model: 'auto',
        }),
      );
    } catch {
      // Proceed even if saving preferences fails transiently.
    }

    if (this.readyWithoutDownload()) {
      await this.setup.refresh(null);
      this.finishing.set(false);
      this.setup.dismiss();
      return;
    }

    this.finishing.set(false);
    void this.setup.install({
      mode: this.mode(),
      separation_quality: this.separationQuality(),
      device: this.inferenceDevice(),
    });
  }

  formatBytes(bytes: number | null | undefined): string {
    if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    const mb = bytes / 1_000_000;
    if (mb >= 1000) return `${(mb / 1000).toFixed(1)} GB`;
    return `${Math.max(1, Math.round(mb))} MB`;
  }

  private shortModelLabel(name?: string): string {
    if (!name) return '';
    const low = name.toLowerCase();
    if (low.includes('kara_2')) return 'Karaoke ONNX';
    if (low.includes('mel_band_roformer_karaoke')) return 'RoFormer Karaoke';
    if (low.includes('htdemucs_6s')) return 'Demucs 6s';
    if (low.includes('htdemucs')) return 'Demucs 4s';
    return name.replace(/\.(?:ckpt|onnx|yaml|th)$/i, '');
  }
}