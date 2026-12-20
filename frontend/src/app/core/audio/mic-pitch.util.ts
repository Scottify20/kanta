export type MicSensitivity = 'sensitive' | 'balanced' | 'strict';
export type MicCaptureMode = 'studio' | 'os-voice' | 'denoise';
export type MicInputChannelMode = 'sum' | 'left' | 'right';
export type MicPermissionState = 'unknown' | 'granted' | 'denied' | 'error';
export type MicCalibrationStage = 'idle' | 'room' | 'waiting-voice' | 'voice';
export type MicCalibrationHint =
  | 'idle'
  | 'room-quiet'
  | 'room-noisy'
  | 'waiting-voice'
  | 'good-level'
  | 'too-quiet'
  | 'clipping';
export type VocalRegisterEstimate = 'chest' | 'mixed' | 'head';

export interface MicCalibrationLiveTelemetry {
  hint: MicCalibrationHint;
  /** Normalized 0..1 levels for [Low 110-300Hz, Body 300-1.2kHz, Clarity 2.4-5.2kHz, Air 5.8-11kHz]. */
  bands: readonly [number, number, number, number];
  roomFloorDb: number | null;
  voicedActive: boolean;
  voicedSeconds: number;
  targetVoicedSeconds: number;
  clipped: boolean;
}

export interface MicDeviceOption {
  deviceId: string;
  label: string;
}

export interface MicMonitorInsertBus {
  context: AudioContext;
  input: GainNode;
  output: GainNode;
}

export interface LivePitchSnapshot {
  perfMs: number;
  capturedPerfMs: number;
  rmsDb: number;
  level: number;
  hz: number | null;
  midi: number | null;
  clarity: number;
  hnrDb: number;
  vocalBandRatio: number;
  bleedRejected: boolean;
  isSinging: boolean;
}

export interface MicPitchSample {
  capturedPerfMs: number;
  songTimeMs: number;
  midi: number | null;
  hz: number | null;
  clarity: number;
  rmsDb: number;
  isSinging: boolean;
  /** Immediate bleed-gated voicing flag (not delayed by UI/ducking attackMs). */
  voiced?: boolean;
  bleedRejected: boolean;
}

/**
 * Fixed-capacity circular buffer for live mic pitch samples.
 * Avoids Array.prototype.shift() and per-frame .slice() allocations.
 */
export class PitchSampleRingBuffer {
  private readonly slots: Array<MicPitchSample | undefined>;
  private readonly capacity: number;
  private head = 0;
  private count = 0;

  constructor(capacity = 160) {
    this.capacity = Math.max(1, Math.trunc(capacity));
    this.slots = new Array<MicPitchSample | undefined>(this.capacity);
  }

  get length(): number {
    return this.count;
  }

  push(sample: MicPitchSample): void {
    const cap = this.capacity;
    if (this.count < cap) {
      const idx = (this.head + this.count) % cap;
      this.slots[idx] = sample;
      this.count++;
    } else {
      this.slots[this.head] = sample;
      this.head = (this.head + 1) % cap;
    }
  }

  pruneOlderThan(minCapturedPerfMs: number): void {
    const cap = this.capacity;
    while (this.count > 0) {
      const oldest = this.slots[this.head];
      if (oldest && oldest.capturedPerfMs >= minCapturedPerfMs) {
        break;
      }
      this.slots[this.head] = undefined;
      this.head = (this.head + 1) % cap;
      this.count--;
    }
  }

  copyRecentSince(minCapturedPerfMs: number, out: MicPitchSample[]): number {
    const cap = this.capacity;
    let written = 0;
    for (let i = 0; i < this.count; i++) {
      const s = this.slots[(this.head + i) % cap];
      if (!s || s.capturedPerfMs < minCapturedPerfMs) continue;
      out[written++] = s;
    }
    out.length = written;
    return written;
  }

  getRecentSince(minCapturedPerfMs?: number): MicPitchSample[] {
    const out: MicPitchSample[] = [];
    if (this.count === 0) return out;
    const cap = this.capacity;
    const threshold = minCapturedPerfMs ?? -Infinity;
    for (let i = 0; i < this.count; i++) {
      const s = this.slots[(this.head + i) % cap];
      if (!s || s.capturedPerfMs < threshold) continue;
      out.push(s);
    }
    return out;
  }

