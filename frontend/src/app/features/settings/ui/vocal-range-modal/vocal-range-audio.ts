import { midiToHz } from '../../../../shared/services/vocal-classification';

const BLEED_TAIL_GUARD_MS = 210;

function transposeIntoBand(midi: number, minMidi: number, maxMidi: number): number {
  let m = Math.round(midi);
  while (m < minMidi) m += 12;
  while (m > maxMidi) m -= 12;
  return m;
}

/**
 * Self-contained studio Rhodes & voice-anchored chime engine for Vocal Range Calibration.
 * Runs on its own lightweight AudioContext so it never disrupts paused playback, routes to
 * Kanta's selected audio output device, cleanly steals overlapping guide voices on rapid
 * piano/stepper clicks, and exposes `isGuardingMic()` to pause pitch/formant capture during
 * playback + room decay.
 */
export class VocalRangeAudioCue {
  private context: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private dryBus: GainNode | null = null;
  private reverbSend: GainNode | null = null;
  private reverbNode: ConvolverNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;

  private outputDeviceId = '';
  private muted = false;
  private guideGuardUntilMs = 0;
  private chimeGuardUntilMs = 0;

  private activeGuideStop: (() => void) | null = null;
  private previewTimers: ReturnType<typeof setTimeout>[] = [];

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.stopPreview();
      this.stopActiveGuide();
      this.guideGuardUntilMs = 0;
      this.chimeGuardUntilMs = 0;
      if (this.masterGain && this.context) {
        const now = this.context.currentTime;
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setTargetAtTime(0.0001, now, 0.015);
      }
    } else if (this.masterGain && this.context) {
      const now = this.context.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(1, now, 0.015);
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  setOutputDevice(deviceId: string): void {
    this.outputDeviceId = deviceId || '';
    const ctx = this.context as (AudioContext & {
      setSinkId?: (id: string) => Promise<void>;
    }) | null;
    if (ctx?.setSinkId) {
      void ctx.setSinkId(this.outputDeviceId).catch(() => undefined);
    }
  }

  /** True while a reference note or chime is sounding (plus room decay tail) to prevent false mic locks. */
  isGuardingMic(now = performance.now()): boolean {
    if (this.muted) return false;
    return now < Math.max(this.guideGuardUntilMs, this.chimeGuardUntilMs);
  }

  /** Cancels any active guide tone or arpeggio preview immediately. */
  stopAll(): void {
    this.stopPreview();
    this.stopActiveGuide();
    this.guideGuardUntilMs = 0;
  }

  /** Plays a warm Rhodes-style Electric Piano guide tone at `midi`, cleanly stealing any prior guide note. */
  playGuideNote(midi: number, durationSec = 0.88): void {
    if (this.muted) return;
    this.stopPreview();
    this.stopActiveGuide();

    const stopFn = this.triggerRhodesVoice(midi, 0, durationSec, 0.25);
    if (!stopFn) return;
    this.activeGuideStop = stopFn;
    this.guideGuardUntilMs = performance.now() + durationSec * 1000 + BLEED_TAIL_GUARD_MS;
  }

  /**
   * Plays a warm rising glass-bell chime when a calibration step locks.
   * When `anchorMidi` is supplied, harmonizes off the singer's own pitch class in a pleasant C4–D5 band.
   */
  playStepLockChime(stepIndex: 1 | 2 | 3, anchorMidi?: number | null): void {
    if (this.muted) return;
    const baseMidi =
      typeof anchorMidi === 'number' && Number.isFinite(anchorMidi)
        ? transposeIntoBand(anchorMidi, 60, 72)
        : stepIndex === 1
          ? 64
          : stepIndex === 2
            ? 67
            : 72;

    if (stepIndex === 1) {
      this.playBellTone(baseMidi, 0, 0.34, 0.13);
      this.playBellTone(baseMidi + 7, 0.07, 0.42, 0.15);
    } else if (stepIndex === 2) {
      this.playBellTone(baseMidi, 0, 0.34, 0.13);
      this.playBellTone(baseMidi + 4, 0.065, 0.42, 0.15);
    } else {
      this.playBellTone(baseMidi, 0, 0.32, 0.13);
      this.playBellTone(baseMidi + 7, 0.06, 0.38, 0.14);
      this.playBellTone(baseMidi + 12, 0.125, 0.46, 0.14);
    }
    this.extendChimeGuard(540 + BLEED_TAIL_GUARD_MS);
  }

  /** Plays a warm celebratory major-9th arpeggio rooted in the singer's own sweet-spot pitch class. */
  playCompleteFanfare(anchorMidi?: number | null): void {
    if (this.muted) return;
    const root =
      typeof anchorMidi === 'number' && Number.isFinite(anchorMidi)
        ? transposeIntoBand(anchorMidi, 57, 68)
        : 60;
    const intervals = [0, 4, 7, 11, 14];
    intervals.forEach((semi, idx) => {
      this.playBellTone(root + semi, idx * 0.062, 0.62, 0.11);
    });
    this.extendChimeGuard(840 + BLEED_TAIL_GUARD_MS);
  }

  /** Gentle muted downward nudge when a user tries to lock an invalid note (e.g., low above high). */
  playSoftErrorCue(): void {
    if (this.muted) return;
    this.playBellTone(55, 0, 0.18, 0.09);
    this.playBellTone(52, 0.075, 0.24, 0.085);
    this.extendChimeGuard(340 + BLEED_TAIL_GUARD_MS);
  }

  /**
   * Previews a vocal range as a warm Low → Sweet Spot → High Rhodes arpeggio so bass notes
   * remain clear on all speakers, optionally driving a visual highlight callback in sync.
   */
  playRangePreview(
    lowMidi: number,
    comfortMidMidi: number,
    highMidi: number,
    onStep?: (midi: number | null) => void,
  ): void {
    if (this.muted) return;
    this.stopPreview();
    this.stopActiveGuide();

    const seq = [lowMidi, comfortMidMidi, highMidi];
    const stepMs = 230;
    const noteDurSec = 0.62;

    seq.forEach((midi, idx) => {
      const delayMs = idx * stepMs;
      const timer = setTimeout(() => {
        if (this.muted) return;
        this.triggerRhodesVoice(midi, 0, noteDurSec, 0.21);
        onStep?.(midi);
      }, delayMs);
      this.previewTimers.push(timer);
    });

    const clearTimer = setTimeout(() => {
      onStep?.(null);
      this.previewTimers = [];
    }, (seq.length - 1) * stepMs + 480);
    this.previewTimers.push(clearTimer);

    const totalMs = (seq.length - 1) * stepMs + noteDurSec * 1000 + BLEED_TAIL_GUARD_MS;
    this.guideGuardUntilMs = performance.now() + totalMs;
  }

  dispose(): void {
    this.stopAll();
    const ctx = this.context;
    this.context = null;
    this.masterGain = null;
    this.dryBus = null;
    this.reverbSend = null;
    this.reverbNode = null;
    this.limiter = null;
    this.guideGuardUntilMs = 0;
    this.chimeGuardUntilMs = 0;
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined);
    }
  }

  private stopActiveGuide(): void {
    const stop = this.activeGuideStop;
    this.activeGuideStop = null;
    stop?.();
  }

  private stopPreview(): void {
    for (const timer of this.previewTimers) {
      clearTimeout(timer);
    }
    this.previewTimers = [];
  }

  private triggerRhodesVoice(
    midi: number,
    delaySec: number,
    durSec: number,
    gainPeak: number,
  ): (() => void) | null {
    const ctx = this.ensureContext();
    if (!ctx || !this.dryBus) return null;

    const start = ctx.currentTime + delaySec;
    const freq = midiToHz(midi);

    // Extra harmonic warmth on low bass notes (< C3) so they project cleanly on small speakers
    const lowNoteBoost = freq < 140 ? 1.38 : 1.0;

    const out = ctx.createGain();
    out.gain.setValueAtTime(0.0001, start);
    out.gain.linearRampToValueAtTime(gainPeak, start + 0.012);
    out.gain.exponentialRampToValueAtTime(gainPeak * 0.42, start + 0.22);
    out.gain.exponentialRampToValueAtTime(0.0001, start + durSec);

    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.setValueAtTime(Math.min(3600, Math.max(950, freq * 5.6)), start);
    tone.frequency.exponentialRampToValueAtTime(
      Math.min(1850, Math.max(580, freq * 2.5)),
      start + durSec,
    );

    const osc1 = ctx.createOscillator();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq, start);

    const osc2 = ctx.createOscillator();
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(freq * 2, start);
    const g2 = ctx.createGain();
    g2.gain.setValueAtTime(0.2 * lowNoteBoost, start);
    g2.gain.exponentialRampToValueAtTime(0.02, start + 0.34);

    const osc3 = ctx.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(freq * 3, start);
    const g3 = ctx.createGain();
    g3.gain.setValueAtTime(0.065 * lowNoteBoost, start);
    g3.gain.exponentialRampToValueAtTime(0.001, start + 0.2);

    const tine = ctx.createOscillator();
    tine.type = 'sine';
    tine.frequency.setValueAtTime(freq * 4, start);
    const gTine = ctx.createGain();
    gTine.gain.setValueAtTime(0.065, start);
    gTine.gain.exponentialRampToValueAtTime(0.0001, start + 0.13);

    osc1.connect(tone);
    osc2.connect(g2).connect(tone);
    osc3.connect(g3).connect(tone);
    tine.connect(gTine).connect(tone);
    tone.connect(out).connect(this.dryBus);

    osc1.start(start);
    osc2.start(start);
    osc3.start(start);
    tine.start(start);

    const endAt = start + durSec + 0.04;
    osc1.stop(endAt);
    osc2.stop(endAt);
    osc3.stop(endAt);
    tine.stop(endAt);

    let stopped = false;
    return () => {
      if (stopped || !this.context || this.context.state === 'closed') return;
      stopped = true;
      const now = this.context.currentTime;
      out.gain.cancelScheduledValues(now);
      out.gain.setValueAtTime(Math.max(0.0001, out.gain.value), now);
      out.gain.exponentialRampToValueAtTime(0.0001, now + 0.028);
      const stopAt = now + 0.035;
      try {
        osc1.stop(stopAt);
        osc2.stop(stopAt);
        osc3.stop(stopAt);
        tine.stop(stopAt);
      } catch {
        // Already stopped
      }
    };
  }

  private playBellTone(midi: number, delaySec: number, durSec: number, gainPeak: number): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.dryBus) return;
    const start = ctx.currentTime + delaySec;
    const freq = midiToHz(midi);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, start);

    const over = ctx.createOscillator();
    over.type = 'triangle';
    over.frequency.setValueAtTime(freq * 2, start);
    const overGain = ctx.createGain();
    overGain.gain.setValueAtTime(0.11, start);
    overGain.gain.exponentialRampToValueAtTime(0.001, start + durSec * 0.48);

    const shimmer = ctx.createOscillator();
    shimmer.type = 'sine';
    shimmer.frequency.setValueAtTime(freq * 3, start);
    const shimmerGain = ctx.createGain();
    shimmerGain.gain.setValueAtTime(0.032, start);
    shimmerGain.gain.exponentialRampToValueAtTime(0.0001, start + durSec * 0.3);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(gainPeak, start + 0.01);
    env.gain.exponentialRampToValueAtTime(0.0001, start + durSec);

    osc.connect(env);
    over.connect(overGain).connect(env);
    shimmer.connect(shimmerGain).connect(env);
    env.connect(this.dryBus);

    osc.start(start);
    over.start(start);
    shimmer.start(start);
    const stopAt = start + durSec + 0.03;
    osc.stop(stopAt);
    over.stop(stopAt);
    shimmer.stop(stopAt);
  }

  private buildRoomImpulse(ctx: AudioContext): AudioBuffer {
    const durationSec = 0.34;
    const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const decay = (1 - t) ** 3.2;
        const white = Math.random() * 2 - 1;
        // One-pole low-pass for a warm, dark wood-studio reflection tail
        lp = lp * 0.72 + white * 0.28;
        data[i] = lp * decay;
      }
    }
    return buffer;
  }

  private ensureContext(): AudioContext | null {
    if (typeof AudioContext === 'undefined') return null;
    if (!this.context || this.context.state === 'closed') {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      const sinkCtx = ctx as AudioContext & {
        setSinkId?: (id: string) => Promise<void>;
      };
      if (this.outputDeviceId && sinkCtx.setSinkId) {
        void sinkCtx.setSinkId(this.outputDeviceId).catch(() => undefined);
      }

      const dryBus = ctx.createGain();
      dryBus.gain.value = 1;

      const reverbSend = ctx.createGain();
      reverbSend.gain.value = 0.16;

      const reverbNode = ctx.createConvolver();
      reverbNode.buffer = this.buildRoomImpulse(ctx);

      const masterGain = ctx.createGain();
      masterGain.gain.value = this.muted ? 0.0001 : 1;

      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 6;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.08;

      dryBus.connect(masterGain);
      dryBus.connect(reverbSend).connect(reverbNode).connect(masterGain);
      masterGain.connect(limiter).connect(ctx.destination);

      this.context = ctx;
      this.dryBus = dryBus;
      this.reverbSend = reverbSend;
      this.reverbNode = reverbNode;
      this.masterGain = masterGain;
      this.limiter = limiter;
    }
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => undefined);
    }
    return this.context;
  }

  private extendChimeGuard(durationMs: number): void {
    const until = performance.now() + durationMs;
    if (until > this.chimeGuardUntilMs) {
      this.chimeGuardUntilMs = until;
    }
  }
}