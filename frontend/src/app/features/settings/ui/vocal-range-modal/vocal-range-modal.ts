import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  NgZone,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideCircleAlert,
  LucideMic,
  LucideMusic,
  LucidePlay,
  LucideRotateCcw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideVolume2,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { NoteSelector } from '../../../../shared/components/note-selector/note-selector';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import {
  MicPitchService,
  VocalRegisterEstimate,
} from '../../../../shared/services/mic-pitch.service';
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
} from '../../../../shared/services/party-session.service';
import { VocalRangeAudioCue } from './vocal-range-audio';

export type VocalRangeStep = 'comfort' | 'lowest' | 'highest';
export type VocalRangeMode = 'mic' | 'manual' | 'presets';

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
const TRAIL_MAX_AGE_MS = 1400;
const BLACK_PITCH_CLASSES = new Set([1, 3, 6, 8, 10]);

const REGISTER_COLORS: Record<VocalRegisterEstimate, { hex: string; label: string }> = {
  chest: { hex: '#f0a65b', label: 'Chest' },
  mixed: { hex: '#5eead4', label: 'Mixed' },
  head: { hex: '#b392ff', label: 'Head' },
};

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
    NoteSelector,
    Tooltip,
    InfoTip,
    LucideCheck,
    LucideCircleAlert,
    LucideMic,
    LucideMusic,
    LucidePlay,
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
export class VocalRangeModal implements OnInit, OnDestroy {
  readonly microphoneDeviceId = input('');
  readonly existingProfile = input<UserProfile | null>(null);

  readonly saved = output<UserProfile>();
  readonly closed = output<void>();

  readonly micPitch = inject(MicPitchService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly partySession = inject(PartySessionService);
  private readonly ngZone = inject(NgZone);

  private readonly canvasRef = viewChild<ElementRef<HTMLCanvasElement>>('stageCanvas');
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');

  readonly pianoKeys = PIANO_KEYS;
  readonly whitePianoKeys = PIANO_KEYS.filter((k) => !k.isBlack);
  readonly blackPianoKeys = PIANO_KEYS.filter((k) => k.isBlack);

  readonly mode = signal<VocalRangeMode>('mic');
  readonly step = signal<VocalRangeStep>('comfort');
  readonly profileName = signal('New Singer');
  readonly soundEnabled = signal(true);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);
  readonly error = signal('');
  readonly guideMutedBanner = signal(false);

  // Calibrated range & comfort bounds (MIDI)
  readonly lowMidi = signal<number | null>(null);
  readonly highMidi = signal<number | null>(null);
  readonly comfortLowMidi = signal<number | null>(null);
  readonly comfortHighMidi = signal<number | null>(null);
  readonly comfortMeasured = signal(false);
  readonly highPeakRegister = signal<VocalRegisterEstimate | null>(null);
  readonly activeGuideMidi = signal<number | null>(null);

  // Live telemetry driven by rAF sampler
  readonly liveMidi = signal<number | null>(null);
  readonly liveHz = signal<number | null>(null);
  readonly liveNote = signal<string | null>(null);
  readonly liveCents = signal(0);
  readonly liveRegister = signal<VocalRegisterEstimate>('mixed');
  readonly liveChestWeight = signal(0.5);
  readonly stepProgress = signal(0);
  readonly justLockedStep = signal<VocalRangeStep | null>(null);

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
      accentColor: preset.accentColor,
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

  readonly activeModeIndex = computed(() => {
    const m = this.mode();
    return m === 'mic' ? 0 : m === 'manual' ? 1 : 2;
  });

  readonly isCreatingNew = computed(() => this.existingProfile() === null);

