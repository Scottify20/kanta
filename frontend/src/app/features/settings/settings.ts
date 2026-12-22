import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  LucideBell,
  LucideCheck,
  LucideChevronLeft,
  LucideChevronRight,
  LucideCpu,
  LucideDatabase,
  LucideEye,
  LucideEyeOff,
  LucideFileAudio,
  LucideFolderOpen,
  LucideHardDrive,
  LucideInfo,
  LucideKeyboard,
  LucideKeyRound,
  LucideLanguages,
  LucideLayers,
  LucideLock,
  LucideMic,
  LucideMinus,
  LucideMusic,
  LucidePalette,
  LucidePlus,
  LucideQrCode,
  LucideRefreshCw,
  LucideRotateCcw,
  LucideShield,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideTags,
  LucideTrash2,
  LucideUsers,
  LucideVolume2,
} from '@lucide/angular';
import { EMPTY, Subject, catchError, debounceTime, retry, switchMap } from 'rxjs';
import { InfoTip } from '../../shared/ui/info-tip/info-tip';
import { Dropdown, DropdownOption } from '../../shared/ui/dropdown/dropdown';
import { Tooltip } from '../../shared/directives/tooltip.directive';
import { AudioPlayerService, MAX_VOLUME_BOOST_DB } from '../../core/audio/audio-player.service';
import {
  LayoutService,
  UI_SCALE_DEFAULT,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  UI_SCALE_STEP,
} from '../../core/shell/layout.service';
import { CatalogService } from '../../core/catalog/catalog.service';
import {
  AlbumAccentCount,
  AlbumColorStrategy,
  LyricsColorMode,
  LyricsColorService,
} from '../../core/playback/lyrics-color.service';
import { LyricsDisplayService } from '../../core/playback/lyrics-display.service';
import {
  MIDI_GUIDE_PROGRAM_OPTIONS,
  MidiKaraokePlayerService,
} from '../../core/audio/midi-karaoke-player.service';
import { PartySessionService } from '../../core/party/party-session.service';
import { PartyRemoteService } from '../../core/party/party-remote.service';
import { PlaybackSettingsService } from '../../core/playback/playback-settings.service';
import { PlaylistsService } from '../../core/api/playlists.service';
import { SearchHistoryService } from '../../core/catalog/search-history.service';
import {
  AnnouncementIntroMode,
  AppSettings,
  BackupImportResult,
  DeviceId,
  InferenceDevice,
  OutputDirectoryStatus,
  OutputMode,
  OutputQuality,
  PitchGuideMode,
  ScoringDifficulty,
  SeparationQuality,
  SeparationQualityOption,
  SettingsService,
  ToastDurationPreset,
  ToastPosition,
  VocalModelInfo,
} from '../../core/api/settings.service';
import { ShortcutsService } from '../../core/shell/shortcuts.service';
import { SongsService } from '../../core/api/songs.service';
import { ToastService } from '../../core/shell/toast.service';
import { VocalPocketService } from '../../core/audio/vocal-pocket.service';
import { VocalTimbreService } from '../../core/audio/vocal-timbre.service';
import {
  DEFAULT_ARTIST_DELIMITER_LIST,
  DEFAULT_GENRE_DELIMITER_LIST,
} from '../../shared/util/metadata-delimiters';
import { CatalogToolsService } from '../../core/catalog/catalog-tools.service';
import { AboutPanel } from './ui/about-panel/about-panel';
import { AudioDeviceControls } from './ui/audio-device-controls/audio-device-controls';
import { BackupSystemPanel } from './ui/backup-system-panel/backup-system-panel';
import { DelimiterChips } from './ui/delimiter-chips/delimiter-chips';
import { CatalogAnalysisPanel } from './ui/catalog-analysis-panel/catalog-analysis-panel';
import { ModelManager } from './ui/model-manager/model-manager';
import { SettingsFolderPicker } from './ui/settings-folder-picker/settings-folder-picker';
import { SettingsFolders } from './ui/settings-folders/settings-folders';
import { SettingsLyrics } from './ui/settings-lyrics/settings-lyrics';
import {
  SettingsOption,
  SettingsOptionGroup,
} from './ui/settings-option-group/settings-option-group';
import { SettingsSection } from './ui/settings-section/settings-section';
import { SettingsShortcuts } from './ui/settings-shortcuts/settings-shortcuts';
import { SingerProfilesPanel } from './ui/singer-profiles-panel/singer-profiles-panel';
import { SoundFontManager } from './ui/soundfont-manager/soundfont-manager';
import { StorageDevices } from './ui/storage-devices/storage-devices';

export type SettingsTabId =
  | 'audio'
  | 'singers'
  | 'lyrics'
  | 'notifications'
  | 'shortcuts'
  | 'processing'
  | 'library'
  | 'system'
  | 'about';

export type UiGpuMode = 'auto' | 'igpu' | 'dgpu';

interface UiGpuModeState {
  configured: UiGpuMode;
  active: UiGpuMode;
  restartRequired: boolean;
  hasIntegratedGpu?: boolean;
  hasDedicatedGpu?: boolean;
  canSwitchGpu?: boolean;
  igpuName?: string | null;
  dgpuName?: string | null;
}

interface SettingsTabDef {
  id: SettingsTabId;
  label: string;
  accent: string;
}

interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
  ready: boolean;
}

const SETTINGS_TABS: readonly SettingsTabDef[] = [
  { id: 'audio', label: 'Audio & Playback', accent: '#6fd3e3' },
  { id: 'singers', label: 'Singers & Party', accent: '#e59dc0' },
  { id: 'lyrics', label: 'Lyrics & Display', accent: '#b6a8e6' },
  { id: 'notifications', label: 'Notifications', accent: '#f28b82' },
  { id: 'shortcuts', label: 'Shortcuts', accent: '#f0a672' },
  { id: 'processing', label: 'Processing', accent: '#e5c260' },
  { id: 'library', label: 'Library & Batch', accent: '#71cfa9' },
  { id: 'system', label: 'Backup & System', accent: '#7aa8f8' },
  { id: 'about', label: 'About', accent: '#7bd8c2' },
];

