import SignalsmithStretch from 'signalsmith-stretch';
import type { SignalsmithStretchNode, StretchSchedule } from 'signalsmith-stretch';

import {
  PlaybackIssue,
  ReplayGainInfo,
  StemSources,
  rampAudioParam,
  resolveAudioSource,
} from './audio-player.util';

type ExtendedStretchSchedule = StretchSchedule & {
  formantSemitones?: number;
  tonalityHz?: number;
};

export interface StemMixSnapshot {
  vocalsVolume: number;
  backingVolume: number;
  instrumentalVolume: number;
  replayGainFactor: number;
  tempo: number;
  effectiveSemitones: number;
  leadFormantSemitones: number;
  backingFormantSemitones: number;
  shouldUseMasterBypass: boolean;
}

export interface StemEngineCallbacks {
  isActiveMode: () => boolean;
  isPlaying: () => boolean;
  isSwitching: () => boolean;
  onTimeUpdate: (seconds: number) => void;
  onEnded: () => void;
  onIssue: (issue: PlaybackIssue) => void;
  onStretchAvailabilityChange?: (available: boolean) => void;
}

const AUDIO_SEEK_SETTLE_MS = 500;
const MAX_FORMANT_SEMITONES = 4.5;

function clampFormant(semitones: number): number {
  if (!Number.isFinite(semitones)) return 0;
  return Math.max(-MAX_FORMANT_SEMITONES, Math.min(MAX_FORMANT_SEMITONES, semitones));
}

export class StemEngine {
  private context: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private outputDeviceId = '';

  private vocalsAudio: HTMLAudioElement | null = null;
  private backingAudio: HTMLAudioElement | null = null;
  private instrumentalAudio: HTMLAudioElement | null = null;
  private masterAudio: HTMLAudioElement | null = null;

  private vocalsGain: GainNode | null = null;
  private backingGain: GainNode | null = null;
  private instrumentalGain: GainNode | null = null;
  private stemsMixGain: GainNode | null = null;
  private masterBypassGain: GainNode | null = null;
  private stemsReplayGain: GainNode | null = null;

  private vocalsSource: MediaElementAudioSourceNode | null = null;
  private backingSource: MediaElementAudioSourceNode | null = null;
  private instrumentalSource: MediaElementAudioSourceNode | null = null;
  private masterSource: MediaElementAudioSourceNode | null = null;

  private vocalsStretch: SignalsmithStretchNode | null = null;
  private backingStretch: SignalsmithStretchNode | null = null;
  private instrumentalStretch: SignalsmithStretchNode | null = null;

  private loadedBackingSource: string | null = null;
  private loadedMasterSource: string | null = null;
  private loadedFormantBaseHz = 0;
  private replayGainInfo: ReplayGainInfo | undefined;
  private usingMasterBypass = false;
  private outputLatencySeconds = 0;

  private loadSeq = 0;
  private pitchShiftSeq = 0;
  private pendingSeekTarget: number | null = null;
  private pendingSeekUntilMs = 0;

  constructor(private readonly cb: StemEngineCallbacks) {}

  get hasStems(): boolean {
    return !!this.vocalsAudio && !!this.instrumentalAudio;
  }

  get hasStretch(): boolean {
    return !!this.vocalsStretch && !!this.instrumentalStretch;
  }

  get hasBacking(): boolean {
    return !!this.backingAudio;
  }

  get hasMaster(): boolean {
    return !!this.masterAudio;
  }

  get replayGain(): ReplayGainInfo | undefined {
    return this.replayGainInfo;
  }

  getOutputLatencySeconds(): number {
    if (!this.hasStems || this.usingMasterBypass) return 0;
    return this.outputLatencySeconds;
  }

  setOutputDevice(id: string): void {
    this.outputDeviceId = id;
    for (const audio of [
      this.vocalsAudio,
      this.backingAudio,
      this.instrumentalAudio,
      this.masterAudio,
    ]) {
      const mediaElement = audio as (HTMLAudioElement & {
        setSinkId?: (deviceId: string) => Promise<void>;
      }) | null;
      if (mediaElement?.setSinkId) {
        void mediaElement.setSinkId(id).catch(() => undefined);
      }
    }
  }

