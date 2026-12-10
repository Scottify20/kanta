import { Injectable, computed, effect, inject, untracked } from '@angular/core';

import { AudioPlayerService } from './audio-player.service';
import { PartySessionService, ProfileVoiceType, UserProfile } from '../party/party-session.service';
import {
  MAX_VOCAL_FORMANT_SEMITONES,
  MIN_VOCAL_FORMANT_SEMITONES,
  PlaybackSettingsService,
  VocalTimbreMode,
} from '../playback/playback-settings.service';
import { SongManifest, SongsService } from '../api/songs.service';

export interface VocalTimbrePresetOption {
  value: Exclude<VocalTimbreMode, 'custom'>;
  label: string;
  tip: string;
}

export const VOCAL_TIMBRE_PRESETS: readonly VocalTimbrePresetOption[] = [
  {
    value: 'match',
    label: 'Match',
    tip: 'Automatically shapes lead & backing vocal formants to match the active singer without over-darkening.',
  },
  {
    value: 'original',
    label: 'Original',
    tip: 'Preserves the recording’s original vocal tract resonance across key shifts.',
  },
  {
    value: 'deeper',
    label: 'Deeper',
    tip: 'Shifts vocal formants warmer and fuller (−2.5 st lead · −1.1 st backing).',
  },
  {
    value: 'brighter',
    label: 'Brighter',
    tip: 'Shifts vocal formants lighter and brighter (+2.5 st lead · +1.1 st backing).',
  },
];

const VOICE_TYPE_SCORE: Record<ProfileVoiceType, number | null> = {
  Bass: -0.82,
  Baritone: -0.52,
  Tenor: -0.14,
  Alto: 0.24,
  'Mezzo-Soprano': 0.52,
  Soprano: 0.82,
  Uncalibrated: null,
};

const BACKING_FORMANT_RATIO = 0.45;
const MAX_AUTO_LEAD_ST = 1.8;
const MAX_AUTO_BACKING_ST = 0.85;
/** Realistic pop/karaoke neutral median pitch reference (~G#3) so male ranges aren't over-penalized. */
const NEUTRAL_PITCH_REF_HZ = 210;

