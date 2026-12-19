import type { UserProfile } from './party-session.models';
import type { SongManifest } from '../api/songs.service';

export type SoloFitStatus = 'natural' | 'adjusted' | 'reach' | 'unanalyzed' | 'uncalibrated';
export type DuetPartRole = 'higher' | 'lower' | 'similar' | null;

export interface VocalPartRange {
  min_hz: number | null;
  max_hz: number | null;
  min_note?: string | null;
  max_note?: string | null;
  tessitura_min_hz?: number | null;
  tessitura_max_hz?: number | null;
  tessitura_min_note?: string | null;
  tessitura_max_note?: string | null;
  voice_type?: string | null;
  vocal_formant_hz?: number | null;
}

export interface DuetVocalRanges {
  v1?: VocalPartRange | null;
  v2?: VocalPartRange | null;
}

export interface SoloKeyRecommendation {
  kind: 'solo';
  semitones: number;
  status: SoloFitStatus;
  unanalyzed: boolean;
  hitsPhysicalLimit: boolean;
  hitsHighLimit?: boolean;
  hitsLowLimit?: boolean;
}

export interface DuetPartSummary {
  part: 'v1' | 'v2';
  role: DuetPartRole;
  roleLabel: string | null;
  minHz: number | null;
  maxHz: number | null;
  minNote: string | null;
  maxNote: string | null;
  noteSpan: string | null;
  voiceType: string | null;
  centerMidi: number | null;
}

export interface DuetPartsInfo {
  v1: DuetPartSummary;
  v2: DuetPartSummary;
  hasDistinctRanges: boolean;
}

export type SongVocalRange = Pick<SongManifest, 'is_duet' | 'vocal_min_hz' | 'vocal_max_hz'> & {
  vocal_tessitura_min_hz?: number | null;
  vocal_tessitura_max_hz?: number | null;
  vocal_median_hz?: number | null;
  duet_vocal_ranges?: DuetVocalRanges | null;
};

const FIT_NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

/** Safe headroom inside the singer's ceiling before triggering a downward shift. */
const HIGH_PEAK_MARGIN_ST = 0.5;
/** Max semitones a song peak may exceed the singer's sweet-spot ceiling without shifting down. */
const COMFORT_PEAK_HEADROOM_ST = 2.5;

function hzToMidiSafe(hz: number | null | undefined): number | null {
  if (hz == null || !Number.isFinite(hz) || hz <= 0) return null;
  return 69 + 12 * Math.log2(hz / 440);
}

function hzToNoteLabel(hz: number | null | undefined): string | null {
  const midi = hzToMidiSafe(hz);
  if (midi === null) return null;
  const rounded = Math.round(midi);
  return `${FIT_NOTE_NAMES[((rounded % 12) + 12) % 12]}${Math.floor(rounded / 12) - 1}`;
}

export function clampKeyShift(semitones: number): number {
  if (!Number.isFinite(semitones)) return 0;
  const rounded = Math.round(semitones);
  return rounded === 0 ? 0 : Math.max(-6, Math.min(6, rounded));
}

export function formatSemitoneShift(semitones: number): string {
  const rounded = Math.round(semitones);
  if (rounded === 0) return '0 st';
  return `${rounded > 0 ? '+' : ''}${rounded} st`;
}

export function rangeForDuetPart(song: SongVocalRange, part: 'v1' | 'v2'): SongVocalRange {
  const partRange = song.duet_vocal_ranges?.[part];
  if (
    partRange &&
    partRange.max_hz != null &&
    Number.isFinite(partRange.max_hz) &&
    partRange.max_hz > 0
  ) {
    return {
      is_duet: song.is_duet,
      vocal_min_hz: partRange.min_hz ?? song.vocal_min_hz,
      vocal_max_hz: partRange.max_hz,
      vocal_tessitura_min_hz: partRange.tessitura_min_hz ?? null,
      vocal_tessitura_max_hz: partRange.tessitura_max_hz ?? null,
    };
  }
  return song;
}

