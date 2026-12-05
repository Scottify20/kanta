import { Injectable, inject, signal } from '@angular/core';
import { Subject } from 'rxjs';

import { SoundFontsService } from './soundfonts.service';

export interface MidiPlaybackSource {
  midiUrl: string;
  /** Primary detected melody channel (0-indexed, 0..15). */
  melodyChannel?: number | null;
  /** All detected/selected melody layer channels (0-indexed, 0..15, excluding percussion ch 9). */
  melodyChannels?: number[] | null;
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

const WORKLET_URL = '/spessasynth_processor.min.js';
const CC_CHANNEL_VOLUME = 7;
const CC_EXPRESSION = 11;
const GUIDE_CHANNEL = 0;
const MAX_CACHED_MIDI_BINARIES = 8;
const SEEK_SETTLE_WINDOW_MS = 550;
const GAIN_RAMP_SECONDS = 0.025;

/** Nominal -3 dB pad aligns typical SoundFont loudness (-14..-15 LUFS) with -18 LUFS ReplayGain studio tracks. */
const MIDI_SEQUENCER_BASE_GAIN = 0.71;
/** Post-ReplayGain reference level so 100% SoundFont Guide Melody sits cleanly over a -18 LUFS instrumental. */
const GUIDE_SYNTH_BASE_GAIN = 0.56;

const MIDI_GAIN_TRIM_KEY = 'kanta.midi.gainTrimDb';
const MIDI_REVERB_GAIN_KEY = 'kanta.midi.reverbGain';
const MIDI_CHORUS_GAIN_KEY = 'kanta.midi.chorusGain';
const MIDI_PROGRAM_OVERRIDE_KEY = 'kanta.midi.melodyProgram';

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

  readonly gainTrimDb = signal(readNumber(MIDI_GAIN_TRIM_KEY, 0, -6, 6));
  readonly reverbGain = signal(readNumber(MIDI_REVERB_GAIN_KEY, 1, 0, 2));
  readonly chorusGain = signal(readNumber(MIDI_CHORUS_GAIN_KEY, 1, 0, 2));
  readonly melodyProgramOverride = signal<number | null>(
    readOptionalInt(MIDI_PROGRAM_OVERRIDE_KEY, 0, 127),
  );

  readonly timeUpdated = new Subject<number>();
  readonly durationUpdated = new Subject<number>();
  readonly trackEnded = new Subject<void>();

  private context: AudioContext | null = null;
  private workletLoaded = false;
  private synth: SpessaSynthLike | null = null;
  private sequencer: SpessaSequencerLike | null = null;
  private outputGain: GainNode | null = null;
  private synthInitPromise: Promise<void> | null = null;

  private readonly midiBinaryCache = new Map<string, ArrayBuffer>();
  private readonly midiFetchInflight = new Map<string, Promise<ArrayBuffer>>();

  private synthUsage: 'sequencer' | 'guide' = 'sequencer';
  private usageSeq = 0;

  private guideGain = 0;
  private guideProgram = 4;
  private activeGuideNotes = new Set<number>();

  private melodyChannels = new Set<number>();
  private melodyVolume = 0;
  private backingVolume = 1;
  private semitoneShift = 0;
  private keyCompensationSemitones = 0;
  private tempo = 1;
  private fallbackDuration = 0;

  /** Guards against SpessaSynth reporting stale 0:00 right after load/seek. */
  private pendingSeekTarget: number | null = null;
  private pendingSeekUntilMs = 0;
  /** Remembered start time when loaded paused so play() resumes cleanly at that position. */
  private deferredStartSeconds: number | null = null;

  private rafId: number | null = null;
  private loadSeq = 0;
  private seekSeq = 0;
  private unpauseRetries = 0;
  private lastUnpauseAttemptMs = 0;
  private pendingSongReady: (() => void) | null = null;

  /** Pre-warms SoundFont + SpessaSynth AudioWorklet + MIDI binary quietly in the background. */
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

