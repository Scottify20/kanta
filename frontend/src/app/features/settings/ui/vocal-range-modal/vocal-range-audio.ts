import { midiToHz } from '../../../../shared/services/vocal-classification';

const BLEED_TAIL_GUARD_MS = 220;

/**
 * Self-contained warm Electric Piano & lock-chime audio engine for Vocal Range Calibration.
 * Runs on its own lightweight AudioContext so it never disrupts paused MIDI Karaoke playback,
 * routes to Kanta's selected audio output device, and exposes `isGuardingMic()` to pause
 * pitch-lock accumulation during playback + room decay.
 */
export class VocalRangeAudioCue {
  private context: AudioContext | null = null;
  private outputDeviceId = '';
  private muted = false;
  private guardUntilPerfMs = 0;

  setMuted(muted: boolean): void {
    this.muted = muted;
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
    return !this.muted && now < this.guardUntilPerfMs;
  }

  /** Plays a warm Rhodes-style Electric Piano guide tone at `midi`. */
  playGuideNote(midi: number, durationSec = 0.95): void {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const freq = midiToHz(midi);
    const out = ctx.createGain();
    out.gain.setValueAtTime(0.0001, now);
    out.gain.linearRampToValueAtTime(0.24, now + 0.014);
    out.gain.exponentialRampToValueAtTime(0.095, now + 0.24);
    out.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    // Warm low-pass filter to keep timbre mellow and never harsh on speakers
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.setValueAtTime(Math.min(3400, freq * 5.2), now);
    tone.frequency.exponentialRampToValueAtTime(Math.min(1800, freq * 2.4), now + durationSec);

    // Fundamental sine + subtle 2nd harmonic + gentle Rhodes tine bell
    const osc1 = ctx.createOscillator();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq, now);

    const osc2 = ctx.createOscillator();
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(freq * 2, now);
    const g2 = ctx.createGain();
    g2.gain.setValueAtTime(0.18, now);
    g2.gain.exponentialRampToValueAtTime(0.015, now + 0.32);

    const tine = ctx.createOscillator();
    tine.type = 'sine';
    tine.frequency.setValueAtTime(freq * 4, now);
    const gTine = ctx.createGain();
    gTine.gain.setValueAtTime(0.075, now);
    gTine.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);

    osc1.connect(tone);
    osc2.connect(g2).connect(tone);
    tine.connect(gTine).connect(tone);
    tone.connect(out).connect(ctx.destination);

    osc1.start(now);
    osc2.start(now);
    tine.start(now);
    osc1.stop(now + durationSec + 0.04);
    osc2.stop(now + durationSec + 0.04);
    tine.stop(now + durationSec + 0.04);

    this.extendGuard(durationSec * 1000 + BLEED_TAIL_GUARD_MS);
  }

  /** Plays a soft rising two-note chime when a calibration step locks. */
  playStepLockChime(stepIndex: 1 | 2 | 3): void {
    if (this.muted) return;
    const baseMidi = stepIndex === 1 ? 64 : stepIndex === 2 ? 67 : 72;
    this.playBellTone(baseMidi, 0, 0.34, 0.14);
    this.playBellTone(baseMidi + 4, 0.075, 0.42, 0.16);
    this.extendGuard(520 + BLEED_TAIL_GUARD_MS);
  }

  /** Plays a warm celebratory major-9th arpeggio when full vocal calibration finishes. */
  playCompleteFanfare(): void {
    if (this.muted) return;
    const notes = [60, 64, 67, 71, 74];
    notes.forEach((midi, idx) => {
      this.playBellTone(midi, idx * 0.065, 0.65, 0.11);
    });
    this.extendGuard(860 + BLEED_TAIL_GUARD_MS);
  }

  /** Previews a voice preset as a gentle low -> comfort -> high 3-note arpeggio. */
  playRangePreview(lowMidi: number, comfortMidMidi: number, highMidi: number): void {
    if (this.muted) return;
    const seq = [lowMidi, comfortMidMidi, highMidi];
    seq.forEach((m, idx) => {
      this.playBellTone(m, idx * 0.14, 0.62, 0.15);
    });
    this.extendGuard(750 + BLEED_TAIL_GUARD_MS);
  }

  dispose(): void {
    const ctx = this.context;
    this.context = null;
    this.guardUntilPerfMs = 0;
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined);
    }
  }

  private playBellTone(midi: number, delaySec: number, durSec: number, gainPeak: number): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const start = ctx.currentTime + delaySec;
    const freq = midiToHz(midi);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, start);

    const over = ctx.createOscillator();
    over.type = 'triangle';
    over.frequency.setValueAtTime(freq * 2, start);
    const overGain = ctx.createGain();
    overGain.gain.setValueAtTime(0.12, start);
    overGain.gain.exponentialRampToValueAtTime(0.001, start + durSec * 0.5);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(gainPeak, start + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, start + durSec);

    osc.connect(env);
    over.connect(overGain).connect(env);
    env.connect(ctx.destination);

    osc.start(start);
    over.start(start);
    osc.stop(start + durSec + 0.03);
    over.stop(start + durSec + 0.03);
  }

  private ensureContext(): AudioContext | null {
    if (typeof AudioContext === 'undefined') return null;
    if (!this.context || this.context.state === 'closed') {
      this.context = new AudioContext({ latencyHint: 'interactive' });
      const sinkCtx = this.context as AudioContext & {
        setSinkId?: (id: string) => Promise<void>;
      };
      if (this.outputDeviceId && sinkCtx.setSinkId) {
        void sinkCtx.setSinkId(this.outputDeviceId).catch(() => undefined);
      }
    }
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => undefined);
    }
    return this.context;
  }

  private extendGuard(durationMs: number): void {
    const until = performance.now() + durationMs;
    if (until > this.guardUntilPerfMs) {
      this.guardUntilPerfMs = until;
    }
  }
}