const UI_GPU_OPTIONS: readonly { value: UiGpuMode; label: string; tip: string }[] = [
  {
    value: 'igpu',
    label: 'Integrated',
    tip: 'Forces low-power integrated GPU for the UI, keeping dedicated VRAM free for AI stem separation.',
  },
  {
    value: 'dgpu',
    label: 'Dedicated',
    tip: 'Forces high-performance dedicated GPU for smoother glass blur & animations on 4K/high-Hz displays.',
  },
  {
    value: 'auto',
    label: 'Auto',
    tip: 'Lets Windows Graphics Settings decide which GPU renders the UI.',
  },
];

let rememberedSettingsTab: SettingsTabId = 'audio';

@Component({
  selector: 'app-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    InfoTip,
    Dropdown,
    Tooltip,
    AboutPanel,
    AudioDeviceControls,
    BackupSystemPanel,
    DelimiterChips,
    CatalogAnalysisPanel,
    ModelManager,
    SettingsFolderPicker,
    SettingsFolders,
    SettingsLyrics,
    SettingsOptionGroup,
    SettingsSection,
    SettingsShortcuts,
    SingerProfilesPanel,
    SoundFontManager,
    StorageDevices,
    LucideBell,
    LucideCheck,
    LucideChevronLeft,
    LucideChevronRight,
    LucideCpu,
    LucideDatabase,
    LucideEye,
    LucideEyeOff,
    LucideFileAudio,
    LucideFolderOpen,
    LucideHardDrive,
    LucideInfo,
    LucideKeyboard,
    LucideKeyRound,
    LucideLanguages,
    LucideLayers,
    LucideLock,
    LucideMic,
    LucideMinus,
    LucideMusic,
    LucidePalette,
    LucidePlus,
    LucideQrCode,
    LucideRefreshCw,
    LucideRotateCcw,
    LucideShield,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideTags,
    LucideTrash2,
    LucideUsers,
    LucideVolume2,
  ],
  templateUrl: './settings.html',
  styleUrl: './settings.scss',
})
export class Settings {
  protected readonly audioPlayer = inject(AudioPlayerService);
  protected readonly vocalPocket = inject(VocalPocketService);
  protected readonly vocalTimbre = inject(VocalTimbreService);
  protected readonly layout = inject(LayoutService);
  protected readonly midiPlayer = inject(MidiKaraokePlayerService);
  protected readonly playbackSettings = inject(PlaybackSettingsService);
  protected readonly lyricsColors = inject(LyricsColorService);
  protected readonly lyricsDisplay = inject(LyricsDisplayService);
  protected readonly libraryTools = inject(CatalogToolsService);
  protected readonly searchHistory = inject(SearchHistoryService);
  protected readonly shortcuts = inject(ShortcutsService);
  protected readonly partyRemote = inject(PartyRemoteService);