  /**
   * Loads a MIDI/KAR file into SpessaSynth. When `autoPlay` is true, performs a single clean
   * seek-then-play transition with zero intermediate pause/stopAll storms.
   */
  async loadMidi(
    source: MidiPlaybackSource,
    audioContext: AudioContext,
    destination: AudioNode,
    initialSeekSeconds = 0,
    autoPlay = false,
  ): Promise<void> {
    const seq = ++this.loadSeq;
    const uSeq = ++this.usageSeq;
    const sSeq = ++this.seekSeq;
    this.stopClock();
    this.stopGuideNotes();
    this.isLoading.set(true);
    this.isPlaying.set(false);
    this.synthUsage = 'sequencer';

    try {
      const [, cachedBinary] = await Promise.all([
        this.ensureSynth(audioContext, destination, false),
        this.fetchMidiBinary(source.midiUrl),
      ]);
      if (seq !== this.loadSeq || uSeq !== this.usageSeq || !this.synth || !this.sequencer) return;

      // Silence output cleanly while swapping song data so no 0:00 transient leaks.
      this.setOutputGainImmediate(0);

      const binary = cachedBinary.slice(0);
      this.melodyChannels = normalizeMelodyChannels(source);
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

      // Wait for songChange OR non-zero duration (resolves in <20 ms even if songChange fires synchronously).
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
        this.unlockNonMelodyPresets();
        this.setPendingSeek(startSec);
        this.currentTime.set(startSec);

        // Set position BEFORE calling play() so SpessaSynth never re-pauses after seeking.
        if (startSec > 0.05) {
          this.sequencer.currentTime = startSec;
        }
        this.sequencer.play();
        this.applyMixVolumes(true);

        this.unpauseRetries = 0;
        this.lastUnpauseAttemptMs = performance.now();
        this.isPlaying.set(true);
        this.startClock();

        // Re-apply channel mix/pitch once seeked CCs settle inside the worklet.
        setTimeout(() => {
          if (sSeq !== this.seekSeq || !this.isLoaded() || this.synthUsage !== 'sequencer') return;
          if (this.isPlaying() && this.sequencer?.paused) {
            this.sequencer.play();
          }
          this.applyTransposition();
          this.applyMelodyProgram();
          this.applyMixVolumes();
        }, 55);
      } else {
        this.sequencer.pause();
        this.synth.stopAll(true);
        this.deferredStartSeconds = startSec > 0.05 ? startSec : null;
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
    if (this.synthUsage === 'sequencer' && this.synth && this.isLoaded()) {
      for (let ch = 0; ch < this.synth.midiChannels.length; ch++) {
        if (!this.melodyChannels.has(ch)) {
          this.synth.midiChannels[ch]?.setSystemParameter('presetLock', false);
        }
      }
      this.applyMelodyProgram();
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

  /**
   * Starts sequencer playback cleanly at `seconds` (sets currentTime FIRST, then calls play()).
   * Used when returning to an already-loaded MIDI or resuming from a deferred paused seek.
   */
  async playAt(seconds: number): Promise<void> {
    if (!this.sequencer || !this.isLoaded()) return;
    const seq = ++this.seekSeq;
    const target = this.clampTime(seconds);
    this.deferredStartSeconds = null;

    if (this.synthUsage !== 'sequencer') {
      this.activateSequencerMode();
    }
    if (this.context && this.context.state === 'suspended') {
      await this.context.resume();
    }
    if (seq !== this.seekSeq || !this.sequencer || !this.isLoaded()) return;

    this.setOutputGainImmediate(0);
    this.unlockNonMelodyPresets();
    this.setPendingSeek(target);
    this.currentTime.set(target);

    // Seek BEFORE play() so SpessaSynth restores CCs first and then runs continuously.
    this.sequencer.currentTime = target;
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
    }, 55);
  }

  async play(): Promise<void> {
    if (!this.sequencer || !this.isLoaded()) return;
    if (this.deferredStartSeconds !== null) {
      const target = this.deferredStartSeconds;
      this.deferredStartSeconds = null;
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
    this.timeUpdated.next(clamped);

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
    if (this.synthUsage === 'sequencer') {
      this.applyMixVolumes();
    }
  }

  setBackingVolume(volume: number): void {
    this.backingVolume = Math.max(0, Math.min(1, volume));
    if (this.synthUsage === 'sequencer') {
      this.applyMixVolumes();
    }
  }

  setSemitoneShift(semitones: number): void {
    this.semitoneShift = Number.isFinite(semitones) ? Math.max(-12, Math.min(12, semitones)) : 0;
    if (this.synthUsage === 'sequencer') {
      this.applyTransposition();
    }
  }

  setTempo(rate: number): void {
    this.tempo = Number.isFinite(rate) ? Math.max(0.5, Math.min(2.0, rate)) : 1;
    this.applyTempo();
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
    if (this.synthUsage === 'sequencer') {
      this.applyMelodyProgram(true);
    }
  }

  // ---------------------------------------------------------------------------
  // Live SoundFont Guide Melody API (used in Studio Audio mode)
  // ---------------------------------------------------------------------------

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
    if (this.synthUsage === 'guide') {
      this.applyGuideSynthState();
    } else if (this.isLoaded()) {
      this.applyMelodyProgram();
      this.applyMixVolumes();
    }
  }

  unload(): void {
    this.loadSeq++;
    this.usageSeq++;
    this.seekSeq++;
    this.pendingSeekTarget = null;
    this.pendingSeekUntilMs = 0;
    this.deferredStartSeconds = null;
    this.pendingSongReady?.();
    this.pendingSongReady = null;
    this.stopClock();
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
    this.melodyChannels.clear();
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

  private setOutputGainImmediate(value: number): void {
    if (!this.outputGain) return;
    const param = this.outputGain.gain;
    const now = this.outputGain.context.currentTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(value, now);
  }

  private rampOutputGainTo(target: number, fromZero = false): void {
    if (!this.outputGain) return;
    const param = this.outputGain.gain;
    const now = this.outputGain.context.currentTime;
    const startVal = fromZero ? 0 : param.value;
    if (typeof param.cancelAndHoldAtTime === 'function' && !fromZero) {
      param.cancelAndHoldAtTime(now);
    } else {
      param.cancelScheduledValues(now);
      param.setValueAtTime(startVal, now);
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
        this.disposeSynth();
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
        const gain = audioContext.createGain();
        gain.gain.value = silentInit ? 0 : MIDI_SEQUENCER_BASE_GAIN;
        synth.connect(gain);
        gain.connect(destination);

        this.synth = synth;
        this.outputGain = gain;

        // Load SoundFont BEFORE awaiting synth.isReady & creating Sequencer (per spessasynth_lib v4 docs).
        await this.reloadSoundFont();
        if (synth.isReady) {
          await synth.isReady;
        }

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
      this.durationUpdated.next(dur);
    }
  }

  private handleSongEnded(): void {
    if (!this.isPlaying() || this.synthUsage !== 'sequencer') return;
    if (this.pendingSeekTarget !== null && performance.now() < this.pendingSeekUntilMs) return;
    this.stopClock();
    this.isPlaying.set(false);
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
        this.timeUpdated.next(t);
      }

      const dur = this.duration();
      const atTrackEnd = this.pendingSeekTarget === null && dur > 0 && t >= dur - 0.05;

      if (atTrackEnd && this.sequencer.paused) {
        this.handleSongEnded();
        return;
      }

      // Self-healing watchdog: if SpessaSynth settled back to paused mid-track, re-issue play().
      if (this.sequencer.paused && !atTrackEnd && this.unpauseRetries < 6) {
        const now = performance.now();
        if (now - this.lastUnpauseAttemptMs >= 120) {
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

  private applyMixVolumes(fromZero = false): void {
    const trimFactor = 10 ** (this.gainTrimDb() / 20);
    const backingMuted = this.backingVolume <= 0.005;
    const hasMelody = this.melodyChannels.size > 0;
    const melodyMuted = hasMelody && this.melodyVolume <= 0.005;

    const targetOutGain =
      backingMuted && (!hasMelody || melodyMuted)
        ? 0
        : MIDI_SEQUENCER_BASE_GAIN * trimFactor;
    this.rampOutputGainTo(targetOutGain, fromZero);

    if (!this.synth) return;

    const channels = this.synth.midiChannels;
    for (let ch = 0; ch < channels.length; ch++) {
      const chObj = channels[ch];
      if (!chObj) continue;
      if (this.melodyChannels.has(ch)) {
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
    if (!this.synth || this.melodyChannels.size === 0) return;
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
    const totalSemis = Math.max(
      -12,
      Math.min(12, this.semitoneShift + this.keyCompensationSemitones),
    );
    const channels = this.synth.midiChannels;
    for (let ch = 0; ch < channels.length; ch++) {
      if (ch === 9) continue; // Channel 10 (0-indexed 9) is GM percussion
      channels[ch]?.setSystemParameter('keyShift', totalSemis);
    }
  }

  private applyTempo(): void {
    if (!this.sequencer) return;
    this.sequencer.playbackRate = this.tempo;
  }

  private disposeSynth(): void {
    this.unload();
    try {
      this.synth?.destroy?.();
    } catch {
      // ignore
    }
    this.outputGain?.disconnect();
    this.synth = null;
    this.sequencer = null;
    this.outputGain = null;
    this.loadedSoundFontId.set(null);
  }
}