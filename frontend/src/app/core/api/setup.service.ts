import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL } from './api-config';
import {
  DeviceId,
  InferenceDevice,
  OutputMode,
  OutputQuality,
  SeparationQuality,
  SeparationQualityOption,
  SettingsService,
  SystemResourcesInfo,
  UiDefaults,
} from './settings.service';
import { ToastService } from '../shell/toast.service';
import { NavigationGuideService } from '../shell/navigation-guide.service';

const SETUP_DISMISSED_KEY = 'kanta.setup.dismissed';

function readDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SETUP_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(value: boolean): void {
  try {
    if (value) globalThis.localStorage?.setItem(SETUP_DISMISSED_KEY, '1');
    else globalThis.localStorage?.removeItem(SETUP_DISMISSED_KEY);
  } catch {
    // storage unavailable
  }
}

export interface SetupJob {
  running: boolean;
  step: string;
  detail: string;
  progress: number;
  error: string;
  finished: boolean;
  mode?: OutputMode | null;
}

export interface ModeAssetEstimate {
  mode: OutputMode;
  ready: boolean;
  required_files: string[];
  missing_files: string[];
  missing_count: number;
  total_bytes: number;
  missing_bytes: number;
}

export type ModeEstimateMap = Partial<Record<OutputMode, ModeAssetEstimate>>;
export type DeviceCapabilityMap = Partial<Record<DeviceId, InferenceDevice>>;

export interface SetupPreviewParams {
  device?: DeviceId;
  quality?: SeparationQuality;
  mode?: OutputMode;
}

export interface SetupInstallOptions {
  mode: OutputMode;
  separation_quality?: SeparationQuality;
  device?: DeviceId;
}

export interface SetupStatus {
  ffmpeg: boolean;
  ffmpeg_bytes?: number;
  models: boolean;
  models_basic?: boolean;
  models_karaoke?: boolean;
  models_full: boolean;
  missing_models: string[];
  missing_basic_models?: string[];
  missing_karaoke_models?: string[];
  missing_full_models?: string[];
  mode_estimates?: ModeEstimateMap;
  resolved_primary_model?: string;
  resolved_karaoke_model?: string;
  resolved_demucs_model?: string;
  ready: boolean;
  ffmpeg_downloadable: boolean;
  output_configured: boolean;
  output_dir: string;
  suggested_output_dir: string;
  midi_library_dir?: string;
  default_midi_library_dir?: string;
  output_mode: OutputMode;
  output_quality?: OutputQuality;
  separation_quality?: SeparationQuality;
  separation_qualities?: SeparationQualityOption[];
  vocal_model?: string;
  inference_device?: DeviceId;
  device_capabilities?: DeviceCapabilityMap;
  system_resources?: SystemResourcesInfo;
  ui_defaults?: UiDefaults;
  job: SetupJob;
}

@Injectable({ providedIn: 'root' })
export class SetupService {
  private readonly http = inject(HttpClient);
  private readonly settings = inject(SettingsService);
  private readonly toast = inject(ToastService);
  private readonly navigationGuide = inject(NavigationGuideService);

  private timer: ReturnType<typeof setTimeout> | null = null;
  private installing = false;
  private lastError = '';
  private activePreview: SetupPreviewParams | null = null;

  readonly status = signal<SetupStatus | null>(null);
  readonly dismissed = signal(readDismissed());
  readonly minimized = signal(false);
  /** Keeps the wizard mounted while the user finishes optional steps (e.g. Singer Profile) or reopens from Settings. */
  readonly stayOpen = signal(false);

  readonly needsSetup = computed(() => {
    const status = this.status();
    if (!status) return false;
    if (this.stayOpen()) return true;
    if (this.dismissed()) return status.job.running;
    return !status.ready || !status.output_configured || status.job.running;
  });

  constructor() {
    void this.refresh();
  }

  async refresh(preview?: SetupPreviewParams | null): Promise<void> {
    if (preview !== undefined) {
      this.activePreview = preview;
    }

    let params = new HttpParams();
    if (this.activePreview?.device) params = params.set('device', this.activePreview.device);
    if (this.activePreview?.quality) params = params.set('quality', this.activePreview.quality);
    if (this.activePreview?.mode) params = params.set('mode', this.activePreview.mode);

    let next: SetupStatus;
    try {
      next = await firstValueFrom(
        this.http.get<SetupStatus>(`${API_URL}/api/setup/status`, { params }),
      );
    } catch {
      this.poll(500);
      return;
    }

    this.settings.applyUiDefaults(next.ui_defaults);
    this.announce(this.status(), next);
    this.status.set(next);

    if (next.job.running) {
      this.poll();
    } else {
      this.installing = false;
    }
  }

  async install(options: boolean | SetupInstallOptions): Promise<void> {
    this.installing = true;
    this.lastError = '';

    const payload =
      typeof options === 'boolean'
        ? { full: options, mode: options ? ('full' as OutputMode) : ('basic' as OutputMode) }
        : {
            mode: options.mode,
            full: options.mode === 'full',
            separation_quality: options.separation_quality,
            device: options.device,
          };

    this.activePreview = {
      mode: payload.mode,
      quality: payload.separation_quality,
      device: payload.device,
    };

    try {
      this.status.set(
        await firstValueFrom(this.http.post<SetupStatus>(`${API_URL}/api/setup/install`, payload)),
      );
    } catch {
      this.installing = false;
      this.toast.error('Could not start the download. Is the Kanta backend running?');
      return;
    }
    this.poll(500);
  }

  /** Permanently dismisses the setup wizard until the user explicitly reopens it from Settings. */
  dismiss(): void {
    this.stayOpen.set(false);
    this.minimized.set(false);
    this.dismissed.set(true);
    writeDismissed(true);
  }

  /** Reopens the full setup wizard on demand (e.g. from Settings -> Backup & System). */
  reopen(): void {
    writeDismissed(false);
    this.dismissed.set(false);
    this.minimized.set(false);
    this.stayOpen.set(true);
    this.navigationGuide.reset();
    void this.refresh();
  }

  private announce(prev: SetupStatus | null, next: SetupStatus): void {
    if (!prev || !this.installing) return;
    if (!prev.ffmpeg && next.ffmpeg) {
      this.toast.success('ffmpeg downloaded', undefined, { category: 'error' });
    }
    if (!prev.models && next.models) {
      this.toast.success('Separation models downloaded', undefined, { category: 'error' });
    }
    if (next.job.error && next.job.error !== this.lastError) {
      this.lastError = next.job.error;
      this.toast.error(`Download failed: ${next.job.error}`);
    }
    if (!prev.job.finished && next.job.finished) {
      this.toast.success('Setup complete. Kanta is ready to process songs.', undefined, {
        category: 'error',
      });
    }
  }

  private poll(delay = 800): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, delay);
  }
}