function buildPartSummary(
  part: 'v1' | 'v2',
  raw: VocalPartRange | null | undefined,
): DuetPartSummary {
  const minHz =
    raw?.min_hz != null && Number.isFinite(raw.min_hz) && raw.min_hz > 0 ? raw.min_hz : null;
  const maxHz =
    raw?.max_hz != null && Number.isFinite(raw.max_hz) && raw.max_hz > 0 ? raw.max_hz : null;
  const minNote = raw?.min_note?.trim() || hzToNoteLabel(minHz);
  const maxNote = raw?.max_note?.trim() || hzToNoteLabel(maxHz);
  const noteSpan = minNote && maxNote ? `${minNote}–${maxNote}` : null;

  const tessLow = hzToMidiSafe(raw?.tessitura_min_hz);
  const tessHigh = hzToMidiSafe(raw?.tessitura_max_hz);
  const lowMidi = hzToMidiSafe(minHz);
  const highMidi = hzToMidiSafe(maxHz);

  let centerMidi: number | null = null;
  if (tessLow !== null && tessHigh !== null) {
    centerMidi = (tessLow + tessHigh) / 2;
  } else if (lowMidi !== null && highMidi !== null) {
    centerMidi = (lowMidi + highMidi) / 2;
  } else if (highMidi !== null) {
    centerMidi = highMidi - 6;
  }

  return {
    part,
    role: null,
    roleLabel: null,
    minHz,
    maxHz,
    minNote,
    maxNote,
    noteSpan,
    voiceType: raw?.voice_type?.trim() || null,
    centerMidi,
  };
}

/**
 * Summarizes Part 1 and Part 2 vocal ranges for duet songs, identifying which part sits higher or lower.
 */
export function describeDuetParts(song: SongVocalRange | null | undefined): DuetPartsInfo {
  const v1 = buildPartSummary('v1', song?.duet_vocal_ranges?.v1);
  const v2 = buildPartSummary('v2', song?.duet_vocal_ranges?.v2);

  const v1High = hzToMidiSafe(v1.maxHz);
  const v2High = hzToMidiSafe(v2.maxHz);
  const hasBoth = v1.centerMidi !== null && v2.centerMidi !== null;

  let hasDistinctRanges = false;
  if (hasBoth) {
    const centerDiff = v1.centerMidi! - v2.centerMidi!;
    const ceilingDiff = v1High !== null && v2High !== null ? v1High - v2High : centerDiff;
    const weightedDiff = centerDiff * 0.65 + ceilingDiff * 0.35;

    if (Math.abs(weightedDiff) >= 1.5) {
      hasDistinctRanges = true;
      if (weightedDiff > 0) {
        v1.role = 'higher';
        v1.roleLabel = 'Higher part';
        v2.role = 'lower';
        v2.roleLabel = 'Lower part';
      } else {
        v1.role = 'lower';
        v1.roleLabel = 'Lower part';
        v2.role = 'higher';
        v2.roleLabel = 'Higher part';
      }
    } else {
      v1.role = 'similar';
      v1.roleLabel = 'Similar range';
      v2.role = 'similar';
      v2.roleLabel = 'Similar range';
    }
  }

  return { v1, v2, hasDistinctRanges };
}

interface CandidateFit {
  semitones: number;
  cost: number;
  hitsHighLimit: boolean;
  hitsLowLimit: boolean;
  strainSt: number;
}

/**
 * Recommends the minimal unison key shift (-6..+6 st) that fits a song cleanly inside
 * the singer's calibrated ceiling, floor, and sweet spot without needlessly over-shifting
 * songs that already fit at 0 st.
 */
