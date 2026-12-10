import { percentile } from './mic-pitch.util';

const FEEDBACK_MIN_HZ = 350;
const FEEDBACK_MAX_HZ = 8500;
const MAX_CANDIDATE_PEAKS = 4;
const TRACK_EXPIRE_MS = 140;
const FAST_GROWTH_HOLD_MS = 165;
const SUSTAINED_RING_HOLD_MS = 440;
const MIN_PEAK_DB = -52;

export interface FeedbackFrameInput {
  analyser: AnalyserNode;
  freqBins: Float32Array<ArrayBuffer>;
  sampleRate: number;
  rawDb: number;
  rawPeak: number;
  postTrimDb: number;
  detectedHz: number | null;
  pitchClarity: number;
  now: number;
}

interface CandidatePeak {
  bin: number;
  exactHz: number;
  peakDb: number;
  prominenceDb: number;
  shoulderDropDb: number;
}

interface RingTrack {
  exactHz: number;
  startPerfMs: number;
  lastHitPerfMs: number;
  startPeakDb: number;
  lastPeakDb: number;
  maxPeakDb: number;
  hits: number;
  hzSum: number;
  hzSqSum: number;
}

/**
 * Multi-peak parabolic phase-locked acoustic feedback detector (350 Hz - 8.5 kHz):
 * - Tracks up to 4 simultaneous narrowband spectral spikes so music transients never reset an active ring.
 * - Uses local narrowband needle sharpness + flanking prominence instead of a global energy ratio,
 *   catching real feedback even while loud karaoke music plays through speakers.
 * - Uses sub-bin parabolic frequency variance + full-spectrum harmonic veto (1f..6f of YIN pitch)
 *   so sustained sung notes, vibrato, and melody guides do not false-trigger.
 */
export class MicFeedbackGuard {
  private tracks: RingTrack[] = [];

  reset(): void {
    this.tracks = [];
  }

