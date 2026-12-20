import type { Lyric } from '@braccato/parsers';

export type PitchGuideTier = 1 | 2 | 3 | 4;
export type StemSplitHealth = 'clean' | 'partial_dropouts' | 'inverted_or_wide';

export interface PitchGuideFlags {
  lyrics_gated?: boolean;
  octave_shift?: number;
  harmony_scrubbed_frames?: number;
  spoken_ms?: number;
  alignment_confidence?: number | null;
  lead_yield_fallback?: boolean;
  dual_stem_recovered_frames?: number;
  artist_contour_fused?: boolean;
}

export interface PitchGuideNote {
  start_ms: number;
  end_ms: number;
  midi_note: number;
  midi_exact: number;
  confidence: number;
  energy_db: number;
  vibrato: boolean;
  glide: boolean;
  spoken: boolean;
  harmony: boolean;
  recovered?: boolean;
  fused?: boolean;
}

export interface PitchGuideContourPayload {
  hop_ms: number;
  start_ms: number;
  frames: number;
  pitch_unit: number;
  encoding: string;
  pitch_base: number;
  pitch_deltas: string;
  voicing_rle: number[];
}

export interface PitchGuideDeferredResponse {
  status: 'deferred';
  reason: string;
  retry_after_ms: number;
}

export interface PitchGuidePayload {
  schema: string;
  version: number;
  tier: PitchGuideTier;
  source: string;
  status: string;
  cached?: boolean;
  generated_at?: number;
  fingerprint?: string;
  time_base?: string;
  pitch_base?: string;
  duration_ms: number;
  key_tonic: string | null;
  key_mode: 'major' | 'minor' | string | null;
  scale_pitch_classes: number[] | null;
  tuning_cents?: number;
  stem_split_health?: StemSplitHealth | null;
  lead_coverage_ratio?: number | null;
  backing_dominance_ratio?: number | null;
  flags?: PitchGuideFlags;
  notes: PitchGuideNote[];
  contour: PitchGuideContourPayload | null;
}

export interface DecodedPitchContour {
  hopMs: number;
  startMs: number;
  frames: number;
  /** Fractional MIDI per frame; NaN for unvoiced (0) or spoken (3). */
  midi: Float32Array;
  /** 0 = unvoiced, 1 = voiced, 2 = soft/harmony, 3 = spoken. */
  states: Uint8Array;
}

export interface DecodedPitchGuide {
  payload: PitchGuidePayload;
  notes: readonly PitchGuideNote[];
  contour: DecodedPitchContour | null;
  minMidi: number;
  maxMidi: number;
  medianMidi: number;
}

export interface TimedRibbonWord {
  startMs: number;
  endMs: number;
  text: string;
  lineIndex: number;
  agent: string;
}

export interface BleedGateInput {
  workletDb: number;
  calibratedFloorDb: number;
  clarity: number;
  hnrDb: number;
  vocalBandRatio: number;
  playbackGainScale: number;
  echoCancellation: boolean;
  /** True when live headphone monitoring is active (reduces false speaker-bleed rejections). */
  monitoringHeadphones?: boolean;
  /** True while the singer is actively voiced (applies Schmitt-trigger sustain hysteresis). */
  currentlyVoiced?: boolean;
  sensitivity: 'sensitive' | 'balanced' | 'strict';
  baseRmsThresholdDb: number;
  baseNoiseMarginDb: number;
  baseClarityThreshold: number;
}