  getLatest(): MicPitchSample | null {
    if (this.count === 0) return null;
    const idx = (this.head + this.count - 1) % this.capacity;
    return this.slots[idx] ?? null;
  }

  clear(): void {
    const cap = this.capacity;
    for (let i = 0; i < this.count; i++) {
      this.slots[(this.head + i) % cap] = undefined;
    }
    this.head = 0;
    this.count = 0;
  }
}

export interface LiveRegisterSnapshot {
  register: VocalRegisterEstimate;
  /** 0 = pure/fluty head tone, 1 = dense brassy chest harmonics. */
  chestWeight: number;
  /** H1 - H2 spectral tilt in dB (higher = lighter/headier voice). */
  h1MinusH2Db: number;
  /** Normalized upper-harmonic richness (0..1) across 2f..5f. */
  harmonicRichness: number;
}

export interface MicFeedbackAlert {
  frequencyHz: number;
  triggeredAtMs: number;
}

export interface MicCalibrationResult {
  profileKey: string;
  deviceLabel: string;
  captureMode: MicCaptureMode;
  appliedTrimDb: number;
  measuredVocalDb: number;
  noiseFloorDb: number;
  snrDb: number;
  recommendedGateDb: number;
  /** 220 Hz proximity-mud cut only (-4.5 .. 0 dB). */
  lowEqDb: number;
  /** 3.4 kHz vocal clarity / presence correction (-2.5 .. +3.0 dB, SNR-guarded). */
  presenceEqDb: number;
  /** 7.5 kHz podcast air shelf (0 .. +2.5 dB, SNR-guarded, 0 in Denoise mode). */
  airEqDb: number;
  /** Gentle pre-FX peak-taming leveler (1.6:1 .. 2.4:1). */
  levelerThresholdDb: number;
  levelerRatio: number;
  levelerMakeupDb: number;
  dynamicRangeDb: number;
  clipped: boolean;
  /** Estimated monitoring/input latency (ms) recorded during calibration for live pitch alignment. */
  measuredLatencyMs?: number;
}

export interface WorkletPitchMessage {
  rms: number;
  rmsDb: number;
  peak: number;
  hz: number;
  clarity: number;
  voiced: boolean;
}

export interface SensitivityPreset {
  rmsDbThreshold: number;
  noiseMarginDb: number;
  clarityThreshold: number;
  attackMs: number;
  releaseMs: number;
}

export type ExtendedAudioTrackConstraints = MediaTrackConstraints & {
  voiceIsolation?: boolean;
};

export const WORKLET_URL = '/mic-pitch-processor.js';
export const MIC_DEVICE_KEY = 'kanta.mic.deviceId';
export const MIC_SENSITIVITY_KEY = 'kanta.mic.sensitivity';
export const MIC_CAPTURE_MODE_KEY = 'kanta.mic.captureMode';
export const MIC_INPUT_CHANNEL_MODE_KEY = 'kanta.mic.inputChannelMode';
export const MIC_AEC_KEY = 'kanta.mic.echoCancellation';
export const MIC_MONITOR_ENABLED_KEY = 'kanta.mic.monitorEnabled';
export const MIC_MONITOR_VOLUME_KEY = 'kanta.mic.monitorVolume';
export const MIC_INPUT_TRIM_DB_KEY = 'kanta.mic.inputTrimDb';
export const MIC_MATCH_MIX_ENABLED_KEY = 'kanta.mic.matchMixLoudness';
export const MIC_FEEDBACK_GUARD_KEY = 'kanta.mic.feedbackGuardEnabled';
export const MIC_GATE_ENABLED_KEY = 'kanta.mic.gateEnabled';
export const MIC_GATE_THRESHOLD_KEY = 'kanta.mic.gateThresholdDb';
export const MIC_PITCH_SYNC_OFFSET_MS_KEY = 'kanta.mic.pitchSyncOffsetMs';
export const MIC_CAL_PROFILES_KEY = 'kanta.mic.calibrationProfiles.v2';
export const MIC_CAL_EQ_ENABLED_KEY = 'kanta.mic.calibrationEqEnabled';
export const MIC_CAL_LEVELER_ENABLED_KEY = 'kanta.mic.calibrationLevelerEnabled';

