/**
 * Off-thread AudioWorkletProcessor for real-time vocal VAD & adaptive McLeod Pitch Method (NSDF) detection (65 Hz - 1100 Hz).
 * Downsamples 2x and tries a crisp 24 ms sub-window first for fast melodic runs & rapid alternations,
 * automatically falling back to the full 42.7 ms window for low bass and soft/breathy vocals.
 */
class MicPitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufSize = 2048;
    this.winSize = 2048;
    this.hopSize = 384; // 8.0 ms at 48 kHz (exact 3x128 render quanta)
    this.ring = new Float32Array(this.bufSize);
    this.writePos = 0;
    this.samplesSinceEmit = 0;

    // 2x downsampled working buffers (1024 samples = 42.7 ms; 576 samples = 24 ms)
    this.halfSize = this.winSize >> 1;
    this.fastHalfSize = Math.min(this.halfSize, 576);
    this.dsBuf = new Float32Array(this.halfSize);
    this.segBuf = new Float32Array(this.halfSize);
    this.sqPrefix = new Float64Array(this.halfSize + 1);
    this.nsdfBuf = new Float32Array(this.halfSize);
    this.maxTau = new Float32Array(64);
    this.maxVal = new Float32Array(64);

    this.prevMidi = null;
    this.unvoicedStreak = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const ch0 = input[0];
    const len = ch0.length;
    const ring = this.ring;
    const bufSize = this.bufSize;
    let wp = this.writePos;

    for (let i = 0; i < len; i++) {
      ring[wp] = ch0[i];
      wp = (wp + 1) & (bufSize - 1);
    }
    this.writePos = wp;
    this.samplesSinceEmit += len;

    if (this.samplesSinceEmit >= this.hopSize) {
      this.samplesSinceEmit -= this.hopSize;
      this.analyzeAndEmit();
    }
    return true;
  }

  runMpmSlice(dsOffset, segLen, minHz, maxHz, sr2) {
    const dsBuf = this.dsBuf;
    const segBuf = this.segBuf;
    const sqPrefix = this.sqPrefix;
    const nsdf = this.nsdfBuf;

    let mean = 0;
    for (let i = 0; i < segLen; i++) mean += dsBuf[dsOffset + i];
    mean /= segLen;

    sqPrefix[0] = 0;
    for (let i = 0; i < segLen; i++) {
      const v = dsBuf[dsOffset + i] - mean;
      segBuf[i] = v;
      sqPrefix[i + 1] = sqPrefix[i] + v * v;
    }
    const totalE = sqPrefix[segLen];

    const tauMin = Math.max(4, Math.floor(sr2 / maxHz));
    const tauMax = Math.min(segLen - 16, Math.ceil(sr2 / minHz));

    for (let tau = 0; tau <= tauMax; tau++) {
      const limit = segLen - tau;
      let acf = 0;
      for (let j = 0; j < limit; j++) {
        acf += segBuf[j] * segBuf[j + tau];
      }
      const m = sqPrefix[limit] + (totalE - sqPrefix[tau]);
      if (m > 1e-12) {
        const val = (2 * acf) / m;
        nsdf[tau] = val > 1 ? 1 : val < -1 ? -1 : val;
      } else {
        nsdf[tau] = 0;
      }
    }

    let tauIdx = 0;
    while (tauIdx < tauMax && nsdf[tauIdx] > 0) {
      tauIdx++;
    }

    const maxTau = this.maxTau;
    const maxVal = this.maxVal;
    let maximaCount = 0;
    let maxPeak = 0;

    while (tauIdx < tauMax) {
      while (tauIdx < tauMax && nsdf[tauIdx] <= 0) {
        tauIdx++;
      }
      if (tauIdx >= tauMax) break;

      let bestIdx = tauIdx;
      let bestVal = nsdf[tauIdx];
      while (tauIdx < tauMax && nsdf[tauIdx] > 0) {
        if (nsdf[tauIdx] > bestVal) {
          bestVal = nsdf[tauIdx];
          bestIdx = tauIdx;
        }
        tauIdx++;
      }

      if (bestIdx < tauMin || bestIdx >= tauMax) continue;

      let refinedTau = bestIdx;
      let refinedVal = bestVal;
      if (bestIdx > 0 && bestIdx + 1 <= tauMax) {
        const y0 = nsdf[bestIdx - 1];
        const y1 = nsdf[bestIdx];
        const y2 = nsdf[bestIdx + 1];
        const denom = y0 - 2 * y1 + y2;
        if (Math.abs(denom) > 1e-9) {
          let delta = (0.5 * (y0 - y2)) / denom;
          if (delta > 0.5) delta = 0.5;
          else if (delta < -0.5) delta = -0.5;
          refinedTau = bestIdx + delta;
          const rv = y1 - 0.25 * (y0 - y2) * delta;
          refinedVal = rv > 1 ? 1 : rv < -1 ? -1 : rv;
        }
      }

      if (refinedTau <= 0) continue;
      const estHz = sr2 / refinedTau;
      if (estHz >= minHz && estHz <= maxHz) {
        if (refinedVal > maxPeak) maxPeak = refinedVal;
        if (maximaCount < 64) {
          maxTau[maximaCount] = refinedTau;
          maxVal[maximaCount] = refinedVal;
          maximaCount++;
        }
      }
    }

    if (maximaCount === 0 || maxPeak <= 0) {
      return 0;
    }

    const thresh = 0.84 * maxPeak;
    const fsThresh = 0.82 * maxPeak;
    let fsTau = 0;
    let fsVal = 0;
    let hasFirstStrong = false;
    for (let i = 0; i < maximaCount; i++) {
      if (maxVal[i] >= fsThresh) {
        fsTau = maxTau[i];
        fsVal = maxVal[i];
        hasFirstStrong = true;
        break;
      }
    }

    const prevMidi = this.prevMidi;
    let selectedTau = 0;
    let selectedVal = 0;
    let hasSelected = false;
    let bestScore = -1e9;

    for (let i = 0; i < maximaCount; i++) {
      const tau = maxTau[i];
      const val = maxVal[i];
      if (val < thresh) continue;

      if (hasFirstStrong && tau > fsTau * 1.45) {
        const ratio = tau / fsTau;
        const nearestInt = Math.round(ratio);
        if (
          nearestInt >= 2 &&
          Math.abs(ratio - nearestInt) < 0.07 &&
          val <= fsVal + 0.015
        ) {
          continue;
        }
      }

      const midi = 69 + 12 * Math.log2(sr2 / tau / 440);
      let score = val - 0.028 * i;

      if (prevMidi !== null) {
        const dist = Math.abs(midi - prevMidi);
        if (dist <= 3.5) {
          score += 0.055 * (1 - dist / 3.5);
        }
      }

      if (score > bestScore) {
        bestScore = score;
        selectedTau = tau;
        selectedVal = val;
        hasSelected = true;
      }
    }

    if (!hasSelected && hasFirstStrong) {
      selectedTau = fsTau;
      selectedVal = fsVal;
      hasSelected = true;
    }

    if (!hasSelected || selectedTau <= 0) {
      return 0;
    }

    this._lastSliceClarity = selectedVal < 0 ? 0 : selectedVal > 1 ? 1 : selectedVal;
    return sr2 / selectedTau;
  }

  analyzeAndEmit() {
    const ring = this.ring;
    const bufSize = this.bufSize;
    const winSize = this.winSize;
    const mask = bufSize - 1;
    const start = (this.writePos - winSize) & mask;
    const dsBuf = this.dsBuf;
    const halfSize = this.halfSize;

    // Unwrap ring buffer, compute RMS & 2x boxcar downsample in a single pass.
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < halfSize; i++) {
      const s0 = ring[(start + (i << 1)) & mask];
      const s1 = ring[(start + (i << 1) + 1) & mask];
      sumSq += s0 * s0 + s1 * s1;
      const a0 = s0 < 0 ? -s0 : s0;
      const a1 = s1 < 0 ? -s1 : s1;
      if (a0 > peak) peak = a0;
      if (a1 > peak) peak = a1;
      dsBuf[i] = 0.5 * (s0 + s1);
    }

    const rms = Math.sqrt(sumSq / winSize);
    const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -120;

    // Skip MPM entirely during near-silence to keep idle CPU near zero.
    if (rms < 0.0010) {
      this.unvoicedStreak++;
      if (this.unvoicedStreak > 20) {
        this.prevMidi = null;
      }
      this.port.postMessage({
        rms,
        rmsDb,
        peak,
        hz: 0,
        clarity: 0,
        voiced: false,
      });
      return;
    }

    const sr2 = sampleRate * 0.5;
    let estHz = 0;
    let clarity = 0;
    let usedFast = false;

    // Adaptive Stage 1: crisp 24 ms sub-window for >= 145 Hz singing & rapid alternations.
    if (
      this.fastHalfSize < halfSize &&
      (this.prevMidi === null || this.prevMidi >= 49)
    ) {
      this._lastSliceClarity = 0;
      const fHz = this.runMpmSlice(halfSize - this.fastHalfSize, this.fastHalfSize, 135, 1150, sr2);
      const fCl = this._lastSliceClarity;
      if (fCl >= 0.68 && fHz >= 145 && fHz <= 1100) {
        estHz = fHz;
        clarity = fCl;
        usedFast = true;
      }
    }

    // Adaptive Stage 2: full 42.7 ms window for low bass and soft/breathy vocals.
    if (!usedFast) {
      this._lastSliceClarity = 0;
      estHz = this.runMpmSlice(0, halfSize, 60, 1150, sr2);
      clarity = this._lastSliceClarity;
    }

    let hz = 0;
    let voiced = false;
    if (clarity >= 0.48 && estHz >= 65 && estHz <= 1100) {
      hz = estHz;
      voiced = true;
    }

    if (voiced) {
      this.unvoicedStreak = 0;
      this.prevMidi = 69 + 12 * Math.log2(hz / 440);
    } else {
      this.unvoicedStreak++;
      if (this.unvoicedStreak > 20) {
        this.prevMidi = null;
      }
    }

    this.port.postMessage({
      rms,
      rmsDb,
      peak,
      hz,
      clarity,
      voiced,
    });
  }
}

registerProcessor('mic-pitch-processor', MicPitchProcessor);
