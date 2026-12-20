import { Injectable, computed, inject, signal } from '@angular/core';
import { Subject } from 'rxjs';

import { SoundFontsService } from '../api/soundfonts.service';

export interface MidiPlaybackSource {
  midiUrl: string;
  /** Primary detected melody channel (0-indexed, 0..15). */
  melodyChannel?: number | null;
  /** All detected/selected melody layer channels (0-indexed, 0..15, excluding percussion ch 9). */
  melodyChannels?: number[] | null;
  /** Persisted disabled/muted channels (0-indexed, 0..15) excluded from actual MIDI playback. */
  mutedChannels?: number[] | null;
  fallbackDuration?: number | null;
  /** Internal semitone offset (mod 12) to match studio recording key without mutating user Key UI. */
  keyCompensationSemitones?: number;
}

export interface MidiGuideProgramOption {
  program: number | null;
  label: string;
}

export const MIDI_GUIDE_PROGRAM_OPTIONS: readonly MidiGuideProgramOption[] = [
  { program: null, label: 'Auto (MIDI)' },
  { program: 73, label: 'Flute' },
  { program: 4, label: 'Electric Piano' },
  { program: 65, label: 'Alto Sax' },
  { program: 0, label: 'Grand Piano' },
  { program: 80, label: 'Soft Lead' },
  { program: 52, label: 'Choir' },
];

export const GUIDE_SOUNDFONT_INSTRUMENTS: readonly { program: number; label: string }[] = [
  { program: 4, label: 'E-Piano' },
  { program: 73, label: 'Flute' },
  { program: 0, label: 'Piano' },
  { program: 65, label: 'Alto Sax' },
  { program: 52, label: 'Choir' },
  { program: 80, label: 'Soft Lead' },
];

interface SpessaChannelLike {
  setSystemParameter: (
    parameter: 'presetLock' | 'isMuted' | 'gain' | 'pan' | 'keyShift' | 'fineTune',
    value: boolean | number,
  ) => void;
  lockController?: (controller: number, isLocked: boolean) => void;
}

interface SpessaSoundBankManagerLike {
  addSoundBank: (buffer: ArrayBuffer, id: string, bankOffset?: number) => Promise<void>;
  deleteSoundBank?: (id: string) => Promise<void>;
}

interface SpessaSynthLike {
  readonly isReady?: Promise<unknown>;
  readonly soundBankManager?: SpessaSoundBankManagerLike;
  readonly midiChannels: SpessaChannelLike[];
  connect: (destination: AudioNode) => AudioNode | void;
  disconnect: (destination?: AudioNode) => void;
  setSystemParameter: (
    parameter: 'effectsEnabled' | 'reverbGain' | 'chorusGain' | 'gsReverbLock' | 'gsChorusLock',
    value: boolean | number,
  ) => void;
  controllerChange: (channel: number, controllerNumber: number, controllerValue: number) => void;
  programChange: (channel: number, programNumber: number) => void;
  noteOn: (channel: number, midiNote: number, velocity: number) => void;
  noteOff: (channel: number, midiNote: number) => void;
  stopAll: (force?: boolean) => void;
  reset?: () => void;
  destroy?: () => void;
}

interface SpessaSequencerLike {
  duration: number;
  currentTime: number;
  playbackRate: number;
  skipToFirstNoteOn: boolean;
  loopCount: number;
  readonly paused: boolean;
  loadNewSongList: (songs: { binary: ArrayBuffer; altName?: string }[]) => void;
  play: (resetTime?: boolean) => void;
  pause: () => void;
  eventHandler?: {
    addEvent: (name: string, id: string, callback: (...args: unknown[]) => void) => void;
    removeEvent?: (name: string, id: string) => void;
  };
}

interface SpessaModuleLike {
  WorkletSynthesizer: new (context: AudioContext, config?: Record<string, unknown>) => SpessaSynthLike;
  Sequencer: new (
    synth: SpessaSynthLike,
    options?: { skipToFirstNoteOn?: boolean; autoPlay?: boolean },
  ) => SpessaSequencerLike;
}

interface SavedMainPlayerState {
  source: MidiPlaybackSource;
  currentTime: number;
  audioContext: AudioContext;
  destination: AudioNode;
}

const WORKLET_URL = '/spessasynth_processor.min.js';
const CC_CHANNEL_VOLUME = 7;
const CC_EXPRESSION = 11;
const GUIDE_CHANNEL = 0;
const MAX_CACHED_MIDI_BINARIES = 8;
const SEEK_SETTLE_WINDOW_MS = 550;
const GAIN_RAMP_SECONDS = 0.025;
const AUTO_LEVEL_FAST_TIME_CONSTANT_S = 0.16;
const AUTO_LEVEL_SLOW_TIME_CONSTANT_S = 0.45;
export const AUTO_LEVEL_MIN_DB = -10;
export const AUTO_LEVEL_MAX_DB = 14;
const MAX_LOUDNESS_CACHE_ENTRIES = 250;

const MIDI_SEQUENCER_BASE_GAIN = 1.41;
const GUIDE_SYNTH_BASE_GAIN = 0.72;

const MIDI_GAIN_TRIM_KEY = 'kanta.midi.gainTrimDb';
const MIDI_REVERB_GAIN_KEY = 'kanta.midi.reverbGain';
const MIDI_CHORUS_GAIN_KEY = 'kanta.midi.chorusGain';
const MIDI_PROGRAM_OVERRIDE_KEY = 'kanta.midi.melodyProgram';
const MIDI_LOUDNESS_CACHE_KEY = 'kanta.midi.loudnessCache.v2';
const MIDI_SF_BASELINE_KEY = 'kanta.midi.sfBaseline.v1';

function readNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
  } catch {
    return fallback;
  }
}

function readOptionalInt(key: string, min: number, max: number): number | null {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw || raw === 'auto') return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // storage unavailable
  }
}

function readDbMap(storageKey: string): Map<string, number> {
  const map = new Map<string, number>();
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return map;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        map.set(k, Math.max(AUTO_LEVEL_MIN_DB, Math.min(AUTO_LEVEL_MAX_DB, v)));
      }
    }
  } catch {
    // ignore malformed cache
  }
  return map;
}

function writeDbMap(storageKey: string, cache: Map<string, number>): void {
  try {
    const obj: Record<string, number> = {};
    for (const [k, v] of cache.entries()) {
      obj[k] = v;
    }
    globalThis.localStorage?.setItem(storageKey, JSON.stringify(obj));
  } catch {
    // storage unavailable
  }
}

function normalizeMelodyChannels(source: MidiPlaybackSource): Set<number> {
  const result = new Set<number>();
  if (Array.isArray(source.melodyChannels)) {
    for (const ch of source.melodyChannels) {
      if (typeof ch === 'number' && Number.isInteger(ch) && ch >= 0 && ch <= 15 && ch !== 9) {
        result.add(ch);
      }
    }
  }
  if (
    result.size === 0 &&
    typeof source.melodyChannel === 'number' &&
    Number.isInteger(source.melodyChannel) &&
    source.melodyChannel >= 0 &&
    source.melodyChannel <= 15 &&
    source.melodyChannel !== 9
  ) {
    result.add(source.melodyChannel);
  }
  return result;
}

