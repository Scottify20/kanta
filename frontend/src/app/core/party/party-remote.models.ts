import type { QueueSingerAssignment, UserProfile } from './party-session.models';

export type PartyPermissionMode = 'queue_only' | 'full';

export type RemotePermissionPreset = 'queue_only' | 'basic' | 'full' | 'co_host' | 'custom';

export type RemotePermissionKey =
  | 'queue_add'
  | 'queue_remove_own'
  | 'queue_manage_all'
  | 'queue_reassign'
  | 'playback_play_pause'
  | 'playback_skip'
  | 'playback_seek'
  | 'singer_key'
  | 'singer_tempo'
  | 'singer_guide_vocal'
  | 'singer_timbre'
  | 'singer_edit_range'
  | 'singer_edit_profile'
  | 'mic_mute'
  | 'mic_monitor'
  | 'audio_mix'
  | 'catalog_edit_metadata'
  | 'lyrics_controls'
  | 'host_ui_scale'
  | 'party_manage';

export type RemotePermissions = Record<RemotePermissionKey, boolean>;

export interface UserPermissionOverride {
  preset?: Exclude<RemotePermissionPreset, 'custom'> | null;
  overrides?: Partial<RemotePermissions>;
}

export const DEFAULT_REMOTE_PERMISSIONS: RemotePermissions = {
  queue_add: true,
  queue_remove_own: true,
  queue_manage_all: true,
  queue_reassign: true,
  playback_play_pause: true,
  playback_skip: true,
  playback_seek: false,
  singer_key: true,
  singer_tempo: false,
  singer_guide_vocal: true,
  singer_timbre: true,
  singer_edit_range: true,
  singer_edit_profile: true,
  mic_mute: true,
  mic_monitor: false,
  audio_mix: false,
  catalog_edit_metadata: false,
  lyrics_controls: false,
  host_ui_scale: false,
  party_manage: false,
};

export interface PermissionMetaItem {
  key: RemotePermissionKey;
  label: string;
  description: string;
  group: 'queue' | 'playback' | 'singer' | 'mix' | 'party';
}

export const REMOTE_PERMISSION_META: readonly PermissionMetaItem[] = [
  // Queue
  {
    key: 'queue_add',
    label: 'Add to queue',
    description: 'Browse songs and add solo or duet tracks to the queue.',
    group: 'queue',
  },
  {
    key: 'queue_remove_own',
    label: 'Remove own songs',
    description: 'Cancel unplayed songs they personally queued.',
    group: 'queue',
  },
  {
    key: 'queue_reassign',
    label: 'Reassign singers',
    description: 'Change who is singing or swap duet partners on queued songs.',
    group: 'queue',
  },
  {
    key: 'queue_manage_all',
    label: 'Reorder & remove any',
    description: 'Move songs up/down, Play Next, or remove anyone’s queued song.',
    group: 'queue',
  },
  // Playback
  {
    key: 'playback_play_pause',
    label: 'Play / Pause',
    description: 'Start, pause, or resume the current track.',
    group: 'playback',
  },
  {
    key: 'playback_skip',
    label: 'Skip / Previous',
    description: 'Skip ahead or jump back in the karaoke queue.',
    group: 'playback',
  },
  {
    key: 'playback_seek',
    label: 'Scrub timeline',
    description: 'Seek forward or backward inside the playing track.',
    group: 'playback',
  },
  // Singer-specific
  {
    key: 'singer_key',
    label: 'Key / Pitch shift',
    description: 'Raise, lower, or reset the song’s key for the singer.',
    group: 'singer',
  },
  {
    key: 'singer_tempo',
    label: 'Tempo / Speed',
    description: 'Slow down or speed up playback tempo.',
    group: 'singer',
  },
  {
    key: 'singer_guide_vocal',
    label: 'Guide vocals & melody',
    description: 'Toggle guide vocals/melody synth, level, and auto-duck.',
    group: 'singer',
  },
  {
    key: 'singer_timbre',
    label: 'Vocal timbre & formant',
    description: 'Switch vocal timbre presets or fine-tune formant.',
    group: 'singer',
  },
  {
    key: 'singer_edit_range',
    label: 'Edit own vocal range',
    description: 'Run the vocal range test or manually adjust range & comfort notes.',
    group: 'singer',
  },
  {
    key: 'singer_edit_profile',
    label: 'Edit own singer profile',
    description: 'Change their display name, badge color, photo, and voice character.',
    group: 'singer',
  },
  // Mic & Stage Mix
  {
    key: 'mic_mute',
    label: 'Mic mute',
    description: 'Mute or unmute the host microphone.',
    group: 'mix',
  },
  {
    key: 'mic_monitor',
    label: 'Mic monitor & Voice FX',
    description: 'Toggle live mic monitoring, monitor level, and Voice FX.',
    group: 'mix',
  },
  {
    key: 'audio_mix',
    label: 'Stage audio mix',
    description: 'Adjust lead/backing/instrumental levels, boost, and Vocal Pocket.',
    group: 'mix',
  },
  // Lyrics & Party
  {
    key: 'catalog_edit_metadata',
    label: 'Edit song metadata',
    description: 'Modify song titles, artists, genres, years, languages, and covers.',
    group: 'party',
  },
  {
    key: 'lyrics_controls',
    label: 'Lyrics, pitch guide & scoring',
    description: 'Toggle romanized lyrics, resize lyrics, switch pitch guide mode, and toggle scoring.',
    group: 'party',
  },
  {
    key: 'host_ui_scale',
    label: 'Host display scale',
    description: 'Adjust UI scale (80%–200%) on the host display.',
    group: 'party',
  },
  {
    key: 'party_manage',
    label: 'Party settings',
    description: 'Toggle Round-Robin turns or edit any singer profile & range.',
    group: 'party',
  },
];