  private readonly settingsService = inject(SettingsService);
  private readonly songsService = inject(SongsService);
  private readonly partySession = inject(PartySessionService);
  private readonly libraryService = inject(CatalogService);
  private readonly playlistsService = inject(PlaylistsService);
  protected readonly toast = inject(ToastService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly navContainer = viewChild<ElementRef<HTMLElement>>('navContainer');
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');

  readonly isTauriDesktop =
    typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  readonly uiGpuOptions = UI_GPU_OPTIONS;
  readonly uiGpuMode = signal<UiGpuMode>('igpu');
  readonly uiGpuRestartRequired = signal(false);
  readonly savingUiGpu = signal(false);
  readonly uiGpuHasIntegrated = signal(true);
  readonly uiGpuHasDedicated = signal(true);
  readonly uiGpuCanSwitch = signal(true);
  readonly uiGpuIgpuName = signal<string | null>(null);
  readonly uiGpuDgpuName = signal<string | null>(null);

  readonly uiGpuHint = computed(() => {
    if (this.uiGpuRestartRequired()) {
      return 'Restart Kanta to apply your new UI graphics processor.';
    }
    const hasIgpu = this.uiGpuHasIntegrated();
    const hasDgpu = this.uiGpuHasDedicated();
    if (hasIgpu && !hasDgpu) {
      const name = this.uiGpuIgpuName();
      return name
        ? `Only integrated graphics detected (${name}) — dedicated GPU switching is unavailable.`
        : 'Only integrated graphics detected — dedicated GPU switching is unavailable.';
    }
    if (!hasIgpu && hasDgpu) {
      const name = this.uiGpuDgpuName();
      return name
        ? `Only dedicated graphics detected (${name}) — integrated GPU switching is unavailable.`
        : 'Only dedicated graphics detected — integrated GPU switching is unavailable.';
    }
    const adapters = [this.uiGpuIgpuName(), this.uiGpuDgpuName()].filter(Boolean).join(' · ');
    const mode = this.uiGpuMode();
    const base =
      mode === 'igpu'
        ? 'Using low-power integrated GPU to preserve dedicated VRAM.'
        : mode === 'dgpu'
          ? 'Using dedicated GPU for high-frame-rate blur & animations.'
          : 'Following Windows system graphics preference.';
    return adapters ? `${base} (${adapters})` : base;
  });

  readonly tabs = SETTINGS_TABS;
  readonly activeTab = signal<SettingsTabId>(rememberedSettingsTab);
  readonly activeTabMeta = computed(
    () => this.tabs.find((t) => t.id === this.activeTab()) ?? this.tabs[0],
  );

  readonly navCanScrollLeft = signal(false);
  readonly navCanScrollRight = signal(false);

  readonly indicator = signal<IndicatorRect>({ x: 0, y: 0, width: 0, height: 0, ready: false });
  readonly indicatorAnimated = signal(false);
  readonly indicatorTransform = computed(() => {
    const r = this.indicator();
    return `translate3d(${r.x}px, ${r.y}px, 0)`;
  });

  readonly maxVolumeBoostDb = MAX_VOLUME_BOOST_DB;
  readonly uiScaleMin = UI_SCALE_MIN;
  readonly uiScaleMax = UI_SCALE_MAX;
  readonly uiScaleStep = UI_SCALE_STEP;
  readonly defaultArtistDelimiters = DEFAULT_ARTIST_DELIMITER_LIST;
  readonly defaultGenreDelimiters = DEFAULT_GENRE_DELIMITER_LIST;

  readonly uiScaleLabel = computed(() => `${Math.round(this.layout.uiScale() * 100)}%`);
  readonly uiScaleModified = computed(
    () => Math.abs(this.layout.uiScale() - UI_SCALE_DEFAULT) > 0.001,
  );
  readonly canDecreaseUiScale = computed(() => this.layout.uiScale() > UI_SCALE_MIN + 0.001);
  readonly canIncreaseUiScale = computed(() => this.layout.uiScale() < UI_SCALE_MAX - 0.001);

  readonly vocalTimbreCaption = computed(() => {
    const base = this.vocalTimbre.statusText();
    if (Math.abs(this.vocalTimbre.backingFormantSemitones()) < 0.05) return base;
    return `${base} · Backing ${this.vocalTimbre.formattedBacking()}`;
  });

  readonly microphoneDeviceId = signal(this.readStoredMicId());

  readonly outputDirs = signal<string[]>([]);
  readonly defaultOutputDir = signal('');
  readonly newOutputDir = signal('');
  readonly suggestedOutputDir = signal('Path to a folder');
  readonly midiLibraryDir = signal('');
  readonly defaultMidiLibraryDir = signal('');
  readonly midiLibraryAvailable = signal(true);
  readonly promotingMidi = signal(false);
  readonly modelDir = signal('');
  readonly outputMode = signal<OutputMode>('karaoke');
  readonly outputQuality = signal<OutputQuality>('opus_high');
  readonly separationQuality = signal<SeparationQuality>('balanced');
  readonly separationQualities = signal<SeparationQualityOption[]>([]);
  readonly analysisKaraokeSplit = signal(true);
  readonly vocalModel = signal('auto');
  readonly vocalModels = signal<VocalModelInfo[]>([]);
  readonly inferenceDevice = signal<DeviceId>('cpu');
  readonly keepOriginal = signal(false);
  readonly artistDelimiters = signal<string[]>([...DEFAULT_ARTIST_DELIMITER_LIST]);
  readonly genreDelimiters = signal<string[]>([...DEFAULT_GENRE_DELIMITER_LIST]);
  readonly protectedNames = signal<string[]>([]);
  readonly devices = signal<InferenceDevice[]>([]);
  readonly outputDirsStatus = signal<OutputDirectoryStatus[]>([]);
  readonly developerMode = signal(false);

  readonly googleTranslateConfigured = signal(false);
  readonly googleTranslateKeyDraft = signal('');
  readonly googleTranslateKeyVisible = signal(false);
  readonly savingTranslateKey = signal(false);

  readonly loaded = signal(false);
  readonly saving = signal(false);
  readonly saved = signal(false);
  readonly error = signal('');
  readonly pickerTarget = signal<'output' | 'model' | 'midi_archive' | 'midi_library' | null>(null);
  readonly pickerStartPath = signal('');

  readonly midiProgramOptions: DropdownOption[] = MIDI_GUIDE_PROGRAM_OPTIONS.map((opt) => ({
    value: opt.program === null ? 'auto' : String(opt.program),
    label: opt.label,
  }));

  readonly midiProgramValue = computed(() => {
    const prog = this.midiPlayer.melodyProgramOverride();
    return prog === null ? 'auto' : String(prog);
  });

  readonly midiGainTrimLabel = computed(() => {
    const db = this.midiPlayer.gainTrimDb();
    return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  });

  readonly midiReverbLabel = computed(() => `${Math.round(this.midiPlayer.reverbGain() * 100)}%`);
  readonly midiChorusLabel = computed(() => `${Math.round(this.midiPlayer.chorusGain() * 100)}%`);
  readonly midiTuningModified = computed(
    () =>
      this.midiPlayer.gainTrimDb() !== 0 ||
      this.midiPlayer.reverbGain() !== 1 ||
      this.midiPlayer.chorusGain() !== 1 ||
      this.midiPlayer.melodyProgramOverride() !== null,
  );

  readonly pickerTitle = computed(() => {
    const target = this.pickerTarget();
    if (target === 'model') return 'Choose models folder';
    if (target === 'midi_archive') return 'Choose MIDI / KAR archive folder';
    if (target === 'midi_library') return 'Choose standalone MIDI folder';
    return 'Choose output folder';
  });

  private readonly saveRequests = new Subject<void>();
  private hasPositionedIndicator = false;
  private indicatorFrame: number | null = null;
  private indicatorReadyFrame: number | null = null;
  private dirty = false;
  private facetsInvalidated = false;

  readonly modeOptions: SettingsOption[] = [
    {
      value: 'basic',
      label: 'Basic',
      description: 'Vocals + Instrumental · 2 stems',
      note: 'Smallest storage footprint.',
      tip: 'Saves Instrumental + Vocals only. When Lead-vocal split for analysis is on, runs fast ONNX lead split transiently for accurate vocal range, lyrics auto-sync, and FX curves.',
    },
    {
      value: 'karaoke',
      label: 'Karaoke',
      recommended: true,
      badge: 'Recommended',
      description: 'Lead + Backing + Instrumental',
      note: 'Keeps backing harmonies while muting lead vocals.',
      tip: 'Saves separate Lead Vocals, Backing Vocals, and Instrumental stems using your active Lead / Backing model (Mel-Band RoFormer Karaoke on Balanced/Studio, ONNX KARA 2 on Fast/CPU)—skips Demucs for faster turnaround.',
    },
    {
      value: 'full',
      label: 'Full',
      description: 'Lead, Backing + Instruments',
      note: 'Adds Drums, Bass, Guitar, Piano & Other (~2.5× longer).',
      tip: 'Full multi-stem Demucs separation in addition to separate Lead & Backing vocal stems.',
    },
  ];

  readonly activeDeviceInfo = computed<InferenceDevice | null>(() => {
    const id = this.inferenceDevice();
    return this.devices().find((d) => d.id === id) ?? null;
  });

  readonly activeAcceleratorLabel = computed(() => {
    const dev = this.activeDeviceInfo();
    return dev?.name || dev?.label || this.inferenceDevice().toUpperCase();
  });

  readonly deviceGridColumns = computed<2 | 3 | 4>(() => {
    const count = this.deviceOptions().length;
    if (count >= 4) return 4;
    if (count === 3) return 3;
    return 2;
  });

  readonly separationQualityOptions = computed<SettingsOption[]>(() => {
    const dynamic = this.separationQualities();
    if (dynamic.length) {
      return dynamic.map((q) => ({
        value: q.id,
        label: q.label,
        recommended: q.recommended,
        badge: q.recommended ? 'Recommended' : undefined,
        description: q.summary,
        tip: q.description,
      }));
    }
    const dev = this.inferenceDevice();
    const cpuOrDirectMl = dev === 'cpu' || dev === 'directml';
    return [
      {
        value: 'fast',
        label: 'Fast',
        recommended: cpuOrDirectMl,
        badge: cpuOrDirectMl ? 'Recommended' : undefined,
        description: cpuOrDirectMl ? 'ONNX MDX-Net · Quickest' : 'ONNX MDX-Net · Fastest',
        tip: 'Quickest karaoke turnaround using lightweight ONNX models—ideal for 4 GB VRAM laptops, CPU, DirectML, or large bulk queues.',
      },
      {
        value: 'balanced',
        label: 'Balanced',
        recommended: !cpuOrDirectMl,
        badge: !cpuOrDirectMl ? 'Recommended' : undefined,
        description: 'Mel-Band RoFormer · Daily sweet spot',
        tip: 'Best balance of clean instrumentals and speed using RoFormer with FP16 and moderate overlap—recommended on 6–8 GB+ GPUs.',
      },
      {
        value: 'studio',
        label: 'Studio',
        description: 'BS-RoFormer · Max overlap',
        tip: 'Archival precision with heavier overlap and Demucs shifts (~2× slower than Balanced for marginal vocal-bleed improvements).',
      },
    ];
  });

  readonly qualityOptions = computed<SettingsOption[]>(() => {
    const base: SettingsOption[] = [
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
    if (this.outputQuality() === 'low') {
      base.push({
        value: 'low',
        label: 'Up to MP3 128k',
        description: 'Legacy compact max',
        tip: 'Older compact MP3 ceiling. Switch to Up to Opus 128k for cleaner audio at the same size.',
      });
    }
    return base;
  });

  readonly deviceOptions = computed<SettingsOption[]>(() => {
    const known = this.devices();
    const primaryGpu = known.find((d) => d.available && d.id !== 'cpu')?.id ?? 'cpu';
    const ids = known.length ? known.map((device) => device.id) : (['cuda', 'cpu'] as DeviceId[]);
    return ids.map((id) => {
      const match = known.find((d) => d.id === id);
      const available = known.length ? !!match?.available : id === 'cpu';
      const vramGb =
        match?.vram_mb && match.vram_mb > 0 ? `${(match.vram_mb / 1024).toFixed(1)} GB VRAM` : null;
      return {
        value: id,
        label: match?.label || id.toUpperCase(),
        recommended: available && id === primaryGpu,
        badge: available && id === primaryGpu ? 'Recommended' : undefined,
        description: available ? (vramGb || 'Ready') : 'Unavailable',
        note: available && match?.name && match.name !== match.label ? match.name : undefined,
        tip: match?.note,
        disabled: !available,
      };
    });
  });

  readonly selectedVocalModelInfo = computed<VocalModelInfo | null>(() => {
    const id = this.vocalModel();
    return this.vocalModels().find((m) => m.id === id) ?? null;
  });

  readonly vocalModelOptions = computed<DropdownOption[]>(() => {
    const models = this.vocalModels();
    if (!models.length) {
      return [{ value: 'auto', label: 'Automatic (Recommended)' }];
    }
    return models.map((m) => ({
      value: m.id,
      label: m.is_primary_recommended ? `${m.label} (Recommended)` : m.label,
      hint:
        m.id === 'auto'
          ? `Active: ${m.resolved_model}`
          : `${m.speed} · ${m.quality} · ${m.installed ? 'Installed' : 'Auto-download'}`,
    }));
  });

  readonly colorStrategyOptions: SettingsOption[] = [
    {
      value: 'prominent',
      label: 'Prominent',
      description: 'Overall mood',
      tip: 'Matches the album cover’s dominant colors using perceptual OKLCH ranking.',
    },
    {
      value: 'focal',
      label: 'Focal Subject',
      description: 'Center pop',
      tip: 'Samples the central subject and picks colors that contrast strongly against the outer edges.',
    },
    {
      value: 'vibrant',
      label: 'High Contrast',
      description: 'Vivid glow',
      tip: 'Prioritizes bold, saturated accents for maximum pop on dark glass.',
    },
  ];

  readonly announcementDurationOptions: readonly { ms: number; label: string }[] = [
    { ms: 3000, label: '3s' },
    { ms: 5000, label: '5s' },
    { ms: 8000, label: '8s' },
  ];

  readonly introBehaviorOptions: readonly {
    value: AnnouncementIntroMode;
    label: string;
  }[] = [
    { value: 'smart', label: 'Smart' },
    { value: 'immediate', label: 'Instant' },
    { value: 'wait', label: 'Wait' },
  ];

  readonly upNextOptions: readonly { sec: number; label: string }[] = [
    { sec: 0, label: 'Off' },
    { sec: 10, label: '10s' },
    { sec: 18, label: '18s' },
    { sec: 30, label: '30s' },
  ];

  readonly pitchGuideModeOptions: readonly { id: PitchGuideMode; label: string }[] = [
    { id: 'ribbon', label: 'Ribbon' },
    { id: 'dot', label: 'Dot' },
    { id: 'practice', label: 'Practice' },
    { id: 'off', label: 'Off' },
  ];

  readonly scoringDifficultyOptions: readonly {
    id: ScoringDifficulty;
    label: string;
    tip: string;
  }[] = [
    { id: 'casual', label: 'Casual', tip: '±1.0 st target band · Octave folded (Party default)' },
    { id: 'standard', label: 'Standard', tip: '±0.5 st target band · Toggleable strict unison' },
    { id: 'studio', label: 'Studio', tip: '±0.25 st target band · Strict unison & tight timing' },
  ];

  readonly recapAutoDismissOptions: readonly { sec: number; label: string }[] = [
    { sec: 0, label: 'Manual' },
    { sec: 8, label: '8s' },
    { sec: 9, label: '9s' },
    { sec: 10, label: '10s' },
  ];

  readonly toastDurationOptions: readonly { value: ToastDurationPreset; label: string }[] = [
    { value: 'short', label: 'Short' },
    { value: 'normal', label: 'Normal' },
    { value: 'long', label: 'Long' },
  ];

  readonly toastPositionOptions: readonly { value: ToastPosition; label: string }[] = [
    { value: 'top', label: 'Top' },
    { value: 'bottom', label: 'Bottom' },
  ];

  readonly accentCounts: readonly AlbumAccentCount[] = [2, 3, 4];

  readonly lyricsColorModes: readonly { value: LyricsColorMode; label: string }[] = [
    { value: 'white', label: 'White' },
    { value: 'automatic', label: 'Auto' },
    { value: 'singer', label: 'Singer' },
    { value: 'custom', label: 'Custom' },
  ];

  constructor() {
    if (this.isTauriDesktop) {
      void this.loadUiGpuMode();
    }

    effect((onCleanup) => {
      this.activeTab();
      const buttons = this.tabButtons();
      const nav = this.navContainer()?.nativeElement;
      if (!nav || !buttons.length) return;

      this.measureIndicator();
      this.updateNavScrollButtons();

      const onNavScroll = (): void => this.updateNavScrollButtons();
      const onNavWheel = (event: WheelEvent): void => {
        if (nav.scrollWidth <= nav.clientWidth + 2) return;
        const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
        if (Math.abs(delta) < 0.5) return;
        event.preventDefault();
        nav.scrollLeft += delta;
        this.updateNavScrollButtons();
      };

      let observer: ResizeObserver | null = null;
      this.ngZone.runOutsideAngular(() => {
        nav.addEventListener('scroll', onNavScroll, { passive: true });
        nav.addEventListener('wheel', onNavWheel, { passive: false });
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(() => this.scheduleIndicatorMeasure());
          observer.observe(nav);
          for (const btn of buttons) observer.observe(btn.nativeElement);
        }
      });

      onCleanup(() => {
        nav.removeEventListener('scroll', onNavScroll);
        nav.removeEventListener('wheel', onNavWheel);
        observer?.disconnect();
      });
    });

    this.saveRequests
      .pipe(
        debounceTime(320),
        switchMap(() => {
          this.dirty = false;
          const refreshFacets = this.facetsInvalidated;
          this.facetsInvalidated = false;
          return this.settingsService.updateSettings(this.settingsPayload()).pipe(
            catchError((error: { error?: { detail?: string } }) => {
              this.error.set(error.error?.detail ?? 'Could not save settings.');
              this.saving.set(false);
              this.settingsService
                .getSettings()
                .pipe(takeUntilDestroyed(this.destroyRef))
                .subscribe({
                  next: (fresh) => this.hydrateSettings(fresh),
                  error: () => undefined,
                });
              return EMPTY;
            }),
            switchMap((saved) => {
              if (refreshFacets) {
                this.libraryService.clearPagedCaches();
                void this.libraryService
                  .load(true)
                  .finally(() => this.libraryTools.refreshStats(true));
              }
              return [saved];
            }),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((settings) => {
        this.outputDirsStatus.set(settings.output_dirs_status ?? this.outputDirsStatus());
        if (settings.midi_library_dir !== undefined) {
          this.midiLibraryDir.set(settings.midi_library_dir);
        }
        this.midiLibraryAvailable.set(settings.midi_library_dir_available !== false);
        if (settings.vocal_models) this.vocalModels.set(settings.vocal_models);
        if (settings.separation_qualities) {
          this.separationQualities.set(settings.separation_qualities);
        }
        this.saved.set(true);
        this.saving.set(false);
      });

    this.destroyRef.onDestroy(() => {
      if (this.indicatorFrame !== null) cancelAnimationFrame(this.indicatorFrame);
      if (this.indicatorReadyFrame !== null) cancelAnimationFrame(this.indicatorReadyFrame);
      if (this.dirty && this.loaded()) {
        this.dirty = false;
        this.settingsService.updateSettings(this.settingsPayload()).subscribe({
          error: () => undefined,
        });
      }
    });

    this.settingsService
      .getSettings()
      .pipe(retry({ count: 20, delay: 1500 }), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (settings) => {
          this.hydrateSettings(settings);
          this.loaded.set(true);
        },
        error: () => this.error.set('Could not reach backend.'),
      });

    this.settingsService
      .getDevices()
      .pipe(retry({ count: 20, delay: 1500 }), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (devices) => this.devices.set(devices),
        error: () => undefined,
      });

    this.libraryTools.syncActiveTasks();
  }

  private applyUiGpuState(state: UiGpuModeState): void {
    this.uiGpuMode.set(state.configured);
    this.uiGpuRestartRequired.set(state.restartRequired);
    if (typeof state.hasIntegratedGpu === 'boolean') {
      this.uiGpuHasIntegrated.set(state.hasIntegratedGpu);
    }
    if (typeof state.hasDedicatedGpu === 'boolean') {
      this.uiGpuHasDedicated.set(state.hasDedicatedGpu);
    }
    if (typeof state.canSwitchGpu === 'boolean') {
      this.uiGpuCanSwitch.set(state.canSwitchGpu);
    }
    if (state.igpuName !== undefined) {
      this.uiGpuIgpuName.set(state.igpuName ?? null);
    }
    if (state.dgpuName !== undefined) {
      this.uiGpuDgpuName.set(state.dgpuName ?? null);
    }
  }

  private async loadUiGpuMode(): Promise<void> {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const state = await invoke<UiGpuModeState>('get_ui_gpu_mode');
      if (state) {
        this.applyUiGpuState(state);
      }
    } catch {
      // Ignore outside Tauri runtime.
    }
  }

  isUiGpuOptionDisabled(mode: UiGpuMode): boolean {
    if (mode === 'dgpu') return !this.uiGpuHasDedicated();
    if (mode === 'igpu') return !this.uiGpuHasIntegrated();
    return false;
  }

  uiGpuOptionTooltip(opt: { value: UiGpuMode; label: string; tip: string }): string {
    if (opt.value === 'dgpu' && !this.uiGpuHasDedicated()) {
      return 'Unavailable — no dedicated GPU was detected on this device.';
    }
    if (opt.value === 'igpu' && !this.uiGpuHasIntegrated()) {
      return 'Unavailable — no integrated GPU was detected on this device.';
    }
    return opt.tip;
  }

  async setUiGpuMode(mode: UiGpuMode): Promise<void> {
    if (
      !this.isTauriDesktop ||
      this.savingUiGpu() ||
      this.uiGpuMode() === mode ||
      this.isUiGpuOptionDisabled(mode)
    ) {
      return;
    }
    this.savingUiGpu.set(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const state = await invoke<UiGpuModeState>('set_ui_gpu_mode', { mode });
      this.applyUiGpuState(state);
    } catch {
      this.toast.error('Could not save UI graphics preference.');
    } finally {
      this.savingUiGpu.set(false);
    }
  }

  async restartApp(): Promise<void> {
    if (!this.isTauriDesktop) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('restart_app');
    } catch {
      this.toast.error('Could not restart Kanta automatically. Please close and reopen the app.');
    }
  }

  scrollNavBy(direction: -1 | 1): void {
    const nav = this.navContainer()?.nativeElement;
    if (!nav) return;
    const step = Math.max(180, Math.round(nav.clientWidth * 0.65));
    nav.scrollBy({
      left: direction * step,
      behavior:
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
          ? 'auto'
          : 'smooth',
    });
  }

  private updateNavScrollButtons(): void {
    const nav = this.navContainer()?.nativeElement;
    if (!nav) return;
    const hasOverflow = nav.scrollWidth - nav.clientWidth > 4;
    const left = hasOverflow && nav.scrollLeft > 4;
    const right = hasOverflow && nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 4;
    if (left !== untracked(() => this.navCanScrollLeft()) || right !== untracked(() => this.navCanScrollRight())) {
      this.ngZone.run(() => {
        this.navCanScrollLeft.set(left);
        this.navCanScrollRight.set(right);
      });
    }
  }

  private scheduleIndicatorMeasure(): void {
    if (this.indicatorFrame !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.indicatorFrame = requestAnimationFrame(() => {
        this.indicatorFrame = null;
        this.measureIndicator();
        this.updateNavScrollButtons();
      });
    });
  }