export interface BleedGateResult {
  accepted: boolean;
  bleedRejected: boolean;
  effectiveFloorDb: number;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const FLAT_TO_SHARP: Record<string, string> = {
  DB: 'C#',
  EB: 'D#',
  GB: 'F#',
  AB: 'G#',
  BB: 'A#',
};

const STATE_UNVOICED = 0;
const STATE_VOICED = 1;
const STATE_SOFT = 2;
const MIN_SINGABLE_MIDI = 33;
const MAX_SINGABLE_MIDI = 96;

function decodeBase64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  if (typeof globalThis.atob === 'function') {
    const bin = globalThis.atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const buf = (
    globalThis as unknown as {
      Buffer?: { from(input: string, enc: string): Uint8Array };
    }
  ).Buffer;
  if (buf) {
    const raw = buf.from(b64, 'base64');
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return new Uint8Array(0);
}

/**
 * Decodes compact backend pitch contour (voicing_rle + base64 LEB128 varint zigzag deltas)
 * matching `backend/app/services/analysis/pitch_guide.py:decode_contour` 1:1.
 */
export function decodePitchGuideContour(
  contour: PitchGuideContourPayload | null | undefined,
): DecodedPitchContour | null {
  if (!contour || typeof contour !== 'object') return null;
  const hopMs = Math.max(1, Number(contour.hop_ms) || 20);
  const startMs = Number(contour.start_ms) || 0;
  const unit = Number(contour.pitch_unit) || 0.1;
  const pitchBase = Number.isFinite(contour.pitch_base) ? Math.trunc(contour.pitch_base) : 0;
  const rle = Array.isArray(contour.voicing_rle) ? contour.voicing_rle : [];

  let rleTotal = 0;
  for (let i = 0; i + 1 < rle.length; i += 2) {
    const cnt = Math.max(0, Math.trunc(Number(rle[i + 1]) || 0));
    rleTotal += cnt;
  }
  const declaredFrames = Math.max(0, Math.trunc(Number(contour.frames) || 0));
  const frames = declaredFrames > 0 ? declaredFrames : rleTotal;
  if (frames === 0) return null;

  const states = new Uint8Array(frames);
  let writeIdx = 0;
  for (let i = 0; i + 1 < rle.length && writeIdx < frames; i += 2) {
    const st = Math.max(0, Math.min(3, Math.trunc(Number(rle[i]) || 0)));
    const cnt = Math.max(0, Math.trunc(Number(rle[i + 1]) || 0));
    const end = Math.min(frames, writeIdx + cnt);
    states.fill(st, writeIdx, end);
    writeIdx = end;
  }

  const rawBytes = decodeBase64ToBytes(contour.pitch_deltas || '');
  const midi = new Float32Array(frames);
  midi.fill(Number.NaN);

  let bytePos = 0;
  let prevQ = pitchBase;
  for (let i = 0; i < frames; i++) {
    const st = states[i];
    if (st !== STATE_VOICED && st !== STATE_SOFT) continue;

    if (bytePos < rawBytes.length) {
      let acc = 0;
      let shift = 0;
      while (bytePos < rawBytes.length) {
        const b = rawBytes[bytePos++];
        acc = (acc | ((b & 0x7f) << shift)) >>> 0;
        if ((b & 0x80) === 0) break;
        shift += 7;
        if (shift > 35) break;
      }
      const delta = (acc >>> 1) ^ -(acc & 1);
      prevQ += delta;
    }
    midi[i] = Math.round(prevQ * unit * 1000) / 1000;
  }

  return { hopMs, startMs, frames, midi, states };
}

export function decodePitchGuide(payload: PitchGuidePayload): DecodedPitchGuide {
  const rawNotes = Array.isArray(payload.notes) ? payload.notes : [];
  let sorted = true;
  for (let i = 1; i < rawNotes.length; i++) {
    if (rawNotes[i].start_ms < rawNotes[i - 1].start_ms) {
      sorted = false;
      break;
    }
  }
  const notes = sorted ? rawNotes : [...rawNotes].sort((a, b) => a.start_ms - b.start_ms);
  const contour = decodePitchGuideContour(payload.contour);

  const sungMidis: number[] = [];
  for (const n of notes) {
    if (!n.spoken && Number.isFinite(n.midi_exact)) {
      sungMidis.push(n.midi_exact);
    }
  }
  if (!sungMidis.length && contour) {
    for (let i = 0; i < contour.frames; i++) {
      const m = contour.midi[i];
      if (Number.isFinite(m) && contour.states[i] === STATE_VOICED) {
        sungMidis.push(m);
      }
    }
  }

  let minMidi = 48;
  let maxMidi = 72;
  let medianMidi = 60;
  if (sungMidis.length) {
    sungMidis.sort((a, b) => a - b);
    minMidi = sungMidis[0];
    maxMidi = sungMidis[sungMidis.length - 1];
    medianMidi = sungMidis[sungMidis.length >> 1];
  }

  return {
    payload,
    notes,
    contour,
    minMidi,
    maxMidi,
    medianMidi,
  };
}

export function shiftedMidi(midi: number, transposeSemitones: number): number {
  return midi + transposeSemitones;
}

export function shiftedScalePitchClasses(
  scalePcs: readonly number[] | null | undefined,
  transposeSemitones: number,
): number[] {
  if (!Array.isArray(scalePcs) || scalePcs.length === 0) return [];
  const shift = Math.round(transposeSemitones);
  return scalePcs.map((pc) => (((Math.trunc(pc) + shift) % 12) + 12) % 12);
}

export function shiftedKeyLabel(
  tonic: string | null | undefined,
  mode: string | null | undefined,
  transposeSemitones: number,
): string | null {
  if (!tonic) return null;
  const upper = tonic.trim().toUpperCase().replace('♯', '#').replace('♭', 'B');
  const norm = FLAT_TO_SHARP[upper] ?? upper;
  const basePc = NOTE_NAMES.indexOf(norm as (typeof NOTE_NAMES)[number]);
  if (basePc < 0) return null;
  const shiftedPc = (((basePc + Math.round(transposeSemitones)) % 12) + 12) % 12;
  const name = NOTE_NAMES[shiftedPc];
  if (!mode) return name;
  return `${name} ${mode.toLowerCase() === 'minor' ? 'minor' : 'major'}`;
}

export function midiToNoteLabel(midi: number): string {
  const rounded = Math.round(midi);
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12];
  const octave = Math.floor(rounded / 12) - 1;
  return `${name}${octave}`;
}

/**
 * Returns the half-open index range `[start, end)` of notes overlapping `[winStartMs, winEndMs]`.
 * Uses an advancing cursor fast path when `hintIndex` is close, falling back to binary search on seeks.
 */
export function findVisibleNoteRange(
  notes: readonly PitchGuideNote[],
  winStartMs: number,
  winEndMs: number,
  hintIndex = 0,
): { start: number; end: number } {
  const n = notes.length;
  if (n === 0) return { start: 0, end: 0 };

  let start = 0;
  if (
    hintIndex >= 0 &&
    hintIndex < n &&
    (hintIndex === 0 || notes[hintIndex - 1].end_ms < winStartMs)
  ) {
    start = hintIndex;
    while (start < n && notes[start].end_ms < winStartMs) {
      start++;
    }
  } else {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (notes[mid].end_ms < winStartMs) lo = mid + 1;
      else hi = mid;
    }
    start = lo;
  }

