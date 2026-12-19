import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  Injector,
  NgZone,
  OnDestroy,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideCircleAlert,
  LucideMic,
  LucideMinus,
  LucideMusic,
  LucidePlay,
  LucidePlus,
  LucideRotateCcw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideVolume2,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { Dropdown, DropdownOption } from '../../ui/dropdown/dropdown';
import { NoteSelector } from '../../ui/note-selector/note-selector';
import { Tooltip } from '../../directives/tooltip.directive';
import { trapTabFocus } from '../../util/focus-trap';
import { AudioPlayerService } from '../../../core/audio/audio-player.service';
import {
  MicPitchService,
  VocalRegisterEstimate,
} from '../../../core/audio/mic-pitch.service';
import {
  PartySessionService,
  ProfileVoiceType,
  UserProfile,
  VOCAL_PROFILE_PRESETS,
  VOICE_REFERENCE,
  VocalProfileAnalysis,
  classifyVocalRange,
  deriveComfortBounds,
  describeVocalProfile,
  hzToMidi,
  midiToHz,
  midiToNote,
} from '../../../core/party/party-session.service';
import { VocalRangeAudioCue } from './vocal-range-audio';

export type VocalRangeStep = 'comfort' | 'lowest' | 'highest';
export type VocalRangeMode = 'mic' | 'manual' | 'presets';
type LiveCoachHintKind = 'idle' | 'quiet' | 'vowel' | 'steady' | 'holding' | 'guard';

interface PianoKey {
  midi: number;
  note: string;
  isBlack: boolean;
  label: string | null;
  leftPct: number;
  widthPct: number;
}

interface TrailPoint {
  midi: number;
  perfMs: number;
  register: VocalRegisterEstimate;
}

interface CelebrationParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  radius: number;
  color: string;
}

const RAIL_MIN_MIDI = 36; // C2
const RAIL_MAX_MIDI = 84; // C6
const RAIL_SPAN = RAIL_MAX_MIDI - RAIL_MIN_MIDI;
const HOLD_CONFIRM_MS = 650;
const COMFORT_TARGET_MS = 1800;
const TRAIL_MAX_AGE_MS = 1200;
const BLACK_PITCH_CLASSES = new Set([1, 3, 6, 8, 10]);

/** Tilt-normalized F1-F3 vocal-tract scale aligned with backend `vocal_pitch.py`. */
const FORMANT_WARM_CEILING_HZ = 1480;
const FORMANT_BRIGHT_FLOOR_HZ = 1660;
const FORMANT_METER_MIN_HZ = 1240;
const FORMANT_METER_MAX_HZ = 1920;

const REGISTER_COLORS: Record<VocalRegisterEstimate, string> = {
  chest: '#f0b26a',
  mixed: '#7be3d0',
  head: '#bba3ff',
};

const MODE_TABS: readonly { id: VocalRangeMode; label: string }[] = [
  { id: 'mic', label: 'Live Mic' },
  { id: 'manual', label: 'Manual' },
  { id: 'presets', label: 'Presets' },
];

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function midiToRailPct(midi: number): number {
  return clamp(((midi - RAIL_MIN_MIDI) / RAIL_SPAN) * 100, 0, 100);
}

function percentile(values: number[], q: number): number {
  if (!values.length) return 60;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = clamp(Math.floor(q * (sorted.length - 1)), 0, sorted.length - 1);
  return sorted[idx];
}

function buildPianoKeys(): PianoKey[] {
  const whiteMidis: number[] = [];
  for (let m = RAIL_MIN_MIDI; m <= RAIL_MAX_MIDI; m++) {
    if (!BLACK_PITCH_CLASSES.has(m % 12)) {
      whiteMidis.push(m);
    }
  }
  const whiteCount = whiteMidis.length;
  const whiteW = 100 / whiteCount;
  const blackW = whiteW * 0.64;

  const keys: PianoKey[] = [];
  let whiteIdx = 0;

  for (let m = RAIL_MIN_MIDI; m <= RAIL_MAX_MIDI; m++) {
    const pc = m % 12;
    const isBlack = BLACK_PITCH_CLASSES.has(pc);
    const note = midiToNote(m);
    if (!isBlack) {
      keys.push({
        midi: m,
        note,
        isBlack: false,
        label: pc === 0 ? note : null,
        leftPct: whiteIdx * whiteW,
        widthPct: whiteW,
      });
      whiteIdx++;
    } else {
      keys.push({
        midi: m,
        note,
        isBlack: true,
        label: null,
        leftPct: whiteIdx * whiteW - blackW / 2,
        widthPct: blackW,
      });
    }
  }
  return keys;
}

const PIANO_KEYS = buildPianoKeys();

@Component({
  selector: 'app-vocal-range-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    Dropdown,
    NoteSelector,
    Tooltip,
    LucideCheck,
    LucideCircleAlert,
    LucideMic,
    LucideMinus,
    LucideMusic,
    LucidePlay,
    LucidePlus,
    LucideRotateCcw,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideVolume2,
    LucideVolumeX,
    LucideX,
  ],
  templateUrl: './vocal-range-modal.html',
  styleUrl: './vocal-range-modal.scss',
})
export class VocalRangeModal implements OnInit, AfterViewInit, OnDestroy {
  readonly microphoneDeviceId = input('');
  readonly existingProfile = input<UserProfile | null>(null);

  readonly saved = output<UserProfile>();
  readonly closed = output<void>();