export function recommendSoloKey(
  song: SongVocalRange,
  singer: UserProfile,
): SoloKeyRecommendation {
  const songMaxMidi = hzToMidiSafe(song.vocal_max_hz);
  if (songMaxMidi === null) {
    return {
      kind: 'solo',
      semitones: 0,
      status: 'unanalyzed',
      unanalyzed: true,
      hitsPhysicalLimit: false,
      hitsHighLimit: false,
      hitsLowLimit: false,
    };
  }

  const singerMaxMidi = hzToMidiSafe(singer.maxHz);
  const singerTessMaxMidi = hzToMidiSafe(singer.tessituraMaxHz);
  if (singerMaxMidi === null && singerTessMaxMidi === null) {
    return {
      kind: 'solo',
      semitones: 0,
      status: 'uncalibrated',
      unanalyzed: false,
      hitsPhysicalLimit: false,
      hitsHighLimit: false,
      hitsLowLimit: false,
    };
  }

  const singerMinMidi = hzToMidiSafe(singer.minHz);
  const singerTessMinMidi = hzToMidiSafe(singer.tessituraMinHz);

  const effSingerMax = singerMaxMidi ?? singerTessMaxMidi! + 2.5;
  const effSingerMin =
    singerMinMidi ?? (singerTessMinMidi !== null ? singerTessMinMidi - 2.5 : effSingerMax - 22);
  let effSingerTessMin = singerTessMinMidi ?? effSingerMin + 3.0;
  let effSingerTessMax = singerTessMaxMidi ?? effSingerMax - 2.5;

  // Softly blend passively learned high-confidence tessitura without overwriting manual range limits.
  const learnedMinMidi = hzToMidiSafe(singer.learnedTessituraMinHz);
  const learnedMaxMidi = hzToMidiSafe(singer.learnedTessituraMaxHz);
  const rawWeight = singer.learnedTessituraWeight;
  const blendW =
    typeof rawWeight === 'number' && Number.isFinite(rawWeight)
      ? Math.max(0, Math.min(0.45, rawWeight))
      : 0;
  if (
    blendW > 0 &&
    learnedMinMidi !== null &&
    learnedMaxMidi !== null &&
    learnedMaxMidi > learnedMinMidi
  ) {
    const clampedLearnedMin = Math.max(effSingerMin, Math.min(effSingerMax, learnedMinMidi));
    const clampedLearnedMax = Math.max(effSingerMin, Math.min(effSingerMax, learnedMaxMidi));
    effSingerTessMin = effSingerTessMin * (1 - blendW) + clampedLearnedMin * blendW;
    effSingerTessMax = effSingerTessMax * (1 - blendW) + clampedLearnedMax * blendW;
    if (effSingerTessMax < effSingerTessMin + 2) {
      const mid = (effSingerTessMin + effSingerTessMax) / 2;
      effSingerTessMin = Math.max(effSingerMin, mid - 1);
      effSingerTessMax = Math.min(effSingerMax, mid + 1);
    }
  }

  const singerCenter = (effSingerTessMin + effSingerTessMax) / 2;

  // Respect both the physical ceiling and comfortable sweet-spot headroom (guards against falsetto-skewed peaks).
  const comfortPeakLimit = Math.min(
    effSingerMax - HIGH_PEAK_MARGIN_ST,
    effSingerTessMax + COMFORT_PEAK_HEADROOM_ST,
  );

  const songMinMidi = hzToMidiSafe(song.vocal_min_hz) ?? songMaxMidi - 14;
  const songSpan = Math.max(4, songMaxMidi - songMinMidi);
  const songTessMaxMidi =
    hzToMidiSafe(song.vocal_tessitura_max_hz) ??
    songMaxMidi - Math.min(2.5, Math.max(1.2, songSpan * 0.16));
  const songTessMinMidi =
    hzToMidiSafe(song.vocal_tessitura_min_hz) ??
    songMinMidi + Math.min(2.5, Math.max(1.0, songSpan * 0.16));
  const songCenter =
    hzToMidiSafe(song.vocal_median_hz) ?? (songTessMinMidi + songTessMaxMidi) / 2;

  const evaluate = (shift: number): CandidateFit => {
    const peak = songMaxMidi + shift;
    const floor = songMinMidi + shift;
    const tessHigh = songTessMaxMidi + shift;
    const tessLow = songTessMinMidi + shift;
    const center = songCenter + shift;

    const highPeakOver = Math.max(0, peak - comfortPeakLimit);
    const tessHighOver = Math.max(0, tessHigh - effSingerTessMax);
    const lowFloorUnder = Math.max(0, effSingerMin - floor);
    const tessLowUnder = Math.max(0, effSingerTessMin - 0.5 - tessLow);

    const hitsHighLimit = peak > effSingerMax + 0.1;
    const hitsLowLimit = floor < effSingerMin - 0.1;

    const peakPenalty = highPeakOver * highPeakOver * 4.5 + highPeakOver * 7.5;
    const tessHighPenalty = tessHighOver * tessHighOver * 2.4 + tessHighOver * 3.8;
    const lowPenalty = lowFloorUnder * lowFloorUnder * 2.6 + lowFloorUnder * 4.4;
    const tessLowPenalty = tessLowUnder * tessLowUnder * 1.1 + tessLowUnder * 1.6;
    const centerDrift = Math.max(0, Math.abs(center - singerCenter) - 2.5) * 0.18;
    const shiftPenalty = Math.abs(shift) * 0.55;

    const cost =
      peakPenalty +
      tessHighPenalty +
      lowPenalty +
      tessLowPenalty +
      centerDrift +
      shiftPenalty;

    return {
      semitones: shift,
      cost,
      hitsHighLimit,
      hitsLowLimit,
      strainSt: Math.max(highPeakOver, tessHighOver, lowFloorUnder),
    };
  };

  // Keep 0 st only when original key fits cleanly inside ceiling, floor, and sweet spot.
  const original = evaluate(0);
  if (!original.hitsHighLimit && !original.hitsLowLimit && original.strainSt <= 0.1) {
    return {
      kind: 'solo',
      semitones: 0,
      status: 'natural',
      unanalyzed: false,
      hitsPhysicalLimit: false,
      hitsHighLimit: false,
      hitsLowLimit: false,
    };
  }

  let best: CandidateFit = original;
  for (let shift = -6; shift <= 6; shift++) {
    const candidate = evaluate(shift);
    if (
      candidate.cost < best.cost - 0.001 ||
      (Math.abs(candidate.cost - best.cost) <= 0.001 &&
        Math.abs(candidate.semitones) < Math.abs(best.semitones))
    ) {
      best = candidate;
    }
  }

  const semitones = clampKeyShift(best.semitones);
  const hitsPhysicalLimit = best.hitsHighLimit || best.hitsLowLimit;

  const status: SoloFitStatus =
    hitsPhysicalLimit || Math.abs(semitones) > 3
      ? 'reach'
      : semitones === 0
        ? 'natural'
        : 'adjusted';

  return {
    kind: 'solo',
    semitones,
    status,
    unanalyzed: false,
    hitsPhysicalLimit,
    hitsHighLimit: best.hitsHighLimit,
    hitsLowLimit: best.hitsLowLimit,
  };
}

/** Lower score = better vocal fit for a given song or duet part range. */
export function scoreSoloFitPenalty(song: SongVocalRange, singer: UserProfile): number {
  const fit = recommendSoloKey(song, singer);
  if (fit.unanalyzed || fit.status === 'uncalibrated') return 12;
  let penalty = Math.abs(fit.semitones) * 1.5;
  if (fit.status === 'reach') penalty += 5;
  if (fit.hitsPhysicalLimit) penalty += 10;
  return penalty;
}

export function singerHitsLimit(
  song: SongVocalRange,
  singer: UserProfile,
  semitones: number,
): boolean {
  const ratio = 2 ** (semitones / 12);
  const shiftedMax = song.vocal_max_hz == null ? null : song.vocal_max_hz * ratio;
  const shiftedMin = song.vocal_min_hz == null ? null : song.vocal_min_hz * ratio;
  return (
    (shiftedMax != null && singer.maxHz != null && shiftedMax > singer.maxHz * 1.005) ||
    (shiftedMin != null && singer.minHz != null && shiftedMin < singer.minHz * 0.995)
  );
}