function normalizeMutedChannels(channels: readonly number[] | null | undefined): Set<number> {
  const result = new Set<number>();
  if (!Array.isArray(channels)) return result;
  for (const ch of channels) {
    if (typeof ch === 'number' && Number.isInteger(ch) && ch >= 0 && ch <= 15) {
      result.add(ch);
    }
  }
  return result;
}

@Injectable({ providedIn: 'root' })
export class MidiKaraokePlayerService {
  private readonly soundFonts = inject(SoundFontsService);

  readonly isLoaded = signal(false);
  readonly isPlaying = signal(false);
  readonly isLoading = signal(false);
  readonly currentTime = signal(0);
  readonly duration = signal(0);
  readonly loadedSoundFontId = signal<string | null>(null);
  readonly activeMidiUrl = signal<string | null>(null);
  readonly layerPreviewActive = signal(false);

  readonly gainTrimDb = signal(readNumber(MIDI_GAIN_TRIM_KEY, 0, -6, 6));
  readonly reverbGain = signal(readNumber(MIDI_REVERB_GAIN_KEY, 1, 0, 2));
  readonly chorusGain = signal(readNumber(MIDI_CHORUS_GAIN_KEY, 1, 0, 2));
  readonly melodyProgramOverride = signal<number | null>(
    readOptionalInt(MIDI_PROGRAM_OVERRIDE_KEY, 0, 127),
  );

  readonly autoLevelEnabled = signal(true);
  readonly autoLevelDb = signal(0);
  readonly effectiveAutoLevelDb = computed(() =>
    this.autoLevelEnabled() ? this.autoLevelDb() : 0,
  );

  readonly timeUpdated = new Subject<number>();
  readonly durationUpdated = new Subject<number>();
  readonly trackEnded = new Subject<void>();

  private context: AudioContext | null = null;
  private lastDestination: AudioNode | null = null;
  private workletLoaded = false;
  private synth: SpessaSynthLike | null = null;
  private sequencer: SpessaSequencerLike | null = null;
  private busCompressor: DynamicsCompressorNode | null = null;
  private outputGain: GainNode | null = null;
  private synthInitPromise: Promise<void> | null = null;

  private readonly midiBinaryCache = new Map<string, ArrayBuffer>();
  private readonly midiFetchInflight = new Map<string, Promise<ArrayBuffer>>();
  private readonly loudnessCache = readDbMap(MIDI_LOUDNESS_CACHE_KEY);
  private readonly soundFontBaselines = readDbMap(MIDI_SF_BASELINE_KEY);
  private baselineUpdatedForUrl: string | null = null;

  private synthUsage: 'sequencer' | 'guide' = 'sequencer';
  private usageSeq = 0;

  private guideGain = 0;
  private guideProgram = 4;
  private activeGuideNotes = new Set<number>();
  private fanfareTimers: ReturnType<typeof setTimeout>[] = [];
  private fanfareSeq = 0;

  private activeSource: MidiPlaybackSource | null = null;
  private melodyChannels = new Set<number>();
  private mutedChannels = new Set<number>();
  private melodyVolume = 0;
  private backingVolume = 1;
  private semitoneShift = 0;
  private keyCompensationSemitones = 0;
  private tempo = 1;
  private fallbackDuration = 0;

  // Isolated Metadata Editor layer preview state (never overwritten by applyMixVolumes)
  private previewMutedChannels = new Set<number>();
  private previewSoloChannel: number | null = null;
  private previewLoadInflight: Promise<void> | null = null;
  private previewSessionSeq = 0;
  private savedMainPlayerState: SavedMainPlayerState | null = null;

  private pendingSeekTarget: number | null = null;
  private pendingSeekUntilMs = 0;
  private deferredStartSeconds: number | null = null;
  private needsInitialStart = false;

  private rafId: number | null = null;
  private loadSeq = 0;
  private seekSeq = 0;
  private unpauseRetries = 0;
  private lastUnpauseAttemptMs = 0;
  private pendingSongReady: (() => void) | null = null;

  prewarmSoundFontIfInstalled(): void {
    void this.soundFonts.ensureActiveSoundFontBuffer().catch(() => undefined);
  }

  prewarmMidiSource(
    source: MidiPlaybackSource,
    audioContext?: AudioContext,
    destination?: AudioNode,
  ): void {
    void this.fetchMidiBinary(source.midiUrl).catch(() => undefined);
    if (audioContext && destination && !this.synth && !this.synthInitPromise) {
      void this.ensureSynth(audioContext, destination, true).catch(() => undefined);
    } else {
      void this.soundFonts.ensureActiveSoundFontBuffer().catch(() => undefined);
    }
  }

  hasCachedAutoLevel(midiUrl: string | null): boolean {
    if (!midiUrl) return false;
    return this.loudnessCache.has(this.loudnessKey(midiUrl));
  }

  setAutoLevelEnabled(enabled: boolean): void {
    if (this.autoLevelEnabled() === enabled) return;
    this.autoLevelEnabled.set(enabled);
    if (!enabled) {
      this.autoLevelDb.set(0);
    } else {
      const url = this.activeMidiUrl();
      if (url) this.restoreInitialAutoLevel(url);
    }
    if (this.synthUsage === 'sequencer' && this.isLoaded() && !this.layerPreviewActive()) {
      this.applyMixVolumes(false, true, false);
    }
  }

  setAutoLevelDb(db: number, persistUrl?: string | null, fastRamp = false): void {
    const clamped = Number.isFinite(db)
      ? Math.round(Math.max(AUTO_LEVEL_MIN_DB, Math.min(AUTO_LEVEL_MAX_DB, db)) * 10) / 10
      : 0;
    if (Math.abs(clamped - this.autoLevelDb()) >= 0.1) {
      this.autoLevelDb.set(clamped);
      if (
        this.autoLevelEnabled() &&
        this.synthUsage === 'sequencer' &&
        this.isLoaded() &&
        !this.layerPreviewActive()
      ) {
        this.applyMixVolumes(false, true, fastRamp);
      }
    }
    if (persistUrl) {
      const key = this.loudnessKey(persistUrl);
      const prev = this.loudnessCache.get(key);
      if (prev === undefined || Math.abs(prev - clamped) >= 0.3) {
        this.loudnessCache.delete(key);
        this.loudnessCache.set(key, clamped);
        while (this.loudnessCache.size > MAX_LOUDNESS_CACHE_ENTRIES) {
          const oldest = this.loudnessCache.keys().next().value;
          if (!oldest) break;
          this.loudnessCache.delete(oldest);
        }
        writeDbMap(MIDI_LOUDNESS_CACHE_KEY, this.loudnessCache);
      }

      if (this.baselineUpdatedForUrl !== key) {
        this.baselineUpdatedForUrl = key;
        const sfId = this.loadedSoundFontId() ?? 'default';
        const curBase = this.soundFontBaselines.get(sfId);
        const nextBase =
          curBase === undefined
            ? clamped
            : Math.round((curBase * 0.72 + clamped * 0.28) * 10) / 10;
        this.soundFontBaselines.set(sfId, nextBase);
        writeDbMap(MIDI_SF_BASELINE_KEY, this.soundFontBaselines);
      }
    }
  }

  async loadMidi(
    source: MidiPlaybackSource,
    audioContext: AudioContext,
    destination: AudioNode,
    initialSeekSeconds = 0,
    autoPlay = false,
  ): Promise<void> {
    this.layerPreviewActive.set(false);
    this.savedMainPlayerState = null;
    this.activeSource = source;
    await this.loadMidiInternal(source, audioContext, destination, initialSeekSeconds, autoPlay);
  }

