import type { UserProfile } from '../../core/party/party-session.service';
import type { LyricsLevel, SongManifest } from '../../core/api/songs.service';
import { recommendSoloKey } from '../../core/party/vocal-fit';

export type SongChipTone =
  | 'midi'
  | 'hybrid'
  | 'lyrics-word'
  | 'lyrics-line'
  | 'lyrics-none'
  | 'duet'
  | 'fit-natural'
  | 'fit-adjusted'
  | 'fit-reach'
  | 'code'
  | 'lang';

export interface SongChip {
  id: string;
  label: string;
  tooltip: string;
  tone: SongChipTone;
}

/** Single-point label & hover-tooltip registry used across Catalog, Queue, and Search. */
export const SONG_CHIP_CONFIG = {
  source: {
    midi: {
      label: 'MIDI',
      tooltip: 'Synthesized MIDI Karaoke — plays via SoundFont with no studio audio stems.',
    },
    hybrid: {
      label: 'Hybrid',
      tooltip: 'Dual source — switch between separated Studio Audio and Karaoke MIDI in the player.',
    },
  },
  lyrics: {
    word: {
      label: 'Word',
      tooltip: 'Word-by-word timed lyrics for karaoke sweep.',
    },
    line: {
      label: 'Line',
      tooltip: 'Line-by-line timed lyrics (no word-level sweep).',
    },
    none: {
      label: 'No lyrics',
      tooltip: 'No timed lyrics saved yet. Open Edit song info to fetch or upload.',
    },
  },
  duet: {
    label: 'Duet',
    tooltip: 'Multi-singer duet — separate vocal parts with singer color coding.',
  },
  fit: {
    natural: 'Natural',
    high: 'High',
    low: 'Low',
  },
} as const;

export function sourceChipFor(
  isMidiOnly: boolean,
  isHybrid: boolean,
): SongChip | null {
  if (isMidiOnly) {
    return {
      id: 'source:midi',
      label: SONG_CHIP_CONFIG.source.midi.label,
      tooltip: SONG_CHIP_CONFIG.source.midi.tooltip,
      tone: 'midi',
    };
  }
  if (isHybrid) {
    return {
      id: 'source:hybrid',
      label: SONG_CHIP_CONFIG.source.hybrid.label,
      tooltip: SONG_CHIP_CONFIG.source.hybrid.tooltip,
      tone: 'hybrid',
    };
  }
  return null;
}

export function lyricsChipFor(
  level: LyricsLevel | null | undefined,
  includeNone = true,
): SongChip | null {
  if (level === 'word') {
    return {
      id: 'lyrics:word',
      label: SONG_CHIP_CONFIG.lyrics.word.label,
      tooltip: SONG_CHIP_CONFIG.lyrics.word.tooltip,
      tone: 'lyrics-word',
    };
  }
  if (level === 'line') {
    return {
      id: 'lyrics:line',
      label: SONG_CHIP_CONFIG.lyrics.line.label,
      tooltip: SONG_CHIP_CONFIG.lyrics.line.tooltip,
      tone: 'lyrics-line',
    };
  }
  if (includeNone && level === 'none') {
    return {
      id: 'lyrics:none',
      label: SONG_CHIP_CONFIG.lyrics.none.label,
      tooltip: SONG_CHIP_CONFIG.lyrics.none.tooltip,
      tone: 'lyrics-none',
    };
  }
  return null;
}

export function duetChip(): SongChip {
  return {
    id: 'vocal:duet',
    label: SONG_CHIP_CONFIG.duet.label,
    tooltip: SONG_CHIP_CONFIG.duet.tooltip,
    tone: 'duet',
  };
}

export function vocalFitChipFor(
  song: SongManifest | null | undefined,
  singer: UserProfile | null | undefined,
): SongChip | null {
  if (!song || !singer) return null;
  const fit = recommendSoloKey(song, singer);
  if (fit.unanalyzed || fit.status === 'uncalibrated') return null;

  if (fit.status === 'natural') {
    return {
      id: 'fit:natural',
      label: SONG_CHIP_CONFIG.fit.natural,
      tooltip: `Fits ${singer.name}'s vocal range in its original key (0 st).`,
      tone: 'fit-natural',
    };
  }
  if (fit.status === 'adjusted') {
    const sign = fit.semitones > 0 ? '+' : '';
    const abs = Math.abs(fit.semitones);
    const dir = fit.semitones > 0 ? 'up' : 'down';
    return {
      id: `fit:adj:${fit.semitones}`,
      label: `${sign}${fit.semitones} st`,
      tooltip: `Shift key ${dir} ${abs} ${abs === 1 ? 'semitone' : 'semitones'} to fit ${singer.name}'s comfortable range.`,
      tone: 'fit-adjusted',
    };
  }
  const isHigh = fit.semitones < 0;
  return {
    id: isHigh ? 'fit:high' : 'fit:low',
    label: isHigh ? SONG_CHIP_CONFIG.fit.high : SONG_CHIP_CONFIG.fit.low,
    tooltip: isHigh
      ? `Upper notes exceed ${singer.name}'s comfortable range even after shifting down.`
      : `Lower notes drop below ${singer.name}'s comfortable range even after shifting up.`,
    tone: 'fit-reach',
  };
}

export function karaokeCodeChipFor(
  song: Pick<SongManifest, 'karaoke_code' | 'karaoke_source'> | null | undefined,
): SongChip | null {
  const code = song?.karaoke_code?.trim();
  if (!code) return null;
  const source = song?.karaoke_source?.trim();
  return {
    id: `code:${code}`,
    label: `#${code}`,
    tooltip: source ? `${source} songbook #${code}` : `Karaoke songbook #${code}`,
    tone: 'code',
  };
}

export function languageChipFor(
  song: Pick<SongManifest, 'language'> | null | undefined,
): SongChip | null {
  const lang = song?.language?.trim();
  if (!lang) return null;
  return {
    id: `lang:${lang}`,
    label: lang,
    tooltip: `Song language: ${lang}`,
    tone: 'lang',
  };
}

export interface SongChipBuildOptions {
  includeCode?: boolean;
  includeSource?: boolean;
  includeLyrics?: boolean;
  includeNoLyrics?: boolean;
  includeDuet?: boolean;
  includeLanguage?: boolean;
  fitSinger?: UserProfile | null;
}

export function buildSongChips(
  song: SongManifest | null | undefined,
  opts: SongChipBuildOptions = {},
): SongChip[] {
  if (!song) return [];
  const chips: SongChip[] = [];

  if (opts.includeCode) {
    const code = karaokeCodeChipFor(song);
    if (code) chips.push(code);
  }
  if (opts.includeSource !== false) {
    const source = sourceChipFor(
      song.is_midi_only === true,
      Boolean(song.has_midi_karaoke && !song.is_midi_only),
    );
    if (source) chips.push(source);
  }
  if (opts.includeLyrics !== false) {
    const lyr = lyricsChipFor(song.lyrics_level ?? 'none', opts.includeNoLyrics !== false);
    if (lyr) chips.push(lyr);
  }
  if (opts.includeDuet !== false && song.is_duet === true) {
    chips.push(duetChip());
  }
  if (opts.includeLanguage) {
    const lang = languageChipFor(song);
    if (lang) chips.push(lang);
  }
  if (opts.fitSinger) {
    const fit = vocalFitChipFor(song, opts.fitSinger);
    if (fit) chips.push(fit);
  }
  return chips;
}