  let end = start;
  while (end < n && notes[end].start_ms <= winEndMs) {
    end++;
  }
  return { start, end };
}

/**
 * Returns the half-open index range `[start, end)` of timed words overlapping `[winStartMs, winEndMs]`.
 * Uses an advancing cursor fast path when `hintIndex` is close, falling back to binary search on seeks.
 */
export function findVisibleWordRange(
  words: readonly TimedRibbonWord[],
  winStartMs: number,
  winEndMs: number,
  hintIndex = 0,
): { start: number; end: number } {
  const n = words.length;
  if (n === 0) return { start: 0, end: 0 };

  let start = 0;
  if (
    hintIndex >= 0 &&
    hintIndex < n &&
    (hintIndex === 0 || words[hintIndex - 1].endMs < winStartMs)
  ) {
    start = hintIndex;
    while (start < n && words[start].endMs < winStartMs) {
      start++;
    }
  } else {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (words[mid].endMs < winStartMs) lo = mid + 1;
      else hi = mid;
    }
    start = lo;
  }

  let end = start;
  while (end < n && words[end].startMs <= winEndMs) {
    end++;
  }
  return { start, end };
}

export function findTargetNoteAtMs(
  notes: readonly PitchGuideNote[],
  timeMs: number,
  transposeSemitones: number,
): { index: number; note: PitchGuideNote; targetMidi: number } | null {
  if (!notes.length) return null;
  let lo = 0;
  let hi = notes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const n = notes[mid];
    if (timeMs < n.start_ms) {
      hi = mid - 1;
    } else if (timeMs > n.end_ms) {
      lo = mid + 1;
    } else {
      return {
        index: mid,
        note: n,
        targetMidi: n.midi_exact + transposeSemitones,
      };
    }
  }
  return null;
}

export function findContourMidiAtMs(
  contour: DecodedPitchContour | null,
  timeMs: number,
  transposeSemitones: number,
): { midi: number; state: number } | null {
  if (!contour || contour.frames === 0) return null;
  const pos = (timeMs - contour.startMs) / contour.hopMs;
  if (pos < 0 || pos >= contour.frames) return null;
  const i0 = Math.floor(pos);
  const s0 = contour.states[i0];
  const m0 = contour.midi[i0];
  if (s0 !== STATE_VOICED && s0 !== STATE_SOFT) return null;
  if (!Number.isFinite(m0)) return null;

  const i1 = Math.min(contour.frames - 1, i0 + 1);
  const s1 = contour.states[i1];
  const m1 = contour.midi[i1];
  if (
    i1 !== i0 &&
    (s1 === STATE_VOICED || s1 === STATE_SOFT) &&
    Number.isFinite(m1) &&
    Math.abs(m1 - m0) <= 2.5
  ) {
    const frac = pos - i0;
    return { midi: m0 + (m1 - m0) * frac + transposeSemitones, state: s0 };
  }
  return { midi: m0 + transposeSemitones, state: s0 };
}