  private measureIndicator(): void {
    const active = untracked(() => this.activeTab());
    const buttons = untracked(() => this.tabButtons());
    const idx = this.tabs.findIndex((t) => t.id === active);
    const btn = buttons[idx]?.nativeElement;
    if (!btn) return;

    const x = btn.offsetLeft;
    const y = btn.offsetTop;
    const width = btn.offsetWidth;
    const height = btn.offsetHeight;
    const prev = untracked(() => this.indicator());

    if (!prev.ready || prev.x !== x || prev.y !== y || prev.width !== width || prev.height !== height) {
      this.ngZone.run(() => {
        this.indicator.set({ x, y, width, height, ready: true });
      });
    }

    if (!this.hasPositionedIndicator) {
      this.hasPositionedIndicator = true;
      if (typeof requestAnimationFrame !== 'undefined') {
        this.ngZone.runOutsideAngular(() => {
          this.indicatorReadyFrame = requestAnimationFrame(() => {
            this.indicatorReadyFrame = null;
            this.ngZone.run(() => this.indicatorAnimated.set(true));
          });
        });
      } else {
        this.indicatorAnimated.set(true);
      }
    }
  }

  selectTab(tab: SettingsTabId): void {
    if (this.activeTab() === tab) return;
    rememberedSettingsTab = tab;
    this.activeTab.set(tab);
    if (tab === 'singers') {
      void this.partyRemote.refreshStatus();
    }
    const scroller = this.host.nativeElement.closest<HTMLElement>('.content');
    if (scroller && scroller.scrollTop > 0) {
      scroller.scrollTop = 0;
    }
    const nav = this.navContainer()?.nativeElement;
    if (nav && nav.scrollWidth > nav.clientWidth + 4) {
      const idx = this.tabs.findIndex((t) => t.id === tab);
      const btn = this.tabButtons()[idx]?.nativeElement;
      btn?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    }
    if (tab === 'singers') {
      this.microphoneDeviceId.set(this.readStoredMicId());
    }
  }