export const PERMISSION_PRESET_OPTIONS: readonly {
  id: Exclude<RemotePermissionPreset, 'custom'>;
  label: string;
  summary: string;
}[] = [
  { id: 'queue_only', label: 'Queue only', summary: 'Browse, queue, remove own & edit range' },
  { id: 'basic', label: 'Basic', summary: 'Queue (reorder/reassign), play/skip, key, guide & mic' },
  { id: 'full', label: 'Full remote', summary: 'Everything except metadata & party settings' },
  { id: 'co_host', label: 'Co-host', summary: 'All stage, queue & party controls unlocked' },
];

export type RemotePlaybackAction =
  | 'play_pause'
  | 'skip'
  | 'previous'
  | 'seek'
  | 'key_up'
  | 'key_down'
  | 'key_reset'
  | 'key_set'
  | 'tempo_set'
  | 'tempo_reset'
  | 'playback_mode_set'
  | 'guide_vocal_toggle'
  | 'guide_vocal_volume'
  | 'guide_auto_duck_toggle'
  | 'guide_source_set'
  | 'guide_backing_volume'
  | 'melody_guide_toggle'
  | 'melody_guide_volume'
  | 'vocal_timbre_mode'
  | 'vocal_formant_set'
  | 'mic_mute_toggle'
  | 'mic_monitor_toggle'
  | 'mic_monitor_volume'
  | 'voice_fx_toggle'
  | 'voice_fx_auto_follow_toggle'
  | 'voice_fx_preset_set'
  | 'mix_vocals_volume'
  | 'mix_backing_volume'
  | 'mix_instrumental_volume'
  | 'mix_instrument_stem_volume'
  | 'mix_boost_db'
  | 'mix_vocal_pocket'
  | 'lyrics_script_toggle'
  | 'lyrics_size_step'
  | 'lyrics_color_mode_set'
  | 'pitch_guide_mode_set'
  | 'scoring_toggle'
  | 'recap_dismiss'
  | 'recap_next'
  | 'recap_pause_timer'
  | 'host_ui_scale_set'
  | 'party_round_robin_toggle'
  | 'party_auto_key_toggle';

export interface NetworkInterfaceOption {
  ip: string;
  name: string;
  description: string;
  kind: 'wifi' | 'ethernet' | 'other';
  is_virtual: boolean;
  recommended: boolean;
}