  hasLoadedSources(
    sources: Pick<StemSources, 'vocals' | 'instrumental' | 'backing' | 'master'>,
  ): boolean {
    const baseMatch =
      this.vocalsAudio?.getAttribute('src') === resolveAudioSource(sources.vocals) &&
      this.instrumentalAudio?.getAttribute('src') === resolveAudioSource(sources.instrumental) &&
      (this.loadedMasterSource ?? this.masterAudio?.getAttribute('src') ?? null) ===
        (sources.master ? resolveAudioSource(sources.master) : null);

    if (!baseMatch) return false;
    if (sources.backing === undefined) return true;
    return (
      (this.loadedBackingSource ?? this.backingAudio?.getAttribute('src') ?? null) ===
      (sources.backing ? resolveAudioSource(sources.backing) : null)
    );
  }

  computeDuration(): number {
    return Math.max(
      this.vocalsAudio?.duration || 0,
      this.instrumentalAudio?.duration || 0,
      this.backingAudio?.duration || 0,
      this.masterAudio?.duration || 0,
    );
  }

  async load(
    sources: StemSources,
    context: AudioContext,
    masterGain: GainNode,
    mix: StemMixSnapshot,
    initialSeekSeconds = 0,
  ): Promise<{ duration: number; startTime: number } | null> {
    this.release(false);
    const seq = ++this.loadSeq;
    this.context = context;
    this.masterGain = masterGain;

    const vocalsAudio = this.createAudio(sources.vocals);
    const instrumentalAudio = this.createAudio(sources.instrumental);
    const backingAudio = sources.backing ? this.createAudio(sources.backing) : null;

    this.vocalsAudio = vocalsAudio;
    this.backingAudio = backingAudio;
    this.instrumentalAudio = instrumentalAudio;
    this.masterAudio = sources.master ? this.createAudio(sources.master) : null;
    this.loadedBackingSource = sources.backing ? resolveAudioSource(sources.backing) : null;
    this.loadedMasterSource = sources.master ? resolveAudioSource(sources.master) : null;
    this.replayGainInfo = sources.replayGain;
    this.loadedFormantBaseHz =
      typeof sources.formantBaseHz === 'number' &&
      Number.isFinite(sources.formantBaseHz) &&
      sources.formantBaseHz > 50
        ? sources.formantBaseHz
        : 0;

    try {
      let vocalsStretch: SignalsmithStretchNode | null = null;
      let backingStretch: SignalsmithStretchNode | null = null;
      let instrumentalStretch: SignalsmithStretchNode | null = null;
      try {
        const worklets = await Promise.all([
          SignalsmithStretch(context),
          SignalsmithStretch(context),
          ...(backingAudio ? [SignalsmithStretch(context)] : []),
        ]);
        vocalsStretch = worklets[0];
        instrumentalStretch = worklets[1];
        backingStretch = worklets[2] ?? null;
      } catch (error) {
        this.stopStretch(vocalsStretch);
        this.stopStretch(backingStretch);
        this.stopStretch(instrumentalStretch);
        vocalsStretch = null;
        backingStretch = null;
        instrumentalStretch = null;
        this.reportPitchShiftFailure(error);
      }

      if (seq !== this.loadSeq) {
        this.stopStretch(vocalsStretch);
        this.stopStretch(backingStretch);
        this.stopStretch(instrumentalStretch);
        return null;
      }

      this.vocalsStretch = vocalsStretch;
      this.backingStretch = backingStretch;
      this.instrumentalStretch = instrumentalStretch;
      const stretchReady = !!vocalsStretch && !!instrumentalStretch;
      this.cb.onStretchAvailabilityChange?.(stretchReady);
      this.watchStretchProcessor(vocalsStretch);
      this.watchStretchProcessor(backingStretch);
      this.watchStretchProcessor(instrumentalStretch);

      this.vocalsSource = context.createMediaElementSource(vocalsAudio);
      this.backingSource = backingAudio ? context.createMediaElementSource(backingAudio) : null;
      this.instrumentalSource = context.createMediaElementSource(instrumentalAudio);
      this.masterSource = this.masterAudio
        ? context.createMediaElementSource(this.masterAudio)
        : null;

      this.vocalsGain = context.createGain();
      this.backingGain = backingAudio ? context.createGain() : null;
      this.instrumentalGain = context.createGain();
      this.stemsMixGain = context.createGain();
      this.masterBypassGain = context.createGain();
      this.stemsReplayGain = context.createGain();

      this.vocalsGain.gain.value = mix.vocalsVolume;
      if (this.backingGain) this.backingGain.gain.value = mix.backingVolume;
      this.instrumentalGain.gain.value = mix.instrumentalVolume;
      this.stemsReplayGain.gain.value = mix.replayGainFactor;

      await Promise.all([
        this.waitForMetadata(vocalsAudio),
        this.waitForMetadata(instrumentalAudio),
      ]);
      if (seq !== this.loadSeq) return null;

      if (this.backingAudio) {
        try {
          await this.waitForMetadata(this.backingAudio);
        } catch (error) {
          console.warn('Backing vocals stem unavailable; continuing with lead & instrumental:', error);
          this.backingSource?.disconnect();
          this.backingGain?.disconnect();
          this.stopStretch(this.backingStretch);
          this.disposeAudio(this.backingAudio);
          this.backingSource = null;
          this.backingGain = null;
          this.backingStretch = null;
          this.backingAudio = null;
          this.loadedBackingSource = null;
        }
      }
      if (seq !== this.loadSeq) return null;

      if (this.masterAudio) {
        try {
          await this.waitForMetadata(this.masterAudio);
        } catch (error) {
          console.warn('Master audio unavailable; using separated stems:', error);
          this.masterSource?.disconnect();
          this.disposeAudio(this.masterAudio);
          this.masterSource = null;
          this.masterAudio = null;
        }
      }
      if (seq !== this.loadSeq) return null;

      this.applyTempo(stretchReady ? mix.tempo : 1);
      this.usingMasterBypass = mix.shouldUseMasterBypass && !!this.masterAudio;
      this.stemsMixGain.gain.value = this.usingMasterBypass ? 0 : 1;
      this.masterBypassGain.gain.value = this.usingMasterBypass ? 1 : 0;

      const stemsReplayGain = this.stemsReplayGain;
      stemsReplayGain.connect(masterGain);

      const vocalsOut = this.vocalsStretch
        ? this.vocalsSource.connect(this.vocalsStretch)
        : this.vocalsSource;
      const instOut = this.instrumentalStretch
        ? this.instrumentalSource.connect(this.instrumentalStretch)
        : this.instrumentalSource;

      vocalsOut.connect(this.vocalsGain).connect(this.stemsMixGain).connect(stemsReplayGain);
      instOut.connect(this.instrumentalGain).connect(this.stemsMixGain).connect(stemsReplayGain);

      if (this.backingSource && this.backingGain) {
        const backingOut = this.backingStretch
          ? this.backingSource.connect(this.backingStretch)
          : this.backingSource;
        backingOut.connect(this.backingGain).connect(this.stemsMixGain).connect(stemsReplayGain);
      }
      this.masterSource?.connect(this.masterBypassGain).connect(stemsReplayGain);

      const boundInst = this.instrumentalAudio;
      boundInst.addEventListener('ended', () => {
        if (
          this.cb.isSwitching() ||
          this.instrumentalAudio !== boundInst ||
          this.usingMasterBypass ||
          !this.cb.isActiveMode()
        )
          return;
        this.cb.onEnded();
      });
      const boundMaster = this.masterAudio;
      boundMaster?.addEventListener('ended', () => {
        if (
          this.cb.isSwitching() ||
          this.masterAudio !== boundMaster ||
          !this.usingMasterBypass ||
          !this.cb.isActiveMode()
        )
          return;
        this.cb.onEnded();
      });

      const duration = this.computeDuration();
      const clampedStart =
        Number.isFinite(initialSeekSeconds) && initialSeekSeconds > 0
          ? duration > 0.15
            ? Math.min(initialSeekSeconds, duration - 0.08)
            : initialSeekSeconds
          : 0;

      if (clampedStart > 0) {
        await this.seekSync(clampedStart, this.usingMasterBypass);
        if (seq !== this.loadSeq) return null;
      }

      await this.schedulePitchShift(
        mix.effectiveSemitones,
        stretchReady ? mix.tempo : 1,
        mix.leadFormantSemitones,
        mix.backingFormantSemitones,
      );
      if (seq !== this.loadSeq) return null;

      this.attachTimeUpdates(boundInst);
      return { duration, startTime: clampedStart };
    } catch (error) {
      if (seq === this.loadSeq) {
        this.release(false);
      }
      throw error;
    }
  }

