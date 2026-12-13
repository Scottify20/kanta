import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  Injector,
  NgZone,
  OnDestroy,
  TemplateRef,
  ViewContainerRef,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCamera,
  LucideCheck,
  LucideChevronLeft,
  LucideChevronRight,
  LucideCpu,
  LucideDownload,
  LucideFolderOpen,
  LucideMic,
  LucideMinus,
  LucideMusic,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideUser,
  LucideX,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';

import { VocalRangeModal } from '../vocal-range-modal/vocal-range-modal';
import { Tooltip } from '../../directives/tooltip.directive';
import { trapTabFocus } from '../../util/focus-trap';
import {
  PROFILE_COLOR_PRESETS,
  PartySessionService,
  ProfileVoiceType,
  UserProfile,
  VOCAL_PROFILE_PRESETS,
} from '../../../core/party/party-session.service';
import {
  DeviceId,
  InferenceDevice,
  OutputMode,
  OutputQuality,
  SeparationQuality,
  SeparationQualityOption,
  SettingsService,
} from '../../../core/api/settings.service';
import { ModeAssetEstimate, SetupService } from '../../../core/api/setup.service';
import { ToastService } from '../../../core/shell/toast.service';
import { ColorPicker } from '../../ui/color-picker/color-picker';
import { Dropdown, DropdownOption } from '../../ui/dropdown/dropdown';
import { InfoTip } from '../../ui/info-tip/info-tip';
import { SettingsOption } from '../../../features/settings/ui/settings-option-group/settings-option-group';

type SetupStep = 'welcome' | 'folder' | 'models' | 'profile';

interface SingerRangeDraft {
  minHz: number | null;
  maxHz: number | null;
  minNote: string | null;
  maxNote: string | null;
  tessituraMinHz: number | null;
  tessituraMaxHz: number | null;
}

const DEVICE_ORDER: readonly DeviceId[] = ['cuda', 'mps', 'directml', 'vulkan', 'cpu'];

const DEVICE_LABELS: Record<DeviceId, string> = {
  cuda: 'NVIDIA GPU (CUDA)',
  mps: 'Apple GPU (Metal)',
  directml: 'DirectML GPU',
  vulkan: 'Vulkan GPU',
  cpu: 'CPU',
};

const VOICE_OPTIONS: readonly DropdownOption<ProfileVoiceType>[] = [
  { value: 'Uncalibrated', label: 'Uncalibrated' },
  ...VOCAL_PROFILE_PRESETS.map((preset) => ({
    value: preset.voiceType,
    label: preset.voiceType,
    badge: `${preset.minNote}–${preset.maxNote}`,
  })),
];

const qualityOptions: SettingsOption[] = [
  {
    value: 'opus_high',
    label: 'Up to Opus 192k',
    recommended: true,
    badge: 'Recommended',
    description: 'Transparent max · ~40% smaller',
    tip: 'Max 192 kbps VBR Opus. Lossless and high-bitrate sources encode at 192k; lower-bitrate lossy sources cap to their source bitrate automatically.',
  },
  {
    value: 'opus_compact',
    label: 'Up to Opus 128k',
    description: 'Compact max · Space saver',
    tip: 'Max 128 kbps VBR Opus. Lower-bitrate sources stay capped to their original quality without upscaling.',
  },
  {
    value: 'standard',
    label: 'Up to MP3 320k',
    description: 'Universal max · Source-capped',
    tip: 'Max 320 kbps MP3. Lossless sources encode at 320k; lower-bitrate lossy sources automatically fall back to a matching MP3 bitrate.',
  },
  {
    value: 'high',
    label: 'Up to FLAC',
    description: 'Lossless max · Lossy falls back',
    tip: 'Saves lossless sources as 16-bit / 44.1 kHz FLAC with zero generation loss. Lossy sources (MP3, AAC, Opus, OGG) automatically fall back to matching MP3/Opus instead of inflating into FLAC.',
  },
];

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
  tip: string;
  recommended: boolean;
}

function computeInitials(name: string, fallback = '?'): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return fallback;
  const pick = (segment: string) =>
    (segment.match(/[\p{L}\p{N}]/u)?.[0] ?? segment[0] ?? '').toUpperCase();
  if (parts.length >= 2) return `${pick(parts[0])}${pick(parts[1])}` || fallback;
  return pick(parts[0]) || fallback;
}