export interface PartyRemoteStatus {
  enabled: boolean;
  port: number | null;
  token: string | null;
  url: string | null;
  selected_ip: string | null;
  recommended_ip: string | null;
  interfaces: NetworkInterfaceOption[];
  permission_mode: PartyPermissionMode;
  permission_preset: RemotePermissionPreset;
  permissions: RemotePermissions;
  user_permissions: Record<string, UserPermissionOverride>;
  host_profile_id: string | null;
  has_host_pin: boolean;
  queue_limit_per_guest: number;
  connected_guests: number;
  revision: number;
}

export interface PartyRemoteConfigPatch {
  permission_mode?: PartyPermissionMode;
  permission_preset?: RemotePermissionPreset;
  permissions?: Partial<RemotePermissions>;
  user_permissions?: Record<string, UserPermissionOverride | null>;
  host_profile_id?: string | null;
  clear_host_profile?: boolean;
  queue_limit_per_guest?: number;
  selected_ip?: string;
}

export interface HostPartyStatePayload {
  roster: UserProfile[];
  active_singer_id: string | null;
  duet_singer_id: string | null;
  queue_assignments: Record<string, QueueSingerAssignment>;
  round_robin_enabled: boolean;
  auto_adjust_key: boolean;
}

export interface HostNowPlayingPayload {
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
  semitone_shift: number;
  tempo: number;
  can_adjust_tempo: boolean;
  min_tempo: number;
  max_tempo: number;
  guide_vocal_active: boolean;
  guide_vocal_available: boolean;
  guide_vocal_volume: number;
  guide_auto_duck: boolean;
  melody_guide_available: boolean;
  melody_guide_active: boolean;
  melody_guide_volume: number;
  vocals_volume: number;
  backing_volume: number;
  instrumental_volume: number;
  has_backing_vocals: boolean;
  has_audio: boolean;
  has_midi: boolean;
  can_switch_playback_mode: boolean;
  volume_boost_db: number;
  vocal_pocket_depth: number;
  vocal_timbre_mode: string;
  vocal_formant_semitones: number;
  mic_muted: boolean;
  mic_active: boolean;
  mic_monitor_enabled: boolean;
  mic_monitor_volume: number;
  voice_fx_enabled: boolean;
  voice_fx_auto_follow: boolean;
  voice_fx_has_song_profile: boolean;
  voice_fx_preset: string | null;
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

export interface RemoteScoreRecap {
  id: string;
  song_key: string;
  display_title: string | null;
  display_artist: string | null;
  cover_url: string | null;
  singer_id: string | null;
  singer_name: string | null;
  singer_color: string;
  scorable: boolean;
  free_sing_reason: string | null;
  score: number | null;
  rank: string | null;
  rank_label: string | null;
  pitch_accuracy: number | null;
  tone_stability: number | null;
  timing_phrasing: number | null;
  dynamics_range: number | null;
  difficulty: 'casual' | 'standard' | 'studio';
  is_new_best: boolean;
  best_score: number | null;
  takeaway: string | null;
  has_next: boolean;
  auto_dismiss_sec: number;
  countdown_paused: boolean;
  created_at_ms: number;
}

export interface HostPartySyncEvent {
  roster: UserProfile[];
  active_singer_id: string | null;
  duet_singer_id: string | null;
  queue_assignments: Record<
    string,
    QueueSingerAssignment & {
      requestedByClientId?: string | null;
      requestedByName?: string | null;
    }
  >;
  round_robin_enabled: boolean;
  auto_adjust_key: boolean;
  revision: number;
}

export interface RemoteHostCommand {
  id: string;
  action: RemotePlaybackAction;
  payload: Record<string, unknown>;
  client_id: string;
  actor_name: string;
  ts_ms: number;
}

export interface RemoteActivityEvent {
  kind:
    | 'guest_joined'
    | 'song_queued'
    | 'song_removed'
    | 'song_reassigned'
    | 'queue_reordered'
    | 'range_updated'
    | 'profile_updated'
    | 'profile_promoted'
    | 'metadata_updated'
    | 'host_unlocked'
    | 'permissions_updated';
  actor_name?: string;
  message?: string;
  singer_name?: string;
  singer_id?: string;
  singer_label?: string;
  accent_color?: string;
  song_title?: string;
  cover_url?: string | null;
  singer?: {
    name: string;
    initials: string;
    accentColor: string;
    avatar?: string | null;
  } | null;
}