  async play(): Promise<boolean> {
    const vocals = this.vocalsAudio;
    const backing = this.backingAudio;
    const instrumental = this.instrumentalAudio;
    const master = this.masterAudio;
    if (!vocals || !instrumental) return false;

    const critical: Promise<void>[] = [
      vocals.play(),
      instrumental.play(),
      ...(backing ? [backing.play()] : []),
    ];
    if (master) {
      if (this.usingMasterBypass) {
        critical.push(master.play());
      } else {
        void master.play().catch(() => undefined);
      }
    }
    await Promise.all(critical);

    return (
      this.vocalsAudio === vocals &&
      this.backingAudio === backing &&
      this.instrumentalAudio === instrumental &&
      this.masterAudio === master
    );
  }

  pause(): void {
    this.vocalsAudio?.pause();
    this.backingAudio?.pause();
    this.instrumentalAudio?.pause();
    this.masterAudio?.pause();
  }

  seekImmediate(seconds: number): void {
    this.setPendingSeek(seconds);
    if (this.vocalsAudio) this.vocalsAudio.currentTime = seconds;
    if (this.backingAudio) this.backingAudio.currentTime = seconds;
    if (this.instrumentalAudio) this.instrumentalAudio.currentTime = seconds;
    if (this.masterAudio) this.masterAudio.currentTime = seconds;
  }