function rangeFromPreset(voice: ProfileVoiceType): SingerRangeDraft | null {
  const preset = VOCAL_PROFILE_PRESETS.find((p) => p.voiceType === voice);
  if (!preset?.minHz || !preset.maxHz) return null;
  return {
    minHz: preset.minHz,
    maxHz: preset.maxHz,
    minNote: preset.minNote,
    maxNote: preset.maxNote,
    tessituraMinHz: preset.tessituraMinHz,
    tessituraMaxHz: preset.tessituraMaxHz,
  };
}

@Component({
  selector: 'app-setup-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ColorPicker,
    Dropdown,
    Tooltip,
    InfoTip,
    VocalRangeModal,
    LucideCamera,
    LucideCheck,
    LucideChevronLeft,
    LucideChevronRight,
    LucideCpu,
    LucideDownload,
    LucideFolderOpen,
    LucideMic,
    LucideMinus,
    LucideMusic,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideUser,
    LucideX,
  ],
  templateUrl: './setup-modal.html',
  styleUrl: './setup-modal.scss',
})
export class SetupModal implements OnDestroy {
  readonly setup = inject(SetupService);
  readonly party = inject(PartySessionService);

  private readonly settings = inject(SettingsService);
  private readonly toast = inject(ToastService);
  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly ngZone = inject(NgZone);
  private readonly injector = inject(Injector);

  private readonly dialogShell = viewChild<ElementRef<HTMLElement>>('dialogShell');
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');
  private readonly calibrationTpl = viewChild<TemplateRef<unknown>>('calibrationTpl');

  private calibrationOverlayRef: OverlayRef | null = null;
  private initializedFromStatus = false;

  readonly job = computed(() => this.setup.status()?.job);
  readonly percent = computed(() => Math.round(this.job()?.progress ?? 0));
  readonly downloading = computed(() => !!this.job()?.running);

  // Step 1: Folders
  readonly folder = signal('');
  readonly midiFolder = signal('');

  // Step 2: Audio & AI Tools
  readonly mode = signal<OutputMode>('karaoke');
  readonly separationQuality = signal<SeparationQuality>('balanced');
  readonly outputQuality = signal<OutputQuality>('opus_high');
  readonly inferenceDevice = signal<DeviceId>('cpu');

  // Step 3: Optional Singer Profile
  readonly profileName = signal('');
  readonly profileColor = signal<string>(PROFILE_COLOR_PRESETS[0]);
  readonly profileAvatar = signal<string | null>(null);
  readonly profileVoice = signal<ProfileVoiceType>('Uncalibrated');
  readonly profileRange = signal<SingerRangeDraft | null>(null);

  readonly calibrationOpen = signal(false);
  readonly calibrationDraft = signal<UserProfile | null>(null);

  readonly saving = signal(false);
  readonly finishing = signal(false);
  readonly error = signal('');
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  private readonly chosenStep = signal<SetupStep>('welcome');
  readonly step = computed<SetupStep>(() => {
    const chosen = this.chosenStep();
    if (chosen === 'welcome') return 'welcome';
    const status = this.setup.status();
    if (!status?.output_configured && chosen !== 'folder') return 'folder';
    return chosen;
  });

  readonly stepIndex = computed(() => {
    const s = this.step();
    return s === 'welcome' ? 0 : s === 'folder' ? 1 : s === 'models' ? 2 : 3;
  });

  readonly voiceOptions = VOICE_OPTIONS;
  readonly colorPresets = PROFILE_COLOR_PRESETS;

  readonly profileInitials = computed(() => computeInitials(this.profileName(), 'S'));
  readonly profileRangeLabel = computed(() => {
    const r = this.profileRange();
    return r?.minNote && r.maxNote ? `${r.minNote}–${r.maxNote}` : null;
  });

  readonly hasSavedProfiles = computed(() => this.party.savedProfiles().length > 0);

  readonly modeOptions: readonly SetupModeOption[] = [
    {
      id: 'basic',
      label: 'Basic',
      description: 'Vocals + Instrumental · smallest storage.',
    },
    {
      id: 'karaoke',
      label: 'Karaoke',
      badge: 'Recommended',
      description: 'Lead + Backing + Instrumental harmonies.',
    },
    {
      id: 'full',
      label: 'Full',
      description: 'Adds Drums, Bass, Guitar, Piano & Other.',
    },
  ];