export const GATE_HYSTERESIS_DB = 4;
export const GATE_HOLD_MS = 320;
export const GATE_ATTACK_TC_S = 0.008;
export const GATE_RELEASE_TC_S = 0.095;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export const SENSITIVITY_PRESETS: Record<MicSensitivity, SensitivityPreset> = {
  sensitive: {
    rmsDbThreshold: -47,
    noiseMarginDb: 5.5,
    clarityThreshold: 0.50,
    attackMs: 70,
    releaseMs: 360,
  },
  balanced: {
    rmsDbThreshold: -41,
    noiseMarginDb: 7.0,
    clarityThreshold: 0.58,
    attackMs: 85,
    releaseMs: 320,
  },
  strict: {
    rmsDbThreshold: -32,
    noiseMarginDb: 9.5,
    clarityThreshold: 0.72,
    attackMs: 105,
    releaseMs: 280,
  },
};

export function emptyCalibrationTelemetry(): MicCalibrationLiveTelemetry {
  return {
    hint: 'idle',
    bands: [0, 0, 0, 0],
    roomFloorDb: null,
    voicedActive: false,
    voicedSeconds: 0,
    targetVoicedSeconds: 2.4,
    clipped: false,
  };
}

export function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // storage unavailable
  }
}

export function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  const raw = readStorage(key);
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

export function readStoredSensitivity(): MicSensitivity {
  const raw = readStorage(MIC_SENSITIVITY_KEY);
  return raw === 'sensitive' || raw === 'balanced' || raw === 'strict' ? raw : 'balanced';
}

export function readStoredCaptureMode(): MicCaptureMode {
  const raw = readStorage(MIC_CAPTURE_MODE_KEY);
  return raw === 'studio' || raw === 'os-voice' || raw === 'denoise' ? raw : 'os-voice';
}

export function readStoredInputChannelMode(): MicInputChannelMode {
  const raw = readStorage(MIC_INPUT_CHANNEL_MODE_KEY);
  return raw === 'left' || raw === 'right' || raw === 'sum' ? raw : 'sum';
}

export function inputChannelModeToNative(mode: MicInputChannelMode): number {
  if (mode === 'left') return 1;
  if (mode === 'right') return 2;
  return 0;
}

