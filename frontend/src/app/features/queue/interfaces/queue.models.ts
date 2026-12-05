import type { LyricsLevel } from '../../../shared/services/songs.service';

export type QueuePriority = 1 | 2;

export type QueueItemStatus =
  | 'pending'
  | 'processing'
  | 'paused'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type PipelineStage =
  | 'metadata'
  | 'cover_art'
  | 'lyrics'
  | 'encoding_original'
  | 'loading_model'
  | 'downloading_model'
  | 'separating'
  | 'encoding_stems'
  | 'analyzing_vocals'
  | 'analyzing_lead_split'
  | 'finalizing';

export interface PipelineTelemetry {
  mode?: 'basic' | 'karaoke' | 'full';
  separation_quality?: 'fast' | 'balanced' | 'studio';
  output_quality?: string;
  stage?: PipelineStage;
  pass_index?: number;
  pass_total?: number;
  active_model?: string;
  model_warm_hit?: boolean;
  device?: string;
  torch_device?: string;
  onnx_providers?: string[] | string | null;
  precision?: string;
  chunk_current?: number;
  chunk_total?: number;
  eta_seconds?: number;
  sec_per_iter?: number;
  download_done_mb?: number;
  download_total_mb?: number;
  download_mb_per_s?: number;
  updated_at?: number;
}

export interface LastCompletedSong {
  task_id: string;
  title: string;
  artist: string;
}

export type { LyricsLevel } from '../../../shared/services/songs.service';

export interface QueueItem {
  task_id: string;
  file_path: string;
  raw_title: string;
  raw_artist: string;
  raw_album: string;
  title: string;
  artist: string;
  album: string;
  priority: QueuePriority;
  status: QueueItemStatus;
  progress: number;
  step: string;
  position: number;
  output_dir?: string | null;
  cover_url?: string | null;
  lyrics_level?: LyricsLevel;
  is_duet?: boolean;
  lyrics_offset_ms?: number;
  error?: string | null;
  duration_seconds?: number | null;
  pipeline?: PipelineTelemetry | null;
}

export interface QueueSnapshot {
  karaoke_queue: QueueItem[];
  processing_queue: QueueItem[];
  current_task: QueueItem | null;
  processing_paused?: boolean;
  completed_seq?: number;
  last_completed?: LastCompletedSong | null;
}