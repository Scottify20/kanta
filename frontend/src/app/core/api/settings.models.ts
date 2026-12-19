import type { UserProfile } from '../party/party-session.models';

export type DeviceId = 'cuda' | 'mps' | 'directml' | 'vulkan' | 'cpu';
export type OutputMode = 'basic' | 'karaoke' | 'full';
export type OutputQuality = 'high' | 'opus_high' | 'opus_compact' | 'standard' | 'low';
export type SeparationQuality = 'fast' | 'balanced' | 'studio';
export type AnnouncementIntroMode = 'smart' | 'immediate' | 'wait';
export type ToastDurationPreset = 'short' | 'normal' | 'long';
export type ToastPosition = 'top' | 'bottom';
export type PitchGuideMode = 'off' | 'ribbon' | 'dot' | 'practice';
export type ScoringDifficulty = 'casual' | 'standard' | 'studio';

export interface UiDefaults {
  ui_scale?: number;
  reduced_glass?: boolean;
  shortcuts?: Record<string, string>;
  lyrics_color_mode?: 'white' | 'automatic' | 'custom' | 'singer';
  lyrics_custom_colors?: [string, string];
  lyrics_color_strategy?: 'prominent' | 'focal' | 'vibrant';
  lyrics_accent_count?: 2 | 3 | 4;
  lyrics_scale?: number;
  mini_lyrics_scale?: number;
  lyrics_display_mode?: 'original' | 'transliteration';
  pitch_guide_mode?: PitchGuideMode;
  scoring_enabled?: boolean;
  scoring_difficulty?: ScoringDifficulty;
  scoring_strict_unison?: boolean;
  scoring_recap_auto_dismiss_sec?: number;
  google_transliteration_enabled?: boolean;
  auto_adjust_key?: boolean;
  round_robin_enabled?: boolean;
  replaygain_enabled?: boolean;
  replaygain_mode?: 'track' | 'album';
  volume_boost_db?: number;
  vocal_pocket_depth?: number;
  vocal_pocket_dynamic?: boolean;
  vocal_timbre_mode?: 'match' | 'original' | 'deeper' | 'brighter' | 'custom';
  vocal_formant_semitones?: number;
  midi_auto_level_enabled?: boolean;
  midi_gain_trim_db?: number;
  midi_reverb_gain?: number;
  midi_chorus_gain?: number;
  auto_reflow_midi_lyrics?: boolean;
  auto_fetch_missing_metadata?: boolean;
  announcement_enabled?: boolean;
  announcement_duration_ms?: number;
  announcement_intro_mode?: AnnouncementIntroMode;
  announcement_intro_threshold_sec?: number;
  announcement_show_singers?: boolean;
  up_next_lead_seconds?: number;
  toast_enabled?: boolean;
  toast_playback_toggles?: boolean;
  toast_queue_catalog?: boolean;
  toast_host_party?: boolean;
  toast_party_remote?: boolean;
  toast_remote_playback?: boolean;
  toast_remote_queue?: boolean;
  toast_remote_mix?: boolean;
  toast_remote_party?: boolean;
  toast_errors?: boolean;
  toast_duration?: ToastDurationPreset;
  toast_position?: ToastPosition;
  party_remote_permission_mode?: 'queue_only' | 'full';
  party_remote_queue_limit?: number;
  party_remote_ip?: string;
}

export interface VocalModelInfo {
  id: string;
  label: string;
  description: string;
  arch: string;
  role?: string;
  used_for?: string;
  speed: string;
  quality: string;
  best_for: DeviceId[];
  installed: boolean;
  size_bytes?: number;
  recommended: boolean;
  is_primary_recommended?: boolean;
  resolved_model: string;
  warning?: string | null;
}

export interface SeparationQualityOption {
  id: SeparationQuality;
  label: string;
  summary: string;
  description: string;
  recommended: boolean;
}

export interface InferenceDevice {
  id: DeviceId;
  label: string;
  available: boolean;
  name?: string;
  vram_mb?: number | null;
  compute_capability?: string | null;
  has_tensor_cores?: boolean;
  tier?: string;
  supports_pytorch?: boolean;
  supports_onnx?: boolean;
  recommended_batch_size?: number;
  recommended_quality?: SeparationQuality;
  note?: string;
}

export interface SystemResourcesInfo {
  cpu_threads: number;
  ram_total_mb: number;
  ram_available_mb: number;
  active_device: DeviceId;
  gpu_name?: string | null;
  gpu_vram_mb?: number | null;
  gpu_tier: string;
  has_tensor_cores: boolean;
  is_wsl: boolean;
  batch_cpu_workers_idle: number;
  batch_gpu_workers_idle: number;
}