export function computePitchDeltaCents(sungMidi: number, targetMidi: number): number {
  return (sungMidi - targetMidi) * 100;
}

export function computePhraseWindowBounds(
  guide: DecodedPitchGuide | null,
  timeMs: number,
  transposeSemitones: number,
  lookBehindMs = 1500,
  lookAheadMs = 4500,
  minSpanSemitones = 15,
): { centerMidi: number; halfSpan: number } {
  const defaultHalf = Math.max(7, minSpanSemitones / 2);
  if (!guide || !guide.notes.length) {
    const center = guide ? guide.medianMidi + transposeSemitones : 60 + transposeSemitones;
    return { centerMidi: center, halfSpan: defaultHalf };
  }

  const winStart = timeMs - lookBehindMs;
  const winEnd = timeMs + lookAheadMs;
  const notes = guide.notes;

  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (notes[mid].end_ms < winStart) lo = mid + 1;
    else hi = mid;
  }

  let pMin = Infinity;
  let pMax = -Infinity;
  let found = false;
  for (let i = lo; i < notes.length; i++) {
    const n = notes[i];
    if (n.start_ms > winEnd) break;
    if (n.spoken || !Number.isFinite(n.midi_exact)) continue;
    const m = n.midi_exact + transposeSemitones;
    if (m < pMin) pMin = m;
    if (m > pMax) pMax = m;
    found = true;
  }

  if (!found) {
    // Look ahead to the next sung note so framing smoothly settles before the phrase enters.
    for (let i = lo; i < notes.length; i++) {
      const n = notes[i];
      if (!n.spoken && Number.isFinite(n.midi_exact)) {
        return { centerMidi: n.midi_exact + transposeSemitones, halfSpan: defaultHalf };
      }
    }
    return { centerMidi: guide.medianMidi + transposeSemitones, halfSpan: defaultHalf };
  }

  const span = pMax - pMin;
  const halfSpan = Math.max(defaultHalf, Math.min(13, span / 2 + 2.5));
  return { centerMidi: (pMin + pMax) / 2, halfSpan };
}

export function hasVocalActivityInWindow(
  guide: DecodedPitchGuide | null,
  lyrics: readonly Lyric[] | null,
  timeMs: number,
  lyricsOffsetMs: number,
  lookBehindMs = 700,
  lookAheadMs = 3600,
): boolean {
  const winStart = timeMs - lookBehindMs;
  const winEnd = timeMs + lookAheadMs;

  if (guide?.notes?.length) {
    const notes = guide.notes;
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (notes[mid].end_ms < winStart) lo = mid + 1;
      else hi = mid;
    }
    if (lo < notes.length && notes[lo].start_ms <= winEnd) {
      return true;
    }
  }

  if (lyrics?.length) {
    const n = lyrics.length;
    const searchStart = winStart - 15000;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lyrics[mid].startTimeMs + lyricsOffsetMs < searchStart) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < n; i++) {
      const line = lyrics[i];
      const start = line.startTimeMs + lyricsOffsetMs;
      if (start > winEnd) break;
      if (line.isInstrumental || !line.words?.trim()) continue;
      const dur = line.durationMs > 0 ? line.durationMs : 2500;
      const end = start + dur;
      if (end >= winStart) {
        return true;
      }
    }
  }

  // Keep Tier-4 key-only fallback softly visible when no lyrics exist yet.
  if (guide && guide.payload.tier === 4 && (!lyrics || !lyrics.length)) {
    return true;
  }

  return false;
}

/**
 * Extracts timed word/syllable labels strictly from real word-synced TTML or MIDI/KAR `parts`.
 * Line-synced LRC (no valid `parts` with `durationMs > 0`) always returns `[]`.
 */
