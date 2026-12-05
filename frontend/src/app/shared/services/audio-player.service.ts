import { computed, effect, inject, Injectable, signal } from '@angular/core';
import { Subject, catchError, debounceTime, EMPTY, switchMap } from 'rxjs';

import {
  AuxAudioBus,
  BACKING_VOCALS_VOLUME_KEY,
  INSTRUMENTAL_VOLUME_KEY,
  MAX_TEMPO,
  MAX_VOLUME_BOOST_DB,
  MEDIA_SEEK_OFFSET_SECONDS,
  MIN_TEMPO,
  MediaTrackMetadata,
  PlaybackIssue,
  PlaybackSourceMode,
  RG_ENABLED_KEY,
  RG_MODE_KEY,
  ReplayGainInfo,
  ReplayGainMode,
  StemSources,
  VOCALS_VOLUME_KEY,
  VOLUME_BOOST_KEY,
  audioStorage,
  clampSemitoneShift,
  clampTempo,
  clampVolume,
  clampVolumeBoostDb,
  rampAudioParam,
  readStoredVolume,
  replayGainFactor,
  resolveArtworkUrl,
} from './audio-player.util';
import {
  MidiKaraokePlayerService,
  MidiPlaybackSource,
} from './midi-karaoke-player.service';
import { PlaybackSettingsService } from './playback-settings.service';
import { SettingsService, UiDefaults } from './settings.service';
import { StemEngine } from './stem-engine';

export type {
  AuxAudioBus,
  MediaTrackMetadata,
  PlaybackIssue,
  PlaybackSourceMode,
  ReplayGainInfo,
  ReplayGainMode,
  StemSources,
};
export {
  MAX_TEMPO,
  MAX_VOLUME_BOOST_DB,
  MIN_TEMPO,
  clampSemitoneShift,
  clampTempo,
  clampVolumeBoostDb,
  replayGainFactor,
};

const LOUDNESS_PROBE_INTERVAL_MS = 150;
const LOUDNESS_SAMPLE_WINDOW = 120;
const LOUDNESS_MIN_SAMPLES = 10;
const REFERENCE_MUSIC_P75_DBFS = -18.5;

