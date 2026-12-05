import { percentile } from './mic-pitch.util';

const FEEDBACK_MIN_HZ = 350;
const FEEDBACK_MAX_HZ = 8000;
const FEEDBACK_FAST_TRIP_MS = 140;
const FEEDBACK_SUSTAINED_TRIP_MS = 260;
const FEEDBACK_DROP_GRACE_MS = 75;

export interface FeedbackFrameInput {
  analyser: AnalyserNode;
  freqBins: Float32Array<ArrayBuffer>;
  sampleRate: number;
  rawDb: number;
  postTrimDb: number;
  now: number;
}

/**
 * Detects sustained or rapidly growing narrowband speaker-to-mic howling (350 Hz - 8 kHz)
 * while ignoring loud sung notes via flanking prominence, spectral concentration,
 * vocal-harmonic veto, and bin-lock stability.
 */
export class MicFeedbackGuard {
  private trackBin = -1;
  private startPerfMs = 0;
  private startDb = -96;
  private lastHitPerfMs = 0;

  reset(): void {
    this.trackBin = -1;
    this.startPerfMs = 0;
    this.startDb = -96;
    this.lastHitPerfMs = 0;
  }

  /** Returns the ringing frequency (Hz) if feedback tripped, otherwise null. */
  inspect(input: FeedbackFrameInput): number | null {
    const { analyser, freqBins, sampleRate, rawDb, postTrimDb, now } = input;

    if (rawDb < -30 && postTrimDb < -26) {
      this.expireIfStale(now);
      return null;
    }

    analyser.getFloatFrequencyData(freqBins);
    const binHz = sampleRate / analyser.fftSize;
    const bMin = Math.max(2, Math.ceil(FEEDBACK_MIN_HZ / binHz));
    const bMax = Math.min(freqBins.length - 5, Math.floor(FEEDBACK_MAX_HZ / binHz));
    if (bMax <= bMin) return null;

    let peakBin = bMin;
    let peakDb = -160;
    for (let i = bMin; i <= bMax; i++) {
      const db = freqBins[i];
      if (Number.isFinite(db) && db > peakDb) {
        peakDb = db;
        peakBin = i;
      }
    }

    if (peakDb < -52) {
      this.expireIfStale(now);
      return null;
    }

    // 1. Local prominence: peak bin minus flanking neighborhood median (dB)
    const flanks: number[] = [];
    for (let i = Math.max(1, peakBin - 14); i <= Math.max(1, peakBin - 4); i++) {
      if (Number.isFinite(freqBins[i])) flanks.push(freqBins[i]);
    }
    for (
      let i = Math.min(freqBins.length - 1, peakBin + 4);
      i <= Math.min(freqBins.length - 1, peakBin + 14);
      i++
    ) {
      if (Number.isFinite(freqBins[i])) flanks.push(freqBins[i]);
    }
    if (flanks.length < 4) return null;
    const prominenceDb = peakDb - percentile(flanks, 0.5);

    // 2. Single-tone spectral concentration (peak +-2 bins / total 120 Hz - 8 kHz power)
    const totalLo = Math.max(1, Math.floor(120 / binHz));
    let totalPow = 0;
    let peakPow = 0;
    for (let i = totalLo; i <= bMax; i++) {
      const db = freqBins[i];
      if (!Number.isFinite(db) || db <= -120) continue;
      const pow = 10 ** (db / 10);
      totalPow += pow;
      if (Math.abs(i - peakBin) <= 2) {
        peakPow += pow;
      }
    }
    const peakEnergyRatio = peakPow / Math.max(1e-12, totalPow);

    // 3. Vocal harmonic veto for mid frequencies (<1.4 kHz) unless already runaway loud
    const peakHz = peakBin * binHz;
    let hasVocalHarmonic = false;
    if (peakHz < 1400 && rawDb < -14) {
      const maxAround = (center: number): number => {
        let best = -160;
        for (let k = Math.max(1, center - 1); k <= Math.min(freqBins.length - 1, center + 1); k++) {
          if (freqBins[k] > best) best = freqBins[k];
        }
        return best;
      };
      const subBin = Math.round(peakBin / 2);
      const h2Bin = peakBin * 2;
      const subDb = subBin >= 2 ? maxAround(subBin) : -160;
      const h2Db = h2Bin < freqBins.length - 1 ? maxAround(h2Bin) : -160;
      hasVocalHarmonic = subDb >= peakDb - 14 || h2Db >= peakDb - 14;
    }

    if (prominenceDb < 23 || peakEnergyRatio < 0.45 || hasVocalHarmonic) {
      this.expireIfStale(now);
      return null;
    }

    this.lastHitPerfMs = now;
    if (this.trackBin >= 0 && Math.abs(peakBin - this.trackBin) <= 1) {
      const heldMs = now - this.startPerfMs;
      const grewDb = rawDb - this.startDb;
      const fastTrip =
        heldMs >= FEEDBACK_FAST_TRIP_MS &&
        grewDb >= 2.5 &&
        (rawDb >= -18 || postTrimDb >= -16);
      const sustainedTrip =
        heldMs >= FEEDBACK_SUSTAINED_TRIP_MS &&
        prominenceDb >= 24 &&
        peakEnergyRatio >= 0.48;

      if (fastTrip || sustainedTrip) {
        this.reset();
        return Math.round(peakHz);
      }
    } else {
      this.trackBin = peakBin;
      this.startPerfMs = now;
      this.startDb = rawDb;
    }

    return null;
  }

  private expireIfStale(now: number): void {
    if (this.trackBin >= 0 && now - this.lastHitPerfMs > FEEDBACK_DROP_GRACE_MS) {
      this.reset();
    }
  }
}