export function extractTimedWordsFromLyrics(
  lyrics: readonly Lyric[] | null | undefined,
  offsetMs: number,
): TimedRibbonWord[] {
  if (!lyrics?.length) return [];
  const out: TimedRibbonWord[] = [];

  for (let i = 0; i < lyrics.length; i++) {
    const line = lyrics[i];
    if (line.isInstrumental) continue;
    const parts = line.parts;
    if (!Array.isArray(parts) || parts.length === 0) continue;

    let hasRealTimedParts = false;
    for (let j = 0; j < parts.length; j++) {
      const p = parts[j];
      if (!p.isBackground && p.durationMs > 0 && typeof p.words === 'string' && p.words.trim().length > 0) {
        hasRealTimedParts = true;
        break;
      }
    }
    if (!hasRealTimedParts) continue;

    const agent = line.agent || 'v1';
    for (let j = 0; j < parts.length; j++) {
      const p = parts[j];
      if (p.isBackground) continue;
      const text = (p.words ?? '').trim();
      if (!text || !(p.durationMs > 0) || !Number.isFinite(p.startTimeMs)) continue;
      const startMs = p.startTimeMs + offsetMs;
      out.push({
        startMs,
        endMs: startMs + p.durationMs,
        text,
        lineIndex: i,
        agent,
      });
    }
  }

  out.sort((a, b) => a.startMs - b.startMs);
  return out;
}

/**
 * Applies the active singer's calibrated vocal range and frame-to-frame pitch continuity
 * as a soft prior to suppress YIN ±12 semitone octave flicker.
 */
export function resolveOctaveContinuityMidi(
  rawMidi: number,
  prevMidi: number | null,
  rangeMinMidi: number | null,
  rangeMaxMidi: number | null,
): number {
  if (!Number.isFinite(rawMidi)) return rawMidi;
  const hasRange =
    rangeMinMidi !== null &&
    rangeMaxMidi !== null &&
    Number.isFinite(rangeMinMidi) &&
    Number.isFinite(rangeMaxMidi) &&
    rangeMaxMidi > rangeMinMidi;
  if (!hasRange && prevMidi === null) return rawMidi;

  const candidates = [rawMidi - 12, rawMidi, rawMidi + 12];
  let bestMidi = rawMidi;
  let bestCost = Infinity;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c < MIN_SINGABLE_MIDI || c > MAX_SINGABLE_MIDI) continue;
    let cost = i === 1 ? 0 : 2.6;

    if (hasRange) {
      const softMin = rangeMinMidi! - 2;
      const softMax = rangeMaxMidi! + 2;
      if (c < softMin) cost += (softMin - c) * 0.9;
      else if (c > softMax) cost += (c - softMax) * 0.9;
    }

    if (prevMidi !== null && Number.isFinite(prevMidi)) {
      const jump = Math.abs(c - prevMidi);
      if (jump > 6) {
        cost += (jump - 6) * 0.55;
      } else {
        cost += jump * 0.08;
      }
    }

    if (cost < bestCost) {
      bestCost = cost;
      bestMidi = c;
    }
  }

  return bestMidi;
}

/**
 * Measures vocal-band energy ratio (`120 Hz–3.5 kHz`) and approximate harmonic-to-noise ratio (HNR)
 * from the mic analyser's dB magnitude spectrum for speaker-bleed immunity.
 */
export function computeSpectralBleedMetrics(
  freqBins: Float32Array,
  sampleRate: number,
  fftSize: number,
  f0Hz: number,
): { hnrDb: number; vocalBandRatio: number } {
  const n = freqBins.length;
  if (n < 16 || sampleRate <= 0 || fftSize <= 0) {
    return { hnrDb: 0, vocalBandRatio: 0 };
  }
  const binHz = sampleRate / fftSize;

  let vocalPow = 0;
  let outerPow = 0;
  const b40 = Math.max(1, Math.floor(40 / binHz));
  const b120 = Math.max(b40, Math.floor(120 / binHz));
  const b3500 = Math.min(n - 1, Math.ceil(3500 / binHz));
  const b9000 = Math.min(n - 1, Math.ceil(9000 / binHz));

  for (let i = b40; i <= b9000; i++) {
    const db = freqBins[i];
    if (!Number.isFinite(db) || db <= -120) continue;
    const p = 10 ** (db / 10);
    if (i >= b120 && i <= b3500) {
      vocalPow += p;
    } else {
      outerPow += p;
    }
  }
  const totalPow = vocalPow + outerPow;
  const vocalBandRatio = totalPow > 1e-12 ? vocalPow / totalPow : 0;

  let hnrDb = 0;
  if (Number.isFinite(f0Hz) && f0Hz >= 65 && f0Hz <= 1100) {
    const peakNear = (hz: number): number => {
      const center = Math.round(hz / binHz);
      if (center < 1 || center >= n - 1) return 1e-12;
      let best = -120;
      for (let k = Math.max(1, center - 1); k <= Math.min(n - 1, center + 1); k++) {
        const v = freqBins[k];
        if (Number.isFinite(v) && v > best) best = v;
      }
      return best <= -120 ? 1e-12 : 10 ** (best / 10);
    };

    let harmSum = 0;
    let noiseSum = 0;
    let pairs = 0;
    for (let h = 1; h <= 6; h++) {
      const hHz = f0Hz * h;
      if (hHz < 110 || hHz > 3500) continue;
      const vHz = f0Hz * (h + 0.5);
      if (vHz > 3800) continue;
      harmSum += peakNear(hHz);
      noiseSum += peakNear(vHz);
      pairs++;
    }
    if (pairs > 0 && harmSum > 1e-12) {
      hnrDb = Math.max(-12, Math.min(36, 10 * Math.log10(harmSum / Math.max(1e-12, noiseSum))));
    }
  }

  return { hnrDb, vocalBandRatio };
}