function percentileSorted(values: number[], q: number): number {
  if (!values.length) return REFERENCE_MUSIC_P75_DBFS;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

@Injectable({ providedIn: 'root' })
export class AudioPlayerService {
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly settingsService = inject(SettingsService);
  private readonly midiPlayer = inject(MidiKaraokePlayerService);

  readonly isPlaying = signal(false);
  readonly playbackStarted = signal(false);
  readonly transitioning = signal(false);
  readonly currentTime = signal(0);
  readonly duration = signal(0);
  readonly hasBackingVocals = signal(false);
  readonly playbackMode = signal<PlaybackSourceMode>('audio');
  readonly midiLoading = this.midiPlayer.isLoading;

  readonly vocalsVolume = signal(readStoredVolume(VOCALS_VOLUME_KEY, 0));
  readonly backingVocalsVolume = signal(readStoredVolume(BACKING_VOCALS_VOLUME_KEY, 1));
  readonly instrumentalVolume = signal(readStoredVolume(INSTRUMENTAL_VOLUME_KEY, 1));

  private readonly _semitoneShift = signal(0);
  readonly semitoneShift = this._semitoneShift.asReadonly();
  private readonly _isKeyShiftEnabled = signal(true);
  readonly isKeyShiftEnabled = this._isKeyShiftEnabled.asReadonly();
  readonly effectiveSemitones = computed(() =>
    this.isKeyShiftEnabled() ? this.semitoneShift() : 0,
  );

  private readonly _tempo = signal(1);
  readonly tempo = this._tempo.asReadonly();

  private readonly _outputDeviceId = signal('');
  /** Active audio output sink ID, observed by MicPitchService to keep Live Monitor routed in sync. */
  readonly outputDeviceId = this._outputDeviceId.asReadonly();

  readonly trackEnded = new Subject<void>();
  readonly trackNavigation = new Subject<'next' | 'previous'>();
  readonly playbackCommand = new Subject<'play' | 'pause'>();
  readonly playbackIssues = new Subject<PlaybackIssue>();
  readonly replayGainEnabled = signal(audioStorage.get(RG_ENABLED_KEY) !== 'false');
  readonly replayGainMode = signal<ReplayGainMode>(
    audioStorage.get(RG_MODE_KEY) === 'album' ? 'album' : 'track',
  );
  readonly volumeBoostDb = signal(
    clampVolumeBoostDb(Number(audioStorage.get(VOLUME_BOOST_KEY) ?? 0)),
  );

  private readonly activeReplayGainInfo = signal<ReplayGainInfo | null>(null);
  private readonly liveMeasuredResidualDb = signal(0);

  readonly activeReplayGainTagDb = computed<number | null>(() => {
    const info = this.activeReplayGainInfo();
    if (!info) return null;
    const factor = replayGainFactor(info, this.replayGainMode());
    if (!Number.isFinite(factor) || factor <= 0 || Math.abs(factor - 1) <= 0.005) {
      return null;
    }
    return 20 * Math.log10(factor);
  });

  readonly playbackMixMatchDb = computed(() => {
    const boostDb = this.volumeBoostDb();
    let sourceOffsetDb = 0;

    if (this.playbackMode() === 'midi') {
      sourceOffsetDb = this.midiPlayer.gainTrimDb() + this.liveMeasuredResidualDb();
    } else {
      const tagDb = this.activeReplayGainTagDb();
      if (tagDb !== null) {
        sourceOffsetDb = this.replayGainEnabled() ? 0 : Math.max(-3.5, Math.min(8, -tagDb));
      } else {
        sourceOffsetDb = this.liveMeasuredResidualDb();
      }
    }

    const total = Math.max(-6, Math.min(12, boostDb + sourceOffsetDb));
    return Math.round(total * 10) / 10;
  });

  readonly playbackMixMatchReason = computed(() => {
    const parts: string[] = [];
    const boost = this.volumeBoostDb();
    if (boost > 0) {
      parts.push(`Boost +${boost} dB`);
    }
    if (this.playbackMode() === 'midi') {
      const trim = this.midiPlayer.gainTrimDb();
      const res = Math.round(this.liveMeasuredResidualDb() * 10) / 10;
      if (trim !== 0) parts.push(`MIDI ${trim > 0 ? '+' : ''}${trim} dB`);
      if (Math.abs(res) >= 0.5) parts.push(`SF ${res > 0 ? '+' : ''}${res} dB`);
    } else {
      const tagDb = this.activeReplayGainTagDb();
      if (tagDb !== null) {
        if (!this.replayGainEnabled()) {
          const jump = Math.round(Math.max(-3.5, Math.min(8, -tagDb)) * 10) / 10;
          if (Math.abs(jump) >= 0.5) parts.push(`RG off ${jump > 0 ? '+' : ''}${jump} dB`);
        }
      } else {
        const res = Math.round(this.liveMeasuredResidualDb() * 10) / 10;
        if (Math.abs(res) >= 0.5) parts.push(`Untagged ${res > 0 ? '+' : ''}${res} dB`);
      }
    }
    return parts.length ? parts.join(' · ') : 'Matched to -18 LUFS';
  });

  private context: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private peakLimiter: DynamicsCompressorNode | null = null;
  private auxBusGain: GainNode | null = null;
  private mixAnalyser: AnalyserNode | null = null;
  private mixTimeBins: Float32Array<ArrayBuffer> | null = null;
  private loudnessProbeTimer: ReturnType<typeof setInterval> | null = null;
  private loudnessSamples: number[] = [];

  private registeredStemSources: StemSources | null = null;
  private registeredMidiSource: MidiPlaybackSource | null = null;
  private prewarmTimer: ReturnType<typeof setTimeout> | null = null;
  private isSwitching = false;
  private loadRequest = 0;
  private switchRequest = 0;
  private wakeLock: WakeLockSentinel | null = null;
  private wakeLockPending = false;

  private pendingUiPatch: UiDefaults = {};
  private readonly uiSyncRequests = new Subject<void>();

  private readonly stems = new StemEngine({
    isActiveMode: () => this.playbackMode() === 'audio',
    isPlaying: () => this.isPlaying(),
    isSwitching: () => this.isSwitching,
    onTimeUpdate: (seconds) => {
      if (Math.abs(seconds - this.currentTime()) >= 0.025) {
        this.currentTime.set(seconds);
      }
    },
    onEnded: () => {
      this.pause();
      this.trackEnded.next();
    },
    onIssue: (issue) => this.playbackIssues.next(issue),
  });

  constructor() {
    this.uiSyncRequests
      .pipe(
        debounceTime(350),
        switchMap(() => {
          const patch = { ...this.pendingUiPatch };
          this.pendingUiPatch = {};
          if (!Object.keys(patch).length) return EMPTY;
          return this.settingsService.patchUiSettings(patch).pipe(catchError(() => EMPTY));
        }),
      )
      .subscribe();

    this.midiPlayer.timeUpdated.subscribe((seconds) => {
      if (!this.isSwitching && this.playbackMode() === 'midi') {
        this.currentTime.set(seconds);
      }
    });

    this.midiPlayer.durationUpdated.subscribe((dur) => {
      if (this.playbackMode() === 'midi' && dur > 0) {
        this.duration.set(dur);
        this.updateMediaPositionState();
      }
    });

    this.midiPlayer.trackEnded.subscribe(() => {
      if (!this.isSwitching && this.playbackMode() === 'midi') {
        this.pause();
        this.trackEnded.next();
      }
    });

    effect(() => {
      this.playbackSettings.vocalTimbreMode();
      if (this.playbackMode() === 'audio' && this.hasStems) {
        this.stems.updateMasterBypass(this.shouldUseMasterBypass());
        void this.schedulePitchShift();
      }
    });

    this.registerMediaSessionHandlers();
  }

  get hasStems(): boolean {
    return this.stems.hasStems;
  }

  get hasMedia(): boolean {
    return this.playbackMode() === 'midi' ? this.midiPlayer.isLoaded() : this.stems.hasStems;
  }

  getStemOutputLatencySeconds(): number {
    return this.playbackMode() === 'audio' ? this.stems.getOutputLatencySeconds() : 0;
  }

  registerHybridSources(stems: StemSources | null, midi: MidiPlaybackSource | null): void {
    this.registeredStemSources = stems;
    this.registeredMidiSource = midi;
    if (this.prewarmTimer) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = null;
    }
    if (stems && midi) {
      this.prewarmTimer = setTimeout(() => {
        this.prewarmTimer = null;
        if (this.registeredMidiSource !== midi) return;
        const bus = this.getAuxBus();
        this.midiPlayer.prewarmMidiSource(midi, bus.context, bus.input);
      }, 200);
    }
  }

  getAuxBus(): AuxAudioBus {
    const context = this.ensureOutputChain();
    if (!this.auxBusGain) {
      this.auxBusGain = context.createGain();
      this.auxBusGain.gain.value = 1;
    }
    this.reconnectAuxBus();
    return { context, input: this.auxBusGain };
  }

  hasLoadedSources(
    sources: Pick<StemSources, 'vocals' | 'instrumental' | 'backing' | 'master'>,
  ): boolean {
    return this.stems.hasLoadedSources(sources);
  }

  hasLoadedMidi(midiUrl: string): boolean {
    return this.midiPlayer.isLoaded() && this.midiPlayer.activeMidiUrl() === midiUrl;
  }

  hydrateFromBackend(ui?: UiDefaults | null): void {
    if (!ui) return;
    if (typeof ui.replaygain_enabled === 'boolean') {
      this.replayGainEnabled.set(ui.replaygain_enabled);
      audioStorage.set(RG_ENABLED_KEY, String(ui.replaygain_enabled));
    }
    if (ui.replaygain_mode === 'track' || ui.replaygain_mode === 'album') {
      this.replayGainMode.set(ui.replaygain_mode);
      audioStorage.set(RG_MODE_KEY, ui.replaygain_mode);
    }
    if (typeof ui.volume_boost_db === 'number') {
      const clamped = clampVolumeBoostDb(ui.volume_boost_db);
      this.volumeBoostDb.set(clamped);
      audioStorage.set(VOLUME_BOOST_KEY, String(clamped));
    }
    this.applyReplayGain();
  }

  setMediaMetadata(meta: MediaTrackMetadata | null): void {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!meta) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      return;
    }
    if (typeof MediaMetadata === 'undefined') return;
    const artwork: MediaImage[] = meta.artworkUrl
      ? [{ src: resolveArtworkUrl(meta.artworkUrl), sizes: '512x512' }]
      : [];
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: meta.title || 'Kanta',
        artist: meta.artist || '',
        album: meta.album || '',
        artwork,
      });
    } catch (error) {
      console.warn('Could not update MediaSession metadata:', error);
    }
  }

  async loadMidiKaraoke(
    source: MidiPlaybackSource,
    preserveStems = false,
    initialSeekSeconds = 0,
    autoPlay = false,
  ): Promise<void> {
    if (!preserveStems) {
      this.release();
    } else {
      this.stems.pause();
      this.stems.muteOutputs();
      this.resetLoudnessProbe();
    }
    const request = ++this.loadRequest;
    this.registeredMidiSource = source;
    this.playbackMode.set('midi');

    const { context, input } = this.getAuxBus();
    this.setAuxBusGainImmediate(1);
    this.applyReplayGain(true);

    this.midiPlayer.setBackingVolume(this.instrumentalVolume());
    this.midiPlayer.setSemitoneShift(this.effectiveSemitones());
    this.midiPlayer.setTempo(this.tempo());

    try {
      if (autoPlay) {
        await this.resumeAudioContext();
        if (request !== this.loadRequest) return;
      }

      await this.midiPlayer.loadMidi(source, context, input, initialSeekSeconds, autoPlay);
      if (request !== this.loadRequest) return;

      const dur = this.midiPlayer.duration();
      if (dur > 0) this.duration.set(dur);
      else if (source.fallbackDuration && source.fallbackDuration > 0) {
        this.duration.set(source.fallbackDuration);
      }
      this.currentTime.set(this.midiPlayer.currentTime());

      if (autoPlay && this.midiPlayer.isPlaying()) {
        this.markPlaying();
      } else {
        this.isPlaying.set(false);
        this.updateMediaPositionState();
      }
    } catch (error) {
      if (request !== this.loadRequest) return;
      if (!preserveStems) this.release();
      console.error('Could not load MIDI/KAR playback:', error);
      this.playbackIssues.next({
        kind: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Could not start MIDI Karaoke playback. Check your SoundFont in Settings.',
      });
      throw error;
    }
  }

  async loadStems(
    sources: StemSources,
    preserveMidi = false,
    initialSeekSeconds = 0,
  ): Promise<void> {
    if (!preserveMidi) {
      this.release();
    } else {
      this.midiPlayer.pause();
      this.stems.release(false);
      this.resetLoudnessProbe();
    }
    const request = ++this.loadRequest;
    this.registeredStemSources = sources;
    this.activeReplayGainInfo.set(sources.replayGain ?? null);
    this.playbackMode.set('audio');

    const context = this.ensureOutputChain();
    this.reconnectAuxBus();

    try {
      const loaded = await this.stems.load(
        sources,
        context,
        this.masterGain!,
        {
          vocalsVolume: this.vocalsVolume(),
          backingVolume: this.backingVocalsVolume(),
          instrumentalVolume: this.instrumentalVolume(),
          replayGainFactor: this.currentReplayGainFactor(sources.replayGain),
          tempo: this.tempo(),
          effectiveSemitones: this.effectiveSemitones(),
          vocalTimbreMode: this.playbackSettings.vocalTimbreMode(),
          shouldUseMasterBypass: this.shouldUseMasterBypass(!!sources.master, !!sources.backing),
        },
        initialSeekSeconds,
      );
      if (!loaded || request !== this.loadRequest) return;

      this.hasBackingVocals.set(this.stems.hasBacking);
      this.duration.set(loaded.duration);
      this.currentTime.set(loaded.startTime);
      this.updateMediaPositionState();
    } catch (error) {
      if (request !== this.loadRequest) return;
      if (!preserveMidi) this.release();
      else this.stems.release(false);
      console.error('Could not load playback audio:', error);
      this.playbackIssues.next({
        kind: 'error',
        message: 'Playback could not load this song. Check the audio files and try again.',
      });
      throw error;
    }
  }

  async switchPlaybackMode(
    nextMode: PlaybackSourceMode,
    targetTimeSeconds?: number,
    forceResume?: boolean,
    midiSourceOverride?: MidiPlaybackSource | null,
  ): Promise<void> {
    if (midiSourceOverride) {
      this.registeredMidiSource = midiSourceOverride;
    }
    if (nextMode === this.playbackMode() && targetTimeSeconds === undefined) return;
    const seq = ++this.switchRequest;
    const shouldPlay = forceResume !== undefined ? forceResume : this.isPlaying();
    const wantTime =
      typeof targetTimeSeconds === 'number' && Number.isFinite(targetTimeSeconds)
        ? Math.max(0, targetTimeSeconds)
        : 0;

    this.isSwitching = true;
    this.resetLoudnessProbe();
    try {
      if (nextMode === 'midi') {
        if (shouldPlay) this.stems.muteOutputs();
        this.stems.pause();

        const regMidi = this.registeredMidiSource;
        if (regMidi && !this.hasLoadedMidi(regMidi.midiUrl)) {
          await this.loadMidiKaraoke(regMidi, true, wantTime, shouldPlay);
          return;
        }

        this.playbackMode.set('midi');
        this.midiPlayer.setBackingVolume(this.instrumentalVolume());
        this.midiPlayer.setSemitoneShift(this.effectiveSemitones());
        this.midiPlayer.setTempo(this.tempo());
        this.midiPlayer.activateSequencerMode();
        const dur = this.midiPlayer.duration();
        if (dur > 0) this.duration.set(dur);

        const clamped = this.clampTimeToDuration(wantTime);
        this.setAuxBusGainImmediate(1);

        if (shouldPlay && seq === this.switchRequest) {
          await this.playMidiAt(clamped);
        } else {
          this.midiPlayer.seek(clamped);
          this.isPlaying.set(false);
          this.currentTime.set(clamped);
          this.updateMediaPositionState();
        }
        return;
      }

      if (shouldPlay && this.auxBusGain && this.context) {
        rampAudioParam(this.auxBusGain.gain, 0, this.context.currentTime);
      }
      this.midiPlayer.pause();

      const regStems = this.registeredStemSources;
      if (regStems && !this.hasLoadedSources(regStems)) {
        await this.loadStems(regStems, true, wantTime);
        if (seq !== this.switchRequest) return;
      } else {
        this.playbackMode.set('audio');
        this.applyReplayGain(true);
        this.stems.setVocalsVolume(this.vocalsVolume());
        this.stems.setBackingVolume(this.backingVocalsVolume());
        this.stems.setInstrumentalVolume(this.instrumentalVolume());
        this.stems.applyTempo(this.tempo());

        const dur = this.stems.computeDuration();
        if (dur > 0) this.duration.set(dur);

        const clamped = this.clampTimeToDuration(wantTime);
        await this.stems.seekSync(clamped, this.shouldUseMasterBypass());
        if (seq !== this.switchRequest) return;
        this.currentTime.set(clamped);

        this.stems.restoreOutputs(this.shouldUseMasterBypass());
        await this.schedulePitchShift();
        if (seq !== this.switchRequest) return;
      }

      this.setAuxBusGainImmediate(1);
      this.updateMediaPositionState();

      if (shouldPlay && seq === this.switchRequest) {
        await this.play();
      } else if (!shouldPlay) {
        this.isPlaying.set(false);
      }
    } finally {
      if (seq === this.switchRequest) {
        this.isSwitching = false;
      }
    }
  }

  async play(): Promise<void> {
    if (this.playbackMode() === 'midi') {
      if (!this.midiPlayer.isLoaded()) return;
      const midiUrl = this.midiPlayer.activeMidiUrl();
      let contextResumed = false;
      try {
        await this.resumeAudioContext();
        contextResumed = true;
        if (this.playbackMode() !== 'midi' || this.midiPlayer.activeMidiUrl() !== midiUrl) return;
        this.setAuxBusGainImmediate(1);
        await this.midiPlayer.play();
        if (this.playbackMode() !== 'midi' || this.midiPlayer.activeMidiUrl() !== midiUrl) return;
        this.markPlaying();
      } catch (error) {
        if (contextResumed) {
          console.error('MIDI playback failed:', error);
          this.playbackIssues.next({
            kind: 'error',
            message: 'MIDI Karaoke playback could not start. Check your SoundFont and try again.',
          });
        }
        throw error;
      }
      return;
    }

    if (!this.stems.hasStems) return;
    let contextResumed = false;
    try {
      await this.resumeAudioContext();
      contextResumed = true;
      const stillCurrent = await this.stems.play();
      if (!stillCurrent) return;
      this.markPlaying();
    } catch (error) {
      if (contextResumed) {
        console.error('Audio playback failed:', error);
        this.playbackIssues.next({
          kind: 'error',
          message: 'Playback could not start. Check the audio output and try again.',
        });
      }
      throw error;
    }
  }

  async resumeAudioContext(): Promise<void> {
    try {
      await this.getContext().resume();
    } catch (error) {
      console.error('Could not resume the audio context:', error);
      this.playbackIssues.next({
        kind: 'error',
        message: 'Audio could not start. Check your browser audio permissions and try again.',
      });
      throw error;
    }
  }

  pause(): void {
    this.stopLoudnessProbe();
    this.midiPlayer.pause();
    this.stems.pause();
    this.isPlaying.set(false);
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'paused';
      this.updateMediaPositionState();
    }
    const lock = this.wakeLock;
    this.wakeLock = null;
    if (lock) {
      void lock.release().catch((error) => console.warn('Could not release screen wake lock:', error));
    }
  }

  seek(seconds: number): void {
    const clamped = this.clampTimeToDuration(seconds);
    if (this.playbackMode() === 'midi') {
      this.midiPlayer.seek(clamped);
    } else {
      this.stems.seekImmediate(clamped);
    }
    this.currentTime.set(clamped);
    this.updateMediaPositionState();
  }

  setVocalsVolume(volume: number): void {
    const value = clampVolume(volume);
    this.vocalsVolume.set(value);
    audioStorage.set(VOCALS_VOLUME_KEY, String(value));
    this.stems.setVocalsVolume(value);
    this.stems.updateMasterBypass(this.shouldUseMasterBypass());
  }

  setBackingVocalsVolume(volume: number): void {
    const value = clampVolume(volume);
    this.backingVocalsVolume.set(value);
    audioStorage.set(BACKING_VOCALS_VOLUME_KEY, String(value));
    this.stems.setBackingVolume(value);
    this.stems.updateMasterBypass(this.shouldUseMasterBypass());
  }

  setInstrumentalVolume(volume: number): void {
    const value = clampVolume(volume);
    this.instrumentalVolume.set(value);
    audioStorage.set(INSTRUMENTAL_VOLUME_KEY, String(value));
    this.midiPlayer.setBackingVolume(value);
    this.stems.setInstrumentalVolume(value);
    this.stems.updateMasterBypass(this.shouldUseMasterBypass());
  }

  setSemitoneShift(value: number): Promise<void> {
    this._semitoneShift.set(clampSemitoneShift(value));
    this.midiPlayer.setSemitoneShift(this.effectiveSemitones());
    if (this.playbackMode() === 'midi') return Promise.resolve();
    this.stems.updateMasterBypass(this.shouldUseMasterBypass());
    return this.schedulePitchShift();
  }

  setKeyShiftEnabled(enabled: boolean): Promise<void> {
    this._isKeyShiftEnabled.set(enabled);
    this.midiPlayer.setSemitoneShift(this.effectiveSemitones());
    if (this.playbackMode() === 'midi') return Promise.resolve();
    this.stems.updateMasterBypass(this.shouldUseMasterBypass());
    return this.schedulePitchShift();
  }

  setTempo(value: number): Promise<void> {
    const next = clampTempo(value);
    this._tempo.set(next);
    this.midiPlayer.setTempo(next);
    if (this.playbackMode() === 'midi') {
      this.updateMediaPositionState();
      return Promise.resolve();
    }
    this.stems.applyTempo(next);
    this.stems.updateMasterBypass(this.shouldUseMasterBypass());
    this.updateMediaPositionState();
    return this.schedulePitchShift();
  }

  setReplayGainEnabled(enabled: boolean): void {
    this.replayGainEnabled.set(enabled);
    audioStorage.set(RG_ENABLED_KEY, String(enabled));
    this.applyReplayGain();
    this.queueUiSync({ replaygain_enabled: enabled });
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.replayGainMode.set(mode);
    audioStorage.set(RG_MODE_KEY, mode);
    this.applyReplayGain();
    this.queueUiSync({ replaygain_mode: mode });
  }

  setVolumeBoostDb(value: number): void {
    const boost = clampVolumeBoostDb(value);
    this.volumeBoostDb.set(boost);
    audioStorage.set(VOLUME_BOOST_KEY, String(boost));
    this.applyReplayGain();
    this.queueUiSync({ volume_boost_db: boost });
  }

  setOutputDevice(id: string): void {
    const next = id || '';
    this._outputDeviceId.set(next);
    this.stems.setOutputDevice(next);
    const context = this.context as (AudioContext & {
      setSinkId?: (deviceId: string) => Promise<void>;
    }) | null;
    if (context?.setSinkId) {
      void context.setSinkId(next).catch(() => undefined);
    }
  }

  release(deferDisposal = false): void {
    if (this.prewarmTimer) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = null;
    }
    this.isSwitching = false;
    this.pause();
    this.resetLoudnessProbe();
    this.midiPlayer.unload();
    this.stems.release(deferDisposal);
    this.hasBackingVocals.set(false);
    this.activeReplayGainInfo.set(null);
    this.registeredStemSources = null;
    this.registeredMidiSource = null;
    this.playbackMode.set('audio');
    this.playbackStarted.set(false);

    this.masterGain?.disconnect();
    this.peakLimiter?.disconnect();
    this.mixAnalyser?.disconnect();
    if (this.auxBusGain) {
      try {
        this.auxBusGain.disconnect();
      } catch {
        // ignore
      }
    }
    this.masterGain = null;
    this.peakLimiter = null;
    this.mixAnalyser = null;
    this.mixTimeBins = null;

    this.loadRequest += 1;
    this.switchRequest += 1;
    this._semitoneShift.set(0);
    this._isKeyShiftEnabled.set(true);
    this._tempo.set(1);
    this.currentTime.set(0);
    this.duration.set(0);
  }

  getLiveCurrentTime(): number {
    if (this.playbackMode() === 'midi') return this.midiPlayer.getLiveCurrentTime();
    return this.stems.getLiveCurrentTime(this.currentTime());
  }

  private startLoudnessProbe(): void {
    if (this.loudnessProbeTimer !== null) return;
    this.loudnessProbeTimer = setInterval(
      () => this.samplePlaybackLoudness(),
      LOUDNESS_PROBE_INTERVAL_MS,
    );
  }

  private stopLoudnessProbe(): void {
    if (this.loudnessProbeTimer !== null) {
      clearInterval(this.loudnessProbeTimer);
      this.loudnessProbeTimer = null;
    }
  }

  private resetLoudnessProbe(): void {
    this.loudnessSamples = [];
    this.liveMeasuredResidualDb.set(0);
  }

  private samplePlaybackLoudness(): void {
    if (!this.isPlaying() || this.isSwitching || !this.mixAnalyser || !this.mixTimeBins) return;

    const mode = this.playbackMode();
    if (mode === 'audio' && this.activeReplayGainTagDb() !== null) {
      if (this.liveMeasuredResidualDb() !== 0) this.liveMeasuredResidualDb.set(0);
      return;
    }

    const instVol = this.instrumentalVolume();
    if (instVol < 0.25) return;

    this.mixAnalyser.getFloatTimeDomainData(this.mixTimeBins);
    let sumSq = 0;
    const len = this.mixTimeBins.length;
    for (let i = 0; i < len; i++) {
      const s = this.mixTimeBins[i];
      sumSq += s * s;
    }
    const postBoostRms = Math.sqrt(sumSq / len);
    if (!Number.isFinite(postBoostRms) || postBoostRms < 1e-5) return;

    const boostFactor = 10 ** (this.volumeBoostDb() / 20);
    let undoScale = boostFactor;
    if (mode === 'midi') {
      undoScale *= instVol * 10 ** (this.midiPlayer.gainTrimDb() / 20);
    } else if (!this.shouldUseMasterBypass()) {
      undoScale *= instVol;
    }

    const refRms = postBoostRms / Math.max(0.1, undoScale);
    const refDb = 20 * Math.log10(Math.max(refRms, 1e-6));
    if (refDb < -42) return;

    this.loudnessSamples.push(refDb);
    if (this.loudnessSamples.length > LOUDNESS_SAMPLE_WINDOW) {
      this.loudnessSamples.shift();
    }
    if (this.loudnessSamples.length < LOUDNESS_MIN_SAMPLES) return;

    const p75Db = percentileSorted(this.loudnessSamples, 0.75);
    const rawResidual = p75Db - REFERENCE_MUSIC_P75_DBFS;
    const clamped =
      mode === 'midi'
        ? Math.max(-4, Math.min(5, rawResidual))
        : Math.max(-3.5, Math.min(7, rawResidual));
    const smoothed = this.liveMeasuredResidualDb() * 0.8 + clamped * 0.2;
    const rounded = Math.round(smoothed * 10) / 10;
    if (Math.abs(rounded - this.liveMeasuredResidualDb()) >= 0.1) {
      this.liveMeasuredResidualDb.set(rounded);
    }
  }

  private setAuxBusGainImmediate(value: number): void {
    if (!this.auxBusGain || !this.context) return;
    const now = this.context.currentTime;
    this.auxBusGain.gain.cancelScheduledValues(now);
    this.auxBusGain.gain.setValueAtTime(value, now);
  }

  private async playMidiAt(seconds: number): Promise<void> {
    if (!this.midiPlayer.isLoaded()) return;
    const midiUrl = this.midiPlayer.activeMidiUrl();
    await this.resumeAudioContext();
    if (this.playbackMode() !== 'midi' || this.midiPlayer.activeMidiUrl() !== midiUrl) return;
    this.setAuxBusGainImmediate(1);
    await this.midiPlayer.playAt(seconds);
    if (this.playbackMode() !== 'midi' || this.midiPlayer.activeMidiUrl() !== midiUrl) return;
    this.currentTime.set(seconds);
    this.markPlaying();
  }

  private markPlaying(): void {
    this.transitioning.set(false);
    this.playbackStarted.set(true);
    this.isPlaying.set(true);
    this.startLoudnessProbe();
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'playing';
      this.updateMediaPositionState();
    }
    void this.acquireWakeLock();
  }

  private schedulePitchShift(): Promise<void> {
    if (this.playbackMode() !== 'audio') return Promise.resolve();
    return this.stems.schedulePitchShift(
      this.effectiveSemitones(),
      this.tempo(),
      this.playbackSettings.vocalTimbreMode(),
    );
  }

  private shouldUseMasterBypass(
    hasMaster = this.stems.hasMaster,
    hasBacking = this.stems.hasBacking,
  ): boolean {
    if (this.playbackMode() !== 'audio') return false;
    const backingUnity = !hasBacking || this.backingVocalsVolume() === 1;
    return (
      hasMaster &&
      this.effectiveSemitones() === 0 &&
      this.tempo() === 1 &&
      this.playbackSettings.vocalTimbreMode() === 'original' &&
      this.vocalsVolume() === 1 &&
      backingUnity &&
      this.instrumentalVolume() === 1
    );
  }

  private currentReplayGainFactor(info = this.stems.replayGain): number {
    return this.replayGainEnabled() ? replayGainFactor(info, this.replayGainMode()) : 1;
  }

  private applyReplayGain(immediate = false): void {
    const rgFactor = this.currentReplayGainFactor();
    const boostFactor = 10 ** (this.volumeBoostDb() / 20);
    const now = this.context?.currentTime ?? 0;

    this.stems.applyReplayGain(rgFactor, immediate);
    if (this.masterGain) {
      if (immediate) {
        this.masterGain.gain.value = boostFactor;
      } else {
        this.masterGain.gain.setTargetAtTime(boostFactor, now, 0.015);
      }
    }
  }

  private ensureOutputChain(): AudioContext {
    const context = this.getContext();
    if (!this.masterGain || !this.peakLimiter) {
      this.masterGain = context.createGain();
      this.peakLimiter = context.createDynamicsCompressor();
      this.peakLimiter.threshold.value = -1;
      this.peakLimiter.knee.value = 0;
      this.peakLimiter.ratio.value = 20;
      this.peakLimiter.attack.value = 0.003;
      this.peakLimiter.release.value = 0.15;
      this.masterGain.connect(this.peakLimiter).connect(context.destination);

      this.mixAnalyser = context.createAnalyser();
      this.mixAnalyser.fftSize = 2048;
      this.mixTimeBins = new Float32Array(this.mixAnalyser.fftSize);
      this.masterGain.connect(this.mixAnalyser);

      this.applyReplayGain(true);
    }
    return context;
  }

  private reconnectAuxBus(): void {
    if (!this.auxBusGain) return;
    try {
      this.auxBusGain.disconnect();
    } catch {
      // Not previously connected.
    }
    if (this.masterGain) {
      this.auxBusGain.connect(this.masterGain);
    } else if (this.context) {
      this.auxBusGain.connect(this.context.destination);
    }
  }

  private getContext(): AudioContext {
    this.context ??= new AudioContext();
    const context = this.context as AudioContext & {
      setSinkId?: (deviceId: string) => Promise<void>;
    };
    const outId = this._outputDeviceId();
    if (outId && context.setSinkId) {
      void context.setSinkId(outId).catch(() => undefined);
    }
    return this.context;
  }

  private clampTimeToDuration(seconds: number): number {
    const dur = this.duration();
    return dur > 0 ? Math.max(0, Math.min(seconds, dur)) : Math.max(0, seconds);
  }

  private queueUiSync(patch: UiDefaults): void {
    this.pendingUiPatch = { ...this.pendingUiPatch, ...patch };
    this.uiSyncRequests.next();
  }

  private async acquireWakeLock(): Promise<void> {
    if (
      typeof navigator === 'undefined' ||
      !('wakeLock' in navigator) ||
      this.wakeLock ||
      this.wakeLockPending
    )
      return;
    this.wakeLockPending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!this.isPlaying()) {
        await lock.release();
        return;
      }
      this.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (this.wakeLock === lock) this.wakeLock = null;
      });
    } catch (error) {
      console.warn('Could not keep the screen awake:', error);
    } finally {
      this.wakeLockPending = false;
    }
  }

  private updateMediaPositionState(): void {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (typeof navigator.mediaSession.setPositionState !== 'function') return;
    const duration = this.duration();
    if (!Number.isFinite(duration) || duration <= 0) return;
    const position = Math.max(0, Math.min(duration, this.currentTime()));
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: this.tempo(),
        position,
      });
    } catch {
      // Ignore unsupported position state updates.
    }
  }

  private registerMediaSessionHandlers(): void {
    if (typeof navigator === 'undefined') return;
    if ('mediaSession' in navigator) {
      const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
        [
          'play',
          () => {
            if (this.playbackCommand.observed) this.playbackCommand.next('play');
            else void this.play().catch((e) => console.error('Media playback failed:', e));
          },
        ],
        [
          'pause',
          () => {
            if (this.playbackCommand.observed) this.playbackCommand.next('pause');
            else this.pause();
          },
        ],
        ['stop', () => this.pause()],
        ['nexttrack', () => this.trackNavigation.next('next')],
        ['previoustrack', () => this.trackNavigation.next('previous')],
        ['seekbackward', (d) => this.seek(this.currentTime() - (d.seekOffset ?? MEDIA_SEEK_OFFSET_SECONDS))],
        ['seekforward', (d) => this.seek(this.currentTime() + (d.seekOffset ?? MEDIA_SEEK_OFFSET_SECONDS))],
        ['seekto', (d) => { if (typeof d.seekTime === 'number' && Number.isFinite(d.seekTime)) this.seek(d.seekTime); }],
      ];
      for (const [action, handler] of actions) {
        try {
          navigator.mediaSession.setActionHandler(action, handler);
        } catch {
          // ignore
        }
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.isPlaying()) void this.acquireWakeLock();
      });
    }
  }
}