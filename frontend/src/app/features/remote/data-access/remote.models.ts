import type { UserProfile } from '../../../core/party/party-session.models';
import type {
  RemotePermissionKey,
  RemotePermissionPreset,
  RemotePermissions,
  RemotePlaybackAction,
  RemoteScoreRecap,
  UserPermissionOverride,
} from '../../../core/party/party-remote.models';
import type { DuetVocalRanges } from '../../../core/party/vocal-fit';

export type {
  RemotePermissionKey,
  RemotePermissionPreset,
  RemotePermissions,
  RemotePlaybackAction,
  RemoteScoreRecap,
  UserPermissionOverride,
};

export type RemoteTabId = 'browse' | 'queue' | 'controls';
export type RemotePermissionMode = 'queue_only' | 'full';
export type RemoteConnectionState = 'connecting' | 'ready' | 'reconnecting' | 'revoked' | 'offline';

export type RemoteBrowseView = 'songs' | 'artists' | 'albums' | 'genres';

export type RemoteBrowseSort =
  | 'az'
  | 'za'
  | 'best-fit'
  | 'recent'
  | 'artist'
  | 'album'
  | 'year-new'
  | 'year-old'
  | 'longest'
  | 'shortest'
  | 'most-songs';

export type RemoteLyricsFilter = 'all' | 'word' | 'line' | 'duet';
export type RemoteSourceFilter = 'all' | 'audio' | 'midi' | 'hybrid' | 'melody';

export interface RemoteLanguageOption {
  language: string;
  count: number;
}

export interface RemoteArtistItem {
  key: string;
  artist: string;
  display_artist: string;
  cover_url: string | null;
  song_count: number;
  album_count: number;
  year: number;
}

export interface RemoteAlbumItem {
  key: string;
  artist: string;
  album: string;
  display_artist: string;
  display_album: string;
  cover_url: string | null;
  song_count: number;
  year: number;
}

export interface RemoteGenreItem {
  key: string;
  display_genre: string;
  song_count: number;
  year: number;
  cover_urls: string[];
}

export interface RemoteCollectionPage<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

export interface RemoteSingerBadge {
  id: string;
  name: string;
  initials: string;
  accentColor: string;
  avatar: string | null;
  isGuest: boolean;
}

export interface RemoteNowPlaying {
  task_id: string | null;
  artist: string | null;
  album: string | null;
  title: string | null;
  display_title: string | null;
  display_artist: string | null;
  cover_url: string | null;
  is_duet: boolean;
  is_playing: boolean;
  current_seconds: number;
  duration_seconds: number;
  updated_at_ms: number;
  semitone_shift: number;
  tempo: number;
  can_adjust_tempo: boolean;
  min_tempo: number;
  max_tempo: number;
  guide_vocal_active: boolean;
  guide_vocal_available: boolean;
  guide_vocal_volume: number;
  guide_auto_duck: boolean;
  melody_guide_available?: boolean;
  melody_guide_active?: boolean;
  melody_guide_volume?: number;
  vocals_volume: number;
  backing_volume: number;
  instrumental_volume: number;
  has_backing_vocals: boolean;
  has_audio?: boolean;
  has_midi?: boolean;
  can_switch_playback_mode?: boolean;
  volume_boost_db: number;
  vocal_pocket_depth: number;
  vocal_timbre_mode: string;
  vocal_formant_semitones: number;
  mic_muted: boolean;
  mic_active: boolean;
  mic_monitor_enabled: boolean;
  mic_monitor_volume: number;
  voice_fx_enabled: boolean;
  voice_fx_auto_follow?: boolean;
  voice_fx_has_song_profile?: boolean;
  voice_fx_preset?: string | null;
  instrument_stems?: { id: string; label: string; volume: number }[];
  lyrics_display_mode: 'original' | 'transliteration';
  lyrics_color_mode?: 'white' | 'automatic' | 'custom' | 'singer';
  lyrics_scale: number;
  pitch_guide_mode?: 'off' | 'ribbon' | 'dot' | 'practice';
  scoring_enabled?: boolean;
  scoring_difficulty?: 'casual' | 'standard' | 'studio';
  host_ui_scale?: number;
  has_next: boolean;
  has_previous: boolean;
  playback_mode: 'audio' | 'midi';
  singer_names: string[];
  primary_singer_id: string | null;
  secondary_singer_id: string | null;
}