  readonly modalTitle = computed(() => {
    const existing = this.existingProfile();
    if (existing && existing.id !== 'draft-guest' && existing.name.trim()) {
      return `${existing.name.trim()}’s vocal range`;
    }
    return 'Find your vocal range';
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
    if (this.comfortMeasured() || (this.comfortLowMidi() !== null && this.comfortHighMidi() !== null)) {
      count++;
    }
    if (this.lowMidi() !== null) count++;
    if (this.highMidi() !== null) count++;
    return count;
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

  readonly registerBarSegments = computed(() => {
    const a = this.analysis();
    if (!a || a.semitoneSpan <= 0) return null;
    const total = a.semitoneSpan;
    const chestSt = Math.max(0, a.registers.chestMax - a.registers.chestMin);
    const mixedSt = Math.max(0, a.registers.mixedMax - a.registers.mixedMin);
    const headSt = Math.max(0, a.registers.headMax - a.registers.headMin);
    const sum = Math.max(1, chestSt + mixedSt + headSt);
    return {
      chestPct: (chestSt / sum) * 100,
      mixedPct: (mixedSt / sum) * 100,
      headPct: (headSt / sum) * 100,
      chestRange: `${midiToNote(a.registers.chestMin)}–${midiToNote(a.registers.chestMax)}`,
      mixedRange: `${midiToNote(a.registers.mixedMin)}–${midiToNote(a.registers.mixedMax)}`,
      headRange: `${midiToNote(a.registers.headMin)}–${midiToNote(a.registers.headMax)}`,
    };
  });

  readonly liveRegisterLabel = computed(() => REGISTER_COLORS[this.liveRegister()].label);

  readonly liveRoundedMidi = computed(() => {
    const m = this.liveMidi();
    return m === null ? null : Math.round(m);
  });

  readonly suggestedGuideMidi = computed(() => {
    const curStep = this.step();
    const center = this.comfortCenterMidi();
    if (curStep === 'comfort') {
      return center !== null ? Math.round(center) : 57; // A3 neutral starting hum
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

  private readonly audioCue = new VocalRangeAudioCue();
  private startedMicHere = false;
  private pausedPlaybackHere = false;
  private restoredMonitorState = false;
  private rafId: number | null = null;
  private lastFrameMs = 0;

  // Step 1 (Sweet Spot) accumulation
  private comfortSamples: number[] = [];
  private comfortAccumMs = 0;

  // Steps 2 & 3 (Low / High) note hold gate
  private holdCandidateMidi: number | null = null;
  private holdStartedMs: number | null = null;
  private holdRegisterVotes: VocalRegisterEstimate[] = [];
  private smoothedChestWeight = 0.5;

  // Canvas animation state (updated inside rAF outside Angular)
  private trailPoints: TrailPoint[] = [];
  private particles: CelebrationParticle[] = [];
  private canvasCssWidth = 0;
  private canvasCssHeight = 0;
  private resizeObserver: ResizeObserver | null = null;
  private lockFlashTimer: ReturnType<typeof setTimeout> | null = null;
  private guideKeyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // Keep guide audio routed to Kanta's selected audio output device.
    effect(() => {
      const sinkId = this.audioPlayer.outputDeviceId();
      untracked(() => {
        this.audioCue.setOutputDevice(sinkId);
      });
    });

    // Keep sticky progressive-blur header/footer synced as modal content changes.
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

      const sync = (): void => this.updateStickyState(el);
      const observer =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => this.ngZone.run(sync))
          : null;

      this.ngZone.runOutsideAngular(() => {
        observer?.observe(el);
        for (const child of Array.from(el.children)) {
          observer?.observe(child);
        }
      });

      const frame = requestAnimationFrame(sync);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        observer?.disconnect();
      });
    });