  readonly formatOptions: readonly SetupFormatOption[] = [
    {
      id: 'opus_high',
      label: 'Up to Opus 192k',
      detail: 'Transparent max · ~40% smaller',
      tip: 'Max 192 kbps VBR Opus. Lossless and high-bitrate sources encode at 192k; lower-bitrate lossy sources cap to their source bitrate automatically.',
      recommended: true,
    },
    {
      id: 'opus_compact',
      label: 'Up to Opus 128k',
      detail: 'Compact max · Space saver',
      tip: 'Max 320 kbps MP3. Lossless sources encode at 320k; lower-bitrate lossy sources automatically fall back to a matching MP3 bitrate.',
      recommended: false,
    },
    {
      id: 'standard',
      label: 'Up to MP3 320k',
      detail: 'Universal max · Source-capped',
      tip: 'Max 128 kbps VBR Opus. Lower-bitrate sources stay capped to their original quality without upscaling.',
      recommended: false,
    },
    {
      id: 'high',
      label: 'Up to FLAC',
      detail: 'Lossless max · Lossy falls back',
      tip: 'Saves lossless sources as 16-bit / 44.1 kHz FLAC with zero generation loss. Lossy sources (MP3, AAC, Opus, OGG) automatically fall back to matching MP3/Opus instead of inflating into FLAC.',
      recommended: false,
    },
  ];

  readonly availableDevices = computed<InferenceDevice[]>(() => {
    const caps = this.setup.status()?.device_capabilities;
    if (!caps) return [];
    return DEVICE_ORDER.map((id) => caps[id]).filter((dev): dev is InferenceDevice =>
      Boolean(dev && dev.available),
    );
  });

  readonly activeDeviceInfo = computed<InferenceDevice | null>(() => {
    const devId = this.inferenceDevice();
    return this.setup.status()?.device_capabilities?.[devId] ?? null;
  });

