import { clampKeyShift, rangeForDuetPart, recommendSoloKey, singerHitsLimit } from './vocal-fit';
import type { SongVocalRange } from './vocal-fit';
import type {
  DuetKeyRecommendation,
  ProfileVoiceType,
  UserProfile,
  VocalProfilePreset,
  VoiceType,
} from './party-session.models';

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const FLAT_TO_SHARP: Record<string, string> = {
  DB: 'C#',
  EB: 'D#',
  GB: 'F#',
  AB: 'G#',
  BB: 'A#',
};

export interface VocalRegisterZones {
  chestMin: number;
  chestMax: number;
  mixedMin: number;
  mixedMax: number;
  headMin: number;
  headMax: number;
}

export interface VocalProfileAnalysis {
  voiceType: ProfileVoiceType;
  /** Nuanced pedagogical leaning (e.g. "Bass-Baritone", "Lyric Tenor", "Contralto"). */
  subtype: string;
  /** Short, human-friendly summary of where the voice shines. */
  summary: string;
  lowMidi: number;
  highMidi: number;
  comfortLowMidi: number;
  comfortHighMidi: number;
  semitoneSpan: number;
  octaveSpan: number;
  octaveSpanLabel: string;
  comfortSpanSemitones: number;
  confidence: 'high' | 'medium';
  registers: VocalRegisterZones;
}

export const midiToHz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12);
export const hzToMidi = (hz: number): number => 69 + 12 * Math.log2(hz / 440);
export const midiToNote = (midi: number): string => {
  const rounded = Math.round(midi);
  return `${NOTE_NAMES[((rounded % 12) + 12) % 12]}${Math.floor(rounded / 12) - 1}`;
};

