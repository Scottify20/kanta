import { convertFileSrc, isTauri } from '@tauri-apps/api/core';

export interface ReplayGainInfo {
  trackGain?: string | number | null;
  trackPeak?: string | number | null;
  albumGain?: string | number | null;
  albumPeak?: string | number | null;
}

export type InstrumentStemId = 'drums' | 'bass' | 'guitar' | 'piano' | 'other';

export interface InstrumentStemSource {
  id: InstrumentStemId;
  label: string;
  url: string;
}

export interface StemSources {
  vocals: string;
  instrumental: string;
  backing?: string | null;
  master?: string | null;
  instruments?: InstrumentStemSource[];
  replayGain?: ReplayGainInfo;
  formantBaseHz?: number | null;
  vocalGender?: 'male' | 'female' | 'neutral' | null;
}

export interface MediaTrackMetadata {
  title: string;
  artist?: string;
  album?: string;
  artworkUrl?: string | null;
}

export interface PlaybackIssue {
  kind: 'error' | 'info';
  message: string;
}

export interface AuxAudioBus {
  context: AudioContext;
  input: GainNode;
}

export type ReplayGainMode = 'track' | 'album';
export type PlaybackSourceMode = 'audio' | 'midi';

export const RG_ENABLED_KEY = 'kanta.replayGain.enabled';
export const RG_MODE_KEY = 'kanta.replayGain.mode';
export const VOLUME_BOOST_KEY = 'kanta.volumeBoostDb';
export const VOCAL_POCKET_DEPTH_KEY = 'kanta.vocalPocket.depth';
export const VOCAL_POCKET_DYNAMIC_KEY = 'kanta.vocalPocket.dynamic';
export const VOCALS_VOLUME_KEY = 'kanta.volume.vocals';
export const BACKING_VOCALS_VOLUME_KEY = 'kanta.volume.backingVocals';
export const INSTRUMENTAL_VOLUME_KEY = 'kanta.volume.instrumental';
export const CROSSFADE_SECONDS = 0.03;
export const MEDIA_SEEK_OFFSET_SECONDS = 10;
export const MAX_VOLUME_BOOST_DB = 6;
export const MIN_TEMPO = 0.75;
export const MAX_TEMPO = 1.25;

export function clampSemitoneShift(value: number): number {
  return Number.isFinite(value) ? Math.max(-6, Math.min(6, value)) : 0;
}

export function clampVolumeBoostDb(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(MAX_VOLUME_BOOST_DB, value)) : 0;
}

export function clampVocalPocketDepth(value: number): number {
  return Number.isFinite(value) ? Math.round(Math.max(0, Math.min(1, value)) * 100) / 100 : 0;
}

export function clampTempo(value: number): number {
  return Number.isFinite(value)
    ? Math.round(Math.max(MIN_TEMPO, Math.min(MAX_TEMPO, value)) * 100) / 100
    : 1;
}

export function clampVolume(volume: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0));
}

export const audioStorage = {
  get: (key: string): string | null => {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  set: (key: string, value: string): void => {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // storage unavailable
    }
  },
};

export const readStoredVolume = (key: string, fallback: number): number => {
  const raw = audioStorage.get(key);
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : fallback;
};

const parseNumber = (value: string | number | null | undefined): number | null => {
  const parsed = value != null ? Number.parseFloat(String(value)) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

export const replayGainFactor = (
  info: ReplayGainInfo | undefined,
  mode: ReplayGainMode,
): number => {
  if (!info) return 1;
  const gain = parseNumber(
    mode === 'album' ? (info.albumGain ?? info.trackGain) : (info.trackGain ?? info.albumGain),
  );
  if (gain === null) return 1;
  const peak = parseNumber(
    mode === 'album' ? (info.albumPeak ?? info.trackPeak) : (info.trackPeak ?? info.albumPeak),
  );
  const factor = 10 ** (gain / 20);
  return peak && peak > 0 ? Math.min(factor, 1 / peak) : factor;
};

export function resolveAudioSource(source: string): string {
  const isAppUrl =
    /^(?:https?:|blob:|data:)/i.test(source) || /^\/(?:api|media-roots)(?:\/|$)/i.test(source);
  if (isAppUrl || !isTauri()) return source;

  let localPath = source;
  if (/^file:/i.test(localPath)) {
    localPath = decodeURIComponent(new URL(localPath).pathname);
    if (/^\/[a-z]:\//i.test(localPath)) localPath = localPath.slice(1);
  }
  const isAbsolutePath = /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(localPath);
  return isAbsolutePath ? convertFileSrc(localPath) : source;
}

export function resolveArtworkUrl(url: string): string {
  if (/^(?:https?:|data:|blob:)/i.test(url)) return url;
  if (typeof window !== 'undefined' && url.startsWith('/')) {
    return `${window.location.origin}${url}`;
  }
  return url;
}

export function rampAudioParam(param: AudioParam, value: number, now: number): void {
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(now);
  } else {
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
  }
  param.linearRampToValueAtTime(value, now + CROSSFADE_SECONDS);
}