  /** Returns the ringing frequency (Hz) if feedback tripped, otherwise null. */
  inspect(input: FeedbackFrameInput): number | null {
    const {
      analyser,
      freqBins,
      sampleRate,
      rawDb,
      rawPeak,
      postTrimDb,
      detectedHz,
      pitchClarity,
      now,
    } = input;

    // Prune stale tracks first.
    this.tracks = this.tracks.filter((t) => now - t.lastHitPerfMs <= TRACK_EXPIRE_MS);

    if (rawDb < -44 && postTrimDb < -38 && rawPeak < 0.04) {
      return null;
    }

    analyser.getFloatFrequencyData(freqBins);
    const binHz = sampleRate / analyser.fftSize;
    const bMin = Math.max(4, Math.ceil(FEEDBACK_MIN_HZ / binHz));
    const bMax = Math.min(freqBins.length - 6, Math.floor(FEEDBACK_MAX_HZ / binHz));
    if (bMax <= bMin) return null;

    // 1. Collect local spectral maxima that look like narrowband spikes.
    const candidates: CandidatePeak[] = [];
    for (let i = bMin; i <= bMax; i++) {
      const c = freqBins[i];
      if (!Number.isFinite(c) || c < MIN_PEAK_DB) continue;
      const l = freqBins[i - 1];
      const r = freqBins[i + 1];
      if (c < l || c < r) continue;
      // Avoid duplicate adjacent plateau bins
      if (c === l) continue;

      // Narrowband needle check: real standing-wave feedback drops sharply within ±3 bins.
      const sL = freqBins[i - 3];
      const sR = freqBins[i + 3];
      if (!Number.isFinite(sL) || !Number.isFinite(sR)) continue;
      const shoulderDropDb = c - Math.max(sL, sR);
      if (shoulderDropDb < 7.5) continue;

      // Wider local flanking median prominence (±5..±16 bins).
      const flanks: number[] = [];
      const loA = Math.max(2, i - 16);
      const loB = Math.max(2, i - 5);
      for (let k = loA; k <= loB; k++) {
        if (Number.isFinite(freqBins[k])) flanks.push(freqBins[k]);
      }
      const hiA = Math.min(freqBins.length - 2, i + 5);
      const hiB = Math.min(freqBins.length - 2, i + 16);
      for (let k = hiA; k <= hiB; k++) {
        if (Number.isFinite(freqBins[k])) flanks.push(freqBins[k]);
      }
      if (flanks.length < 6) continue;

      const prominenceDb = c - percentile(flanks, 0.5);
      if (prominenceDb < 18) continue;

      // Sub-bin parabolic interpolation for ~1 Hz frequency lock precision.
      const denom = l - 2 * c + r;
      let delta = 0;
      if (Number.isFinite(denom) && Math.abs(denom) > 1e-6) {
        const rawDelta = (0.5 * (l - r)) / denom;
        if (rawDelta > -0.5 && rawDelta < 0.5) delta = rawDelta;
      }
      const exactHz = (i + delta) * binHz;

      candidates.push({
        bin: i,
        exactHz,
        peakDb: c,
        prominenceDb,
        shoulderDropDb,
      });
    }

    if (!candidates.length) {
      return null;
    }

    candidates.sort((a, b) => b.peakDb - a.peakDb);
    const topPeaks = candidates.slice(0, MAX_CANDIDATE_PEAKS);

    const hasActiveVoice =
      detectedHz !== null &&
      Number.isFinite(detectedHz) &&
      detectedHz >= 65 &&
      detectedHz <= 1100 &&
      pitchClarity >= 0.62;

    const isVocalHarmonic = (hz: number): boolean => {
      if (!hasActiveVoice || detectedHz === null) return false;
      for (let mult = 1; mult <= 6; mult++) {
        const hHz = detectedHz * mult;
        if (Math.abs(hz - hHz) / Math.max(100, hHz) <= 0.032) {
          return true;
        }
      }
      return false;
    };

    // 2. Match candidates to existing frequency-locked tracks or open new tracks.
    for (const peak of topPeaks) {
      const tolHz = Math.max(3.8, peak.exactHz * 0.0045);
      let match: RingTrack | null = null;
      let bestDist = Infinity;
      for (const tr of this.tracks) {
        const dist = Math.abs(tr.exactHz - peak.exactHz);
        if (dist <= tolHz && dist < bestDist) {
          bestDist = dist;
          match = tr;
        }
      }

      if (!match) {
        // Don't start tracking a soft vocal harmonic unless it's already loud/clipping.
        if (isVocalHarmonic(peak.exactHz) && rawPeak < 0.85 && peak.peakDb < -26) {
          continue;
        }
        this.tracks.push({
          exactHz: peak.exactHz,
          startPerfMs: now,
          lastHitPerfMs: now,
          startPeakDb: peak.peakDb,
          lastPeakDb: peak.peakDb,
          maxPeakDb: peak.peakDb,
          hits: 1,
          hzSum: peak.exactHz,
          hzSqSum: peak.exactHz * peak.exactHz,
        });
        continue;
      }

      // Update running frequency lock & level trajectory.
      match.lastHitPerfMs = now;
      match.lastPeakDb = peak.peakDb;
      if (peak.peakDb > match.maxPeakDb) match.maxPeakDb = peak.peakDb;
      match.hits += 1;
      match.hzSum += peak.exactHz;
      match.hzSqSum += peak.exactHz * peak.exactHz;
      match.exactHz = match.hzSum / match.hits;

      const heldMs = now - match.startPerfMs;
      const meanHz = match.exactHz;
      const variance = Math.max(0, match.hzSqSum / match.hits - meanHz * meanHz);
      const hzStdDev = Math.sqrt(variance);
      const peakGrowthDb = peak.peakDb - match.startPeakDb;
      const vocalMatch = isVocalHarmonic(meanHz);

      // Condition A: Fast runaway howl (exponentially growing locked spike)
      const fastHowl =
        heldMs >= FAST_GROWTH_HOLD_MS &&
        match.hits >= 5 &&
        hzStdDev <= Math.max(2.6, meanHz * 0.0028) &&
        peakGrowthDb >= 3.5 &&
        peak.peakDb >= -42 &&
        peak.prominenceDb >= 19 &&
        (!vocalMatch || peakGrowthDb >= 6.0 || rawPeak >= 0.92);

      // Condition B: Clipping runaway ring (already pinned loud & locked)
      const clippingRing =
        heldMs >= 140 &&
        match.hits >= 4 &&
        rawPeak >= 0.94 &&
        hzStdDev <= Math.max(3.2, meanHz * 0.0035) &&
        peak.prominenceDb >= 20 &&
        peak.shoulderDropDb >= 9;

      // Condition C: Sustained crystal-locked room ring (human voice cannot stay <2.0 Hz stdDev for 440 ms)
      const sustainedRing =
        heldMs >= SUSTAINED_RING_HOLD_MS &&
        match.hits >= 13 &&
        hzStdDev <= Math.max(2.0, meanHz * 0.0018) &&
        peak.peakDb >= -42 &&
        peak.prominenceDb >= 24 &&
        peak.shoulderDropDb >= 11 &&
        !vocalMatch;

      if (fastHowl || clippingRing || sustainedRing) {
        const freq = Math.round(meanHz);
        this.reset();
        return freq;
      }
    }

    // Keep track list bounded.
    if (this.tracks.length > 8) {
      this.tracks.sort((a, b) => b.lastHitPerfMs - a.lastHitPerfMs);
      this.tracks.length = 8;
    }

    return null;
  }
}