/**
 * Evaluates whether a voiced mic frame should be accepted as singing or rejected as speaker bleed.
 */
export function evaluateBleedGate(input: BleedGateInput): BleedGateResult {
  const playbackActive = !input.echoCancellation && input.playbackGainScale > 0.05;
  const onHeadphones = Boolean(input.monitoringHeadphones);
  const sustaining = Boolean(input.currentlyVoiced);
  let bleedLiftDb = playbackActive
    ? onHeadphones
      ? Math.min(7, 1.5 + input.playbackGainScale * 3.5)
      : Math.min(13, 3.0 + input.playbackGainScale * 7.5)
    : 0;
  // Harmonic-aware quiet-voice rescue: reduce speaker-bleed lift when the frame is clearly periodic and vocal-band dominant.
  if (
    playbackActive &&
    input.clarity >= 0.72 &&
    input.hnrDb >= 4.5 &&
    input.vocalBandRatio >= 0.45
  ) {
    bleedLiftDb = Math.max(0, bleedLiftDb - 4.5);
  }
  const sustainDbOffset = sustaining ? 3.5 : 0;
  const effectiveFloorDb =
    Math.max(
      input.baseRmsThresholdDb,
      Math.min(-14, input.calibratedFloorDb + input.baseNoiseMarginDb + bleedLiftDb),
    ) - sustainDbOffset;
  const effectiveClarityThreshold = Math.max(
    0.42,
    input.baseClarityThreshold - (sustaining ? 0.06 : 0),
  );

  if (input.workletDb < effectiveFloorDb || input.clarity < effectiveClarityThreshold) {
    return {
      accepted: false,
      bleedRejected: playbackActive && input.workletDb >= input.baseRmsThresholdDb,
      effectiveFloorDb,
    };
  }

  if (playbackActive) {
    const baseMinHnrDb = onHeadphones
      ? 1.9
      : input.sensitivity === 'strict'
        ? 4.0
        : input.sensitivity === 'sensitive'
          ? 2.4
          : 2.8;
    const minHnrDb = Math.max(1.2, baseMinHnrDb - (sustaining ? 0.6 : 0));
    const minVocalRatio = onHeadphones
      ? 0.40
      : input.sensitivity === 'strict'
        ? 0.54
        : input.sensitivity === 'sensitive'
          ? 0.42
          : 0.46;
    const strongMarginDb = input.workletDb - effectiveFloorDb;
    const strictHnr = !onHeadphones && strongMarginDb < 5 ? minHnrDb + 0.8 : minHnrDb;

    if (input.hnrDb < strictHnr || input.vocalBandRatio < minVocalRatio) {
      return {
        accepted: false,
        bleedRejected: true,
        effectiveFloorDb,
      };
    }
  }

  return {
    accepted: true,
    bleedRejected: false,
    effectiveFloorDb,
  };
}

/** Returns true when a 3-stem song has inverted/wide split health and has not been dismissed. */
export function shouldShowStemSplitHint(
  health: StemSplitHealth | null | undefined,
  songKey: string | null | undefined,
  dismissedKeys: ReadonlySet<string>,
): boolean {
  return Boolean(songKey && health === 'inverted_or_wide' && !dismissedKeys.has(songKey));
}