  seekSync(target: number, includeMaster = false): Promise<void> {
    this.setPendingSeek(target);
    const critical = [
      this.vocalsAudio,
      this.backingAudio,
      this.instrumentalAudio,
      ...(includeMaster ? [this.masterAudio] : []),
    ].filter((el): el is HTMLAudioElement => !!el);

    if (
      !includeMaster &&
      this.masterAudio &&
      this.masterAudio.readyState >= HTMLMediaElement.HAVE_METADATA
    ) {
      try {
        this.masterAudio.currentTime = target;
      } catch {
        // ignore
      }
    }

    if (!critical.length) return Promise.resolve();

    return Promise.all(
      critical.map(
        (el) =>
          new Promise<void>((resolve) => {
            const doSeek = (): void => {
              if (
                Math.abs(el.currentTime - target) < 0.03 &&
                el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
                !el.seeking
              ) {
                resolve();
                return;
              }
              let done = false;
              const finish = (): void => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                el.removeEventListener('seeked', onSeeked);
                el.removeEventListener('canplay', onCanPlay);
                resolve();
              };
              const onCanPlay = (): void => {
                if (!el.seeking) finish();
              };
              const onSeeked = (): void => {
                if (el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
                  finish();
                }
              };
              const timer = setTimeout(finish, 1200);
              el.addEventListener('seeked', onSeeked);
              el.addEventListener('canplay', onCanPlay);
              el.currentTime = target;
            };

            if (el.readyState >= HTMLMediaElement.HAVE_METADATA) {
              doSeek();
            } else {
              void this.waitForMetadata(el).then(doSeek, () => resolve());
            }
          }),
      ),
    ).then(() => undefined);
  }

  setVocalsVolume(value: number): void {
    if (this.vocalsGain) this.vocalsGain.gain.value = value;
  }

  setBackingVolume(value: number): void {
    if (this.backingGain) this.backingGain.gain.value = value;
  }

  setInstrumentalVolume(value: number): void {
    if (this.instrumentalGain) this.instrumentalGain.gain.value = value;
  }

  applyReplayGain(factor: number, immediate = false): void {
    if (!this.stemsReplayGain) return;
    const now = this.context?.currentTime ?? 0;
    if (immediate) {
      this.stemsReplayGain.gain.value = factor;
    } else {
      this.stemsReplayGain.gain.setTargetAtTime(factor, now, 0.015);
    }
  }

  applyTempo(rate: number): void {
    const hasStretch = !!(this.vocalsStretch && this.instrumentalStretch);
    const effectiveRate = hasStretch ? rate : 1;
    for (const audio of [
      this.vocalsAudio,
      this.backingAudio,
      this.instrumentalAudio,
      this.masterAudio,
    ]) {
      if (!audio) continue;
      audio.playbackRate = effectiveRate;
      const preserve = !hasStretch;
      const el = audio as HTMLAudioElement & {
        preservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
        mozPreservesPitch?: boolean;
      };
      if ('preservesPitch' in el) el.preservesPitch = preserve;
      if ('webkitPreservesPitch' in el) el.webkitPreservesPitch = preserve;
      if ('mozPreservesPitch' in el) el.mozPreservesPitch = preserve;
    }
  }

  muteOutputs(): void {
    const now = this.context?.currentTime ?? 0;
    if (this.stemsMixGain) rampAudioParam(this.stemsMixGain.gain, 0, now);
    if (this.masterBypassGain) rampAudioParam(this.masterBypassGain.gain, 0, now);
  }

  restoreOutputs(shouldBypass: boolean): void {
    this.usingMasterBypass = shouldBypass && !!this.masterAudio;
    const now = this.context?.currentTime ?? 0;
    if (this.stemsMixGain) {
      rampAudioParam(this.stemsMixGain.gain, this.usingMasterBypass ? 0 : 1, now);
    }
    if (this.masterBypassGain) {
      rampAudioParam(this.masterBypassGain.gain, this.usingMasterBypass ? 1 : 0, now);
    }
  }

  updateMasterBypass(shouldBypass: boolean): void {
    if (!this.stemsMixGain || !this.masterBypassGain) return;
    const next = shouldBypass && !!this.masterAudio;
    if (next === this.usingMasterBypass) return;
    this.restoreOutputs(next);
  }

  async schedulePitchShift(
    effectiveSemitones: number,
    tempo: number,
    leadFormantSemitones: number,
    backingFormantSemitones = 0,
  ): Promise<void> {
    const req = ++this.pitchShiftSeq;
    const vocals = this.vocalsStretch;
    const backing = this.backingStretch;
    const instrumental = this.instrumentalStretch;
    const context = this.context;
    if (!vocals || !instrumental || !context) return;

    try {
      const latencies = await Promise.all([
        vocals.latency(),
        instrumental.latency(),
        ...(backing ? [backing.latency()] : []),
      ]);
      if (
        req !== this.pitchShiftSeq ||
        this.vocalsStretch !== vocals ||
        this.backingStretch !== backing ||
        this.instrumentalStretch !== instrumental
      ) {
        return;
      }

      this.outputLatencySeconds = Math.max(...latencies);
      const tempoComp = tempo === 1 ? 0 : -12 * Math.log2(tempo);
      const totalSemitones = effectiveSemitones + tempoComp;
      const leadFormant = clampFormant(leadFormantSemitones);
      const backingFormant = clampFormant(backingFormantSemitones);
      const outputTime = context.currentTime + this.outputLatencySeconds;

      const vocalSchedule: ExtendedStretchSchedule = {
        active: true,
        output: outputTime,
        semitones: totalSemitones,
        formantCompensation: true,
        formantSemitones: leadFormant,
        formantBaseHz: this.loadedFormantBaseHz,
        tonalityHz: 6000,
      };
      const backingSchedule: ExtendedStretchSchedule = {
        active: true,
        output: outputTime,
        semitones: totalSemitones,
        formantCompensation: true,
        formantSemitones: backingFormant,
        formantBaseHz: this.loadedFormantBaseHz,
        tonalityHz: 6000,
      };
      const instSchedule: ExtendedStretchSchedule = {
        active: true,
        output: outputTime,
        semitones: totalSemitones,
        formantCompensation: false,
        formantBaseHz: 0,
      };

      await Promise.all([
        vocals.schedule(vocalSchedule),
        instrumental.schedule(instSchedule),
        ...(backing ? [backing.schedule(backingSchedule)] : []),
      ]);
    } catch (error) {
      if (
        req === this.pitchShiftSeq &&
        this.vocalsStretch === vocals &&
        this.backingStretch === backing &&
        this.instrumentalStretch === instrumental
      ) {
        this.fallbackToDirectPlayback(error);
      }
    }
  }

  getLiveCurrentTime(fallback: number): number {
    const raw =
      this.usingMasterBypass && this.masterAudio
        ? this.masterAudio.currentTime
        : (this.instrumentalAudio?.currentTime ?? this.vocalsAudio?.currentTime ?? fallback);
    const live = Number.isFinite(raw) ? Math.max(0, raw) : fallback;

    if (this.pendingSeekTarget !== null) {
      if (Math.abs(live - this.pendingSeekTarget) <= 0.35) {
        this.pendingSeekTarget = null;
        this.pendingSeekUntilMs = 0;
        return live;
      }
      if (performance.now() < this.pendingSeekUntilMs) {
        return this.pendingSeekTarget;
      }
      this.pendingSeekTarget = null;
      this.pendingSeekUntilMs = 0;
    }
    return live;
  }

  release(deferDisposal = false): void {
    this.loadSeq++;
    this.pitchShiftSeq++;
    this.pause();
    this.outputLatencySeconds = 0;
    this.pendingSeekTarget = null;
    this.pendingSeekUntilMs = 0;

    const oldVStretch = this.vocalsStretch;
    const oldBStretch = this.backingStretch;
    const oldIStretch = this.instrumentalStretch;
    const oldVAudio = this.vocalsAudio;
    const oldBAudio = this.backingAudio;
    const oldIAudio = this.instrumentalAudio;
    const oldMAudio = this.masterAudio;

    this.vocalsSource?.disconnect();
    this.backingSource?.disconnect();
    this.instrumentalSource?.disconnect();
    this.masterSource?.disconnect();
    this.vocalsGain?.disconnect();
    this.backingGain?.disconnect();
    this.instrumentalGain?.disconnect();
    this.stemsMixGain?.disconnect();
    this.masterBypassGain?.disconnect();
    this.stemsReplayGain?.disconnect();

    this.vocalsAudio = null;
    this.backingAudio = null;
    this.instrumentalAudio = null;
    this.masterAudio = null;
    this.vocalsSource = null;
    this.backingSource = null;
    this.instrumentalSource = null;
    this.masterSource = null;
    this.vocalsStretch = null;
    this.backingStretch = null;
    this.instrumentalStretch = null;
    this.vocalsGain = null;
    this.backingGain = null;
    this.instrumentalGain = null;
    this.stemsMixGain = null;
    this.masterBypassGain = null;
    this.stemsReplayGain = null;
    this.replayGainInfo = undefined;
    this.loadedFormantBaseHz = 0;
    this.usingMasterBypass = false;
    this.loadedBackingSource = null;
    this.loadedMasterSource = null;

    const finalize = (): void => {
      this.stopStretch(oldVStretch);
      this.stopStretch(oldBStretch);
      this.stopStretch(oldIStretch);
      this.disposeAudio(oldVAudio);
      this.disposeAudio(oldBAudio);
      this.disposeAudio(oldIAudio);
      this.disposeAudio(oldMAudio);
    };

    if (deferDisposal) {
      setTimeout(finalize, 90);
    } else {
      finalize();
    }
  }

  private setPendingSeek(target: number): void {
    if (target > 0.05) {
      this.pendingSeekTarget = target;
      this.pendingSeekUntilMs = performance.now() + AUDIO_SEEK_SETTLE_MS;
    } else {
      this.pendingSeekTarget = null;
      this.pendingSeekUntilMs = 0;
    }
  }

  private createAudio(source: string): HTMLAudioElement {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.crossOrigin = 'anonymous';
    audio.src = resolveAudioSource(source);
    const mediaElement = audio as HTMLAudioElement & {
      setSinkId?: (deviceId: string) => Promise<void>;
    };
    if (this.outputDeviceId && mediaElement.setSinkId) {
      void mediaElement.setSinkId(this.outputDeviceId).catch(() => undefined);
    }
    return audio;
  }

  private disposeAudio(audio: HTMLAudioElement | null): void {
    if (!audio) return;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    audio.remove();
  }

  private stopStretch(stretch: SignalsmithStretchNode | null): void {
    if (!stretch) return;
    void stretch
      .stop()
      .catch((error: unknown) => console.warn('Could not stop pitch-shift worklet:', error))
      .finally(() => {
        stretch.disconnect();
        stretch.port.close();
      });
  }

  private waitForMetadata(audio: HTMLAudioElement): Promise<void> {
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      audio.addEventListener('loadedmetadata', () => resolve(), { once: true });
      audio.addEventListener('error', () => reject(audio.error), { once: true });
    });
  }

  private attachTimeUpdates(primaryClock: HTMLAudioElement): void {
    primaryClock.addEventListener('timeupdate', () => {
      if (
        this.cb.isSwitching() ||
        !this.cb.isActiveMode() ||
        this.instrumentalAudio !== primaryClock
      ) {
        return;
      }

      const vocals = this.vocalsAudio;
      const backing = this.backingAudio;
      const instrumental = this.instrumentalAudio;
      const master = this.masterAudio;
      const playing = this.cb.isPlaying();
      let nextTime = 0;

      if (this.usingMasterBypass && master) {
        nextTime = master.currentTime;
        if (playing && instrumental && Math.abs(instrumental.currentTime - nextTime) > 0.12) {
          instrumental.currentTime = nextTime;
        }
        if (playing && vocals && Math.abs(vocals.currentTime - nextTime) > 0.12) {
          vocals.currentTime = nextTime;
        }
        if (playing && backing && Math.abs(backing.currentTime - nextTime) > 0.12) {
          backing.currentTime = nextTime;
        }
      } else {
        const vocalsTime = vocals?.currentTime ?? 0;
        const instTime = instrumental?.currentTime ?? 0;
        if (playing && vocals && instrumental && !instrumental.seeking && Math.abs(vocalsTime - instTime) > 0.08) {
          vocals.currentTime = instTime;
        }
        if (playing && backing && instrumental && !instrumental.seeking && Math.abs(backing.currentTime - instTime) > 0.08) {
          backing.currentTime = instTime;
        }
        if (playing && master && instrumental && !instrumental.seeking && Math.abs(master.currentTime - instTime) > 0.15) {
          master.currentTime = instTime;
        }
        nextTime = instrumental ? instTime : (vocalsTime + instTime) / 2;
      }

      if (this.pendingSeekTarget !== null) {
        if (Math.abs(nextTime - this.pendingSeekTarget) <= 0.35) {
          this.pendingSeekTarget = null;
          this.pendingSeekUntilMs = 0;
        } else if (performance.now() < this.pendingSeekUntilMs) {
          return;
        } else {
          this.pendingSeekTarget = null;
          this.pendingSeekUntilMs = 0;
        }
      }

      this.cb.onTimeUpdate(nextTime);
    });
  }

  private fallbackToDirectPlayback(error: unknown): void {
    if (
      !this.vocalsAudio ||
      !this.instrumentalAudio ||
      !this.vocalsSource ||
      !this.instrumentalSource ||
      !this.vocalsGain ||
      !this.instrumentalGain ||
      !this.stemsMixGain ||
      !this.stemsReplayGain ||
      !this.masterGain
    ) {
      return;
    }
    this.reportPitchShiftFailure(error);
    this.stopStretch(this.vocalsStretch);
    this.stopStretch(this.backingStretch);
    this.stopStretch(this.instrumentalStretch);
    this.vocalsStretch = null;
    this.backingStretch = null;
    this.instrumentalStretch = null;
    this.outputLatencySeconds = 0;
    this.cb.onStretchAvailabilityChange?.(false);
    this.applyTempo(1);

    this.vocalsSource.disconnect();
    this.backingSource?.disconnect();
    this.instrumentalSource.disconnect();

    this.vocalsSource
      .connect(this.vocalsGain)
      .connect(this.stemsMixGain)
      .connect(this.stemsReplayGain)
      .connect(this.masterGain);
    this.instrumentalSource
      .connect(this.instrumentalGain)
      .connect(this.stemsMixGain)
      .connect(this.stemsReplayGain)
      .connect(this.masterGain);
    if (this.backingSource && this.backingGain) {
      this.backingSource
        .connect(this.backingGain)
        .connect(this.stemsMixGain)
        .connect(this.stemsReplayGain)
        .connect(this.masterGain);
    }
  }

  private watchStretchProcessor(stretch: SignalsmithStretchNode | null): void {
    stretch?.addEventListener(
      'processorerror',
      (error) => {
        if (
          this.vocalsStretch === stretch ||
          this.backingStretch === stretch ||
          this.instrumentalStretch === stretch
        ) {
          this.fallbackToDirectPlayback(error);
        }
      },
      { once: true },
    );
  }

  private reportPitchShiftFailure(error: unknown): void {
    console.error('Signalsmith pitch-shift failed; falling back to direct stem playback:', error);
    this.cb.onIssue({
      kind: 'info',
      message: 'Key & tempo adjustment are unavailable for this song; playback will continue at original pitch and speed.',
    });
  }
}