  setUiScale(event: Event): void {
    this.layout.setUiScale(Number((event.target as HTMLInputElement).value));
  }

  stepUiScale(delta: number): void {
    this.layout.setUiScale(this.layout.uiScale() + delta);
  }

  resetUiScale(): void {
    this.layout.resetUiScale();
  }

  clearSearchHistory(): void {
    this.searchHistory.clear();
    this.toast.show('Search ranking history cleared.', 'info', 4200, { category: 'error' });
  }

  setReplayGainEnabled(value: boolean): void {
    this.audioPlayer.setReplayGainEnabled(value);
  }

  setReplayGainMode(value: 'track' | 'album'): void {
    this.audioPlayer.setReplayGainMode(value);
  }

  setVolumeBoost(event: Event): void {
    this.audioPlayer.setVolumeBoostDb(Number((event.target as HTMLInputElement).value));
  }

  setVocalPocketDepth(event: Event): void {
    this.vocalPocket.setDepth(Number((event.target as HTMLInputElement).value));
  }

  setVocalFormant(event: Event): void {
    this.vocalTimbre.setCustomSemitones(Number((event.target as HTMLInputElement).value));
  }

  setMidiGainTrim(event: Event): void {
    this.midiPlayer.setGainTrimDb(Number((event.target as HTMLInputElement).value));
  }