  private async loadMidiInternal(
    source: MidiPlaybackSource,
    audioContext: AudioContext,
    destination: AudioNode,
    initialSeekSeconds: number,
    autoPlay: boolean,
  ): Promise<void> {
    const seq = ++this.loadSeq;
    const uSeq = ++this.usageSeq;
    const sSeq = ++this.seekSeq;
    this.stopClock();
    this.stopRecapFanfare();
    this.stopGuideNotes();
    this.isLoading.set(true);
    this.isPlaying.set(false);
    this.synthUsage = 'sequencer';
    this.baselineUpdatedForUrl = null;
    this.lastDestination = destination;

    try {
      if (audioContext.state === 'suspended') {
        await audioContext.resume().catch(() => undefined);
      }

      const [, cachedBinary] = await Promise.all([
        this.ensureSynth(audioContext, destination, false),
        this.fetchMidiBinary(source.midiUrl),
      ]);
      if (seq !== this.loadSeq || uSeq !== this.usageSeq || !this.synth || !this.sequencer) return;

      this.restoreInitialAutoLevel(source.midiUrl);
      this.setOutputGainImmediate(0);

      const binary = cachedBinary.slice(0);
      this.melodyChannels = normalizeMelodyChannels(source);
      this.mutedChannels = normalizeMutedChannels(source.mutedChannels);
      this.fallbackDuration =
        typeof source.fallbackDuration === 'number' &&
        Number.isFinite(source.fallbackDuration) &&
        source.fallbackDuration > 0
          ? source.fallbackDuration
          : 0;
      this.keyCompensationSemitones =
        typeof source.keyCompensationSemitones === 'number' &&
        Number.isFinite(source.keyCompensationSemitones)
          ? Math.max(-6, Math.min(5, Math.trunc(source.keyCompensationSemitones)))
          : 0;

      this.resetAllChannelSystemParams();
      this.sequencer.skipToFirstNoteOn = false;
      this.sequencer.loopCount = 0;

      const prevDur = this.sequencer.duration;
      const songReady = new Promise<void>((resolve) => {
        let settled = false;
        let pollId: ReturnType<typeof setInterval> | null = null;
        const done = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (pollId !== null) clearInterval(pollId);
          if (this.pendingSongReady === done) this.pendingSongReady = null;
          resolve();
        };
        const timer = setTimeout(done, 1500);
        this.pendingSongReady = done;
        pollId = setInterval(() => {
          const d = this.sequencer?.duration ?? 0;
          if (Number.isFinite(d) && d > 0 && (d !== prevDur || this.activeMidiUrl() === source.midiUrl)) {
            done();
          }
        }, 15);
      });

      this.sequencer.loadNewSongList([{ binary }]);
      this.sequencer.skipToFirstNoteOn = false;
      await songReady;
      if (seq !== this.loadSeq || uSeq !== this.usageSeq || !this.synth || !this.sequencer) return;

      this.syncDurationFromSequencer();
      if (this.duration() <= 0 && this.fallbackDuration > 0) {
        this.duration.set(this.fallbackDuration);
      }

      const startSec = this.clampTime(initialSeekSeconds);
      this.activeMidiUrl.set(source.midiUrl);
      this.isLoaded.set(true);

      this.applyTempo();
      this.applyTransposition();
      this.applySynthEffects();
      this.applyMelodyProgram();

      if (autoPlay) {
        if (this.context && this.context.state === 'suspended') {
          await this.context.resume();
        }
        if (seq !== this.loadSeq || uSeq !== this.usageSeq || sSeq !== this.seekSeq || !this.sequencer) {
          return;
        }

        this.deferredStartSeconds = null;
        this.needsInitialStart = false;
        this.unlockNonMelodyPresets();
        this.setPendingSeek(startSec);
        this.currentTime.set(startSec);

        if (startSec > 0.05) {
          this.sequencer.currentTime = startSec;
        }
        this.sequencer.play();
        this.applyMixVolumes(true);

        this.unpauseRetries = 0;
        this.lastUnpauseAttemptMs = performance.now();
        this.isPlaying.set(true);
        this.startClock();

        setTimeout(() => {
          if (sSeq !== this.seekSeq || !this.isLoaded() || this.synthUsage !== 'sequencer') return;
          if (this.isPlaying() && this.sequencer?.paused) {
            this.sequencer.play();
          }
          this.applyTransposition();
          this.applyMelodyProgram();
          this.applyMixVolumes();
        }, 80);
      } else {
        this.sequencer.pause();
        this.synth.stopAll(true);
        this.deferredStartSeconds = startSec > 0.05 ? startSec : null;
        this.needsInitialStart = true;
        this.setPendingSeek(startSec);
        if (startSec > 0.05) {
          this.sequencer.currentTime = startSec;
          this.sequencer.pause();
          this.synth.stopAll(true);
        }
        this.currentTime.set(startSec);
        this.applyMixVolumes();
      }
    } finally {
      if (seq === this.loadSeq) {
        this.isLoading.set(false);
      }
    }
  }

  setMelodyChannels(channels: readonly number[]): void {
    const next = new Set<number>();
    for (const ch of channels) {
      if (Number.isInteger(ch) && ch >= 0 && ch <= 15 && ch !== 9) {
        next.add(ch);
      }
    }
    this.melodyChannels = next;
    if (this.activeSource) {
      this.activeSource = {
        ...this.activeSource,
        melodyChannel: next.size ? Array.from(next)[0] : null,
        melodyChannels: Array.from(next),
      };
    }
    if (this.savedMainPlayerState) {
      this.savedMainPlayerState = {
        ...this.savedMainPlayerState,
        source: {
          ...this.savedMainPlayerState.source,
          melodyChannel: next.size ? Array.from(next)[0] : null,
          melodyChannels: Array.from(next),
        },
      };
    }
    if (this.synthUsage === 'sequencer' && this.synth && this.isLoaded() && !this.layerPreviewActive()) {
      for (let ch = 0; ch < this.synth.midiChannels.length; ch++) {
        if (!this.melodyChannels.has(ch)) {
          this.synth.midiChannels[ch]?.setSystemParameter('presetLock', false);
        }
      }
      this.applyMelodyProgram();
      this.applyMixVolumes();
    }
  }

  setMutedChannels(channels: readonly number[]): void {
    const next = normalizeMutedChannels(channels);
    this.mutedChannels = next;
    if (this.activeSource) {
      this.activeSource = {
        ...this.activeSource,
        mutedChannels: Array.from(next),
      };
    }
    if (this.savedMainPlayerState) {
      this.savedMainPlayerState = {
        ...this.savedMainPlayerState,
        source: {
          ...this.savedMainPlayerState.source,
          mutedChannels: Array.from(next),
        },
      };
    }
    if (this.synthUsage === 'sequencer' && this.synth && this.isLoaded() && !this.layerPreviewActive()) {
      this.applyMixVolumes();
    }
  }

  activateSequencerMode(): void {
    this.usageSeq++;
    this.seekSeq++;
    this.stopGuideNotes();
    this.synthUsage = 'sequencer';
    if (!this.synth) return;
    this.resetAllChannelSystemParams();
    this.applyTempo();
    this.applyTransposition();
    this.applySynthEffects();
    this.applyMelodyProgram();
    this.applyMixVolumes();
  }

  async playAt(seconds: number): Promise<void> {
    if (!this.sequencer || !this.isLoaded()) return;
    this.stopRecapFanfare();
    const seq = ++this.seekSeq;
    const target = this.clampTime(seconds);
    this.deferredStartSeconds = null;
    this.needsInitialStart = false;

    if (this.synthUsage !== 'sequencer') {
      this.activateSequencerMode();
    }
    if (this.context && this.context.state === 'suspended') {
      await this.context.resume();
    }
    if (seq !== this.seekSeq || !this.sequencer || !this.isLoaded()) return;

    this.unlockNonMelodyPresets();
    this.setPendingSeek(target);
    this.currentTime.set(target);

    if (target > 0.05) {
      this.sequencer.currentTime = target;
    }
    this.sequencer.play();

    this.applyTempo();
    this.applyTransposition();
    this.applySynthEffects();
    this.applyMelodyProgram();
    this.applyMixVolumes(true);

    this.syncDurationFromSequencer();
    this.unpauseRetries = 0;
    this.lastUnpauseAttemptMs = performance.now();
    this.isPlaying.set(true);
    this.startClock();

    setTimeout(() => {
      if (seq !== this.seekSeq || !this.isLoaded() || this.synthUsage !== 'sequencer') return;
      if (this.isPlaying() && this.sequencer?.paused) {
        this.sequencer.play();
      }
      this.applyTransposition();
      this.applyMelodyProgram();
      this.applyMixVolumes();
    }, 80);
  }

  async play(): Promise<void> {
    if (!this.sequencer || !this.isLoaded()) return;
    if (this.deferredStartSeconds !== null || this.needsInitialStart) {
      const target = this.deferredStartSeconds ?? 0;
      this.deferredStartSeconds = null;
      this.needsInitialStart = false;
      await this.playAt(target);
      return;
    }
    this.seekSeq++;
    if (this.synthUsage !== 'sequencer') {
      this.activateSequencerMode();
    } else {
      this.applyTempo();
      this.applyTransposition();
      this.applySynthEffects();
      this.applyMelodyProgram();
      this.applyMixVolumes();
    }
    if (this.context && this.context.state === 'suspended') {
      await this.context.resume();
    }
    this.sequencer.play();
    this.syncDurationFromSequencer();
    this.unpauseRetries = 0;
    this.lastUnpauseAttemptMs = performance.now();
    this.isPlaying.set(true);
    this.startClock();
  }

  pause(): void {
    this.seekSeq++;
    this.stopClock();
    if (this.sequencer && this.isLoaded()) {
      const live = this.getLiveCurrentTime();
      this.sequencer.pause();
      this.synth?.stopAll(false);
      this.currentTime.set(live);
    }
    this.isPlaying.set(false);
  }

  seek(seconds: number): void {
    if (!this.sequencer || !this.isLoaded()) return;
    const seq = ++this.seekSeq;
    const clamped = this.clampTime(seconds);
    const wasPlaying = this.isPlaying();

    this.unlockNonMelodyPresets();
    this.setPendingSeek(clamped);
    this.deferredStartSeconds = wasPlaying ? null : clamped;
    this.needsInitialStart = false;

    this.sequencer.currentTime = clamped;
    if (wasPlaying) {
      if (this.sequencer.paused) this.sequencer.play();
    } else {
      this.sequencer.pause();
      this.synth?.stopAll(true);
    }
    if (this.synthUsage === 'sequencer') {
      this.applyMixVolumes();
      this.applyTransposition();
      this.applyMelodyProgram();
    }
    this.currentTime.set(clamped);
    if (!this.layerPreviewActive()) {
      this.timeUpdated.next(clamped);
    }

    setTimeout(() => {
      if (seq !== this.seekSeq || !this.isLoaded() || this.synthUsage !== 'sequencer') return;
      if (this.isPlaying()) {
        if (this.sequencer?.paused) this.sequencer.play();
      } else {
        this.sequencer?.pause();
        this.synth?.stopAll(true);
      }
      this.applyMixVolumes();
      this.applyTransposition();
      this.applyMelodyProgram();
    }, 55);
  }

  setMelodyVolume(volume: number): void {
    this.melodyVolume = Math.max(0, Math.min(1, volume));
    if (this.synthUsage === 'sequencer' && !this.layerPreviewActive()) {
      this.applyMixVolumes();
    }
  }

  setBackingVolume(volume: number): void {
    this.backingVolume = Math.max(0, Math.min(1, volume));
    if (this.synthUsage === 'sequencer' && !this.layerPreviewActive()) {
      this.applyMixVolumes();
    }
  }

  setSemitoneShift(semitones: number): void {
    this.semitoneShift = Number.isFinite(semitones) ? Math.max(-12, Math.min(12, semitones)) : 0;
    if (this.synthUsage === 'sequencer' && !this.layerPreviewActive()) {
      this.applyTransposition();
    }
  }

  setTempo(rate: number): void {
    this.tempo = Number.isFinite(rate) ? Math.max(0.5, Math.min(2.0, rate)) : 1;
    if (!this.layerPreviewActive()) {
      this.applyTempo();
    }
  }

  setGainTrimDb(db: number): void {
    const clamped = Number.isFinite(db) ? Math.round(Math.max(-6, Math.min(6, db)) * 2) / 2 : 0;
    this.gainTrimDb.set(clamped);
    writeStorage(MIDI_GAIN_TRIM_KEY, String(clamped));
    if (this.synthUsage === 'sequencer') {
      this.applyMixVolumes();
    } else {
      this.setGuideVolume(this.guideGain);
    }
  }

  setReverbGain(level: number): void {
    const clamped = Number.isFinite(level)
      ? Math.round(Math.max(0, Math.min(2, level)) * 20) / 20
      : 1;
    this.reverbGain.set(clamped);
    writeStorage(MIDI_REVERB_GAIN_KEY, String(clamped));
    this.applySynthEffects();
  }

  setChorusGain(level: number): void {
    const clamped = Number.isFinite(level)
      ? Math.round(Math.max(0, Math.min(2, level)) * 20) / 20
      : 1;
    this.chorusGain.set(clamped);
    writeStorage(MIDI_CHORUS_GAIN_KEY, String(clamped));
    this.applySynthEffects();
  }

  setMelodyProgramOverride(program: number | null): void {
    const next =
      typeof program === 'number' && Number.isFinite(program) && program >= 0 && program <= 127
        ? Math.trunc(program)
        : null;
    this.melodyProgramOverride.set(next);
    writeStorage(MIDI_PROGRAM_OVERRIDE_KEY, next === null ? 'auto' : String(next));
    if (this.synthUsage === 'sequencer' && !this.layerPreviewActive()) {
      this.applyMelodyProgram(true);
    }
  }

  async prepareGuideSynth(
    audioContext: AudioContext,
    destination: AudioNode,
    program: number,
    volume: number,
  ): Promise<boolean> {
    const uSeq = ++this.usageSeq;
    try {
      await this.ensureSynth(audioContext, destination, false);
      if (uSeq !== this.usageSeq || !this.synth) return false;
      this.sequencer?.pause();
      this.synthUsage = 'guide';
      this.guideProgram = Math.max(0, Math.min(127, Math.trunc(program)));
      this.guideGain = Math.max(0, Math.min(1, volume));
      this.resetAllChannelSystemParams();
      this.synth.stopAll(true);
      this.applyGuideSynthState();
      return true;
    } catch (error) {
      console.warn('Could not initialize SoundFont for guide melody:', error);
      return false;
    }
  }

  setGuideProgram(program: number): void {
    this.guideProgram = Math.max(0, Math.min(127, Math.trunc(program)));
    if (this.synthUsage === 'guide' && this.synth) {
      const ch = this.synth.midiChannels[GUIDE_CHANNEL];
      ch?.setSystemParameter('presetLock', false);
      this.synth.programChange(GUIDE_CHANNEL, this.guideProgram);
      ch?.setSystemParameter('presetLock', true);
    }
  }

  setGuideVolume(volume: number): void {
    this.guideGain = Math.max(0, Math.min(1, volume));
    if (this.synthUsage === 'guide' && this.outputGain) {
      const target = this.guideGain * GUIDE_SYNTH_BASE_GAIN * 10 ** (this.gainTrimDb() / 20);
      this.rampOutputGainTo(target);
    }
  }

  playGuideNoteOn(midiNote: number, velocity = 96): void {
    if (this.synthUsage !== 'guide' || !this.synth) return;
    const note = Math.max(24, Math.min(108, Math.round(midiNote)));
    const vel = Math.max(24, Math.min(127, Math.round(velocity)));
    this.activeGuideNotes.add(note);
    this.synth.noteOn(GUIDE_CHANNEL, note, vel);
  }

  playGuideNoteOff(midiNote: number): void {
    if (!this.synth) return;
    const note = Math.max(24, Math.min(108, Math.round(midiNote)));
    this.activeGuideNotes.delete(note);
    if (this.synthUsage === 'guide') {
      this.synth.noteOff(GUIDE_CHANNEL, note);
    }
  }

  stopGuideNotes(): void {
    if (this.synthUsage === 'guide' && this.synth) {
      for (const note of this.activeGuideNotes) {
        this.synth.noteOff(GUIDE_CHANNEL, note);
      }
      this.synth.stopAll(false);
    }
    this.activeGuideNotes.clear();
  }

  /**
   * Plays a brief musical celebration/recap fanfare using the active SoundFont.
   * Safe to call even if no SoundFont is installed; fails silently and never blocks UI.
   */
  async playRecapFanfare(
    rank: 'S' | 'A' | 'B' | 'C' | 'D' | 'free',
    isNewBest: boolean,
    audioContext: AudioContext,
    destination: AudioNode,
  ): Promise<void> {
    this.stopRecapFanfare();
    if (this.isPlaying()) return;
    const seq = ++this.fanfareSeq;

    const pattern: {
      program: number;
      events: Array<{ atMs: number; durMs: number; note: number; vel: number }>;
    } = (() => {
      if (rank === 'S' || isNewBest) {
        return {
          program: 11, // Vibraphone sparkle
          events: [
            { atMs: 0, durMs: 420, note: 60, vel: 88 },
            { atMs: 90, durMs: 420, note: 64, vel: 92 },
            { atMs: 180, durMs: 460, note: 67, vel: 96 },
            { atMs: 270, durMs: 520, note: 72, vel: 102 },
            { atMs: 380, durMs: 1300, note: 76, vel: 96 },
            { atMs: 380, durMs: 1300, note: 79, vel: 92 },
            { atMs: 440, durMs: 1240, note: 84, vel: 98 },
          ],
        };
      }
      if (rank === 'A') {
        return {
          program: 0, // Acoustic Grand Piano
          events: [
            { atMs: 0, durMs: 480, note: 60, vel: 82 },
            { atMs: 110, durMs: 480, note: 64, vel: 86 },
            { atMs: 220, durMs: 520, note: 67, vel: 90 },
            { atMs: 340, durMs: 1150, note: 71, vel: 88 },
            { atMs: 340, durMs: 1150, note: 76, vel: 86 },
          ],
        };
      }
      if (rank === 'B') {
        return {
          program: 4, // Electric Piano
          events: [
            { atMs: 0, durMs: 480, note: 60, vel: 78 },
            { atMs: 130, durMs: 520, note: 64, vel: 82 },
            { atMs: 260, durMs: 1050, note: 67, vel: 85 },
          ],
        };
      }
      return {
        program: 8, // Celesta warm chime
        events: [
          { atMs: 0, durMs: 520, note: 60, vel: 72 },
          { atMs: 150, durMs: 920, note: 67, vel: 76 },
        ],
      };
    })();

    try {
      const ok = await this.prepareGuideSynth(audioContext, destination, pattern.program, 0.62);
      if (!ok || seq !== this.fanfareSeq || this.isPlaying()) return;
      if (audioContext.state === 'suspended') {
        await audioContext.resume().catch(() => undefined);
      }
      if (seq !== this.fanfareSeq || this.isPlaying()) return;

      for (const ev of pattern.events) {
        const onTimer = setTimeout(() => {
          if (seq !== this.fanfareSeq || this.synthUsage !== 'guide') return;
          this.playGuideNoteOn(ev.note, ev.vel);
        }, ev.atMs);
        const offTimer = setTimeout(() => {
          if (seq !== this.fanfareSeq) return;
          this.playGuideNoteOff(ev.note);
        }, ev.atMs + ev.durMs);
        this.fanfareTimers.push(onTimer, offTimer);
      }
    } catch {
      // Fail silently if SoundFont is unavailable.
    }
  }

  stopRecapFanfare(): void {
    this.fanfareSeq++;
    if (this.fanfareTimers.length) {
      for (const id of this.fanfareTimers) clearTimeout(id);
      this.fanfareTimers = [];
    }
    this.stopGuideNotes();
  }

  /**
   * Starts or resumes a multi-layer MIDI preview for the Metadata Editor.
   * Snapshots any active main-player MIDI song so closing preview restores it cleanly.
   */
  async startLayerPreview(
    midiUrl: string,
    mutedChannels: ReadonlySet<number>,
    soloChannel: number | null,
    audioContext: AudioContext,
    destination: AudioNode,
    seekSeconds?: number,
  ): Promise<void> {
    this.previewMutedChannels = new Set(mutedChannels);
    this.previewSoloChannel = soloChannel;

    if (!this.layerPreviewActive()) {
      if (this.isLoaded() && this.activeSource && this.context && this.lastDestination) {
        this.savedMainPlayerState = {
          source: { ...this.activeSource },
          currentTime: this.getLiveCurrentTime(),
          audioContext: this.context,
          destination: this.lastDestination,
        };
      }
      this.layerPreviewActive.set(true);
    }

    const session = this.previewSessionSeq;
    const needsLoad = !this.isLoaded() || this.activeMidiUrl() !== midiUrl;

    if (needsLoad) {
      if (!this.previewLoadInflight) {
        const startAt =
          typeof seekSeconds === 'number' && Number.isFinite(seekSeconds)
            ? Math.max(0, seekSeconds)
            : 0;
        const req = this.loadMidiInternal(
          { midiUrl, melodyChannel: null, melodyChannels: [], mutedChannels: [] },
          audioContext,
          destination,
          startAt,
          true,
        ).finally(() => {
          if (this.previewLoadInflight === req) {
            this.previewLoadInflight = null;
          }
        });
        this.previewLoadInflight = req;
      }
      await this.previewLoadInflight;
      if (session !== this.previewSessionSeq || !this.layerPreviewActive()) return;
      if (
        typeof seekSeconds === 'number' &&
        Number.isFinite(seekSeconds) &&
        Math.abs(this.currentTime() - seekSeconds) > 0.4
      ) {
        this.seek(seekSeconds);
      }
      this.applyMixVolumes();
      return;
    }

    if (typeof seekSeconds === 'number' && Number.isFinite(seekSeconds)) {
      this.seek(seekSeconds);
    }
    this.applyMixVolumes();
    if (!this.isPlaying()) {
      const startAt =
        typeof seekSeconds === 'number' && Number.isFinite(seekSeconds)
          ? seekSeconds
          : this.currentTime() > 0.1
            ? this.currentTime()
            : 0;
      await this.playAt(startAt);
    }
  }

  /** Live-updates muted/soloed channels during an active Metadata Editor layer preview. */
  updateLayerPreviewMix(
    mutedChannels: ReadonlySet<number>,
    soloChannel: number | null,
  ): void {
    this.previewMutedChannels = new Set(mutedChannels);
    this.previewSoloChannel = soloChannel;
    if (!this.synth || !this.layerPreviewActive()) return;
    this.applyMixVolumes();
  }

  async toggleLayerPreviewPlayPause(
    midiUrl: string,
    mutedChannels: ReadonlySet<number>,
    soloChannel: number | null,
    audioContext: AudioContext,
    destination: AudioNode,
  ): Promise<void> {
    this.previewMutedChannels = new Set(mutedChannels);
    this.previewSoloChannel = soloChannel;
    if (this.layerPreviewActive() && this.isPlaying()) {
      this.pause();
      return;
    }
    await this.startLayerPreview(midiUrl, mutedChannels, soloChannel, audioContext, destination);
  }

  seekLayerPreview(
    seconds: number,
    mutedChannels: ReadonlySet<number>,
    soloChannel: number | null,
  ): void {
    this.previewMutedChannels = new Set(mutedChannels);
    this.previewSoloChannel = soloChannel;
    if (!this.layerPreviewActive() || !this.isLoaded() || this.previewLoadInflight) return;
    this.seek(seconds);
  }

  stopLayerPreview(): void {
    this.previewSessionSeq++;
    this.previewLoadInflight = null;
    this.previewMutedChannels.clear();
    this.previewSoloChannel = null;

    if (!this.layerPreviewActive()) return;
    this.layerPreviewActive.set(false);
    this.pause();

    const saved = this.savedMainPlayerState;
    this.savedMainPlayerState = null;

    if (saved) {
      if (this.activeMidiUrl() === saved.source.midiUrl && this.isLoaded()) {
        // Same MIDI file: restore main player state instantaneously without reloading binary.
        this.activeSource = saved.source;
        this.melodyChannels = normalizeMelodyChannels(saved.source);
        this.mutedChannels = normalizeMutedChannels(saved.source.mutedChannels);
        this.keyCompensationSemitones =
          typeof saved.source.keyCompensationSemitones === 'number' &&
          Number.isFinite(saved.source.keyCompensationSemitones)
            ? Math.max(-6, Math.min(5, Math.trunc(saved.source.keyCompensationSemitones)))
            : 0;
        this.applyTempo();
        this.applyTransposition();
        this.applyMelodyProgram();
        this.seek(saved.currentTime);
        this.applyMixVolumes();
      } else {
        this.activeSource = saved.source;
        void this.loadMidiInternal(
          saved.source,
          saved.audioContext,
          saved.destination,
          saved.currentTime,
          false,
        ).catch(() => undefined);
      }
      return;
    }

    this.unload();
  }

  async reloadSoundFont(): Promise<void> {
    if (!this.synth?.soundBankManager) return;
    const { id, buffer } = await this.soundFonts.ensureActiveSoundFontBuffer();
    if (this.loadedSoundFontId() === id) return;
    const copy = buffer.slice(0);
    if (this.loadedSoundFontId() && this.synth.soundBankManager.deleteSoundBank) {
      await this.synth.soundBankManager.deleteSoundBank('main').catch(() => undefined);
    }
    await this.synth.soundBankManager.addSoundBank(copy, 'main');
    if (this.synth.isReady) {
      await this.synth.isReady;
    }
    this.loadedSoundFontId.set(id);
    this.baselineUpdatedForUrl = null;
    if (this.synthUsage === 'guide') {
      this.applyGuideSynthState();
    } else if (this.isLoaded()) {
      const url = this.activeMidiUrl();
      if (url) this.restoreInitialAutoLevel(url);
      this.applyMelodyProgram();
      this.applyMixVolumes();
    }
  }

  unload(): void {
    this.loadSeq++;
    this.usageSeq++;
    this.seekSeq++;
    this.previewSessionSeq++;
    this.previewLoadInflight = null;
    this.layerPreviewActive.set(false);
    this.savedMainPlayerState = null;
    this.activeSource = null;
    this.pendingSeekTarget = null;
    this.pendingSeekUntilMs = 0;
    this.deferredStartSeconds = null;
    this.needsInitialStart = false;
    this.baselineUpdatedForUrl = null;
    this.pendingSongReady?.();
    this.pendingSongReady = null;
    this.stopClock();
    this.stopRecapFanfare();
    this.stopGuideNotes();
    if (this.sequencer) {
      try {
        this.sequencer.pause();
      } catch {
        // ignore
      }
    }
    try {
      this.synth?.stopAll(true);
    } catch {
      // ignore
    }
    this.isPlaying.set(false);
    this.isLoaded.set(false);
    this.isLoading.set(false);
    this.activeMidiUrl.set(null);
    this.autoLevelDb.set(0);
    this.melodyChannels.clear();
    this.mutedChannels.clear();
    this.keyCompensationSemitones = 0;
    this.fallbackDuration = 0;
    this.currentTime.set(0);
    this.duration.set(0);
  }

  getLiveCurrentTime(): number {
    if (!this.sequencer || !this.isLoaded()) return this.currentTime();
    const raw = this.sequencer.currentTime;
    const live = Number.isFinite(raw) ? Math.max(0, raw) : this.currentTime();

    if (this.pendingSeekTarget !== null) {
      const now = performance.now();
      if (Math.abs(live - this.pendingSeekTarget) <= 0.45) {
        this.pendingSeekTarget = null;
        this.pendingSeekUntilMs = 0;
        return live;
      }
      if (now < this.pendingSeekUntilMs) {
        return this.pendingSeekTarget;
      }
      this.pendingSeekTarget = null;
      this.pendingSeekUntilMs = 0;
    }
    return live;
  }

  private restoreInitialAutoLevel(midiUrl: string): void {
    if (!this.autoLevelEnabled()) {
      this.autoLevelDb.set(0);
      return;
    }
    const perSong = this.loudnessCache.get(this.loudnessKey(midiUrl));
    if (perSong !== undefined) {
      this.autoLevelDb.set(perSong);
      return;
    }
    const sfBaseline = this.soundFontBaselines.get(this.loadedSoundFontId() ?? 'default') ?? 0;
    this.autoLevelDb.set(sfBaseline);
  }

  private loudnessKey(midiUrl: string): string {
    const sfId = this.loadedSoundFontId() ?? 'default';
    return `${sfId}|${midiUrl.split('?')[0]}`;
  }

  private setOutputGainImmediate(value: number): void {
    if (!this.outputGain) return;
    const param = this.outputGain.gain;
    const now = this.outputGain.context.currentTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(value, now);
  }

  private rampOutputGainTo(
    target: number,
    fromZero = false,
    smoothAuto = false,
    fastAuto = false,
  ): void {
    if (!this.outputGain) return;
    const param = this.outputGain.gain;
    const now = this.outputGain.context.currentTime;
    if (smoothAuto && !fromZero) {
      const tc = fastAuto ? AUTO_LEVEL_FAST_TIME_CONSTANT_S : AUTO_LEVEL_SLOW_TIME_CONSTANT_S;
      param.setTargetAtTime(target, now, tc);
      return;
    }
    if (fromZero) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(0, now);
      param.setTargetAtTime(target, now, 0.015);
      return;
    }
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(now);
    } else {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
    }
    param.linearRampToValueAtTime(target, now + GAIN_RAMP_SECONDS);
  }

  private clampTime(seconds: number): number {
    const dur = this.duration() > 0 ? this.duration() : this.fallbackDuration;
    const maxTarget = dur > 0.12 ? dur - 0.08 : dur;
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return maxTarget > 0 ? Math.min(seconds, maxTarget) : seconds;
  }

  private setPendingSeek(target: number): void {
    if (target > 0.05) {
      this.pendingSeekTarget = target;
      this.pendingSeekUntilMs = performance.now() + SEEK_SETTLE_WINDOW_MS;
    } else {
      this.pendingSeekTarget = null;
      this.pendingSeekUntilMs = 0;
    }
  }

  private unlockNonMelodyPresets(): void {
    if (!this.synth || this.synthUsage !== 'sequencer') return;
    if (this.layerPreviewActive()) {
      for (let ch = 0; ch < this.synth.midiChannels.length; ch++) {
        this.synth.midiChannels[ch]?.setSystemParameter('presetLock', false);
      }
      return;
    }
    const override = this.melodyProgramOverride();
    for (let ch = 0; ch < this.synth.midiChannels.length; ch++) {
      const keepLocked = override !== null && this.melodyChannels.has(ch);
      this.synth.midiChannels[ch]?.setSystemParameter('presetLock', keepLocked);
    }
  }

  private async fetchMidiBinary(midiUrl: string): Promise<ArrayBuffer> {
    const cached = this.midiBinaryCache.get(midiUrl);
    if (cached) {
      this.midiBinaryCache.delete(midiUrl);
      this.midiBinaryCache.set(midiUrl, cached);
      return cached;
    }

    const inflight = this.midiFetchInflight.get(midiUrl);
    if (inflight) return inflight;

    const req = fetch(midiUrl)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Could not fetch MIDI/KAR file (${res.status}).`);
        }
        const buf = await res.arrayBuffer();
        if (this.midiBinaryCache.size >= MAX_CACHED_MIDI_BINARIES) {
          const oldest = this.midiBinaryCache.keys().next().value;
          if (oldest) this.midiBinaryCache.delete(oldest);
        }
        this.midiBinaryCache.set(midiUrl, buf);
        return buf;
      })
      .finally(() => {
        this.midiFetchInflight.delete(midiUrl);
      });

    this.midiFetchInflight.set(midiUrl, req);
    return req;
  }

  private ensureSynth(
    audioContext: AudioContext,
    destination: AudioNode,
    silentInit: boolean,
  ): Promise<void> {
    if (this.synth && this.context === audioContext) {
      if (this.outputGain) {
        try {
          this.outputGain.disconnect();
        } catch {
          // ignore
        }
        this.outputGain.connect(destination);
      }
      return this.reloadSoundFont();
    }

    if (this.synthInitPromise && this.context === audioContext) {
      return this.synthInitPromise.then(() => {
        if (this.outputGain) {
          try {
            this.outputGain.disconnect();
          } catch {
            // ignore
          }
          this.outputGain.connect(destination);
        }
      });
    }

    const initTask = (async () => {
      if (this.context !== audioContext) {
        this.disposeSynthNodes();
        this.context = audioContext;
        this.workletLoaded = false;
      }

      if (!this.workletLoaded) {
        await audioContext.audioWorklet.addModule(WORKLET_URL);
        this.workletLoaded = true;
      }

      if (!this.synth) {
        const lib = (await import('spessasynth_lib')) as unknown as SpessaModuleLike;
        const synth = new lib.WorkletSynthesizer(audioContext);

        const compressor = audioContext.createDynamicsCompressor();
        compressor.threshold.value = -20;
        compressor.knee.value = 12;
        compressor.ratio.value = 3;
        compressor.attack.value = 0.012;
        compressor.release.value = 0.22;

        const gain = audioContext.createGain();
        gain.gain.value = silentInit ? 0 : MIDI_SEQUENCER_BASE_GAIN;

        synth.connect(compressor);
        compressor.connect(gain);
        gain.connect(destination);

        this.synth = synth;
        this.busCompressor = compressor;
        this.outputGain = gain;

        if (synth.isReady) {
          await synth.isReady;
        }
        await this.reloadSoundFont();

        const seq = new lib.Sequencer(synth, { skipToFirstNoteOn: false, autoPlay: false });
        seq.skipToFirstNoteOn = false;
        seq.loopCount = 0;
        if (seq.eventHandler?.addEvent) {
          seq.eventHandler.addEvent('songChange', 'kanta-midi-song-change', () => {
            this.syncDurationFromSequencer();
            if (this.synthUsage === 'sequencer') {
              this.applySynthEffects();
              this.applyTransposition();
              this.applyMelodyProgram();
              this.applyMixVolumes();
            }
            this.pendingSongReady?.();
          });
          seq.eventHandler.addEvent('songEnded', 'kanta-midi-ended', () => {
            this.handleSongEnded();
          });
        }

        this.sequencer = seq;
      } else {
        if (this.outputGain) {
          try {
            this.outputGain.disconnect();
          } catch {
            // ignore
          }
          this.outputGain.connect(destination);
        }
        await this.reloadSoundFont();
      }
    })().finally(() => {
      if (this.synthInitPromise === initTask) {
        this.synthInitPromise = null;
      }
    });

    this.synthInitPromise = initTask;
    return initTask;
  }

  private applyGuideSynthState(): void {
    if (!this.synth) return;
    this.applySynthEffects();
    const channels = this.synth.midiChannels;
    for (let ch = 0; ch < channels.length; ch++) {
      const chObj = channels[ch];
      if (!chObj) continue;
      chObj.setSystemParameter('presetLock', false);
      chObj.setSystemParameter('keyShift', 0);
      chObj.setSystemParameter('gain', ch === GUIDE_CHANNEL ? 1 : 0);
      chObj.setSystemParameter('isMuted', ch !== GUIDE_CHANNEL);
    }
    this.synth.programChange(GUIDE_CHANNEL, this.guideProgram);
    channels[GUIDE_CHANNEL]?.setSystemParameter('presetLock', true);
    this.synth.controllerChange(GUIDE_CHANNEL, CC_CHANNEL_VOLUME, 127);
    this.synth.controllerChange(GUIDE_CHANNEL, CC_EXPRESSION, 127);
    this.setGuideVolume(this.guideGain);
  }

  private syncDurationFromSequencer(): void {
    if (!this.sequencer) return;
    const dur = this.sequencer.duration;
    if (Number.isFinite(dur) && dur > 0 && Math.abs(dur - this.duration()) > 0.05) {
      this.duration.set(dur);
      if (!this.layerPreviewActive()) {
        this.durationUpdated.next(dur);
      }
    }
  }

  private handleSongEnded(): void {
    if (!this.isPlaying() || this.synthUsage !== 'sequencer') return;
    if (this.pendingSeekTarget !== null && performance.now() < this.pendingSeekUntilMs) return;
    this.stopClock();
    this.isPlaying.set(false);
    if (this.layerPreviewActive()) {
      // Preview reached end: reset cleanly to 0 without advancing the main karaoke queue.
      this.currentTime.set(0);
      this.deferredStartSeconds = 0;
      return;
    }
    this.currentTime.set(this.duration());
    this.trackEnded.next();
  }

  private startClock(): void {
    this.stopClock();
    const tick = (): void => {
      if (!this.isPlaying() || !this.sequencer) return;
      if (this.duration() <= 0) {
        this.syncDurationFromSequencer();
      }
      const t = this.getLiveCurrentTime();
      if (Math.abs(t - this.currentTime()) >= 0.025) {
        this.currentTime.set(t);
        if (!this.layerPreviewActive()) {
          this.timeUpdated.next(t);
        }
      }

      const dur = this.duration();
      const atTrackEnd = this.pendingSeekTarget === null && dur > 0 && t >= dur - 0.05;

      if (atTrackEnd && this.sequencer.paused) {
        this.handleSongEnded();
        return;
      }

      if (this.sequencer.paused && !atTrackEnd && this.unpauseRetries < 12) {
        const now = performance.now();
        if (now - this.lastUnpauseAttemptMs >= 100) {
          this.unpauseRetries++;
          this.lastUnpauseAttemptMs = now;
          if (this.context && this.context.state === 'suspended') {
            void this.context.resume();
          }
          this.sequencer.play();
          this.applyMixVolumes();
        }
      } else if (!this.sequencer.paused) {
        this.unpauseRetries = 0;
      }

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopClock(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private resetAllChannelSystemParams(): void {
    if (!this.synth) return;
    const channels = this.synth.midiChannels;
    for (let ch = 0; ch < channels.length; ch++) {
      const chObj = channels[ch];
      if (!chObj) continue;
      chObj.setSystemParameter('presetLock', false);
      chObj.setSystemParameter('isMuted', false);
      chObj.setSystemParameter('gain', 1);
      chObj.setSystemParameter('keyShift', 0);
      chObj.lockController?.(CC_CHANNEL_VOLUME, false);
      chObj.lockController?.(CC_EXPRESSION, false);
    }
  }

  private applyMixVolumes(fromZero = false, smoothAuto = false, fastAuto = false): void {
    const trimFactor = 10 ** (this.gainTrimDb() / 20);

    // Editor layer preview owns channel mute/solo directly so timers/seeks never undo it.
    if (this.layerPreviewActive()) {
      this.rampOutputGainTo(MIDI_SEQUENCER_BASE_GAIN * trimFactor, fromZero, false, false);
      if (!this.synth) return;
      const channels = this.synth.midiChannels;
      for (let ch = 0; ch < channels.length; ch++) {
        const chObj = channels[ch];
        if (!chObj) continue;
        const audible =
          this.previewSoloChannel !== null
            ? ch === this.previewSoloChannel
            : !this.previewMutedChannels.has(ch);
        chObj.setSystemParameter('isMuted', !audible);
        chObj.setSystemParameter('gain', audible ? 1 : 0);
      }
      return;
    }

    const autoLevelFactor = 10 ** (this.effectiveAutoLevelDb() / 20);
    const backingMuted = this.backingVolume <= 0.005;
    const hasMelody = this.melodyChannels.size > 0;
    const melodyMuted = hasMelody && this.melodyVolume <= 0.005;

    const targetOutGain =
      backingMuted && (!hasMelody || melodyMuted)
        ? 0
        : MIDI_SEQUENCER_BASE_GAIN * trimFactor * autoLevelFactor;
    this.rampOutputGainTo(targetOutGain, fromZero, smoothAuto, fastAuto);

    if (!this.synth) return;

    const channels = this.synth.midiChannels;
    for (let ch = 0; ch < channels.length; ch++) {
      const chObj = channels[ch];
      if (!chObj) continue;
      if (this.mutedChannels.has(ch)) {
        chObj.setSystemParameter('isMuted', true);
        chObj.setSystemParameter('gain', 0);
      } else if (this.melodyChannels.has(ch)) {
        chObj.setSystemParameter('isMuted', melodyMuted);
        chObj.setSystemParameter('gain', melodyMuted ? 0 : this.melodyVolume);
      } else {
        chObj.setSystemParameter('isMuted', backingMuted);
        chObj.setSystemParameter('gain', backingMuted ? 0 : this.backingVolume);
      }
    }
  }

  private applySynthEffects(): void {
    if (!this.synth) return;
    try {
      this.synth.setSystemParameter('effectsEnabled', true);
      this.synth.setSystemParameter('reverbGain', this.reverbGain());
      this.synth.setSystemParameter('chorusGain', this.chorusGain());
    } catch {
      // Ignore if effects are disabled on this audio context.
    }
  }

  private applyMelodyProgram(reseekIfAuto = false): void {
    if (!this.synth || this.layerPreviewActive() || this.melodyChannels.size === 0) return;
    const override = this.melodyProgramOverride();
    if (override === null) {
      for (const ch of this.melodyChannels) {
        this.synth.midiChannels[ch]?.setSystemParameter('presetLock', false);
      }
      if (reseekIfAuto && this.sequencer && this.isLoaded()) {
        const cur = this.getLiveCurrentTime();
        const wasPlaying = this.isPlaying();
        this.setPendingSeek(cur);
        this.sequencer.currentTime = cur;
        if (wasPlaying) {
          if (this.sequencer.paused) this.sequencer.play();
        } else {
          this.sequencer.pause();
          this.synth.stopAll(true);
        }
      }
      return;
    }

    for (const ch of this.melodyChannels) {
      const chObj = this.synth.midiChannels[ch];
      if (!chObj) continue;
      chObj.setSystemParameter('presetLock', false);
      this.synth.programChange(ch, override);
      chObj.setSystemParameter('presetLock', true);
    }
  }

  private applyTransposition(): void {
    if (!this.synth) return;
    const totalSemis = this.layerPreviewActive()
      ? 0
      : Math.max(-12, Math.min(12, this.semitoneShift + this.keyCompensationSemitones));
    const channels = this.synth.midiChannels;
    for (let ch = 0; ch < channels.length; ch++) {
      if (ch === 9) continue;
      channels[ch]?.setSystemParameter('keyShift', totalSemis);
    }
  }

  private applyTempo(): void {
    if (!this.sequencer) return;
    this.sequencer.playbackRate = this.layerPreviewActive() ? 1 : this.tempo;
  }

  private disposeSynthNodes(): void {
    try {
      this.sequencer?.pause();
    } catch {
      // ignore
    }
    try {
      this.synth?.stopAll(true);
      this.synth?.destroy?.();
    } catch {
      // ignore
    }
    this.busCompressor?.disconnect();
    this.outputGain?.disconnect();
    this.synth = null;
    this.sequencer = null;
    this.busCompressor = null;
    this.outputGain = null;
    this.loadedSoundFontId.set(null);
  }

  private disposeSynth(): void {
    this.unload();
    this.disposeSynthNodes();
  }
}