  readonly deviceSummary = computed(() => {
    const info = this.activeDeviceInfo();
    if (info?.name) {
      const vram =
        info.vram_mb && info.vram_mb > 0 ? ` · ${(info.vram_mb / 1024).toFixed(1)} GB` : '';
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
    const ffmpegBytes =
      !status.ffmpeg && status.ffmpeg_downloadable ? (status.ffmpeg_bytes ?? 100_000_000) : 0;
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
        this.midiFolder.set(status.midi_library_dir || status.default_midi_library_dir || '');

        const activeDev = status.inference_device ?? 'cpu';
        this.inferenceDevice.set(activeDev);
        this.mode.set(status.output_mode || 'karaoke');
        this.outputQuality.set(status.output_quality || 'opus_high');

        const devRecQuality = status.device_capabilities?.[activeDev]?.recommended_quality;
        const initialQuality: SeparationQuality =
          !status.output_configured && devRecQuality
            ? devRecQuality
            : status.separation_quality || 'balanced';
        this.separationQuality.set(initialQuality);

        this.chosenStep.set(
          status.output_configured && !this.setup.stayOpen() ? 'models' : 'welcome',
        );

        if (initialQuality !== status.separation_quality) {
          void this.setup.refresh({
            device: activeDev,
            quality: initialQuality,
            mode: this.mode(),
          });
        }
      });
    });

    effect(() => {
      if (this.calibrationOpen()) {
        const tpl = this.calibrationTpl();
        if (!tpl || this.calibrationOverlayRef) return;
        this.calibrationOverlayRef = this.overlay.create({
          panelClass: 'kanta-calibration-pane',
          positionStrategy: this.overlay.position().global(),
          scrollStrategy: this.overlay.scrollStrategies.block(),
        });
        this.calibrationOverlayRef.attach(new TemplatePortal(tpl, this.viewContainer));
      } else {
        this.calibrationOverlayRef?.dispose();
        this.calibrationOverlayRef = null;
      }
    });

    effect((onCleanup) => {
      this.step();
      this.downloading();
      this.error();
      this.setup.minimized();
      const el = this.scrollHost()?.nativeElement;
      if (!el) {
        this.headerStuck.set(false);
        this.footerStuck.set(false);
        return;
      }

      const sync = (): void => {
        if (el.isConnected) this.updateStickyState(el);
      };
      let roFrame: number | null = null;
      const scheduleSync = (): void => {
        if (roFrame !== null) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = null;
          this.ngZone.run(sync);
        });
      };
      const observer =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;

      this.ngZone.runOutsideAngular(() => {
        observer?.observe(el);
        for (const child of Array.from(el.children)) {
          observer?.observe(child);
        }
      });

      const frame = requestAnimationFrame(sync);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        if (roFrame !== null) cancelAnimationFrame(roFrame);
        observer?.disconnect();
      });
    });

    effect(() => {
      const open = !!this.setup.status() && !this.setup.minimized();
      if (!open) return;
      untracked(() => {
        afterNextRender(
          () => {
            if (!this.calibrationOpen()) {
              this.dialogShell()?.nativeElement.focus({ preventScroll: true });
            }
          },
          { injector: this.injector },
        );
      });
    });
  }

  ngOnDestroy(): void {
    this.calibrationOverlayRef?.dispose();
    this.calibrationOverlayRef = null;
  }

  onScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  startFromWelcome(): void {
    this.error.set('');
    this.chosenStep.set('folder');
    this.scrollHost()?.nativeElement.scrollTo({ top: 0 });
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

  goToStep(target: SetupStep): void {
    if (target !== 'welcome' && target !== 'folder' && !this.setup.status()?.output_configured) {
      return;
    }
    this.error.set('');
    if (target === 'profile') {
      this.setup.stayOpen.set(true);
    }
    this.chosenStep.set(target);
    this.scrollHost()?.nativeElement.scrollTo({ top: 0 });
  }

  async browseSongsFolder(): Promise<void> {
    const picked = await this.settings.pickFolder(
      'Choose where processed songs are saved',
      this.folder(),
    );
    if (picked) this.folder.set(picked);
  }

  async browseMidiFolder(): Promise<void> {
    const picked = await this.settings.pickFolder(
      'Choose where standalone MIDI / KAR songs are stored',
      this.midiFolder() || this.folder(),
    );
    if (picked) this.midiFolder.set(picked);
  }

  async saveFoldersAndContinue(): Promise<void> {
    const songsPath = this.folder().trim();
    const midiPath = this.midiFolder().trim();
    if (!songsPath) {
      this.error.set('Choose a folder for your processed songs.');
      return;
    }
    this.saving.set(true);
    this.error.set('');
    try {
      await firstValueFrom(
        this.settings.patchSettings({
          output_dirs: [songsPath],
          default_output_dir: songsPath,
          ...(midiPath ? { midi_library_dir: midiPath } : {}),
        }),
      );
      this.setup.stayOpen.set(true);
      this.chosenStep.set('models');
      this.scrollHost()?.nativeElement.scrollTo({ top: 0 });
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

  async applyAudioAndContinue(): Promise<void> {
    if (this.finishing()) return;
    this.error.set('');
    this.finishing.set(true);
    this.setup.stayOpen.set(true);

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

    const needsDownload = !this.readyWithoutDownload();
    this.finishing.set(false);

    if (needsDownload && !this.downloading()) {
      void this.setup.install({
        mode: this.mode(),
        separation_quality: this.separationQuality(),
        device: this.inferenceDevice(),
      });
    } else if (!needsDownload) {
      void this.setup.refresh(null);
    }

    this.chosenStep.set('profile');
    this.scrollHost()?.nativeElement.scrollTo({ top: 0 });
  }

  setProfileVoice(voice: ProfileVoiceType): void {
    this.profileVoice.set(voice);
    this.profileRange.set(rangeFromPreset(voice));
  }

  async chooseProfilePhoto(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/') || file.size > 2_000_000) {
      this.error.set('Profile photo must be an image under 2 MB.');
      return;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener('load', () => resolve(String(reader.result ?? '')), { once: true });
        reader.addEventListener('error', () => reject(reader.error), { once: true });
        reader.readAsDataURL(file);
      });
      if (dataUrl) {
        this.profileAvatar.set(dataUrl);
        this.error.set('');
      }
    } catch {
      this.error.set('Could not load photo.');
    }
  }

  clearProfilePhoto(): void {
    this.profileAvatar.set(null);
  }

  openVocalRangeTest(): void {
    this.error.set('');
    const r = this.profileRange();
    this.calibrationDraft.set({
      id: 'draft-setup',
      name: this.profileName().trim() || 'Singer',
      initials: this.profileInitials(),
      avatar: this.profileAvatar(),
      accentColor: this.profileColor(),
      voiceType: this.profileVoice(),
      minHz: r?.minHz ?? null,
      maxHz: r?.maxHz ?? null,
      minNote: r?.minNote ?? null,
      maxNote: r?.maxNote ?? null,
      tessituraMinHz: r?.tessituraMinHz ?? null,
      tessituraMaxHz: r?.tessituraMaxHz ?? null,
      isGuest: false,
    });
    this.calibrationOpen.set(true);
  }

  onVocalRangeSaved(calibrated: UserProfile): void {
    this.profileVoice.set(calibrated.voiceType);
    if (calibrated.minHz && calibrated.maxHz) {
      this.profileRange.set({
        minHz: calibrated.minHz,
        maxHz: calibrated.maxHz,
        minNote: calibrated.minNote,
        maxNote: calibrated.maxNote,
        tessituraMinHz: calibrated.tessituraMinHz,
        tessituraMaxHz: calibrated.tessituraMaxHz,
      });
    }
    this.calibrationOpen.set(false);
  }

  closeVocalRangeTest(): void {
    this.calibrationOpen.set(false);
    this.calibrationDraft.set(null);
  }

  finishWithProfile(): void {
    const name = this.profileName().trim();
    if (name) {
      const r = this.profileRange();
      const profile: UserProfile = {
        id: `profile-${Date.now().toString(36)}`,
        name,
        initials: computeInitials(name, 'S'),
        avatar: this.profileAvatar(),
        accentColor: this.profileColor(),
        voiceType: this.profileVoice(),
        minHz: r?.minHz ?? null,
        maxHz: r?.maxHz ?? null,
        minNote: r?.minNote ?? null,
        maxNote: r?.maxNote ?? null,
        tessituraMinHz: r?.tessituraMinHz ?? null,
        tessituraMaxHz: r?.tessituraMaxHz ?? null,
        isGuest: false,
      };
      try {
        this.party.saveProfile(profile);
        this.toast.success(`Profile “${name}” saved.`, undefined, { category: 'remote' });
      } catch (err) {
        this.error.set(err instanceof Error ? err.message : 'Could not save singer profile.');
        return;
      }
    }
    this.completeWizard();
  }

  skipProfileAndFinish(): void {
    this.completeWizard();
  }

  minimize(): void {
    this.setup.minimized.set(true);
  }

  restore(): void {
    this.setup.minimized.set(false);
  }

  dismissPill(event: MouseEvent): void {
    event.stopPropagation();
    this.setup.dismiss();
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (!this.setup.status() || this.setup.minimized() || this.calibrationOpen()) return;
    if (document.querySelector('.kanta-dropdown-overlay')) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.minimize();
      return;
    }

    if (event.key === 'Tab') {
      trapTabFocus(event, this.dialogShell()?.nativeElement, { scrollIntoView: true });
    }
  }

  formatBytes(bytes: number | null | undefined): string {
    if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    const mb = bytes / 1_000_000;
    if (mb >= 1000) return `${(mb / 1000).toFixed(1)} GB`;
    return `${Math.max(1, Math.round(mb))} MB`;
  }

  private completeWizard(): void {
    this.setup.stayOpen.set(false);
    if (this.downloading()) {
      this.setup.minimized.set(true);
      this.toast.show('Tools are downloading in the background.', 'info', 4200, {
        category: 'error',
      });
      return;
    }
    this.setup.dismiss();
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

  private updateStickyState(el: HTMLElement): void {
    const canScroll = el.scrollHeight - el.clientHeight > 2;
    const topStuck = canScroll && el.scrollTop > 2;
    const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    if (this.headerStuck() !== topStuck) this.headerStuck.set(topStuck);
    if (this.footerStuck() !== bottomStuck) this.footerStuck.set(bottomStuck);
  }
}