export interface ManagedModelInfo {
  id: string;
  label: string;
  description: string;
  arch: string;
  role: 'primary_vocal' | 'karaoke_split' | 'multi_stem' | 'other';
  used_for: string;
  speed?: string;
  quality?: string;
  best_for?: DeviceId[];
  legacy: boolean;
  installed: boolean;
  in_active_preset: boolean;
  size_bytes: number;
  files: string[];
}

export interface ModelsInventoryResponse {
  model_dir: string;
  total_bytes: number;
  installed_count: number;
  models: ManagedModelInfo[];
  untracked_files: ManagedModelInfo[];
  separation_active: boolean;
  system_resources: SystemResourcesInfo;
}

export interface ModelTaskStatus {
  status: string;
  progress: number;
  step: string;
  error?: string;
}

export interface OutputDirectoryStatus {
  path: string;
  available: boolean;
  writable: boolean;
  free_bytes: number | null;
}

export interface BootstrapSettings {
  ui?: UiDefaults;
  ui_defaults?: UiDefaults;
  developer_mode?: boolean;
  artist_delimiters?: string[];
  genre_delimiters?: string[];
  protected_names?: string[];
}

export interface AppSettings {
  output_dir: string;
  output_dirs: string[];
  default_output_dir: string;
  midi_library_dir?: string;
  default_midi_library_dir?: string;
  midi_library_dir_available?: boolean;
  model_dir: string;
  output_mode: OutputMode;
  output_quality: OutputQuality;
  separation_quality?: SeparationQuality;
  separation_qualities?: SeparationQualityOption[];
  vocal_model?: string;
  vocal_models?: VocalModelInfo[];
  inference_device: DeviceId;
  device_capabilities?: Partial<Record<DeviceId, InferenceDevice>>;
  system_resources?: SystemResourcesInfo;
  analysis_karaoke_split?: boolean;
  keep_original: boolean;
  artist_delimiters: string[];
  genre_delimiters: string[];
  protected_names?: string[];
  developer_mode?: boolean;
  google_translate_configured?: boolean;
  ui?: UiDefaults;
  ui_defaults?: UiDefaults;
  output_dirs_status?: OutputDirectoryStatus[];
  suggested_output_dir?: string;
}

export interface LyricsProviderInfo {
  id: string;
  label: string;
  description: string;
  word_level: boolean;
  enabled: boolean;
  key_required: boolean;
  key_url: string | null;
  key_fields: { id: string; label: string; secret: boolean; value: string }[];
}

export interface LyricsSettings {
  providers: LyricsProviderInfo[];
  auto_fetch: boolean;
}

export interface LyricsTransliterationResponse {
  transliterations: (string | null)[];
}

export interface StorageDevice {
  id: string;
  label: string;
  path: string;
  removable: boolean;
  total_bytes: number | null;
  free_bytes: number | null;
  writable: boolean;
  mounted: boolean;
}

export interface BrowseFoldersResponse {
  path: string;
  parent: string | null;
  dirs: string[];
}

export type BackupCategory =
  | 'playback_and_ui'
  | 'singer_profiles'
  | 'processing_and_library'
  | 'playlists'
  | 'machine_paths'
  | 'api_keys';

export interface BackupEnvelope {
  format: 'kanta.backup';
  schema_version: number;
  app_version?: string;
  exported_at: string;
  categories: Partial<Record<BackupCategory, unknown>>;
}

export interface BackupInspectResult {
  valid: boolean;
  schema_version: number;
  app_version?: string;
  exported_at?: string;
  categories: Partial<Record<BackupCategory, { present: boolean; count: number }>>;
  warnings: string[];
}

export interface BackupImportResult {
  applied: Partial<Record<BackupCategory, unknown>>;
  warnings: string[];
  settings: AppSettings;
  profiles: UserProfile[];
}

export type SettingsPatchPayload = Partial<
  Pick<
    AppSettings,
    | 'output_dirs'
    | 'default_output_dir'
    | 'midi_library_dir'
    | 'model_dir'
    | 'output_mode'
    | 'output_quality'
    | 'separation_quality'
    | 'vocal_model'
    | 'inference_device'
    | 'analysis_karaoke_split'
    | 'developer_mode'
    | 'keep_original'
    | 'artist_delimiters'
    | 'genre_delimiters'
    | 'protected_names'
    | 'ui'
  >
>;