  readonly micPitch = inject(MicPitchService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly partySession = inject(PartySessionService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly dialogShell = viewChild<ElementRef<HTMLElement>>('dialogShell');
  private readonly canvasRef = viewChild<ElementRef<HTMLCanvasElement>>('stageCanvas');
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');
  private readonly tabsEl = viewChild<ElementRef<HTMLElement>>('tabsEl');
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');

  private readonly previousFocus =
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  readonly modeTabs = MODE_TABS;
  readonly whitePianoKeys = PIANO_KEYS.filter((k) => !k.isBlack);
  readonly blackPianoKeys = PIANO_KEYS.filter((k) => k.isBlack);

  readonly mode = signal<VocalRangeMode>('mic');
  readonly step = signal<VocalRangeStep>('comfort');
  readonly retryingStep = signal<VocalRangeStep | null>(null);
  readonly profileName = signal('');
  readonly soundEnabled = signal(true);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);
  readonly error = signal('');
  readonly guideMutedBanner = signal(false);
  readonly rovingPianoMidi = signal(60);

  // Sliding Catalog-style tab indicator
  readonly indicatorLeft = signal(0);
  readonly indicatorWidth = signal(0);
  readonly indicatorReady = signal(false);

  // Recorded vocal bounds (MIDI) & measured tilt-normalized F1-F3 vocal-tract formant equivalent
  readonly lowMidi = signal<number | null>(null);
  readonly highMidi = signal<number | null>(null);
  readonly comfortLowMidi = signal<number | null>(null);
  readonly comfortHighMidi = signal<number | null>(null);
  readonly comfortMeasured = signal(false);
  readonly measuredFormantHz = signal<number | null>(null);
  readonly highPeakRegister = signal<VocalRegisterEstimate | null>(null);
  readonly activeGuideMidi = signal<number | null>(null);
  readonly customGuideMidi = signal<number | null>(null);

  // Live microphone telemetry
  readonly liveMidi = signal<number | null>(null);
  readonly liveHz = signal<number | null>(null);
  readonly liveNote = signal<string | null>(null);
  readonly liveCents = signal(0);
  readonly liveRegister = signal<VocalRegisterEstimate>('mixed');
  readonly liveCoachHint = signal<LiveCoachHintKind>('idle');
  readonly stepProgress = signal(0);
  readonly justLockedStep = signal<VocalRangeStep | null>(null);

  readonly vocalToneLabel = computed(() => {
    const hz = this.measuredFormantHz();
    if (hz === null) return null;
    if (hz < FORMANT_WARM_CEILING_HZ) return 'Warm';
    if (hz > FORMANT_BRIGHT_FLOOR_HZ) return 'Bright';
    return 'Balanced';
  });

  readonly vocalToneSummary = computed(() => {
    const hz = this.measuredFormantHz();
    const label = this.vocalToneLabel();
    return hz !== null && label ? `${label} tone · ${Math.round(hz)} Hz` : null;
  });

  readonly vocalTonePercent = computed(() => {
    const hz = this.measuredFormantHz();
    if (hz === null) return 50;
    return Math.round(
      clamp(((hz - FORMANT_METER_MIN_HZ) / (FORMANT_METER_MAX_HZ - FORMANT_METER_MIN_HZ)) * 100, 4, 96),
    );
  });

  readonly micInputLevelScale = computed(() => {
    if (!this.micPitch.active() || this.micPitch.muted()) return 'scaleX(0)';
    return `scaleX(${clamp(this.micPitch.inputLevel(), 0, 1).toFixed(3)})`;
  });

  readonly micDeviceOptions = computed<readonly DropdownOption<string>[]>(() => [
    { value: '', label: 'System default' },
    ...this.micPitch.devices().map((dev) => ({
      value: dev.deviceId,
      label: dev.label,
    })),
  ]);

  readonly micNeedsCalibration = computed(
    () => this.mode() === 'mic' && this.micPitch.supported() && !this.micPitch.lastCalibration(),
  );

  readonly micCalibrationPercent = computed(() =>
    Math.round(this.micPitch.calibrationProgress() * 100),
  );

  readonly micCalibrationButtonLabel = computed(() => {
    const stage = this.micPitch.calibrationStage();
    if (stage === 'room') return 'Cancel · Room';
    if (stage === 'waiting-voice') return 'Cancel · Speak';
    if (stage === 'voice') return `Cancel · ${this.micCalibrationPercent()}%`;
    return this.micPitch.lastCalibration() ? 'Recalibrate' : 'Calibrate mic';
  });

  readonly presets = VOCAL_PROFILE_PRESETS.map((preset) => {
    const lowM = preset.minHz ? Math.round(hzToMidi(preset.minHz)) : 48;
    const highM = preset.maxHz ? Math.round(hzToMidi(preset.maxHz)) : 72;
    const cLowM = preset.tessituraMinHz ? Math.round(hzToMidi(preset.tessituraMinHz)) : lowM + 4;
    const cHighM = preset.tessituraMaxHz ? Math.round(hzToMidi(preset.tessituraMaxHz)) : highM - 4;
    return {
      voiceType: preset.voiceType,
      label: preset.voiceType,
      rangeText: `${preset.minNote}–${preset.maxNote}`,
      comfortText: `${preset.tessituraMinNote}–${preset.tessituraMaxNote}`,
      lowMidi: lowM,
      highMidi: highM,
      comfortLowMidi: cLowM,
      comfortHighMidi: cHighM,
      leftPct: midiToRailPct(lowM),
      widthPct: Math.max(4, midiToRailPct(highM) - midiToRailPct(lowM)),
      comfortLeftPct: midiToRailPct(cLowM),
      comfortWidthPct: Math.max(3, midiToRailPct(cHighM) - midiToRailPct(cLowM)),
    };
  });

  readonly isCreatingNew = computed(() => this.existingProfile() === null);

  readonly modalTitle = computed(() => {
    const existing = this.existingProfile();
    if (existing && !existing.id.startsWith('draft-') && existing.name.trim()) {
      return `${existing.name.trim()}’s vocal range`;
    }
    return 'Test vocal range';
  });

  readonly comfortCenterMidi = computed<number | null>(() => {
    const cLow = this.comfortLowMidi();
    const cHigh = this.comfortHighMidi();
    if (cLow !== null && cHigh !== null) return (cLow + cHigh) / 2;
    const low = this.lowMidi();
    const high = this.highMidi();
    if (low !== null && high !== null) return (low + high) / 2;
    return null;
  });

  readonly stepCompletionCount = computed(() => {
    let count = 0;
    if (this.comfortMeasured()) count++;
    if (this.lowMidi() !== null) count++;
    if (this.highMidi() !== null) count++;
    return count;
  });

  readonly allStepsComplete = computed(
    () => this.stepCompletionCount() === 3 && this.retryingStep() === null,
  );

  readonly isCurrentStepLocked = computed(() => this.isStepLocked(this.step()));
  readonly isCapturingCurrentStep = computed(
    () =>
      this.mode() === 'mic' &&
      !this.micPitch.calibrating() &&
      (!this.isCurrentStepLocked() || this.retryingStep() === this.step()),
  );

  readonly currentStepLockedValue = computed(() => {
    const s = this.step();
    if (s === 'comfort') {
      const cLow = this.comfortLowMidi();
      const cHigh = this.comfortHighMidi();
      return cLow !== null && cHigh !== null ? `${midiToNote(cLow)}–${midiToNote(cHigh)}` : null;
    }
    if (s === 'lowest') return this.lowMidi() !== null ? midiToNote(this.lowMidi()!) : null;
    return this.highMidi() !== null ? midiToNote(this.highMidi()!) : null;
  });

  readonly currentStepNumber = computed(() => {
    const s = this.step();
    return s === 'comfort' ? 1 : s === 'lowest' ? 2 : 3;
  });

  readonly canSave = computed(() => {
    const low = this.lowMidi();
    const high = this.highMidi();
    const hasName = !this.isCreatingNew() || this.profileName().trim().length > 0;
    return hasName && low !== null && high !== null && low < high;
  });

  readonly analysis = computed<VocalProfileAnalysis | null>(() => {
    const low = this.lowMidi();
    const high = this.highMidi();
    if (low === null || high === null || low >= high) return null;
    return describeVocalProfile(low, high, this.comfortLowMidi(), this.comfortHighMidi());
  });

  readonly detectedVoiceType = computed<ProfileVoiceType>(
    () => this.analysis()?.voiceType ?? 'Uncalibrated',
  );

  readonly liveRoundedMidi = computed(() => {
    const m = this.liveMidi();
    return m === null ? null : Math.round(m);
  });

  readonly liveCoachMessage = computed(() => {
    if (this.micPitch.calibrating()) return 'Paused during mic calibration';
    const hint = this.liveCoachHint();
    const pct = this.stepProgressPercent();
    if (hint === 'guard') return 'Listening resumes after tone…';
    if (hint === 'quiet') return 'Sing a little louder toward the mic';
    if (hint === 'vowel') {
      return pct > 0
        ? `Open to “ahh” for tone match · ${pct}%`
        : 'Sing an open “ahh” vowel to capture tone';
    }
    if (hint === 'steady') return 'Hold one steady note…';
    if (hint === 'holding') return `Locking note… ${pct}%`;
    return pct > 0 ? `Capturing sweet spot… ${pct}%` : 'Ready — sing whenever you like';
  });

  readonly suggestedGuideMidi = computed(() => {
    const override = this.customGuideMidi();
    if (override !== null) return override;
    const curStep = this.step();
    const center = this.comfortCenterMidi();
    if (curStep === 'comfort') {
      return center !== null ? Math.round(center) : 57; // A3
    }
    if (curStep === 'lowest') {
      const low = this.lowMidi();
      const cLow = this.comfortLowMidi();
      if (low !== null) return Math.max(RAIL_MIN_MIDI, low - 2);
      if (cLow !== null) return Math.max(RAIL_MIN_MIDI, cLow - 3);
      return 48; // C3
    }
    const high = this.highMidi();
    const cHigh = this.comfortHighMidi();
    if (high !== null) return Math.min(RAIL_MAX_MIDI, high + 2);
    if (cHigh !== null) return Math.min(RAIL_MAX_MIDI, cHigh + 3);
    return 67; // G4
  });

  readonly suggestedGuideLabel = computed(() => midiToNote(this.suggestedGuideMidi()));
  readonly stepProgressPercent = computed(() => Math.round(this.stepProgress() * 100));

  private readonly audioCue = new VocalRangeAudioCue();
  private startedMicHere = false;
  private pausedPlaybackHere = false;
  private restoredMonitorState = false;
  private rafId: number | null = null;
  private lastFrameMs = 0;

  private comfortSamples: number[] = [];
  private comfortFormantSamples: number[] = [];
  private comfortAccumMs = 0;
  private holdCandidateMidi: number | null = null;
  private holdStartedMs: number | null = null;
  private holdRegisterVotes: VocalRegisterEstimate[] = [];
  private smoothedChestWeight = 0.5;
  private displayOrbMidi: number | null = null;

  private trailPoints: TrailPoint[] = [];
  private particles: CelebrationParticle[] = [];
  private canvasCssWidth = 0;
  private canvasCssHeight = 0;
  private canvasObserver: ResizeObserver | null = null;
  private tabsObserver: ResizeObserver | null = null;
  private tabsMeasureFrame: number | null = null;
  private measureFrame: number | null = null;
  private lockFlashTimer: ReturnType<typeof setTimeout> | null = null;
  private guideKeyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      const sinkId = this.audioPlayer.outputDeviceId();
      untracked(() => this.audioCue.setOutputDevice(sinkId));
    });

    effect(() => {
      this.mode();
      this.scheduleIndicatorMeasure();
    });

    effect((onCleanup) => {
      this.mode();
      this.step();
      this.analysis();
      this.error();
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

    effect((onCleanup) => {
      const canvas = this.canvasRef()?.nativeElement;
      if (!canvas) return;
      const syncSize = (): void => {
        if (canvas.isConnected) this.syncCanvasSize(canvas);
      };
      syncSize();
      let canvasFrame: number | null = null;
      const scheduleCanvasSync = (): void => {
        if (canvasFrame !== null) return;
        canvasFrame = requestAnimationFrame(() => {
          canvasFrame = null;
          syncSize();
        });
      };
      const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleCanvasSync) : null;
      this.ngZone.runOutsideAngular(() => ro?.observe(canvas));
      this.canvasObserver = ro;
      onCleanup(() => {
        if (canvasFrame !== null) cancelAnimationFrame(canvasFrame);
        ro?.disconnect();
        if (this.canvasObserver === ro) this.canvasObserver = null;
      });
    });

    afterNextRender(
      () => {
        this.dialogShell()?.nativeElement.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );

    this.destroyRef.onDestroy(() => {
      this.tabsObserver?.disconnect();
      if (this.measureFrame !== null) cancelAnimationFrame(this.measureFrame);
      const prev = this.previousFocus;
      if (
        prev?.isConnected &&
        (document.activeElement === document.body ||
          this.host.nativeElement.contains(document.activeElement))
      ) {
        prev.focus({ preventScroll: true });
      }
    });
  }

  ngOnInit(): void {
    const existing = this.existingProfile();
    if (existing) {
      this.profileName.set(existing.name || 'Singer');
      if (
        typeof existing.vocalFormantHz === 'number' &&
        existing.vocalFormantHz >= 900 &&
        existing.vocalFormantHz <= 2400
      ) {
        this.measuredFormantHz.set(Math.round(existing.vocalFormantHz * 10) / 10);
      }
      if (existing.minHz && existing.maxHz) {
        const low = Math.round(hzToMidi(existing.minHz));
        const high = Math.round(hzToMidi(existing.maxHz));
        this.lowMidi.set(low);
        this.highMidi.set(high);
        if (existing.tessituraMinHz && existing.tessituraMaxHz) {
          this.comfortLowMidi.set(Math.round(hzToMidi(existing.tessituraMinHz)));
          this.comfortHighMidi.set(Math.round(hzToMidi(existing.tessituraMaxHz)));
          this.comfortMeasured.set(true);
        } else {
          const derived = deriveComfortBounds(low, high);
          this.comfortLowMidi.set(derived.comfortLow);
          this.comfortHighMidi.set(derived.comfortHigh);
          this.comfortMeasured.set(true);
        }
      }
    }

    if (this.audioPlayer.isPlaying()) {
      this.pausedPlaybackHere = true;
      this.audioPlayer.pause();
    }

    if (this.micPitch.monitorEnabled()) {
      this.restoredMonitorState = true;
      void this.micPitch.setMonitorEnabled(false);
    }

    this.syncWebAudioHold(this.mode() === 'mic');
    void this.micPitch.refreshDevices();
    void this.ensureMicRunning();
    this.startAnimationLoop();
  }

  ngAfterViewInit(): void {
    const container = this.tabsEl()?.nativeElement;
    if (container && typeof ResizeObserver !== 'undefined') {
      this.tabsObserver = new ResizeObserver(() => {
        if (this.tabsMeasureFrame !== null) return;
        this.tabsMeasureFrame = requestAnimationFrame(() => {
          this.tabsMeasureFrame = null;
          this.measureIndicator(false);
        });
      });
      this.tabsObserver.observe(container);
    }
    this.measureIndicator(true);
  }

  ngOnDestroy(): void {
    this.stopAnimationLoop();
    if (this.tabsMeasureFrame !== null) {
      cancelAnimationFrame(this.tabsMeasureFrame);
      this.tabsMeasureFrame = null;
    }
    this.canvasObserver?.disconnect();
    this.canvasObserver = null;
    if (this.lockFlashTimer) clearTimeout(this.lockFlashTimer);
    if (this.guideKeyTimer) clearTimeout(this.guideKeyTimer);
    this.audioCue.dispose();

    this.releaseWebAudioHold();
    if (this.micPitch.calibrating()) {
      this.micPitch.cancelCalibration();
    }
    if (this.restoredMonitorState) {
      this.restoredMonitorState = false;
      void this.micPitch.setMonitorEnabled(true);
    }
    if (this.startedMicHere && !this.micPitch.monitorEnabled()) {
      this.micPitch.stop();
    }
    if (this.pausedPlaybackHere && this.audioPlayer.hasMedia && !this.audioPlayer.isPlaying()) {
      this.pausedPlaybackHere = false;
      void this.audioPlayer.play().catch(() => undefined);
    }
  }

  isStepLocked(which: VocalRangeStep): boolean {
    if (which === 'comfort') return this.comfortMeasured();
    if (which === 'lowest') return this.lowMidi() !== null;
    return this.highMidi() !== null;
  }

  onScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  midiLabel(midi: number | null): string {
    return midi === null ? '—' : midiToNote(midi);
  }

  toggleSound(): void {
    const next = !this.soundEnabled();
    this.soundEnabled.set(next);
    this.audioCue.setMuted(!next);
    if (!next) {
      this.activeGuideMidi.set(null);
    }
  }

  onMicDeviceChange(id: string): void {
    this.error.set('');
    this.resetStepAccumulators();
    void this.micPitch.setDevice(id);
  }

  toggleMicCalibration(): void {
    this.error.set('');
    this.audioCue.stopAll();
    this.activeGuideMidi.set(null);
    this.resetStepAccumulators();
    void this.micPitch.startCalibration();
  }

  setMode(next: VocalRangeMode): void {
    this.mode.set(next);
    this.retryingStep.set(null);
    this.customGuideMidi.set(null);
    this.error.set('');
    this.resetStepAccumulators();
    this.syncWebAudioHold(next === 'mic');
    if (next === 'mic') {
      void this.micPitch.refreshDevices();
      void this.ensureMicRunning();
    }
  }

  private releaseWebAudioHoldFn: (() => void) | null = null;

  private syncWebAudioHold(active: boolean): void {
    if (active) {
      if (!this.releaseWebAudioHoldFn) {
        this.releaseWebAudioHoldFn = this.micPitch.acquireWebAudioAnalysis?.() ?? null;
      }
    } else {
      this.releaseWebAudioHold();
    }
  }

  private releaseWebAudioHold(): void {
    this.releaseWebAudioHoldFn?.();
    this.releaseWebAudioHoldFn = null;
  }

  selectStep(next: VocalRangeStep): void {
    this.step.set(next);
    this.retryingStep.set(null);
    this.customGuideMidi.set(null);
    this.error.set('');
    this.resetStepAccumulators();
  }

  retryCurrentStep(): void {
    this.error.set('');
    this.resetStepAccumulators();
    this.retryingStep.set(this.step());
    void this.ensureMicRunning();
  }

  cancelRetry(): void {
    this.retryingStep.set(null);
    this.resetStepAccumulators();
  }

  resetAllMeasurements(): void {
    this.audioCue.stopAll();
    this.activeGuideMidi.set(null);
    this.lowMidi.set(null);
    this.highMidi.set(null);
    this.comfortLowMidi.set(null);
    this.comfortHighMidi.set(null);
    this.comfortMeasured.set(false);
    this.measuredFormantHz.set(null);
    this.highPeakRegister.set(null);
    this.retryingStep.set(null);
    this.customGuideMidi.set(null);
    this.step.set('comfort');
    this.error.set('');
    this.resetStepAccumulators();
  }

  nudgeGuideNote(delta: -1 | 1): void {
    const next = clamp(this.suggestedGuideMidi() + delta, RAIL_MIN_MIDI, RAIL_MAX_MIDI);
    this.customGuideMidi.set(next);
    this.playPianoKey(next);
  }

  playPianoKey(midi: number): void {
    this.rovingPianoMidi.set(midi);
    this.activeGuideMidi.set(midi);
    this.audioCue.playGuideNote(midi, 0.88);
    if (this.guideKeyTimer) clearTimeout(this.guideKeyTimer);
    this.guideKeyTimer = setTimeout(() => {
      this.activeGuideMidi.set(null);
      this.guideKeyTimer = null;
    }, 520);
  }

  onPianoKeydown(midi: number, event: KeyboardEvent): void {
    let nextMidi: number | null = null;
    if (event.key === 'ArrowRight') nextMidi = Math.min(RAIL_MAX_MIDI, midi + 1);
    else if (event.key === 'ArrowLeft') nextMidi = Math.max(RAIL_MIN_MIDI, midi - 1);
    else if (event.key === 'Home') nextMidi = RAIL_MIN_MIDI;
    else if (event.key === 'End') nextMidi = RAIL_MAX_MIDI;
    if (nextMidi === null) return;

    event.preventDefault();
    event.stopPropagation();
    this.rovingPianoMidi.set(nextMidi);
    requestAnimationFrame(() => {
      const btn = this.host.nativeElement.querySelector<HTMLButtonElement>(
        `.piano-key[data-midi="${nextMidi}"]`,
      );
      btn?.focus({ preventScroll: true });
    });
  }

  playSuggestedGuide(): void {
    this.playPianoKey(this.suggestedGuideMidi());
  }

  playRangePreview(): void {
    const a = this.analysis();
    if (!a) return;
    if (this.guideKeyTimer) {
      clearTimeout(this.guideKeyTimer);
      this.guideKeyTimer = null;
    }
    const mid = Math.round((a.comfortLowMidi + a.comfortHighMidi) / 2);
    this.audioCue.playRangePreview(a.lowMidi, mid, a.highMidi, (stepMidi) => {
      this.activeGuideMidi.set(stepMidi);
    });
  }

  choosePreset(voiceType: ProfileVoiceType): void {
    const preset = VOCAL_PROFILE_PRESETS.find((p) => p.voiceType === voiceType);
    if (!preset || preset.minHz == null || preset.maxHz == null) return;
    const low = Math.round(hzToMidi(preset.minHz));
    const high = Math.round(hzToMidi(preset.maxHz));
    const cLow = preset.tessituraMinHz ? Math.round(hzToMidi(preset.tessituraMinHz)) : low + 4;
    const cHigh = preset.tessituraMaxHz ? Math.round(hzToMidi(preset.tessituraMaxHz)) : high - 4;

    this.lowMidi.set(low);
    this.highMidi.set(high);
    this.comfortLowMidi.set(cLow);
    this.comfortHighMidi.set(cHigh);
    this.comfortMeasured.set(true);
    this.measuredFormantHz.set(null);
    this.retryingStep.set(null);
    this.error.set('');
    if (this.guideKeyTimer) {
      clearTimeout(this.guideKeyTimer);
      this.guideKeyTimer = null;
    }
    this.audioCue.playRangePreview(low, Math.round((cLow + cHigh) / 2), high, (stepMidi) => {
      this.activeGuideMidi.set(stepMidi);
    });
    this.spawnCanvasBurst(midiToRailPct((cLow + cHigh) / 2), REGISTER_COLORS.mixed, 16);
  }

  setManualNote(which: 'low' | 'high' | 'comfortLow' | 'comfortHigh', midi: number): void {
    this.error.set('');
    if (which === 'low') {
      const high = this.highMidi();
      if (high !== null && midi >= high) {
        this.error.set('Lowest note must stay below your highest note.');
        this.audioCue.playSoftErrorCue();
        return;
      }
      this.lowMidi.set(midi);
      const cLow = this.comfortLowMidi();
      if (cLow !== null && cLow < midi) this.comfortLowMidi.set(midi);
    } else if (which === 'high') {
      const low = this.lowMidi();
      if (low !== null && midi <= low) {
        this.error.set('Highest note must stay above your lowest note.');
        this.audioCue.playSoftErrorCue();
        return;
      }
      this.highMidi.set(midi);
      const cHigh = this.comfortHighMidi();
      if (cHigh !== null && cHigh > midi) this.comfortHighMidi.set(midi);
    } else if (which === 'comfortLow') {
      const low = this.lowMidi();
      const cHigh = this.comfortHighMidi();
      const clamped = low !== null ? Math.max(low, midi) : midi;
      if (cHigh !== null && clamped >= cHigh) {
        this.error.set('Sweet spot low must be below sweet spot high.');
        this.audioCue.playSoftErrorCue();
        return;
      }
      this.comfortLowMidi.set(clamped);
      this.comfortMeasured.set(true);
    } else {
      const high = this.highMidi();
      const cLow = this.comfortLowMidi();
      const clamped = high !== null ? Math.min(high, midi) : midi;
      if (cLow !== null && clamped <= cLow) {
        this.error.set('Sweet spot high must be above sweet spot low.');
        this.audioCue.playSoftErrorCue();
        return;
      }
      this.comfortHighMidi.set(clamped);
      this.comfortMeasured.set(true);
    }
    this.playPianoKey(midi);
  }

  isKeyInFullRange(midi: number): boolean {
    const low = this.lowMidi();
    const high = this.highMidi();
    return low !== null && high !== null && midi >= low && midi <= high;
  }

  isKeyInComfortZone(midi: number): boolean {
    const a = this.analysis();
    if (a) return midi >= a.comfortLowMidi && midi <= a.comfortHighMidi;
    const cLow = this.comfortLowMidi();
    const cHigh = this.comfortHighMidi();
    return cLow !== null && cHigh !== null && midi >= cLow && midi <= cHigh;
  }

  applyAndSave(): void {
    const a = this.analysis();
    if (!a) {
      this.error.set('Record or choose both a lowest and highest note first.');
      this.audioCue.playSoftErrorCue();
      return;
    }

    const existing = this.existingProfile();
    const rawName = (existing?.name || this.profileName()).trim() || 'Singer';
    const initials =
      rawName
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0].toUpperCase())
        .join('') || '?';

    const voiceType = classifyVocalRange(
      a.lowMidi,
      a.highMidi,
      a.comfortLowMidi,
      a.comfortHighMidi,
    );
    const defaultAccent =
      voiceType !== 'Uncalibrated' ? VOICE_REFERENCE[voiceType].accentColor : '#4a8f8c';

    const updated: UserProfile = {
      id: existing?.id ?? `profile-${Date.now().toString(36)}`,
      name: rawName,
      initials,
      avatar: existing?.avatar ?? null,
      accentColor: existing?.accentColor ?? defaultAccent,
      voiceType,
      voiceCharacter: existing?.voiceCharacter ?? 'auto',
      vocalFormantHz: this.measuredFormantHz(),
      minHz: midiToHz(a.lowMidi),
      maxHz: midiToHz(a.highMidi),
      minNote: midiToNote(a.lowMidi),
      maxNote: midiToNote(a.highMidi),
      tessituraMinHz: midiToHz(a.comfortLowMidi),
      tessituraMaxHz: midiToHz(a.comfortHighMidi),
      isGuest: existing?.isGuest ?? false,
    };

    if (existing && !existing.id.startsWith('draft-')) {
      if (existing.isGuest) this.partySession.updateGuestProfile(updated);
      else this.partySession.saveProfile(updated);
    }

    this.saved.emit(updated);
    this.closed.emit();
  }

  skip(): void {
    this.closed.emit();
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (document.querySelector('.kanta-dropdown-overlay')) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.skip();
      return;
    }

    if (event.key === 'Tab') {
      trapTabFocus(event, this.dialogShell()?.nativeElement, { scrollIntoView: true });
    }
  }

  private scheduleIndicatorMeasure(): void {
    if (this.measureFrame !== null) cancelAnimationFrame(this.measureFrame);
    this.measureFrame = requestAnimationFrame(() => {
      this.measureFrame = null;
      this.measureIndicator(false);
    });
  }

  private measureIndicator(initial: boolean): void {
    const buttons = this.tabButtons();
    const activeIndex = this.modeTabs.findIndex((item) => item.id === this.mode());
    const activeEl = activeIndex >= 0 ? buttons[activeIndex]?.nativeElement : null;
    if (!activeEl) return;

    this.indicatorLeft.set(activeEl.offsetLeft);
    this.indicatorWidth.set(activeEl.offsetWidth);

    if (initial && !this.indicatorReady()) {
      requestAnimationFrame(() => this.indicatorReady.set(true));
    }
  }

  private async ensureMicRunning(): Promise<void> {
    if (!this.micPitch.supported()) {
      this.error.set('Microphone input is unavailable — use Manual or Presets.');
      this.mode.set('manual');
      return;
    }
    const requestedId = this.microphoneDeviceId().trim();
    if (requestedId && requestedId !== this.micPitch.selectedDeviceId()) {
      await this.micPitch.setDevice(requestedId);
    }
    if (!this.micPitch.active() && !this.micPitch.starting()) {
      const ok = await this.micPitch.start();
      if (ok) {
        this.startedMicHere = true;
        void this.micPitch.refreshDevices();
      } else {
        this.error.set(
          this.micPitch.error() || 'Could not access microphone — use Manual or Presets.',
        );
      }
    }
  }

  private resetStepAccumulators(): void {
    this.comfortSamples = [];
    this.comfortFormantSamples = [];
    this.comfortAccumMs = 0;
    this.holdCandidateMidi = null;
    this.holdStartedMs = null;
    this.holdRegisterVotes = [];
    this.stepProgress.set(0);
    this.liveCoachHint.set('idle');
  }

  private startAnimationLoop(): void {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    this.ngZone.runOutsideAngular(() => {
      const loop = (now: number): void => {
        const dtMs = Math.min(60, Math.max(0, now - this.lastFrameMs));
        this.lastFrameMs = now;
        this.samplePitchAndStep(now, dtMs);
        this.renderCanvas(now, dtMs);
        this.rafId = requestAnimationFrame(loop);
      };
      this.rafId = requestAnimationFrame(loop);
    });
  }

  private stopAnimationLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private samplePitchAndStep(now: number, dtMs: number): void {
    const inMicMode = this.mode() === 'mic' && this.micPitch.active();
    const guarding = this.audioCue.isGuardingMic(now) || this.micPitch.calibrating();
    if (this.guideMutedBanner() !== guarding) {
      this.ngZone.run(() => this.guideMutedBanner.set(guarding));
    }

    if (!inMicMode || guarding) {
      this.displayOrbMidi = null;
      const hint: LiveCoachHintKind = guarding ? 'guard' : 'idle';
      if (this.liveMidi() !== null || this.liveCoachHint() !== hint) {
        this.ngZone.run(() => {
          this.liveMidi.set(null);
          this.liveHz.set(null);
          this.liveNote.set(null);
          this.liveCents.set(0);
          this.liveCoachHint.set(hint);
        });
      }
      return;
    }

    const snap = this.micPitch.getLiveSnapshot();
    const curStep = this.step();
    const capturing = this.isCapturingCurrentStep();
    const minClarity = curStep === 'lowest' ? 0.68 : 0.6;
    const minDb = curStep === 'lowest' ? -42 : -46;
    const hasPitch =
      snap.hz !== null &&
      snap.midi !== null &&
      snap.midi >= RAIL_MIN_MIDI - 2 &&
      snap.midi <= RAIL_MAX_MIDI + 4 &&
      snap.clarity >= minClarity &&
      snap.rmsDb >= minDb;

    if (!hasPitch || snap.midi === null || snap.hz === null) {
      this.holdCandidateMidi = null;
      this.holdStartedMs = null;
      this.holdRegisterVotes = [];
      const quietHint: LiveCoachHintKind =
        capturing && snap.rmsDb > -54 && snap.rmsDb < minDb ? 'quiet' : 'idle';
      if (
        this.liveMidi() !== null ||
        this.liveCoachHint() !== quietHint ||
        (capturing && curStep !== 'comfort' && this.stepProgress() > 0)
      ) {
        this.ngZone.run(() => {
          this.liveMidi.set(null);
          this.liveHz.set(null);
          this.liveNote.set(null);
          this.liveCents.set(0);
          this.liveCoachHint.set(quietHint);
          if (capturing && curStep !== 'comfort') this.stepProgress.set(0);
        });
      }
      return;
    }

    const fracMidi = snap.midi;
    const roundedMidi = Math.round(fracMidi);
    const cents = Math.round((fracMidi - roundedMidi) * 100);
    const regSnap = this.micPitch.getLiveRegisterSnapshot(this.comfortCenterMidi());
    if (regSnap) {
      this.smoothedChestWeight = this.smoothedChestWeight * 0.78 + regSnap.chestWeight * 0.22;
    }
    const register: VocalRegisterEstimate =
      this.smoothedChestWeight >= 0.6
        ? 'chest'
        : this.smoothedChestWeight <= 0.34
          ? 'head'
          : 'mixed';

    this.trailPoints.push({ midi: fracMidi, perfMs: now, register });
    if (this.trailPoints.length > 80) {
      this.trailPoints.shift();
    }

    let nextProgress = capturing ? this.stepProgress() : 0;
    let nextHint: LiveCoachHintKind = 'idle';
    let triggerComfortLock = false;
    let triggerNoteLock: number | null = null;

    if (capturing) {
      if (curStep === 'comfort') {
        this.comfortSamples.push(fracMidi);
        const liveFormant = this.micPitch.getLiveFormantHz();
        if (liveFormant !== null) {
          this.comfortFormantSamples.push(liveFormant);
        } else if (this.comfortSamples.length >= 6 && this.comfortFormantSamples.length < 3) {
          nextHint = 'vowel';
        }
        this.comfortAccumMs += dtMs;
        nextProgress = clamp(this.comfortAccumMs / COMFORT_TARGET_MS, 0, 1);
        if (this.comfortAccumMs >= COMFORT_TARGET_MS && this.comfortSamples.length >= 12) {
          triggerComfortLock = true;
        }
      } else if (Math.abs(cents) <= 55) {
        if (this.holdCandidateMidi === roundedMidi && this.holdStartedMs !== null) {
          this.holdRegisterVotes.push(register);
          nextProgress = clamp((now - this.holdStartedMs) / HOLD_CONFIRM_MS, 0, 1);
          nextHint = 'holding';
          if (nextProgress >= 1) {
            triggerNoteLock = roundedMidi;
          }
        } else {
          this.holdCandidateMidi = roundedMidi;
          this.holdStartedMs = now;
          this.holdRegisterVotes = [register];
          nextProgress = 0;
          nextHint = 'holding';
        }
      } else {
        this.holdCandidateMidi = null;
        this.holdStartedMs = null;
        this.holdRegisterVotes = [];
        nextProgress = 0;
        nextHint = 'steady';
      }
    }

    const noteName = midiToNote(roundedMidi);
    const hzRounded = Math.round(snap.hz);

    if (
      triggerComfortLock ||
      triggerNoteLock !== null ||
      this.liveNote() !== noteName ||
      this.liveCoachHint() !== nextHint ||
      Math.abs((this.liveMidi() ?? -99) - fracMidi) >= 0.08 ||
      Math.abs(this.stepProgress() - nextProgress) >= 0.02 ||
      this.liveRegister() !== register
    ) {
      this.ngZone.run(() => {
        this.liveMidi.set(fracMidi);
        this.liveHz.set(hzRounded);
        this.liveNote.set(noteName);
        this.liveCents.set(cents);
        this.liveRegister.set(register);
        this.liveCoachHint.set(nextHint);
        this.stepProgress.set(nextProgress);

        if (triggerComfortLock) {
          this.commitComfortStep();
        } else if (triggerNoteLock !== null) {
          this.commitExtremeStep(curStep, triggerNoteLock);
        }
      });
    }
  }

  private commitComfortStep(): void {
    const p15 = Math.round(percentile(this.comfortSamples, 0.15));
    const p50 = Math.round(percentile(this.comfortSamples, 0.5));
    const p85 = Math.round(percentile(this.comfortSamples, 0.85));

    let cLow = p85 - p15 >= 4 ? p15 : p50 - 3;
    let cHigh = p85 - p15 >= 4 ? p85 : p50 + 3;
    if (cHigh - cLow > 14) {
      cLow = p50 - 6;
      cHigh = p50 + 6;
    }
    cLow = clamp(cLow, RAIL_MIN_MIDI, RAIL_MAX_MIDI - 4);
    cHigh = clamp(cHigh, cLow + 3, RAIL_MAX_MIDI);

    const wasRetrying = this.retryingStep() === 'comfort';
    this.comfortLowMidi.set(cLow);
    this.comfortHighMidi.set(cHigh);
    this.comfortMeasured.set(true);
    if (this.comfortFormantSamples.length >= 6) {
      const medFormant = Math.round(percentile(this.comfortFormantSamples, 0.5) * 10) / 10;
      this.measuredFormantHz.set(medFormant);
    }
    this.retryingStep.set(null);
    this.customGuideMidi.set(null);

    const low = this.lowMidi();
    const high = this.highMidi();
    if (low !== null && low > cLow) this.lowMidi.set(cLow);
    if (high !== null && high < cHigh) this.highMidi.set(cHigh);

    const center = (cLow + cHigh) / 2;
    this.resetStepAccumulators();
    this.flashLockedStep('comfort');
    this.audioCue.playStepLockChime(1, center);
    this.spawnCanvasBurst(midiToRailPct(center), REGISTER_COLORS.mixed, 20);

    if (!wasRetrying) {
      if (this.lowMidi() === null) this.step.set('lowest');
      else if (this.highMidi() === null) this.step.set('highest');
    }
  }

  private commitExtremeStep(which: VocalRangeStep, lockedMidi: number): void {
    const midi = clamp(lockedMidi, RAIL_MIN_MIDI, RAIL_MAX_MIDI);
    const wasRetrying = this.retryingStep() === which;
    this.error.set('');
    this.customGuideMidi.set(null);

    if (which === 'lowest') {
      const high = this.highMidi();
      if (high !== null && midi >= high - 2) {
        this.error.set('Sing lower than your highest note to lock your low floor.');
        this.audioCue.playSoftErrorCue();
        this.resetStepAccumulators();
        return;
      }
      this.lowMidi.set(midi);
      this.retryingStep.set(null);
      const cLow = this.comfortLowMidi();
      if (cLow !== null && midi > cLow) {
        this.comfortLowMidi.set(midi);
      }
      this.resetStepAccumulators();
      this.flashLockedStep('lowest');
      this.audioCue.playStepLockChime(2, midi);
      this.spawnCanvasBurst(midiToRailPct(midi), REGISTER_COLORS.chest, 20);
      if (!wasRetrying && this.highMidi() === null) {
        this.step.set('highest');
      }
      return;
    }

    const low = this.lowMidi();
    if (low !== null && midi <= low + 2) {
      this.error.set('Sing higher than your lowest note to lock your high peak.');
      this.audioCue.playSoftErrorCue();
      this.resetStepAccumulators();
      return;
    }

    const votes = this.holdRegisterVotes;
    const headCount = votes.filter((v) => v === 'head').length;
    const chestCount = votes.filter((v) => v === 'chest').length;
    const peakReg: VocalRegisterEstimate =
      headCount >= votes.length * 0.5
        ? 'head'
        : chestCount >= votes.length * 0.5
          ? 'chest'
          : 'mixed';

    this.highMidi.set(midi);
    this.highPeakRegister.set(peakReg);
    this.retryingStep.set(null);

    if (!this.comfortMeasured() && low !== null) {
      const pullback = peakReg === 'head' ? 0.28 : 0.18;
      const span = midi - low;
      this.comfortLowMidi.set(Math.round(low + span * 0.18));
      this.comfortHighMidi.set(Math.round(midi - span * pullback));
    } else {
      const cHigh = this.comfortHighMidi();
      if (cHigh !== null && midi < cHigh) {
        this.comfortHighMidi.set(midi);
      }
    }

    this.resetStepAccumulators();
    this.flashLockedStep('highest');
    if (this.stepCompletionCount() === 3 && !wasRetrying) {
      this.audioCue.playCompleteFanfare(this.comfortCenterMidi());
      this.spawnCanvasBurst(midiToRailPct(midi), REGISTER_COLORS.head, 28);
    } else {
      this.audioCue.playStepLockChime(3, midi);
      this.spawnCanvasBurst(midiToRailPct(midi), REGISTER_COLORS.head, 20);
    }
  }

  private flashLockedStep(step: VocalRangeStep): void {
    this.justLockedStep.set(step);
    if (this.lockFlashTimer) clearTimeout(this.lockFlashTimer);
    this.lockFlashTimer = setTimeout(() => {
      this.justLockedStep.set(null);
      this.lockFlashTimer = null;
    }, 850);
  }

  private spawnCanvasBurst(xPct: number, color: string, count: number): void {
    const w = this.canvasCssWidth || 560;
    const h = this.canvasCssHeight || 120;
    const cx = (xPct / 100) * w;
    const cy = h * 0.6;
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const speed = 50 + Math.random() * 130;
      this.particles.push({
        x: cx,
        y: cy,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 16,
        life: 0,
        maxLife: 0.42 + Math.random() * 0.4,
        radius: 1.8 + Math.random() * 2.4,
        color,
      });
    }
  }

  private syncCanvasSize(canvas: HTMLCanvasElement): void {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvasCssWidth = rect.width;
    this.canvasCssHeight = rect.height;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
  }

  private renderCanvas(now: number, dtMs: number): void {
    const canvas = this.canvasRef()?.nativeElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (this.canvasCssWidth === 0) {
      this.syncCanvasSize(canvas);
    }
    const w = this.canvasCssWidth;
    const h = this.canvasCssHeight;
    if (w <= 0 || h <= 0) return;

    const dpr = canvas.width / w;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const railY = h * 0.62;
    const railH = 28;
    const toX = (midi: number): number => (midiToRailPct(midi) / 100) * w;

    // Octave guide hairlines
    ctx.save();
    for (let m = RAIL_MIN_MIDI; m <= RAIL_MAX_MIDI; m += 12) {
      const x = toX(m);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 6);
      ctx.lineTo(x, h - 4);
      ctx.stroke();
    }
    ctx.restore();

    // Base frosted pitch rail
    this.drawRoundedRect(ctx, 0, railY - railH / 2, w, railH, railH / 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.065)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const low = this.lowMidi();
    const high = this.highMidi();
    const cLow = this.comfortLowMidi();
    const cHigh = this.comfortHighMidi();
    const analysis = this.analysis();

    // Full range span
    if (low !== null && high !== null && low < high) {
      const x0 = toX(low);
      const x1 = toX(high);
      const spanW = Math.max(10, x1 - x0);
      const grad = ctx.createLinearGradient(x0, 0, x1, 0);
      grad.addColorStop(0, 'rgba(240, 178, 106, 0.26)');
      grad.addColorStop(0.5, 'rgba(123, 227, 208, 0.24)');
      grad.addColorStop(1, 'rgba(187, 163, 255, 0.28)');
      this.drawRoundedRect(ctx, x0, railY - railH / 2 + 2, spanW, railH - 4, (railH - 4) / 2);
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // Sweet spot zone
    const effCLow = analysis?.comfortLowMidi ?? cLow;
    const effCHigh = analysis?.comfortHighMidi ?? cHigh;
    if (effCLow !== null && effCHigh !== null && effCLow < effCHigh) {
      const cx0 = toX(effCLow);
      const cx1 = toX(effCHigh);
      const cw = Math.max(12, cx1 - cx0);
      ctx.save();
      this.drawRoundedRect(ctx, cx0, railY - 8, cw, 16, 8);
      ctx.fillStyle = 'rgba(123, 227, 208, 0.36)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(167, 243, 224, 0.82)';
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.restore();
    }

    // Non-overlapping Low / High anchor pins
    const lowX = low !== null ? toX(low) : null;
    const highX = high !== null ? toX(high) : null;
    let lowPillOffset = 0;
    let highPillOffset = 0;
    if (lowX !== null && highX !== null && highX - lowX < 74) {
      const push = (74 - (highX - lowX)) / 2;
      lowPillOffset = -push;
      highPillOffset = push;
    }
    if (low !== null && lowX !== null) {
      this.drawAnchorPin(ctx, lowX, railY, `Low ${midiToNote(low)}`, '#f0b26a', w, lowPillOffset);
    }
    if (high !== null && highX !== null) {
      this.drawAnchorPin(ctx, highX, railY, `High ${midiToNote(high)}`, '#bba3ff', w, highPillOffset);
    }

    // Active piano guide pulse ring
    const guideM = this.activeGuideMidi();
    if (guideM !== null) {
      const gx = toX(guideM);
      ctx.save();
      ctx.beginPath();
      ctx.arc(gx, railY, 13, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }

    // Smooth fading vocal trail
    this.trailPoints = this.trailPoints.filter((pt) => now - pt.perfMs <= TRAIL_MAX_AGE_MS);
    if (this.trailPoints.length > 1) {
      for (let i = 1; i < this.trailPoints.length; i++) {
        const p0 = this.trailPoints[i - 1];
        const p1 = this.trailPoints[i];
        const age = (now - p1.perfMs) / TRAIL_MAX_AGE_MS;
        const alpha = Math.max(0, 1 - age);
        ctx.save();
        ctx.globalAlpha = alpha * 0.62;
        ctx.strokeStyle = REGISTER_COLORS[p1.register];
        ctx.lineWidth = 2.4 + alpha * 4.2;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(toX(p0.midi), railY + Math.sin(p0.perfMs * 0.008) * 2.2);
        ctx.lineTo(toX(p1.midi), railY + Math.sin(p1.perfMs * 0.008) * 2.2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Smoothly interpolated live pitch orb with tuning lock halo
    const curMidi = this.liveMidi();
    if (curMidi !== null && this.mode() === 'mic') {
      const alpha = Math.min(1, dtMs / 45);
      this.displayOrbMidi =
        this.displayOrbMidi === null
          ? curMidi
          : this.displayOrbMidi + (curMidi - this.displayOrbMidi) * alpha;
      const ox = toX(this.displayOrbMidi);
      const col = REGISTER_COLORS[this.liveRegister()];
      const progress = this.isCapturingCurrentStep() ? this.stepProgress() : 0;
      const inTune = Math.abs(this.liveCents()) <= 25;

      ctx.save();
      ctx.shadowColor = col;
      ctx.shadowBlur = inTune ? 20 : 12;
      ctx.fillStyle = 'rgba(20, 25, 34, 0.96)';
      ctx.beginPath();
      ctx.arc(ox, railY, 17, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = inTune ? 2 : 1.5;
      ctx.strokeStyle = inTune ? col : 'rgba(255, 255, 255, 0.34)';
      ctx.stroke();

      if (progress > 0.01) {
        ctx.beginPath();
        ctx.arc(ox, railY, 21, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
        ctx.strokeStyle = col;
        ctx.lineWidth = 3.2;
        ctx.lineCap = 'round';
        ctx.stroke();
      }

      ctx.shadowBlur = 0;
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 11px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(midiToNote(Math.round(curMidi)), ox, railY + 0.5);
      ctx.restore();
    } else {
      this.displayOrbMidi = null;
    }

    // Lock celebration particles
    if (this.particles.length > 0) {
      const dtSec = dtMs / 1000;
      const alive: CelebrationParticle[] = [];
      for (const p of this.particles) {
        p.life += dtSec;
        if (p.life >= p.maxLife) continue;
        p.x += p.vx * dtSec;
        p.y += p.vy * dtSec;
        p.vy += 170 * dtSec;
        const alpha = 1 - p.life / p.maxLife;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius * (0.5 + 0.5 * alpha), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        alive.push(p);
      }
      this.particles = alive;
    }

    ctx.restore();
  }

  private drawAnchorPin(
    ctx: CanvasRenderingContext2D,
    x: number,
    railY: number,
    label: string,
    color: string,
    width: number,
    pillShiftX = 0,
  ): void {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, railY - 16);
    ctx.lineTo(x, railY + 16);
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, railY, 4.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '650 11px Inter, system-ui, sans-serif';
    const textW = ctx.measureText(label).width;
    const pillW = textW + 16;
    const pillH = 21;
    const pillX = clamp(x + pillShiftX - pillW / 2, 4, width - pillW - 4);
    const pillY = railY - 40;

    this.drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 10.5);
    ctx.fillStyle = 'rgba(22, 27, 36, 0.94)';
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
    ctx.restore();
  }

  private drawRoundedRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ): void {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  private updateStickyState(el: HTMLElement): void {
    const canScroll = el.scrollHeight - el.clientHeight > 2;
    const topStuck = canScroll && el.scrollTop > 2;
    const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    if (this.headerStuck() !== topStuck) this.headerStuck.set(topStuck);
    if (this.footerStuck() !== bottomStuck) this.footerStuck.set(bottomStuck);
  }
}