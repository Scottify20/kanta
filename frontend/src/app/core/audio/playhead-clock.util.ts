export interface PlayheadClockSample {
  playing: boolean;
  rawSongMs: number;
  perfMs: number;
  audioCtxSec: number | null;
  tempo: number;
}

const DRIFT_DEADBAND_MS = 18;
const SNAP_THRESHOLD_MS = 260;
const MAX_DT_SEC = 0.06;
const MAX_AUDIO_CTX_DT_SEC = 0.08;

/**
 * Continuous monotonic playhead clock anchored to AudioContext.currentTime / performance.now().
 * Ignores coarse HTMLAudioElement.currentTime staircase jitter within a small deadband and
 * gently damps larger drift without reversing or snapping during normal forward playback.
 */
export class MonotonicPlayheadClock {
  private anchored = false;
  private songMs = -1;
  private lastPerfMs = 0;
  private lastAudioCtxSec: number | null = null;

  sample(input: PlayheadClockSample): number {
    const rawSongMs = Number.isFinite(input.rawSongMs) ? Math.max(0, input.rawSongMs) : 0;
    if (!input.playing) {
      this.anchored = false;
      this.songMs = rawSongMs;
      this.lastPerfMs = input.perfMs;
      this.lastAudioCtxSec = null;
      return this.songMs;
    }

    const rate = Math.max(0.5, Number.isFinite(input.tempo) && input.tempo > 0 ? input.tempo : 1);
    const audioCtxSec =
      input.audioCtxSec !== null && Number.isFinite(input.audioCtxSec) ? input.audioCtxSec : null;

    if (!this.anchored || this.songMs < 0) {
      this.anchored = true;
      this.songMs = rawSongMs;
      this.lastPerfMs = input.perfMs;
      this.lastAudioCtxSec = audioCtxSec;
      return this.songMs;
    }

    let dtSec: number;
    const ctxDelta =
      audioCtxSec !== null && this.lastAudioCtxSec !== null
        ? audioCtxSec - this.lastAudioCtxSec
        : 0;
    if (ctxDelta > 0 && ctxDelta <= MAX_AUDIO_CTX_DT_SEC) {
      dtSec = ctxDelta;
    } else {
      dtSec = Math.max(0, Math.min(MAX_DT_SEC, (input.perfMs - this.lastPerfMs) / 1000));
    }

    let pred = this.songMs + dtSec * 1000 * rate;
    const err = rawSongMs - pred;

    if (Math.abs(err) >= SNAP_THRESHOLD_MS) {
      pred = rawSongMs;
    } else if (Math.abs(err) > DRIFT_DEADBAND_MS) {
      const excess = err - Math.sign(err) * DRIFT_DEADBAND_MS;
      pred += excess * Math.min(0.14, dtSec * 4.5);
      // Enforce monotonicity during normal forward playback.
      pred = Math.max(this.songMs, pred);
    }

    this.songMs = Math.max(0, pred);
    this.lastPerfMs = input.perfMs;
    this.lastAudioCtxSec = audioCtxSec;
    return this.songMs;
  }

  reset(): void {
    this.anchored = false;
    this.songMs = -1;
    this.lastPerfMs = 0;
    this.lastAudioCtxSec = null;
  }
}