export interface RemoteQueueItem {
  task_id: string;
  position: number;
  title: string;
  artist: string;
  album: string;
  duration_seconds: number | null;
  is_duet: boolean;
  is_now_playing: boolean;
  cover_url: string | null;
  primary_singer: RemoteSingerBadge | null;
  secondary_singer: RemoteSingerBadge | null;
  priority_singer_id: string | null;
  requested_by_name: string | null;
  can_remove: boolean;
  can_reorder: boolean;
  can_reassign: boolean;
}

export interface RemoteAdminConfig {
  permission_preset: RemotePermissionPreset;
  permissions: RemotePermissions;
  user_permissions: Record<string, UserPermissionOverride>;
  queue_limit_per_guest: number;
}

export interface RemoteSessionSnapshot {
  revision: number;
  permission_mode: RemotePermissionMode;
  permission_preset: RemotePermissionPreset;
  effective_permissions: RemotePermissions;
  host_profile_id: string | null;
  has_host_pin: boolean;
  host_unlocked: boolean;
  admin_config?: RemoteAdminConfig;
  queue_limit_per_guest: number;
  round_robin_enabled: boolean;
  auto_adjust_key: boolean;
  connected_guests: number;
  saved_profiles: UserProfile[];
  roster: UserProfile[];
  now_playing: RemoteNowPlaying;
  active_recap?: RemoteScoreRecap | null;
  queue: RemoteQueueItem[];
}

export interface RemoteSongItem {
  artist: string;
  album: string;
  title: string;
  display_artist: string;
  display_album: string;
  display_title: string;
  album_artist?: string | null;
  duration_seconds: number | null;
  language: string | null;
  genre: string | null;
  year: number | null;
  track_number?: number | null;
  bpm?: number | null;
  is_duet: boolean;
  lyrics_level: string | null;
  is_midi_only: boolean;
  has_midi_karaoke: boolean;
  has_audio_stems: boolean;
  has_vocal_stem?: boolean;
  musical_key: string | null;
  vocal_min_hz: number | null;
  vocal_max_hz: number | null;
  vocal_median_hz: number | null;
  vocal_tessitura_min_hz: number | null;
  vocal_tessitura_max_hz: number | null;
  vocal_min_note: string | null;
  vocal_max_note: string | null;
  vocal_voice_type: string | null;
  duet_vocal_ranges: DuetVocalRanges | null;
  cover_url: string | null;
}

export interface RemoteSongsPage {
  items: RemoteSongItem[];
  total: number;
  offset: number;
  limit: number;
}

export interface RemoteMetadataCandidate {
  source: string;
  title: string;
  artist: string;
  album: string;
  album_artist?: string | null;
  year?: number | null;
  genre?: string | null;
  language?: string | null;
  track_number?: number | null;
  cover_url?: string | null;
  preview_url?: string | null;
  score?: number;
}

export interface RemoteLyricsCandidate {
  provider_id?: string;
  provider: string;
  format: 'ttml' | 'lrc';
  level?: 'word' | 'line' | 'none';
  sync_level?: string;
  is_duet?: boolean;
  line_count?: number;
  score?: number;
  content: string;
  preview?: string;
}

export interface RemoteSongMetadataPatch {
  artist?: string;
  album?: string;
  title?: string;
  album_artist?: string;
  year?: number | null;
  genre?: string;
  language?: string;
  musical_key?: string;
  bpm?: number | null;
  track_number?: number | null;
  cover_url?: string | null;
}

export interface RemoteToastState {
  id: number;
  kind: 'success' | 'error' | 'info';
  message: string;
}

export function remoteSongKey(song: Pick<RemoteSongItem, 'artist' | 'album' | 'title'>): string {
  return `${song.artist}::${song.album}::${song.title}`;
}