  setMidiReverb(event: Event): void {
    this.midiPlayer.setReverbGain(Number((event.target as HTMLInputElement).value));
  }

  setMidiChorus(event: Event): void {
    this.midiPlayer.setChorusGain(Number((event.target as HTMLInputElement).value));
  }

  setMidiProgram(value: string): void {
    if (value === 'auto') {
      this.midiPlayer.setMelodyProgramOverride(null);
      return;
    }
    const parsed = Number.parseInt(value, 10);
    this.midiPlayer.setMelodyProgramOverride(Number.isFinite(parsed) ? parsed : null);
  }

  resetMidiTuning(): void {
    this.midiPlayer.setGainTrimDb(0);
    this.midiPlayer.setReverbGain(1);
    this.midiPlayer.setChorusGain(1);
    this.midiPlayer.setMelodyProgramOverride(null);
  }

  setIntroThreshold(event: Event): void {
    this.playbackSettings.setAnnouncementIntroThresholdSec(
      Number((event.target as HTMLInputElement).value),
    );
  }

  setAlbumColorStrategy(value: string): void {
    if (value === 'prominent' || value === 'focal' || value === 'vibrant') {
      this.lyricsColors.setStrategy(value as AlbumColorStrategy);
    }
  }

  saveGoogleTranslateKey(): void {
    const key = this.googleTranslateKeyDraft().trim();
    if (!key || this.savingTranslateKey()) return;
    this.savingTranslateKey.set(true);
    this.settingsService
      .updateGoogleTranslateApiKey(key)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ api_key_configured }) => {
          this.googleTranslateConfigured.set(api_key_configured);
          this.googleTranslateKeyDraft.set('');
          this.googleTranslateKeyVisible.set(false);
          this.savingTranslateKey.set(false);
          this.toast.success('Google Translate key saved.', undefined, { category: 'error' });
        },
        error: () => {
          this.savingTranslateKey.set(false);
          this.toast.error('Could not save API key.');
        },
      });
  }

  clearGoogleTranslateKey(): void {
    if (this.savingTranslateKey()) return;
    this.savingTranslateKey.set(true);
    this.settingsService
      .updateGoogleTranslateApiKey(null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ api_key_configured }) => {
          this.googleTranslateConfigured.set(api_key_configured);
          this.googleTranslateKeyDraft.set('');
          this.savingTranslateKey.set(false);
          this.toast.show('Google Translate key removed.', 'info', 4200, { category: 'error' });
        },
        error: () => {
          this.savingTranslateKey.set(false);
          this.toast.error('Could not remove API key.');
        },
      });
  }

  setOutputDirs(dirs: string[]): void {
    this.outputDirs.set(dirs);
    this.facetsInvalidated = true;
    this.changed();
  }

  setDefaultOutputDir(path: string): void {
    this.defaultOutputDir.set(path);
    this.changed();
  }

  setNewOutputDir(path: string): void {
    this.newOutputDir.set(path);
  }

  setMidiLibraryDir(path: string): void {
    this.midiLibraryDir.set(path);
    this.facetsInvalidated = true;
    this.changed();
  }

  resetMidiLibraryDir(): void {
    const fallback = this.defaultMidiLibraryDir();
    if (!fallback) return;
    this.midiLibraryDir.set(fallback);
    this.facetsInvalidated = true;
    this.changed();
  }

  promoteStandaloneMidi(): void {
    if (this.promotingMidi()) return;
    this.promotingMidi.set(true);
    this.songsService
      .promoteStandaloneMidi(false)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.promotingMidi.set(false);
          if (res.promoted > 0) {
            this.toast.success(
              `Promoted ${res.promoted} MIDI ${res.promoted === 1 ? 'song' : 'songs'} into studio folders.`,
              undefined,
              { category: 'queue' },
            );
            void this.libraryService.load(true);
            this.libraryTools.refreshStats();
          } else {
            this.toast.show('No matching standalone MIDI songs found to promote.', 'info', 4200, {
              category: 'queue',
            });
          }
        },
        error: () => {
          this.promotingMidi.set(false);
          this.toast.error('Could not promote standalone MIDI songs.');
        },
      });
  }

  setModelDir(path: string): void {
    this.modelDir.set(path);
    this.changed();
  }

  setOutputMode(value: string): void {
    this.outputMode.set(value as OutputMode);
    this.changed();
  }

  setSeparationQuality(value: string): void {
    const quality = value as SeparationQuality;
    this.separationQuality.set(quality);
    this.refreshVocalModels(this.inferenceDevice(), quality);
    this.changed();
  }

  setAnalysisKaraokeSplit(value: boolean): void {
    this.analysisKaraokeSplit.set(value);
    this.changed();
  }

  setOutputQuality(value: string): void {
    this.outputQuality.set(value as OutputQuality);
    this.changed();
  }

  setVocalModel(value: string): void {
    this.vocalModel.set(value);
    this.changed();
  }

  setInferenceDevice(value: string): void {
    const dev = value as DeviceId;
    this.inferenceDevice.set(dev);
    this.settingsService
      .getSeparationQualities(dev)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (qualities) => {
          if (this.inferenceDevice() === dev) this.separationQualities.set(qualities);
        },
        error: () => undefined,
      });
    this.refreshVocalModels(dev, this.separationQuality());
    this.changed();
  }

  refreshVocalModels(
    dev: DeviceId = this.inferenceDevice(),
    quality: SeparationQuality = this.separationQuality(),
  ): void {
    this.settingsService
      .getVocalModels(dev, quality)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (models) => {
          if (this.inferenceDevice() === dev && this.separationQuality() === quality) {
            this.vocalModels.set(models);
          }
        },
        error: () => undefined,
      });
  }

  setKeepOriginal(value: boolean): void {
    this.keepOriginal.set(value);
    this.changed();
  }

  setArtistDelimiters(values: string[]): void {
    this.artistDelimiters.set(values);
    this.settingsService.artistDelimiters.set(values);
    this.facetsInvalidated = true;
    this.changed();
  }

  setGenreDelimiters(values: string[]): void {
    this.genreDelimiters.set(values);
    this.settingsService.genreDelimiters.set(values);
    this.facetsInvalidated = true;
    this.changed();
  }

  setProtectedNames(values: string[]): void {
    this.protectedNames.set(values);
    this.settingsService.setProtectedNamesLocal(values);
    this.facetsInvalidated = true;
    this.changed();
  }

  setDeveloperMode(value: boolean): void {
    this.developerMode.set(value);
    this.settingsService
      .patchSettings({ developer_mode: value })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () => {
          this.developerMode.set(!value);
          this.error.set('Could not save developer mode.');
        },
      });
  }

  addOutputFolder(path: string): void {
    if (!path || this.outputDirs().includes(path)) return;
    this.setOutputDirs([...this.outputDirs(), path]);
    if (!this.defaultOutputDir()) this.setDefaultOutputDir(path);
  }

  async openPicker(target: 'output' | 'model' | 'midi_archive' | 'midi_library'): Promise<void> {
    const start =
      target === 'model'
        ? this.modelDir()
        : target === 'midi_archive'
          ? this.libraryTools.midiArchivePath()
          : target === 'midi_library'
            ? this.midiLibraryDir()
            : this.newOutputDir();
    const title =
      target === 'model'
        ? 'Select models folder'
        : target === 'midi_archive'
          ? 'Select MIDI / KAR archive folder'
          : target === 'midi_library'
            ? 'Select standalone MIDI folder'
            : 'Select output folder';
    const picked = await this.settingsService.pickFolder(title, start);
    if (picked === null) return;
    if (picked) {
      if (target === 'model') this.setModelDir(picked);
      else if (target === 'midi_archive') this.libraryTools.midiArchivePath.set(picked);
      else if (target === 'midi_library') this.setMidiLibraryDir(picked);
      else this.addOutputFolder(picked);
      return;
    }
    this.pickerTarget.set(target);
    this.pickerStartPath.set(start);
  }

  async openArchiveFilePicker(): Promise<void> {
    const start = this.libraryTools.midiArchivePath();
    const picked = await this.settingsService.pickArchiveFile(
      'Select MIDI / KAR archive (.zip, .rar, .7z, .tar) or MIDI file',
      start,
    );
    if (picked === null) return;
    if (picked) {
      this.libraryTools.midiArchivePath.set(picked);
      return;
    }
    this.toast.show(
      'Archive file dialog is unavailable in browser mode. Paste the archive path or use Folder browse.',
      'info',
      4200,
      { category: 'error' },
    );
  }

  acceptFolder(path: string): void {
    const target = this.pickerTarget();
    if (target === 'model') this.setModelDir(path);
    else if (target === 'midi_archive') this.libraryTools.midiArchivePath.set(path);
    else if (target === 'midi_library') this.setMidiLibraryDir(path);
    else this.addOutputFolder(path);
    this.pickerTarget.set(null);
  }

  onBackupImported(result: BackupImportResult): void {
    this.hydrateSettings(result.settings);
    if (result.profiles) {
      this.partySession.replaceSavedProfilesFromBackend(result.profiles);
    }
    if (result.applied.playlists) {
      this.playlistsService.refresh();
    }
    if (result.applied.machine_paths || result.applied.processing_and_library) {
      void this.libraryService.load(true);
      this.libraryTools.refreshStats();
    }
  }

  onSettingsReset(settings: AppSettings): void {
    this.hydrateSettings(settings);
    this.partySession.hydrateProfilesFromBackend();
    void this.libraryService.load(true);
    this.libraryTools.refreshStats();
  }

  private hydrateSettings(settings: AppSettings): void {
    this.suggestedOutputDir.set(settings.suggested_output_dir || 'Path to a folder');
    const dirs = settings.output_dirs?.length
      ? settings.output_dirs
      : [settings.output_dir].filter(Boolean);
    this.outputDirs.set(dirs);
    this.defaultOutputDir.set(settings.default_output_dir || settings.output_dir || dirs[0] || '');
    this.midiLibraryDir.set(settings.midi_library_dir ?? '');
    this.defaultMidiLibraryDir.set(settings.default_midi_library_dir ?? '');
    this.midiLibraryAvailable.set(settings.midi_library_dir_available !== false);
    this.modelDir.set(settings.model_dir ?? '');
    this.outputMode.set(settings.output_mode || 'karaoke');
    this.outputQuality.set(settings.output_quality || 'opus_high');
    this.separationQuality.set(settings.separation_quality || 'balanced');
    if (settings.separation_qualities) {
      this.separationQualities.set(settings.separation_qualities);
    }
    this.analysisKaraokeSplit.set(settings.analysis_karaoke_split !== false);
    this.vocalModel.set(settings.vocal_model || 'auto');
    if (settings.vocal_models) this.vocalModels.set(settings.vocal_models);
    this.inferenceDevice.set(settings.inference_device || 'cpu');
    if (settings.device_capabilities && !this.devices().length) {
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
      const isMac = /Macintosh|Mac OS X/i.test(ua);
      const isWin = /Windows/i.test(ua);
      const order: DeviceId[] = [
        'cuda',
        'vulkan',
        ...(isMac ? (['mps'] as DeviceId[]) : []),
        ...(isWin ? (['directml'] as DeviceId[]) : []),
        'cpu',
      ];
      const caps = settings.device_capabilities;
      const hydrated = order
        .map((id) => caps[id])
        .filter((item): item is InferenceDevice => Boolean(item));
      if (hydrated.length) this.devices.set(hydrated);
    }
    this.keepOriginal.set(settings.keep_original === true);
    const artistDelims = settings.artist_delimiters ?? [...DEFAULT_ARTIST_DELIMITER_LIST];
    const genreDelims = settings.genre_delimiters ?? [...DEFAULT_GENRE_DELIMITER_LIST];
    const protectedList = settings.protected_names ?? [];
    this.artistDelimiters.set(artistDelims);
    this.genreDelimiters.set(genreDelims);
    this.protectedNames.set(protectedList);
    this.settingsService.setProtectedNamesLocal(protectedList);
    this.developerMode.set(settings.developer_mode === true);
    this.googleTranslateConfigured.set(settings.google_translate_configured === true);
    this.outputDirsStatus.set(settings.output_dirs_status ?? []);

    const ui = settings.ui ?? settings.ui_defaults;
    this.layout.hydrateUiScaleFromBackend(ui);
    this.shortcuts.hydrateFromBackend(ui);
    this.playbackSettings.hydrateFromBackend(ui);
    this.partySession.hydrateUiFromBackend(ui);
    this.lyricsColors.hydrateFromBackend(ui);
    this.lyricsDisplay.hydrateFromBackend(ui);
    this.audioPlayer.hydrateFromBackend(ui);
  }

  private changed(): void {
    if (!this.loaded()) return;
    this.dirty = true;
    this.saving.set(true);
    this.saved.set(false);
    this.error.set('');
    this.saveRequests.next();
  }

  private settingsPayload() {
    return {
      output_dirs: this.outputDirs(),
      default_output_dir: this.defaultOutputDir(),
      midi_library_dir: this.midiLibraryDir(),
      model_dir: this.modelDir(),
      output_mode: this.outputMode(),
      output_quality: this.outputQuality(),
      separation_quality: this.separationQuality(),
      analysis_karaoke_split: this.analysisKaraokeSplit(),
      vocal_model: this.vocalModel(),
      inference_device: this.inferenceDevice(),
      keep_original: this.keepOriginal(),
      artist_delimiters: this.artistDelimiters(),
      genre_delimiters: this.genreDelimiters(),
      protected_names: this.protectedNames(),
    };
  }

  private readStoredMicId(): string {
    try {
      return (
        localStorage.getItem('kanta.mic.deviceId') ||
        localStorage.getItem('kanta.microphoneDeviceId') ||
        ''
      );
    } catch {
      return '';
    }
  }
}