    // Bind ResizeObserver to stage canvas whenever viewChild mounts.
    effect((onCleanup) => {
      const canvas = this.canvasRef()?.nativeElement;
      if (!canvas) return;
      const syncSize = (): void => this.syncCanvasSize(canvas);
      syncSize();
      const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
      this.ngZone.runOutsideAngular(() => {
        ro?.observe(canvas);
      });
      this.resizeObserver = ro;
      onCleanup(() => {
        ro?.disconnect();
        if (this.resizeObserver === ro) this.resizeObserver = null;
      });
    });
  }

  ngOnInit(): void {
    const existing = this.existingProfile();
    if (existing) {
      this.profileName.set(existing.name || 'Singer');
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
        }
      }
    }

    // Pause active song playback so speaker audio doesn't interfere with pitch detection.
    if (this.audioPlayer.isPlaying()) {
      this.pausedPlaybackHere = true;
      this.audioPlayer.pause();
    }

    // Temporarily mute live monitor during calibration to prevent feedback/bleed.
    if (this.micPitch.monitorEnabled()) {
      this.restoredMonitorState = true;
      void this.micPitch.setMonitorEnabled(false);
    }

    void this.ensureMicRunning();
    this.startAnimationLoop();
  }

  ngOnDestroy(): void {
    this.stopAnimationLoop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.lockFlashTimer) clearTimeout(this.lockFlashTimer);
    if (this.guideKeyTimer) clearTimeout(this.guideKeyTimer);
    this.audioCue.dispose();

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
  }

  setMode(next: VocalRangeMode): void {
    this.mode.set(next);
    this.error.set('');
    this.resetStepAccumulators();
    if (next === 'mic') {
      void this.ensureMicRunning();
    }
  }

  selectStep(next: VocalRangeStep): void {
    this.step.set(next);
    this.error.set('');
    this.resetStepAccumulators();
  }

  resetAllMeasurements(): void {
    this.lowMidi.set(null);
    this.highMidi.set(null);
    this.comfortLowMidi.set(null);
    this.comfortHighMidi.set(null);
    this.comfortMeasured.set(false);
    this.highPeakRegister.set(null);
    this.step.set('comfort');
    this.error.set('');
    this.resetStepAccumulators();
  }

  playPianoKey(midi: number): void {
    this.activeGuideMidi.set(midi);
    this.audioCue.playGuideNote(midi, 0.9);
    if (this.guideKeyTimer) clearTimeout(this.guideKeyTimer);
    this.guideKeyTimer = setTimeout(() => {
      this.activeGuideMidi.set(null);
      this.guideKeyTimer = null;
    }, 520);
  }

  playSuggestedGuide(): void {
    this.playPianoKey(this.suggestedGuideMidi());
  }

  playRangePreview(): void {
    const a = this.analysis();
    if (!a) return;
    const mid = Math.round((a.comfortLowMidi + a.comfortHighMidi) / 2);
    this.audioCue.playRangePreview(a.lowMidi, mid, a.highMidi);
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
    this.error.set('');
    this.audioCue.playRangePreview(low, Math.round((cLow + cHigh) / 2), high);
    this.spawnCanvasBurst(midiToRailPct((cLow + cHigh) / 2), REGISTER_COLORS.mixed.hex, 18);
  }

  setManualNote(which: 'low' | 'high' | 'comfortLow' | 'comfortHigh', midi: number): void {
    this.error.set('');
    if (which === 'low') {
      const high = this.highMidi();
      if (high !== null && midi >= high) {
        this.error.set('Lowest note must stay below your highest note.');
        return;
      }
      this.lowMidi.set(midi);
      const cLow = this.comfortLowMidi();
      if (cLow !== null && cLow < midi) this.comfortLowMidi.set(midi);
    } else if (which === 'high') {
      const low = this.lowMidi();
      if (low !== null && midi <= low) {
        this.error.set('Highest note must stay above your lowest note.');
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
        this.error.set('Comfort low must be below comfort high.');
        return;
      }
      this.comfortLowMidi.set(clamped);
      this.comfortMeasured.set(true);
    } else {
      const high = this.highMidi();
      const cLow = this.comfortLowMidi();
      const clamped = high !== null ? Math.min(high, midi) : midi;
      if (cLow !== null && clamped <= cLow) {
        this.error.set('Comfort high must be above comfort low.');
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
      this.error.set('Please measure or pick both a lowest and highest note.');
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
      minHz: midiToHz(a.lowMidi),
      maxHz: midiToHz(a.highMidi),
      minNote: midiToNote(a.lowMidi),
      maxNote: midiToNote(a.highMidi),
      tessituraMinHz: midiToHz(a.comfortLowMidi),
      tessituraMaxHz: midiToHz(a.comfortHighMidi),
      isGuest: existing?.isGuest ?? false,
    };

    if (existing && existing.id !== 'draft-guest') {
      if (existing.isGuest) this.partySession.updateGuestProfile(updated);
      else this.partySession.saveProfile(updated);
    }

    this.saved.emit(updated);
    this.closed.emit();
  }

  skip(): void {
    this.closed.emit();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.skip();
  }

  private async ensureMicRunning(): Promise<void> {
    if (!this.micPitch.supported()) {
      this.error.set('Microphone input is not supported in this browser — use Manual or Presets.');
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
      } else {
        this.error.set(
          this.micPitch.error() || 'Could not access microphone — use Manual or Presets.',
        );
      }
    }
  }

  private resetStepAccumulators(): void {
    this.comfortSamples = [];
    this.comfortAccumMs = 0;
    this.holdCandidateMidi = null;
    this.holdStartedMs = null;
    this.holdRegisterVotes = [];
    this.stepProgress.set(0);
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
    const guarding = this.audioCue.isGuardingMic(now);
    if (this.guideMutedBanner() !== guarding) {
      this.ngZone.run(() => this.guideMutedBanner.set(guarding));
    }

    if (!inMicMode || guarding) {
      if (this.liveMidi() !== null) {
        this.ngZone.run(() => {
          this.liveMidi.set(null);
          this.liveHz.set(null);
          this.liveNote.set(null);
          this.liveCents.set(0);
        });
      }
      return;
    }

    const snap = this.micPitch.getLiveSnapshot();
    const curStep = this.step();
    // Stricter clarity gate on Low Floor rejects raspy vocal fry.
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
      if (this.liveMidi() !== null || (curStep !== 'comfort' && this.stepProgress() > 0)) {
        this.ngZone.run(() => {
          this.liveMidi.set(null);
          this.liveHz.set(null);
          this.liveNote.set(null);
          this.liveCents.set(0);
          if (curStep !== 'comfort') this.stepProgress.set(0);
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
    if (this.trailPoints.length > 90) {
      this.trailPoints.shift();
    }

    let nextProgress = this.stepProgress();
    let triggerComfortLock = false;
    let triggerNoteLock: number | null = null;

    if (curStep === 'comfort') {
      this.comfortSamples.push(fracMidi);
      this.comfortAccumMs += dtMs;
      nextProgress = clamp(this.comfortAccumMs / COMFORT_TARGET_MS, 0, 1);
      if (this.comfortAccumMs >= COMFORT_TARGET_MS && this.comfortSamples.length >= 12) {
        triggerComfortLock = true;
      }
    } else if (Math.abs(cents) <= 55) {
      if (this.holdCandidateMidi === roundedMidi && this.holdStartedMs !== null) {
        this.holdRegisterVotes.push(register);
        nextProgress = clamp((now - this.holdStartedMs) / HOLD_CONFIRM_MS, 0, 1);
        if (nextProgress >= 1) {
          triggerNoteLock = roundedMidi;
        }
      } else {
        this.holdCandidateMidi = roundedMidi;
        this.holdStartedMs = now;
        this.holdRegisterVotes = [register];
        nextProgress = 0;
      }
    } else {
      this.holdCandidateMidi = null;
      this.holdStartedMs = null;
      this.holdRegisterVotes = [];
      nextProgress = 0;
    }

    const noteName = midiToNote(roundedMidi);
    const hzRounded = Math.round(snap.hz);
    const chestRounded = Math.round(this.smoothedChestWeight * 100) / 100;

    if (
      triggerComfortLock ||
      triggerNoteLock !== null ||
      this.liveNote() !== noteName ||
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
        this.liveChestWeight.set(chestRounded);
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

    // If the singer held a single comfortable note, create a sensible +-3 st sweet spot around it;
    // if they sang a phrase, use their measured p15..p85 comfort spread (clamped to 4..14 st).
    let cLow = p85 - p15 >= 4 ? p15 : p50 - 3;
    let cHigh = p85 - p15 >= 4 ? p85 : p50 + 3;
    if (cHigh - cLow > 14) {
      cLow = p50 - 6;
      cHigh = p50 + 6;
    }
    cLow = clamp(cLow, RAIL_MIN_MIDI, RAIL_MAX_MIDI - 4);
    cHigh = clamp(cHigh, cLow + 3, RAIL_MAX_MIDI);

    this.comfortLowMidi.set(cLow);
    this.comfortHighMidi.set(cHigh);
    this.comfortMeasured.set(true);

    // Ensure existing extremes remain compatible with the new sweet spot
    const low = this.lowMidi();
    const high = this.highMidi();
    if (low !== null && low > cLow) this.lowMidi.set(cLow);
    if (high !== null && high < cHigh) this.highMidi.set(cHigh);

    this.resetStepAccumulators();
    this.flashLockedStep('comfort');
    this.audioCue.playStepLockChime(1);
    this.spawnCanvasBurst(midiToRailPct((cLow + cHigh) / 2), REGISTER_COLORS.mixed.hex, 24);
    this.step.set('lowest');
  }

  private commitExtremeStep(which: VocalRangeStep, lockedMidi: number): void {
    const midi = clamp(lockedMidi, RAIL_MIN_MIDI, RAIL_MAX_MIDI);
    this.error.set('');

    if (which === 'lowest') {
      const high = this.highMidi();
      if (high !== null && midi >= high - 2) {
        this.error.set('Sing lower than your highest note to lock your floor.');
        this.resetStepAccumulators();
        return;
      }
      this.lowMidi.set(midi);
      const cLow = this.comfortLowMidi();
      if (cLow !== null && midi > cLow) {
        this.comfortLowMidi.set(midi);
      }
      this.resetStepAccumulators();
      this.flashLockedStep('lowest');
      this.audioCue.playStepLockChime(2);
      this.spawnCanvasBurst(midiToRailPct(midi), REGISTER_COLORS.chest.hex, 24);
      this.step.set('highest');
      return;
    }

    const low = this.lowMidi();
    if (low !== null && midi <= low + 2) {
      this.error.set('Sing higher than your lowest note to lock your peak.');
      this.resetStepAccumulators();
      return;
    }

    // Record dominant vocal register of the locked high peak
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

    // If comfort zone wasn't measured yet, initialize it smartly (pulling back further if peak was Head/Falsetto)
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
    if (this.stepCompletionCount() === 3) {
      this.audioCue.playCompleteFanfare();
      this.spawnCanvasBurst(midiToRailPct(midi), REGISTER_COLORS.head.hex, 36);
    } else {
      this.audioCue.playStepLockChime(3);
      this.spawnCanvasBurst(midiToRailPct(midi), REGISTER_COLORS.head.hex, 24);
    }
  }

  private flashLockedStep(step: VocalRangeStep): void {
    this.justLockedStep.set(step);
    if (this.lockFlashTimer) clearTimeout(this.lockFlashTimer);
    this.lockFlashTimer = setTimeout(() => {
      this.justLockedStep.set(null);
      this.lockFlashTimer = null;
    }, 900);
  }

  private spawnCanvasBurst(xPct: number, color: string, count: number): void {
    const w = this.canvasCssWidth || 560;
    const h = this.canvasCssHeight || 136;
    const cx = (xPct / 100) * w;
    const cy = h * 0.52;
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const speed = 55 + Math.random() * 145;
      this.particles.push({
        x: cx,
        y: cy,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 18,
        life: 0,
        maxLife: 0.45 + Math.random() * 0.45,
        radius: 1.8 + Math.random() * 2.6,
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

    const railY = h * 0.54;
    const railH = 34;
    const toX = (midi: number): number => (midiToRailPct(midi) / 100) * w;

    // 1. Subtle octave grid lines (C2, C3, C4, C5, C6)
    ctx.save();
    ctx.font = '600 10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    for (let m = RAIL_MIN_MIDI; m <= RAIL_MAX_MIDI; m += 12) {
      const x = toX(m);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 10);
      ctx.lineTo(x, h - 8);
      ctx.stroke();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.34)';
      const labelX = clamp(x, 14, w - 14);
      ctx.fillText(midiToNote(m), labelX, 18);
    }
    ctx.restore();

    // 2. Base glass pitch track
    this.drawRoundedRect(ctx, 0, railY - railH / 2, w, railH, railH / 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.055)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const low = this.lowMidi();
    const high = this.highMidi();
    const cLow = this.comfortLowMidi();
    const cHigh = this.comfortHighMidi();
    const analysis = this.analysis();

    // 3. Full vocal range gradient bar (Chest -> Mixed -> Head)
    if (low !== null && high !== null && low < high) {
      const x0 = toX(low);
      const x1 = toX(high);
      const spanW = Math.max(10, x1 - x0);
      const grad = ctx.createLinearGradient(x0, 0, x1, 0);
      grad.addColorStop(0, 'rgba(240, 166, 91, 0.55)');
      grad.addColorStop(0.45, 'rgba(94, 234, 212, 0.52)');
      grad.addColorStop(1, 'rgba(179, 146, 255, 0.58)');

      this.drawRoundedRect(ctx, x0, railY - railH / 2 + 2, spanW, railH - 4, (railH - 4) / 2);
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // 4. Comfort Zone (Sweet Spot) glowing inner ribbon
    const effCLow = analysis?.comfortLowMidi ?? cLow;
    const effCHigh = analysis?.comfortHighMidi ?? cHigh;
    if (effCLow !== null && effCHigh !== null && effCLow < effCHigh) {
      const cx0 = toX(effCLow);
      const cx1 = toX(effCHigh);
      const cw = Math.max(12, cx1 - cx0);
      ctx.save();
      ctx.shadowColor = 'rgba(94, 234, 212, 0.45)';
      ctx.shadowBlur = 14;
      this.drawRoundedRect(ctx, cx0, railY - 9, cw, 18, 9);
      ctx.fillStyle = 'rgba(94, 234, 212, 0.36)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(184, 252, 239, 0.78)';
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.restore();

      // Sweet Spot caption under the rail
      ctx.fillStyle = 'rgba(167, 243, 224, 0.86)';
      ctx.font = '600 10px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        `Sweet spot ${midiToNote(effCLow)}–${midiToNote(effCHigh)}`,
        clamp((cx0 + cx1) / 2, 62, w - 62),
        railY + railH / 2 + 16,
      );
    }

    // 5. Locked Low & High boundary pins
    if (low !== null) {
      this.drawAnchorPin(ctx, toX(low), railY, `Low ${midiToNote(low)}`, '#f0a65b', w);
    }
    if (high !== null) {
      this.drawAnchorPin(ctx, toX(high), railY, `High ${midiToNote(high)}`, '#b392ff', w);
    }

    // 6. Active Piano Guide target pulse
    const guideM = this.activeGuideMidi();
    if (guideM !== null) {
      const gx = toX(guideM);
      ctx.save();
      ctx.beginPath();
      ctx.arc(gx, railY, 12, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.78)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }

    // 7. Glowing live pitch comet trail
    this.trailPoints = this.trailPoints.filter((pt) => now - pt.perfMs <= TRAIL_MAX_AGE_MS);
    if (this.trailPoints.length > 1) {
      for (let i = 1; i < this.trailPoints.length; i++) {
        const p0 = this.trailPoints[i - 1];
        const p1 = this.trailPoints[i];
        const age = (now - p1.perfMs) / TRAIL_MAX_AGE_MS;
        const alpha = Math.max(0, 1 - age);
        const col = REGISTER_COLORS[p1.register].hex;
        ctx.save();
        ctx.globalAlpha = alpha * 0.72;
        ctx.strokeStyle = col;
        ctx.lineWidth = 2.5 + alpha * 5;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(toX(p0.midi), railY + (Math.sin(p0.perfMs * 0.008) * 3));
        ctx.lineTo(toX(p1.midi), railY + (Math.sin(p1.perfMs * 0.008) * 3));
        ctx.stroke();
        ctx.restore();
      }
    }

    // 8. Live pitch orb + radial hold progress ring
    const curMidi = this.liveMidi();
    if (curMidi !== null && this.mode() === 'mic') {
      const ox = toX(curMidi);
      const reg = this.liveRegister();
      const col = REGISTER_COLORS[reg].hex;
      const progress = this.stepProgress();

      ctx.save();
      ctx.shadowColor = col;
      ctx.shadowBlur = 18;
      ctx.fillStyle = '#12161e';
      ctx.beginPath();
      ctx.arc(ox, railY, 17, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
      ctx.stroke();

      if (progress > 0.01) {
        ctx.beginPath();
        ctx.arc(ox, railY, 20.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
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
    }

    // 9. Celebratory lock particles
    if (this.particles.length > 0) {
      const dtSec = dtMs / 1000;
      const alive: CelebrationParticle[] = [];
      for (const p of this.particles) {
        p.life += dtSec;
        if (p.life >= p.maxLife) continue;
        p.x += p.vx * dtSec;
        p.y += p.vy * dtSec;
        p.vy += 180 * dtSec;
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
  ): void {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, railY - 19);
    ctx.lineTo(x, railY + 19);
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, railY, 4.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '700 10px Inter, system-ui, sans-serif';
    const textW = ctx.measureText(label).width;
    const pillW = textW + 14;
    const pillH = 18;
    const pillX = clamp(x - pillW / 2, 4, width - pillW - 4);
    const pillY = railY - 40;

    this.drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 9);
    ctx.fillStyle = 'rgba(15, 19, 27, 0.88)';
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