export function buildProfileKey(deviceId: string, mode: MicCaptureMode): string {
  return `${deviceId || 'default'}::${mode}`;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function roundHalf(val: number): number {
  return Math.round(val * 2) / 2;
}

export function dbToLinear(db: number): number {
  return 10 ** (db / 20);
}

export function percentile(values: number[], q: number): number {
  if (!values.length) return -60;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

export function avgBandPower(
  freqDb: Float32Array,
  sampleRate: number,
  fftSize: number,
  loHz: number,
  hiHz: number,
  excludeCenterHz = 0,
  excludeRatio = 0.14,
): number {
  const binHz = sampleRate / fftSize;
  const b0 = Math.max(1, Math.floor(loHz / binHz));
  const b1 = Math.min(freqDb.length - 1, Math.ceil(hiHz / binHz));
  if (b1 < b0) return 1e-12;
  const exclLo = excludeCenterHz > 0 ? excludeCenterHz * (1 - excludeRatio) : 0;
  const exclHi = excludeCenterHz > 0 ? excludeCenterHz * (1 + excludeRatio) : 0;
  let sumPow = 0;
  let count = 0;
  for (let i = b0; i <= b1; i++) {
    if (excludeCenterHz > 0) {
      const f = i * binHz;
      if (f >= exclLo && f <= exclHi) continue;
    }
    const db = freqDb[i];
    if (!Number.isFinite(db) || db <= -120) continue;
    sumPow += 10 ** (db / 10);
    count++;
  }
  if (count === 0 || sumPow <= 1e-12) return 1e-12;
  return sumPow / count;
}

export function readFullBandStats(
  analyser: AnalyserNode | null,
  timeBins: Float32Array<ArrayBuffer> | null,
): { rms: number; rmsDb: number; peak: number } | null {
  if (!analyser || !timeBins) return null;
  analyser.getFloatTimeDomainData(timeBins);
  let sumSq = 0;
  let peak = 0;
  const len = timeBins.length;
  for (let i = 0; i < len; i++) {
    const s = timeBins[i];
    sumSq += s * s;
    const a = Math.abs(s);
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sumSq / len);
  const rmsDb = rms > 1e-6 ? clamp(20 * Math.log10(rms), -96, 0) : -96;
  return { rms, rmsDb, peak };
}

export function estimateVocalRegister(
  analyser: AnalyserNode | null,
  freqBins: Float32Array<ArrayBuffer> | null,
  sampleRate: number,
  hz: number,
  comfortMidMidi?: number | null,
): LiveRegisterSnapshot | null {
  if (!analyser || !freqBins || !Number.isFinite(hz) || hz < 65 || hz > 1400) return null;

  analyser.getFloatFrequencyData(freqBins);
  const binHz = sampleRate / analyser.fftSize;

  const peakAroundHz = (targetHz: number): number => {
    const center = Math.round(targetHz / binHz);
    if (center < 1 || center >= freqBins.length - 1) return -120;
    let best = -120;
    for (let k = Math.max(1, center - 1); k <= Math.min(freqBins.length - 1, center + 1); k++) {
      const v = freqBins[k];
      if (Number.isFinite(v) && v > best) best = v;
    }
    return best;
  };

  const h1 = peakAroundHz(hz);
  if (h1 <= -85) return null;
  const h2 = peakAroundHz(hz * 2);
  const h3 = peakAroundHz(hz * 3);
  const h4 = peakAroundHz(hz * 4);
  const h5 = peakAroundHz(hz * 5);

  const h1MinusH2Db = clamp(h1 - h2, -16, 24);
  const upperAvg = (h2 + h3 + h4 + h5) / 4;
  const upperRelDb = clamp(upperAvg - h1, -32, 12);

  const tiltChest = clamp((9 - h1MinusH2Db) / 16, 0, 1);
  const harmonicRichness = clamp((upperRelDb + 24) / 22, 0, 1);
  let chestWeight = tiltChest * 0.58 + harmonicRichness * 0.42;

  if (comfortMidMidi != null && Number.isFinite(comfortMidMidi)) {
    const midi = hzToFractionalMidi(hz);
    const relSemitones = midi - comfortMidMidi;
    const pitchChest = clamp((5 - relSemitones) / 13, 0, 1);
    chestWeight = chestWeight * 0.65 + pitchChest * 0.35;
  }

  chestWeight = clamp(chestWeight, 0, 1);
  const register: VocalRegisterEstimate =
    chestWeight >= 0.6 ? 'chest' : chestWeight <= 0.34 ? 'head' : 'mixed';

  return {
    register,
    chestWeight,
    h1MinusH2Db: Math.round(h1MinusH2Db * 10) / 10,
    harmonicRichness,
  };
}

export function formatFreqShort(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`;
}

export function hzToFractionalMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToNoteName(midi: number): string {
  const rounded = Math.round(midi);
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12];
  const octave = Math.floor(rounded / 12) - 1;
  return `${name}${octave}`;
}

function sanitizeStoredProfile(
  key: string,
  p: Partial<MicCalibrationResult> | undefined,
): MicCalibrationResult | null {
  if (!p || typeof p.appliedTrimDb !== 'number' || typeof p.lowEqDb !== 'number') return null;
  const mode: MicCaptureMode =
    p.captureMode === 'studio' || p.captureMode === 'os-voice' || p.captureMode === 'denoise'
      ? p.captureMode
      : 'os-voice';
  return {
    profileKey: typeof p.profileKey === 'string' && p.profileKey ? p.profileKey : key,
    deviceLabel: typeof p.deviceLabel === 'string' ? p.deviceLabel : 'Microphone',
    captureMode: mode,
    appliedTrimDb: clamp(p.appliedTrimDb, -24, 12),
    measuredVocalDb: typeof p.measuredVocalDb === 'number' ? p.measuredVocalDb : -16.5,
    noiseFloorDb: typeof p.noiseFloorDb === 'number' ? p.noiseFloorDb : -60,
    snrDb: typeof p.snrDb === 'number' ? p.snrDb : 30,
    recommendedGateDb: typeof p.recommendedGateDb === 'number' ? p.recommendedGateDb : -54,
    lowEqDb: clamp(p.lowEqDb, -4.5, 0),
    presenceEqDb: typeof p.presenceEqDb === 'number' ? clamp(p.presenceEqDb, -2.5, 3.0) : 0,
    airEqDb: typeof p.airEqDb === 'number' ? clamp(p.airEqDb, 0, 2.5) : 0,
    levelerThresholdDb:
      typeof p.levelerThresholdDb === 'number' ? clamp(p.levelerThresholdDb, -22, -12) : -17,
    levelerRatio: typeof p.levelerRatio === 'number' ? clamp(p.levelerRatio, 1.6, 2.4) : 1.8,
    levelerMakeupDb:
      typeof p.levelerMakeupDb === 'number' ? clamp(p.levelerMakeupDb, 0, 1.4) : 0.4,
    dynamicRangeDb: typeof p.dynamicRangeDb === 'number' ? p.dynamicRangeDb : 8,
    clipped: Boolean(p.clipped),
    ...(typeof p.measuredLatencyMs === 'number' && Number.isFinite(p.measuredLatencyMs)
      ? { measuredLatencyMs: clamp(p.measuredLatencyMs, 0, 250) }
      : {}),
  };
}

export function readStoredProfiles(): Record<string, MicCalibrationResult> {
  const raw = readStorage(MIC_CAL_PROFILES_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, Partial<MicCalibrationResult>>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, MicCalibrationResult> = {};
    for (const [key, val] of Object.entries(parsed)) {
      const clean = sanitizeStoredProfile(key, val);
      if (clean) out[key] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeStoredProfiles(map: Record<string, MicCalibrationResult>): void {
  writeStorage(MIC_CAL_PROFILES_KEY, JSON.stringify(map));
}

export interface LivePitchTrackResult {
  midi: number | null;
  hz: number | null;
  note: string | null;
}

/**
 * Non-latching live pitch tracker using 2-frame jump confirmation (Config C),
 * phrase-onset consonant guard, and 3-frame median smoothing.
 * Never folds real >=11 semitone leaps back an octave.
 */
export class LivePitchTracker {
  private readonly history: number[] = [];
  private lastAcceptedMidi: number | null = null;
  private pendingJumpMidi: number | null = null;
  private pendingJumpSinceMs = 0;
  private prevAltMidi: number | null = null;
  private prevAltAtMs = -Infinity;

  get historyLength(): number {
    return this.history.length;
  }

  reset(): void {
    this.history.length = 0;
    this.lastAcceptedMidi = null;
    this.pendingJumpMidi = null;
    this.pendingJumpSinceMs = 0;
    this.prevAltMidi = null;
    this.prevAltAtMs = -Infinity;
  }

  update(
    frameVoiced: boolean,
    hz: number,
    clarity: number,
    nowMs: number,
    lastVoicedPerfMs: number,
  ): LivePitchTrackResult {
    if (frameVoiced && hz > 0) {
      const rawMidi = hzToFractionalMidi(hz);
      let emitFramePitch = true;
      const isReturnAlt =
        this.prevAltMidi !== null &&
        nowMs - this.prevAltAtMs <= 350 &&
        Math.abs(rawMidi - this.prevAltMidi) <= 1.2 &&
        clarity >= 0.72;

      if (this.lastAcceptedMidi === null && clarity < 0.72) {
        // Phrase-onset consonant spike guard (time-based >= 16 ms confirmation).
        if (this.pendingJumpMidi !== null && Math.abs(rawMidi - this.pendingJumpMidi) <= 2.0) {
          if (nowMs - this.pendingJumpSinceMs >= 16) {
            this.pendingJumpMidi = null;
            this.pendingJumpSinceMs = 0;
            this.history.length = 0;
          } else {
            this.pendingJumpMidi = 0.5 * (this.pendingJumpMidi + rawMidi);
            emitFramePitch = false;
          }
        } else {
          this.pendingJumpMidi = rawMidi;
          this.pendingJumpSinceMs = nowMs;
          emitFramePitch = false;
        }
      } else if (this.lastAcceptedMidi !== null) {
        const jump = Math.abs(rawMidi - this.lastAcceptedMidi);
        if (isReturnAlt && jump >= 1.2) {
          // Returning to a recently sung pitch during rapid A<->B alternation: lock immediately.
          this.pendingJumpMidi = null;
          this.pendingJumpSinceMs = 0;
          this.history.length = 0;
        } else {
          let reqMs = 0;
          if (jump > 5.0 && clarity < 0.93) {
            reqMs = 20;
          } else if (jump > 2.5 && clarity < 0.82) {
            reqMs = 11;
          }
          if (reqMs > 0) {
            if (this.pendingJumpMidi !== null && Math.abs(rawMidi - this.pendingJumpMidi) <= 2.0) {
              if (nowMs - this.pendingJumpSinceMs >= reqMs) {
                this.pendingJumpMidi = null;
                this.pendingJumpSinceMs = 0;
                this.history.length = 0;
              } else {
                this.pendingJumpMidi = 0.5 * (this.pendingJumpMidi + rawMidi);
                emitFramePitch = false;
              }
            } else {
              this.pendingJumpMidi = rawMidi;
              this.pendingJumpSinceMs = nowMs;
              emitFramePitch = false;
            }
          } else {
            this.pendingJumpMidi = null;
            this.pendingJumpSinceMs = 0;
            if (jump >= 1.3 && clarity >= 0.76) {
              // Crisp fast-run melodic step — reset median history to prevent smear or peak clipping.
              this.history.length = 0;
            }
          }
        }
      } else {
        this.pendingJumpMidi = null;
        this.pendingJumpSinceMs = 0;
      }

      if (emitFramePitch) {
        if (this.lastAcceptedMidi !== null && Math.abs(rawMidi - this.lastAcceptedMidi) >= 1.2) {
          this.prevAltMidi = this.lastAcceptedMidi;
          this.prevAltAtMs = nowMs;
        }
        this.lastAcceptedMidi = rawMidi;
        this.history.push(rawMidi);
        if (this.history.length > 3) {
          this.history.shift();
        }
        let finalMidi: number;
        if (this.history.length >= 3) {
          const a = this.history[0];
          const b = this.history[1];
          const c = this.history[2];
          finalMidi = a > b ? (b > c ? b : a > c ? c : a) : a > c ? a : b > c ? c : b;
        } else {
          finalMidi = rawMidi;
        }
        const finalHz = 440 * 2 ** ((finalMidi - 69) / 12);
        return { midi: finalMidi, hz: finalHz, note: midiToNoteName(finalMidi) };
      }

      return { midi: null, hz: null, note: null };
    }

    if (nowMs - lastVoicedPerfMs > 140) {
      this.history.length = 0;
      this.pendingJumpMidi = null;
      this.pendingJumpSinceMs = 0;
      if (nowMs - lastVoicedPerfMs > 240) {
        this.lastAcceptedMidi = null;
        this.prevAltMidi = null;
        this.prevAltAtMs = -Infinity;
      }
    }
    return { midi: null, hz: null, note: null };
  }
}

export type NativeSeqAction = 'accept' | 'restart' | 'drop';

/**
 * Classifies an incoming native WASAPI telemetry frame sequence number.
 * Detects fresh WASAPI analyzer restarts (seq reset back to 1..5 after >10).
 */
export function shouldAcceptNativeSeq(seq: number, lastSeq: number): NativeSeqAction {
  if (!Number.isFinite(seq) || seq <= 0) return 'drop';
  if (seq > lastSeq) return 'accept';
  if (seq <= 5 && lastSeq > 10) return 'restart';
  return 'drop';
}

/**
 * Maps native Rust `frame.timestampMs` into monotonic browser `performance.now()` time
 * so multi-frame drained batches preserve their ~20 ms inter-frame spacing.
 */
export class NativeFrameClock {
  private offsetMs: number | null = null;
  private lastPerfMs = 0;

  reset(): void {
    this.offsetMs = null;
    this.lastPerfMs = 0;
  }

  resolveFramePerfMs(frameTimestampMs: number, wallNowMs: number): number {
    if (!Number.isFinite(frameTimestampMs)) {
      const est =
        this.lastPerfMs > 0 && wallNowMs <= this.lastPerfMs ? this.lastPerfMs + 0.5 : wallNowMs;
      this.lastPerfMs = est;
      return est;
    }

    const rawOffset = wallNowMs - frameTimestampMs;
    if (this.offsetMs === null || Math.abs(rawOffset - this.offsetMs) > 250) {
      this.offsetMs = rawOffset;
    } else if (rawOffset < this.offsetMs) {
      this.offsetMs = rawOffset;
    } else {
      this.offsetMs = this.offsetMs * 0.96 + rawOffset * 0.04;
    }

    let est = frameTimestampMs + this.offsetMs;
    const minAllowed = wallNowMs - 180;
    if (est < minAllowed) est = minAllowed;
    if (est > wallNowMs) est = wallNowMs;
    if (this.lastPerfMs > 0 && est <= this.lastPerfMs) {
      est = this.lastPerfMs + 0.5;
    }
    this.lastPerfMs = est;
    return est;
  }
}