type SongWithFormant = SongManifest & {
  vocal_formant_hz?: number | null;
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function hzToVoiceScore(hz: number): number {
  return clamp(Math.log2(hz / NEUTRAL_PITCH_REF_HZ) / 0.95, -0.9, 0.9);
}

/** Computes a normalized vocal-tract score (-0.9 = deep bass, 0 = neutral, +0.9 = bright soprano). */
function computeSingerVoiceScore(singer: UserProfile | null): number | null {
  if (!singer) return null;

  let pitchScore: number | null = null;
  if (
    typeof singer.tessituraMinHz === 'number' &&
    typeof singer.tessituraMaxHz === 'number' &&
    singer.tessituraMinHz > 50 &&
    singer.tessituraMaxHz > singer.tessituraMinHz
  ) {
    pitchScore = hzToVoiceScore(Math.sqrt(singer.tessituraMinHz * singer.tessituraMaxHz));
  } else if (
    typeof singer.minHz === 'number' &&
    typeof singer.maxHz === 'number' &&
    singer.minHz > 50 &&
    singer.maxHz > singer.minHz
  ) {
    pitchScore = hzToVoiceScore(Math.sqrt(singer.minHz * singer.maxHz) * 1.08);
  } else {
    pitchScore = VOICE_TYPE_SCORE[singer.voiceType] ?? null;
  }

  if (singer.voiceCharacter === 'male') {
    return pitchScore !== null ? clamp(-0.55 * 0.6 + pitchScore * 0.4, -0.85, -0.15) : -0.55;
  }
  if (singer.voiceCharacter === 'female') {
    return pitchScore !== null ? clamp(0.55 * 0.6 + pitchScore * 0.4, 0.15, 0.85) : 0.55;
  }
  if (singer.voiceCharacter === 'neutral') {
    return pitchScore !== null ? clamp(pitchScore * 0.3, -0.2, 0.2) : 0;
  }
  return pitchScore;
}

/** Computes the original track's vocal-tract score from backend vocal analysis metadata. */
function computeSongVoiceScore(song: SongManifest | null): number | null {
  if (!song) return null;

  const genderBase =
    song.vocal_gender === 'male'
      ? -0.52
      : song.vocal_gender === 'female'
        ? 0.52
        : song.vocal_gender === 'neutral'
          ? 0
          : null;

  let pitchScore: number | null = null;
  if (typeof song.vocal_median_hz === 'number' && song.vocal_median_hz > 50) {
    pitchScore = hzToVoiceScore(song.vocal_median_hz);
  } else if (
    typeof song.vocal_min_hz === 'number' &&
    typeof song.vocal_max_hz === 'number' &&
    song.vocal_min_hz > 50 &&
    song.vocal_max_hz > song.vocal_min_hz
  ) {
    pitchScore = hzToVoiceScore(Math.sqrt(song.vocal_min_hz * song.vocal_max_hz));
  } else if (song.vocal_voice_type) {
    pitchScore = VOICE_TYPE_SCORE[song.vocal_voice_type] ?? null;
  }

  if (genderBase !== null && pitchScore !== null) {
    return clamp(genderBase * 0.55 + pitchScore * 0.45, -0.9, 0.9);
  }
  return genderBase ?? pitchScore;
}

function resolveSingerFormantHz(
  primary: UserProfile | null,
  duet: UserProfile | null,
): number | null {
  const f1 =
    typeof primary?.vocalFormantHz === 'number' &&
    primary.vocalFormantHz >= 900 &&
    primary.vocalFormantHz <= 2400
      ? primary.vocalFormantHz
      : null;
  const f2 =
    typeof duet?.vocalFormantHz === 'number' &&
    duet.vocalFormantHz >= 900 &&
    duet.vocalFormantHz <= 2400
      ? duet.vocalFormantHz
      : null;
  if (f1 !== null && f2 !== null) return Math.sqrt(f1 * f2);
  return f1 ?? f2;
}

function formatSt(st: number): string {
  if (Math.abs(st) < 0.05) return '0 st';
  const rounded = roundTenth(st);
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(1)} st`;
}

/**
 * Coordinates automatic singer-matched & manual vocal formant adjustment across
 * Lead Vocals and Backing Vocals without introducing circular DI into AudioPlayerService.
 */
@Injectable({ providedIn: 'root' })
export class VocalTimbreService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly party = inject(PartySessionService);
  private readonly songs = inject(SongsService);

  readonly presets = VOCAL_TIMBRE_PRESETS;
  readonly minSemitones = MIN_VOCAL_FORMANT_SEMITONES;
  readonly maxSemitones = MAX_VOCAL_FORMANT_SEMITONES;

  readonly mode = this.playbackSettings.vocalTimbreMode;
  readonly customSemitones = this.playbackSettings.vocalFormantSemitones;

  readonly resolved = computed<{
    lead: number;
    backing: number;
    reason: string;
    matchedSinger: boolean;
  }>(() => {
    const mode = this.mode();

    if (mode === 'original') {
      return {
        lead: 0,
        backing: 0,
        reason: 'Original recording timbre',
        matchedSinger: false,
      };
    }

    if (mode === 'deeper') {
      return {
        lead: -2.5,
        backing: -1.1,
        reason: 'Deeper vocal character',
        matchedSinger: false,
      };
    }

    if (mode === 'brighter') {
      return {
        lead: 2.5,
        backing: 1.1,
        reason: 'Brighter vocal character',
        matchedSinger: false,
      };
    }

    if (mode === 'custom') {
      const lead = roundTenth(this.customSemitones());
      const backing = roundTenth(clamp(lead * BACKING_FORMANT_RATIO, -2.0, 2.0));
      return {
        lead,
        backing,
        reason: Math.abs(lead) < 0.05 ? 'Custom · Neutral' : `Custom · ${formatSt(lead)}`,
        matchedSinger: false,
      };
    }

    // Mode: 'match' — prefer direct acoustic formant measurement, fall back to balanced voice/range matching.
    const song = this.songs.currentSong() as SongWithFormant | null;
    const primary = this.party.currentSinger();
    const duet = this.party.currentDuetSinger();
    const keyShift = this.audioPlayer.effectiveSemitones();

    // Subtle lift when pitching stems down >= 3 st to offset Signalsmith's slight downward darkening.
    const downwardClarityLift = keyShift <= -3 ? Math.min(0.55, (Math.abs(keyShift) - 2) * 0.14) : 0;

    const who =
      primary && duet
        ? `${primary.name} & ${duet.name}`
        : (primary?.name ?? duet?.name ?? 'singer');

    // Tier 2 path: direct acoustic F1–F3 formant centroid matching (both singer & song measured).
    const singerFormantHz = resolveSingerFormantHz(primary, duet);
    const songFormantHz =
      typeof song?.vocal_formant_hz === 'number' &&
      song.vocal_formant_hz >= 900 &&
      song.vocal_formant_hz <= 2400
        ? song.vocal_formant_hz
        : null;

    if (singerFormantHz !== null && songFormantHz !== null) {
      const physicalDeltaSt = 12 * Math.log2(singerFormantHz / songFormantHz);
      let lead = roundTenth(
        clamp(physicalDeltaSt * 0.65 + downwardClarityLift, -MAX_AUTO_LEAD_ST, MAX_AUTO_LEAD_ST),
      );
      if (Math.abs(lead) < 0.25 && keyShift === 0) {
        lead = 0;
      }
      const backing = roundTenth(
        clamp(lead * BACKING_FORMANT_RATIO, -MAX_AUTO_BACKING_ST, MAX_AUTO_BACKING_ST),
      );
      return {
        lead,
        backing,
        reason:
          lead === 0
            ? `Tone-matched to ${who} (natural fit)`
            : `Tone-matched to ${who} (${formatSt(lead)})`,
        matchedSinger: true,
      };
    }

    // Tier 1 fallback path: balanced voice character + range comparison without downward double-counting.
    const s1 = computeSingerVoiceScore(primary);
    const s2 = computeSingerVoiceScore(duet);
    const singerScore = s1 !== null && s2 !== null ? (s1 + s2) * 0.5 : (s1 ?? s2);
    const songScore = computeSongVoiceScore(song);

    if (singerScore !== null && songScore !== null) {
      const delta = singerScore - songScore;
      let lead = roundTenth(
        clamp(delta * 1.45 + downwardClarityLift, -MAX_AUTO_LEAD_ST, MAX_AUTO_LEAD_ST),
      );
      if (Math.abs(lead) < 0.3 && keyShift === 0) {
        lead = 0;
      }
      const backing = roundTenth(
        clamp(lead * BACKING_FORMANT_RATIO, -MAX_AUTO_BACKING_ST, MAX_AUTO_BACKING_ST),
      );
      return {
        lead,
        backing,
        reason:
          lead === 0
            ? `Matched to ${who} (natural fit)`
            : `Matched to ${who} (${formatSt(lead)})`,
        matchedSinger: true,
      };
    }

    if (downwardClarityLift >= 0.2) {
      const lead = roundTenth(downwardClarityLift);
      const backing = roundTenth(lead * BACKING_FORMANT_RATIO);
      return {
        lead,
        backing,
        reason: `Key-shift clarity balanced (${formatSt(lead)})`,
        matchedSinger: false,
      };
    }

    return {
      lead: 0,
      backing: 0,
      reason: primary
        ? `Ready · Calibrate ${primary.name}’s range to auto-match`
        : 'Ready · Assign a singer to match vocal tone',
      matchedSinger: false,
    };
  });

  readonly leadFormantSemitones = computed(() => this.resolved().lead);
  readonly backingFormantSemitones = computed(() => this.resolved().backing);
  readonly statusText = computed(() => this.resolved().reason);
  readonly formattedLead = computed(() => formatSt(this.leadFormantSemitones()));
  readonly formattedBacking = computed(() => formatSt(this.backingFormantSemitones()));

  /** Value shown on the fine formant slider (tracks live auto value in Match/presets, or custom value). */
  readonly sliderValue = computed(() =>
    this.mode() === 'custom' ? this.customSemitones() : this.leadFormantSemitones(),
  );

  constructor() {
    effect(() => {
      const { lead, backing } = this.resolved();
      untracked(() => {
        this.audioPlayer.setVocalFormantTarget(lead, backing);
      });
    });
  }

  setMode(mode: VocalTimbreMode): void {
    this.playbackSettings.setVocalTimbreMode(mode);
  }

  setCustomSemitones(semitones: number): void {
    this.playbackSettings.setVocalFormantSemitones(semitones, true);
  }

  resetToMatch(): void {
    this.playbackSettings.setVocalFormantSemitones(0, false);
    this.playbackSettings.setVocalTimbreMode('match');
  }
}