export const noteToMidi = (noteStr: string): number | null => {
  const match = /^([A-G](?:#|b)?)(-?\d+)$/i.exec(noteStr.trim());
  if (!match) return null;
  const rawName = match[1].toUpperCase();
  const name = FLAT_TO_SHARP[rawName] ?? rawName;
  const octave = parseInt(match[2], 10);
  const noteIndex = NOTE_NAMES.indexOf(name as (typeof NOTE_NAMES)[number]);
  if (noteIndex < 0) return null;
  return (octave + 1) * 12 + noteIndex;
};

/**
 * Standard Contemporary & Classical Singing Reference Anchors (MIDI note numbers).
 * Includes full modal/mixed span and realistic singing tessitura (comfort zone).
 */
export const VOICE_REFERENCE: Record<
  VoiceType,
  {
    lowCenter: number;
    highCenter: number;
    comfortLow: number;
    comfortHigh: number;
    midpoint: number;
    minBound: number;
    maxBound: number;
    accentColor: string;
    description: string;
  }
> = {
  Bass: {
    lowCenter: 40,       // E2
    highCenter: 64,      // E4
    comfortLow: 43,      // G2
    comfortHigh: 59,     // B3
    midpoint: 51,        // D#3
    minBound: 36,
    maxBound: 66,
    accentColor: '#4f7cac',
    description: 'Deep, resonant low register with warm foundational chest tones.',
  },
  Baritone: {
    lowCenter: 45,       // A2
    highCenter: 69,      // A4
    comfortLow: 48,      // C3
    comfortHigh: 64,     // E4
    midpoint: 56,        // G#3
    minBound: 40,
    maxBound: 72,
    accentColor: '#4a8f8c',
    description: 'Rich, versatile mid-low voice balancing grounded warmth and smooth upper belts.',
  },
  Tenor: {
    lowCenter: 48,       // C3
    highCenter: 72,      // C5
    comfortLow: 52,      // E3
    comfortHigh: 68,     // G#4
    midpoint: 60,        // C4
    minBound: 45,
    maxBound: 76,
    accentColor: '#597a55',
    description: 'Bright, agile upper-middle register built for soaring hooks and mixed belts.',
  },
  Alto: {
    lowCenter: 53,       // F3
    highCenter: 76,      // E5
    comfortLow: 56,      // G#3
    comfortHigh: 72,     // C5
    midpoint: 64,        // E4
    minBound: 50,
    maxBound: 79,
    accentColor: '#9b6aa0',
    description: 'Warm, velvety lower-treble voice with effortless control in the middle register.',
  },
  'Mezzo-Soprano': {
    lowCenter: 57,       // A3
    highCenter: 81,      // A5
    comfortLow: 60,      // C4
    comfortHigh: 76,     // E5
    midpoint: 68,        // G#4
    minBound: 53,
    maxBound: 83,
    accentColor: '#c0784b',
    description: 'Expressive middle-high voice bridging lush chest resonance and bright head tones.',
  },
  Soprano: {
    lowCenter: 60,       // C4
    highCenter: 84,      // C6
    comfortLow: 64,      // E4
    comfortHigh: 80,     // G#5
    midpoint: 72,        // C5
    minBound: 57,
    maxBound: 88,
    accentColor: '#b85c73',
    description: 'Radiant high register with effortless clarity and sparkle in upper melodies.',
  },
};

export function deriveComfortBounds(
  lowMidi: number,
  highMidi: number,
  comfortLowMidi?: number | null,
  comfortHighMidi?: number | null,
): { comfortLow: number; comfortHigh: number; measured: boolean } {
  const span = Math.max(1, highMidi - lowMidi);
  const fallbackLow = Math.round(lowMidi + span * 0.18);
  const fallbackHigh = Math.round(highMidi - span * 0.2);

  const hasCustom =
    comfortLowMidi != null &&
    comfortHighMidi != null &&
    Number.isFinite(comfortLowMidi) &&
    Number.isFinite(comfortHighMidi) &&
    comfortLowMidi < comfortHighMidi;

  if (!hasCustom) {
    return {
      comfortLow: Math.max(lowMidi, Math.min(highMidi - 1, fallbackLow)),
      comfortHigh: Math.min(highMidi, Math.max(lowMidi + 1, fallbackHigh)),
      measured: false,
    };
  }

  const clampedLow = Math.max(lowMidi, Math.min(highMidi - 1, Math.round(comfortLowMidi)));
  const clampedHigh = Math.min(highMidi, Math.max(clampedLow + 1, Math.round(comfortHighMidi)));
  return { comfortLow: clampedLow, comfortHigh: clampedHigh, measured: true };
}

/**
 * Estimates vocal register bands (Chest / Mixed / Head) from full span and comfort bounds.
 */
export function computeRegisterZones(
  lowMidi: number,
  highMidi: number,
  comfortLow: number,
  comfortHigh: number,
): VocalRegisterZones {
  const span = Math.max(4, highMidi - lowMidi);
  const comfortCenter = (comfortLow + comfortHigh) / 2;

  // Lower passagio sits just above the comfort midpoint; upper passagio sits near the comfort ceiling.
  const mixedMin = Math.round(Math.max(lowMidi + 2, Math.min(comfortCenter - 1, comfortLow + span * 0.25)));
  const mixedMax = Math.round(Math.min(highMidi - 1, Math.max(mixedMin + 3, comfortHigh)));
  const chestMax = Math.max(lowMidi + 1, mixedMin);
  const headMin = Math.min(highMidi, mixedMax);

  return {
    chestMin: lowMidi,
    chestMax,
    mixedMin,
    mixedMax,
    headMin,
    headMax: highMidi,
  };
}

/**
 * Musically accurate vocal classification using continuous tessitura-weighted distance scoring.
 * Prioritizes comfort center (45%) & modal comfort ceiling (25%) over extreme falsetto/fry notes
 * so wide-range singers are never misclassified by a single high or low stunt note.
 */
export function classifyVocalRange(
  lowMidi: number,
  highMidi: number,
  comfortLowMidi?: number | null,
  comfortHighMidi?: number | null,
): ProfileVoiceType {
  if (!Number.isFinite(lowMidi) || !Number.isFinite(highMidi) || lowMidi >= highMidi) {
    return 'Uncalibrated';
  }

  const { comfortLow, comfortHigh, measured } = deriveComfortBounds(
    lowMidi,
    highMidi,
    comfortLowMidi,
    comfortHighMidi,
  );
  const comfortCenter = (comfortLow + comfortHigh) / 2;

  // When a singer has a very wide range (e.g. > 2.2 octaves with falsetto), cap the high-peak
  // influence so upper falsetto extensions don't pull a Baritone/Tenor into Alto/Soprano.
  const effectiveHigh = Math.min(highMidi, comfortHigh + 7);

  let bestMatch: VoiceType = 'Baritone';
  let minPenalty = Number.POSITIVE_INFINITY;

  for (const [vType, ref] of Object.entries(VOICE_REFERENCE) as [
    VoiceType,
    (typeof VOICE_REFERENCE)[VoiceType],
  ][]) {
    const centerDiff = Math.abs(comfortCenter - ref.midpoint);
    const comfortHighDiff = Math.abs(comfortHigh - ref.comfortHigh);
    const comfortLowDiff = Math.abs(comfortLow - ref.comfortLow);
    const lowDiff = Math.abs(lowMidi - ref.lowCenter);
    const highDiff = Math.abs(effectiveHigh - ref.highCenter);

    // Stronger tessitura weights when comfort zone was directly measured during calibration.
    const penalty = measured
      ? centerDiff * 2.4 +
        comfortHighDiff * 1.45 +
        comfortLowDiff * 1.1 +
        lowDiff * 1.05 +
        highDiff * 0.55
      : centerDiff * 2.0 +
        comfortHighDiff * 1.1 +
        lowDiff * 1.35 +
        highDiff * 0.9;

    if (penalty < minPenalty) {
      minPenalty = penalty;
      bestMatch = vType;
    }
  }

  return bestMatch;
}

function resolveVoiceSubtype(
  voiceType: VoiceType,
  lowMidi: number,
  highMidi: number,
  comfortCenter: number,
): string {
  const ref = VOICE_REFERENCE[voiceType];
  const offset = comfortCenter - ref.midpoint;

  switch (voiceType) {
    case 'Bass':
      if (lowMidi <= 37) return 'Basso Profondo';
      return offset >= 1.8 || highMidi >= 64 ? 'Bass-Baritone' : 'Lyric Bass';
    case 'Baritone':
      if (lowMidi <= 41 && offset <= -1.2) return 'Bass-Baritone';
      if (offset >= 1.8 && highMidi >= 69) return 'Lyric Baritone (Tenor leaning)';
      return 'Classic Baritone';
    case 'Tenor':
      if (offset <= -1.8 && lowMidi <= 46) return 'Baritenor';
      if (offset >= 1.8 && highMidi >= 74) return 'High Lyric Tenor';
      return 'Lyric Tenor';
    case 'Alto':
      if (lowMidi <= 51 && offset <= -1.5) return 'Contralto';
      if (offset >= 1.8 && highMidi >= 77) return 'Mezzo-Alto';
      return 'Classic Alto';
    case 'Mezzo-Soprano':
      if (offset <= -1.6) return 'Dramatic Mezzo';
      if (offset >= 1.6 && highMidi >= 82) return 'Lyric Mezzo (Soprano leaning)';
      return 'Lyric Mezzo-Soprano';
    case 'Soprano':
      if (highMidi >= 86) return 'Coloratura Soprano';
      if (offset <= -1.5) return 'Spinto Soprano';
      return 'Lyric Soprano';
  }
}

export function describeVocalProfile(
  lowMidi: number,
  highMidi: number,
  comfortLowMidi?: number | null,
  comfortHighMidi?: number | null,
): VocalProfileAnalysis {
  const safeLow = Math.round(lowMidi);
  const safeHigh = Math.round(highMidi);
  const { comfortLow, comfortHigh, measured } = deriveComfortBounds(
    safeLow,
    safeHigh,
    comfortLowMidi,
    comfortHighMidi,
  );
  const voiceType = classifyVocalRange(safeLow, safeHigh, comfortLow, comfortHigh);
  const semitoneSpan = Math.max(0, safeHigh - safeLow);
  const octaveSpan = Math.round((semitoneSpan / 12) * 10) / 10;
  const comfortSpanSemitones = Math.max(0, comfortHigh - comfortLow);
  const comfortCenter = (comfortLow + comfortHigh) / 2;

  const subtype =
    voiceType === 'Uncalibrated'
      ? 'Uncalibrated'
      : resolveVoiceSubtype(voiceType, safeLow, safeHigh, comfortCenter);
  const summary =
    voiceType === 'Uncalibrated'
      ? 'Sing or pick your range to unlock automatic song key recommendations.'
      : VOICE_REFERENCE[voiceType].description;

  return {
    voiceType,
    subtype,
    summary,
    lowMidi: safeLow,
    highMidi: safeHigh,
    comfortLowMidi: comfortLow,
    comfortHighMidi: comfortHigh,
    semitoneSpan,
    octaveSpan,
    octaveSpanLabel: `${octaveSpan.toFixed(1)} oct`,
    comfortSpanSemitones,
    confidence: measured ? 'high' : 'medium',
    registers: computeRegisterZones(safeLow, safeHigh, comfortLow, comfortHigh),
  };
}

export const VOCAL_PROFILE_PRESETS: readonly VocalProfilePreset[] = (
  Object.keys(VOICE_REFERENCE) as VoiceType[]
).map((voiceType) => {
  const ref = VOICE_REFERENCE[voiceType];
  return {
    voiceType,
    minHz: midiToHz(ref.lowCenter),
    maxHz: midiToHz(ref.highCenter),
    minNote: midiToNote(ref.lowCenter),
    maxNote: midiToNote(ref.highCenter),
    tessituraMinHz: midiToHz(ref.comfortLow),
    tessituraMaxHz: midiToHz(ref.comfortHigh),
    tessituraMinNote: midiToNote(ref.comfortLow),
    tessituraMaxNote: midiToNote(ref.comfortHigh),
    accentColor: ref.accentColor,
  };
});

export const UNCALIBRATED_PROFILE_PRESET: VocalProfilePreset = {
  voiceType: 'Uncalibrated',
  minHz: null,
  maxHz: null,
  minNote: null,
  maxNote: null,
  tessituraMinHz: null,
  tessituraMaxHz: null,
  tessituraMinNote: null,
  tessituraMaxNote: null,
  accentColor: '#607274',
};

export function createProfileFromPreset(
  voiceType: ProfileVoiceType,
  name: string,
  id = createProfileId(),
): UserProfile {
  const preset =
    voiceType === 'Uncalibrated'
      ? UNCALIBRATED_PROFILE_PRESET
      : (VOCAL_PROFILE_PRESETS.find((item) => item.voiceType === voiceType) ??
        UNCALIBRATED_PROFILE_PRESET);

  return {
    id,
    name: name.trim() || 'Singer',
    avatar: null,
    initials: getInitials(name),
    accentColor: preset.accentColor,
    voiceType: preset.voiceType,
    minHz: preset.minHz,
    maxHz: preset.maxHz,
    minNote: preset.minNote,
    maxNote: preset.maxNote,
    tessituraMinHz: preset.tessituraMinHz,
    tessituraMaxHz: preset.tessituraMaxHz,
    isGuest: false,
  };
}

export function recommendDuetKey(
  song: SongVocalRange,
  singer1: UserProfile,
  singer2: UserProfile,
): DuetKeyRecommendation | null {
  if (!song.is_duet) return null;

  const part1 = rangeForDuetPart(song, 'v1');
  const part2 = rangeForDuetPart(song, 'v2');
  const fit1 = recommendSoloKey(part1, singer1);
  const fit2 = recommendSoloKey(part2, singer2);
  const unanalyzed = fit1.unanalyzed || fit2.unanalyzed;
  const uncalibrated = fit1.status === 'uncalibrated' || fit2.status === 'uncalibrated';
  if (unanalyzed || uncalibrated) {
    return {
      kind: 'duet',
      semitones: 0,
      shift1: fit1.semitones,
      shift2: fit2.semitones,
      conflict: false,
      unanalyzed,
      uncalibrated,
      hitsPhysicalLimit: false,
      biasedToward: null,
    };
  }

  let semitones = Math.round((fit1.semitones + fit2.semitones) / 2);
  let biasedToward: string | null = null;
  const hitsPhysicalLimit =
    singerHitsLimit(part1, singer1, semitones) || singerHitsLimit(part2, singer2, semitones);

  if (hitsPhysicalLimit) {
    const singer1Width = profileRangeWidth(singer1);
    const singer2Width = profileRangeWidth(singer2);
    const narrower = singer1Width <= singer2Width ? singer1 : singer2;
    const narrowerShift = narrower.id === singer1.id ? fit1.semitones : fit2.semitones;
    const widerShift = narrower.id === singer1.id ? fit2.semitones : fit1.semitones;
    semitones = Math.round((2 * narrowerShift + widerShift) / 3);
    biasedToward = narrower.id;
  }

  const conflict = Math.abs(fit1.semitones - fit2.semitones) >= 2 || hitsPhysicalLimit;

  return {
    kind: 'duet',
    semitones: clampKeyShift(semitones),
    shift1: fit1.semitones,
    shift2: fit2.semitones,
    conflict,
    unanalyzed: false,
    uncalibrated: false,
    hitsPhysicalLimit,
    biasedToward,
  };
}

export function profileRangeWidth(profile: UserProfile): number {
  return profile.minHz == null || profile.maxHz == null
    ? Number.POSITIVE_INFINITY
    : profile.maxHz - profile.minHz;
}

export function createProfileId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  );
}

export function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (
    words
      .slice(0, 2)
      .map((word) => word[0].toUpperCase())
      .join('') || '?'
  );
}