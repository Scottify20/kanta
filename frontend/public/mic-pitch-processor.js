/**
 * Off-thread AudioWorkletProcessor for real-time vocal VAD & YIN pitch detection (65 Hz - 1100 Hz).
 * Downsamples 2x before running YIN CMND with parabolic interpolation for ~1-2 cent accuracy at <0.5 ms/frame.
 */
class MicPitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufSize = 2048;
    this.hopSize = 1024;
    this.ring = new Float32Array(this.bufSize);
    this.writePos = 0;
    this.samplesSinceEmit = 0;

    // 2x downsampled working buffers (1024 samples -> 512 integration window)
    this.halfSize = this.bufSize >> 1;
    this.winSize = this.halfSize >> 1;
    this.dsBuf = new Float32Array(this.halfSize);
    this.yinBuf = new Float32Array(this.winSize);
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

  analyzeAndEmit() {
    const ring = this.ring;
    const bufSize = this.bufSize;
    const mask = bufSize - 1;
    const start = this.writePos;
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

    const rms = Math.sqrt(sumSq / bufSize);
    const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -120;

    // Skip YIN entirely during near-silence to keep idle CPU near zero.
    if (rms < 0.0022) {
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

    // Remove DC bias from downsampled window.
    let mean = 0;
    for (let i = 0; i < halfSize; i++) mean += dsBuf[i];
    mean /= halfSize;
    for (let i = 0; i < halfSize; i++) dsBuf[i] -= mean;

    const sr2 = sampleRate * 0.5;
    const win = this.winSize;
    const tauMin = Math.max(8, Math.floor(sr2 / 1150)); // ~1150 Hz ceiling
    const tauMax = Math.min(win - 2, Math.ceil(sr2 / 62)); // ~62 Hz floor (below E2)

    const yin = this.yinBuf;
    yin[0] = 1.0;
    let runningSum = 0;

    for (let tau = 1; tau <= tauMax; tau++) {
      let diffSum = 0;
      for (let j = 0; j < win; j++) {
        const d = dsBuf[j] - dsBuf[j + tau];
        diffSum += d * d;
      }
      runningSum += diffSum;
      yin[tau] = runningSum > 1e-12 ? (diffSum * tau) / runningSum : 1.0;
    }

    // YIN absolute threshold search: pick first dip below 0.24, else fall back to best valley.
    let bestTau = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (yin[tau] < 0.24) {
        while (tau + 1 <= tauMax && yin[tau + 1] < yin[tau]) {
          tau++;
        }
        bestTau = tau;
        break;
      }
    }

    if (bestTau < 0) {
      let minVal = 1.0;
      for (let tau = tauMin; tau <= tauMax; tau++) {
        if (yin[tau] < minVal) {
          minVal = yin[tau];
          bestTau = tau;
        }
      }
    }

    let hz = 0;
    let clarity = 0;
    if (bestTau >= tauMin && bestTau <= tauMax) {
      const val = yin[bestTau];
      clarity = Math.max(0, Math.min(1, 1 - val));

      // Parabolic interpolation around local valley for sub-sample pitch precision.
      let refinedTau = bestTau;
      if (bestTau > tauMin && bestTau < tauMax) {
        const y0 = yin[bestTau - 1];
        const y1 = yin[bestTau];
        const y2 = yin[bestTau + 1];
        const denom = 2 * (2 * y1 - y2 - y0);
        if (Math.abs(denom) > 1e-9) {
          const shift = (y2 - y0) / denom;
          if (shift > -0.5 && shift < 0.5) {
            refinedTau = bestTau + shift;
          }
        }
      }

      if (clarity >= 0.45 && refinedTau > 0) {
        const estHz = sr2 / refinedTau;
        if (estHz >= 65 && estHz <= 1100) {
          hz = estHz;
        }
      }
    }

    this.port.postMessage({
      rms,
      rmsDb,
      peak,
      hz,
      clarity,
      voiced: hz > 0,
    });
  }
}

registerProcessor('mic-pitch-processor', MicPitchProcessor);