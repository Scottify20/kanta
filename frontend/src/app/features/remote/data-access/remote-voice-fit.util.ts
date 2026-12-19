import type { UserProfile } from '../../../core/party/party-session.models';
import {
  formatSemitoneShift,
  recommendSoloKey,
  type SongVocalRange,
} from '../../../core/party/vocal-fit';

export interface VoiceFitBadge {
  tone: 'natural' | 'adjusted' | 'reach';
  label: string;
}

/** Computes a concise, personal Voice Fit badge for a guest's active singer profile. */
export function computeRemoteVoiceFitBadge(
  song: SongVocalRange,
  singer: UserProfile | null,
): VoiceFitBadge | null {
  if (!singer) return null;
  const rec = recommendSoloKey(song, singer);
  if (rec.status === 'unanalyzed' || rec.status === 'uncalibrated') return null;
  if (rec.status === 'natural') {
    return { tone: 'natural', label: 'Great fit' };
  }
  if (rec.status === 'adjusted') {
    return { tone: 'adjusted', label: formatSemitoneShift(rec.semitones) };
  }
  return {
    tone: 'reach',
    label: rec.semitones === 0 ? 'Reach' : `Reach · ${formatSemitoneShift(rec.semitones)}`,
  };
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

/** Extracts readable plain-text lyric lines from TTML or LRC content for mobile preview cards. */
export function extractPlainLyricsLines(
  content: string,
  format: 'ttml' | 'lrc',
): string[] {
  if (!content || typeof content !== 'string') return [];
  const lines: string[] = [];

  if (format === 'ttml') {
    const pMatches = content.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) ?? [];
    for (const block of pMatches) {
      const stripped = decodeBasicXmlEntities(
        block
          .replace(/<span\b[^>]*ttm:role=["']x-(?:bg|translation|roman)["'][^>]*>[\s\S]*?<\/span>/gi, ' ')
          .replace(/<br\s*\/?>/gi, ' ')
          .replace(/<[^>]+>/g, ''),
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (stripped) lines.push(stripped);
    }
    if (lines.length > 0) return lines;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^\[(ar|al|ti|au|by|length|offset|re|ve|la):/i.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g, '')
      .replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) lines.push(cleaned);
  }
  return lines;
}

export function interpolatePlaybackSeconds(
  currentSeconds: number,
  durationSeconds: number,
  updatedAtMs: number,
  isPlaying: boolean,
  nowMs: number = Date.now(),
): number {
  const base = Math.max(0, Number.isFinite(currentSeconds) ? currentSeconds : 0);
  const dur = Math.max(0, Number.isFinite(durationSeconds) ? durationSeconds : 0);
  if (!isPlaying || !updatedAtMs) {
    return dur > 0 ? Math.min(dur, base) : base;
  }
  const elapsed = Math.max(0, (nowMs - updatedAtMs) / 1000);
  const est = base + elapsed;
  return dur > 0 ? Math.min(dur, est) : est;
}

export function applyOptimisticCommandToNowPlaying<
  T extends {
    is_playing: boolean;
    current_seconds?: number;
    semitone_shift: number;
    tempo?: number;
    guide_vocal_active: boolean;
    guide_vocal_available: boolean;
    guide_vocal_volume?: number;
    guide_auto_duck?: boolean;
    melody_guide_available?: boolean;
    melody_guide_active?: boolean;
    melody_guide_volume?: number;
    playback_mode?: 'audio' | 'midi';
    vocals_volume?: number;
    backing_volume?: number;
    instrumental_volume?: number;
    volume_boost_db?: number;
    vocal_pocket_depth?: number;
    vocal_timbre_mode?: string;
    vocal_formant_semitones?: number;
    mic_muted: boolean;
    mic_active: boolean;
    mic_monitor_enabled?: boolean;
    mic_monitor_volume?: number;
    voice_fx_enabled?: boolean;
    voice_fx_auto_follow?: boolean;
    voice_fx_preset?: string | null;
    instrument_stems?: { id: string; label: string; volume: number }[];
    lyrics_display_mode?: 'original' | 'transliteration';
    lyrics_color_mode?: 'white' | 'automatic' | 'custom' | 'singer';
    lyrics_scale?: number;
    pitch_guide_mode?: 'off' | 'ribbon' | 'dot' | 'practice';
    scoring_enabled?: boolean;
    scoring_difficulty?: 'casual' | 'standard' | 'studio';
    host_ui_scale?: number;
    updated_at_ms: number;
  },
>(nowPlaying: T, action: string, nowMs = Date.now(), payload?: Record<string, unknown>): T {
  const num = (key: string): number | null => {
    const v = payload?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };

  switch (action) {
    case 'play_pause':
      return { ...nowPlaying, is_playing: !nowPlaying.is_playing, updated_at_ms: nowMs };
    case 'seek': {
      const sec = num('seconds');
      return sec !== null ? { ...nowPlaying, current_seconds: sec, updated_at_ms: nowMs } : nowPlaying;
    }
    case 'key_up':
      return { ...nowPlaying, semitone_shift: Math.min(6, nowPlaying.semitone_shift + 1) };
    case 'key_down':
      return { ...nowPlaying, semitone_shift: Math.max(-6, nowPlaying.semitone_shift - 1) };
    case 'key_reset':
      return { ...nowPlaying, semitone_shift: 0 };
    case 'key_set': {
      const st = num('semitones');
      return st !== null
        ? { ...nowPlaying, semitone_shift: Math.max(-6, Math.min(6, Math.round(st))) }
        : nowPlaying;
    }
    case 'tempo_set': {
      const t = num('tempo');
      return t !== null ? { ...nowPlaying, tempo: t } : nowPlaying;
    }
    case 'tempo_reset':
      return { ...nowPlaying, tempo: 1 };
    case 'playback_mode_set': {
      const mode = payload?.['mode'] === 'midi' ? 'midi' : payload?.['mode'] === 'audio' ? 'audio' : null;
      return mode ? { ...nowPlaying, playback_mode: mode } : nowPlaying;
    }
    case 'guide_vocal_toggle':
      if (nowPlaying.playback_mode === 'midi') {
        if (!nowPlaying.guide_vocal_available && !nowPlaying.melody_guide_available) {
          return nowPlaying;
        }
        const nextActive = !nowPlaying.guide_vocal_active;
        const curVol = nowPlaying.melody_guide_volume ?? nowPlaying.guide_vocal_volume ?? 0;
        const nextVol = nextActive && curVol <= 0.02 ? 0.35 : curVol;
        return {
          ...nowPlaying,
          guide_vocal_active: nextActive,
          melody_guide_active: nextActive,
          guide_vocal_volume: nextVol,
          melody_guide_volume: nextVol,
        };
      }
      if (!nowPlaying.guide_vocal_available) return nowPlaying;
      {
        const nextActive = !nowPlaying.guide_vocal_active;
        const nextVol = nextActive
          ? Math.max(0.25, nowPlaying.guide_vocal_volume ?? nowPlaying.vocals_volume ?? 0.25)
          : 0;
        return {
          ...nowPlaying,
          guide_vocal_active: nextActive,
          guide_vocal_volume: nextVol,
          vocals_volume: nextVol,
        };
      }
    case 'guide_vocal_volume': {
      const vol = num('volume');
      if (vol === null) return nowPlaying;
      const clamped = Math.max(0, Math.min(1, vol));
      if (nowPlaying.playback_mode === 'midi') {
        return {
          ...nowPlaying,
          guide_vocal_volume: clamped,
          guide_vocal_active: clamped > 0.02,
          melody_guide_volume: clamped,
          melody_guide_active: clamped > 0.02,
        };
      }
      return {
        ...nowPlaying,
        guide_vocal_volume: clamped,
        guide_vocal_active: clamped > 0.02,
        vocals_volume: clamped,
      };
    }
    case 'guide_auto_duck_toggle':
      return { ...nowPlaying, guide_auto_duck: !nowPlaying.guide_auto_duck };
    case 'guide_source_set': {
      const src = payload?.['source'];
      if (
        nowPlaying.playback_mode === 'midi' ||
        (!nowPlaying.melody_guide_available && !nowPlaying.guide_vocal_available) ||
        (src !== 'vocals' && src !== 'melody')
      ) {
        return nowPlaying;
      }
      if (src === 'melody') {
        const curMelVol = nowPlaying.melody_guide_volume ?? 0;
        return {
          ...nowPlaying,
          vocals_volume: 0,
          guide_vocal_volume: 0,
          guide_vocal_active: false,
          melody_guide_active: true,
          melody_guide_volume: curMelVol > 0.02 ? curMelVol : 0.35,
        };
      }
      const curVocVol = nowPlaying.vocals_volume ?? nowPlaying.guide_vocal_volume ?? 0;
      const restoredVoc = curVocVol > 0.02 ? curVocVol : 0.25;
      return {
        ...nowPlaying,
        melody_guide_active: false,
        vocals_volume: restoredVoc,
        guide_vocal_volume: restoredVoc,
        guide_vocal_active: true,
      };
    }
    case 'melody_guide_toggle': {
      if (!nowPlaying.melody_guide_available && !nowPlaying.guide_vocal_available) {
        return nowPlaying;
      }
      const nextActive = !nowPlaying.melody_guide_active;
      const curVol = nowPlaying.melody_guide_volume ?? 0;
      return {
        ...nowPlaying,
        melody_guide_active: nextActive,
        melody_guide_volume: nextActive && curVol <= 0.02 ? 0.35 : curVol,
      };
    }
    case 'melody_guide_volume': {
      const vol = num('volume');
      if (vol === null) return nowPlaying;
      const clamped = Math.max(0, Math.min(1, vol));
      return { ...nowPlaying, melody_guide_volume: clamped, melody_guide_active: clamped > 0.02 };
    }
    case 'vocal_timbre_mode': {
      const mode = typeof payload?.['mode'] === 'string' ? payload['mode'] : null;
      return mode ? { ...nowPlaying, vocal_timbre_mode: mode } : nowPlaying;
    }
    case 'vocal_formant_set': {
      const st = num('semitones');
      return st !== null
        ? { ...nowPlaying, vocal_timbre_mode: 'custom', vocal_formant_semitones: st }
        : nowPlaying;
    }
    case 'mic_mute_toggle':
      return nowPlaying.mic_active
        ? { ...nowPlaying, mic_muted: !nowPlaying.mic_muted }
        : nowPlaying;
    case 'mic_monitor_toggle':
      return nowPlaying.mic_active
        ? { ...nowPlaying, mic_monitor_enabled: !nowPlaying.mic_monitor_enabled }
        : nowPlaying;
    case 'mic_monitor_volume': {
      if (!nowPlaying.mic_active) return nowPlaying;
      const vol = num('volume');
      return vol !== null ? { ...nowPlaying, mic_monitor_volume: vol } : nowPlaying;
    }
    case 'voice_fx_toggle':
      return nowPlaying.mic_active
        ? { ...nowPlaying, voice_fx_enabled: !nowPlaying.voice_fx_enabled }
        : nowPlaying;
    case 'voice_fx_auto_follow_toggle': {
      if (!nowPlaying.mic_active) return nowPlaying;
      const nextFollow = !nowPlaying.voice_fx_auto_follow;
      return {
        ...nowPlaying,
        voice_fx_auto_follow: nextFollow,
        voice_fx_preset: nextFollow
          ? 'auto'
          : nowPlaying.voice_fx_preset === 'auto'
            ? null
            : nowPlaying.voice_fx_preset,
      };
    }
    case 'voice_fx_preset_set': {
      if (!nowPlaying.mic_active) return nowPlaying;
      const preset = typeof payload?.['preset'] === 'string' ? payload['preset'] : null;
      return preset
        ? {
            ...nowPlaying,
            voice_fx_preset: preset,
            voice_fx_enabled: preset !== 'dry',
            voice_fx_auto_follow: preset === 'auto',
          }
        : nowPlaying;
    }
    case 'mix_vocals_volume': {
      const vol = num('volume');
      if (vol === null) return nowPlaying;
      const clamped = Math.max(0, Math.min(1, vol));
      return {
        ...nowPlaying,
        vocals_volume: clamped,
        guide_vocal_volume: clamped,
        guide_vocal_active: clamped > 0.02,
      };
    }
    case 'guide_backing_volume':
    case 'mix_backing_volume': {
      const vol = num('volume');
      return vol !== null ? { ...nowPlaying, backing_volume: Math.max(0, Math.min(1, vol)) } : nowPlaying;
    }
    case 'mix_instrumental_volume': {
      const vol = num('volume');
      return vol !== null ? { ...nowPlaying, instrumental_volume: vol } : nowPlaying;
    }
    case 'mix_instrument_stem_volume': {
      const sid = typeof payload?.['stem_id'] === 'string' ? payload['stem_id'] : null;
      const vol = num('volume');
      if (!sid || vol === null || !Array.isArray(nowPlaying.instrument_stems)) {
        return nowPlaying;
      }
      const clamped = Math.max(0, Math.min(1, vol));
      return {
        ...nowPlaying,
        instrument_stems: nowPlaying.instrument_stems.map((s) =>
          s.id === sid ? { ...s, volume: clamped } : s,
        ),
      };
    }
    case 'mix_boost_db': {
      const db = num('db');
      if (db === null) return nowPlaying;
      const clamped = Math.max(0, Math.min(6, Math.round(db * 2) / 2));
      return { ...nowPlaying, volume_boost_db: clamped };
    }
    case 'mix_vocal_pocket': {
      const depth = num('depth');
      return depth !== null ? { ...nowPlaying, vocal_pocket_depth: depth } : nowPlaying;
    }
    case 'lyrics_script_toggle':
      return {
        ...nowPlaying,
        lyrics_display_mode:
          nowPlaying.lyrics_display_mode === 'transliteration' ? 'original' : 'transliteration',
      };
    case 'lyrics_size_step': {
      const delta = num('delta');
      if (delta === null || typeof nowPlaying.lyrics_scale !== 'number') return nowPlaying;
      const next = Math.max(0.7, Math.min(1.5, Math.round((nowPlaying.lyrics_scale + delta) * 10) / 10));
      return { ...nowPlaying, lyrics_scale: next };
    }
    case 'lyrics_color_mode_set': {
      const mode = payload?.['mode'];
      if (mode === 'white' || mode === 'automatic' || mode === 'custom' || mode === 'singer') {
        return { ...nowPlaying, lyrics_color_mode: mode };
      }
      return nowPlaying;
    }
    case 'pitch_guide_mode_set': {
      const mode = payload?.['mode'];
      if (mode === 'off' || mode === 'ribbon' || mode === 'dot' || mode === 'practice') {
        return { ...nowPlaying, pitch_guide_mode: mode };
      }
      return nowPlaying;
    }
    case 'scoring_toggle':
      return { ...nowPlaying, scoring_enabled: !nowPlaying.scoring_enabled };
    case 'host_ui_scale_set': {
      const scale = num('scale');
      if (scale === null) return nowPlaying;
      const clamped = Math.round(Math.max(0.8, Math.min(2.0, scale)) * 20) / 20;
      return { ...nowPlaying, host_ui_scale: clamped };
    }
    default:
      return nowPlaying;
  }
}
