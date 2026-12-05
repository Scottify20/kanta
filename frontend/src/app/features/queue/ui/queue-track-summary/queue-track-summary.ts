import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { LucideMusic } from '@lucide/angular';

import { Tooltip } from '../../../../shared/directives/tooltip';
import { LibraryService, songKey } from '../../../../shared/services/library.service';
import { LyricsService } from '../../../../shared/services/lyrics';
import { LyricsLevel, SongsService } from '../../../../shared/services/songs.service';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import { PipelineStage, QueueItem } from '../../interfaces/queue.models';
import { QueuePartyControls } from './queue-party-controls';

type PipelineBadgeTone = 'active' | 'download' | 'loading' | 'warn' | 'danger' | 'muted';

interface PipelineBadge {
  label: string;
  tone: PipelineBadgeTone;
  pulsing: boolean;
}

function shortModelName(filename?: string): string | null {
  if (!filename) return null;
  const low = filename.toLowerCase();
  if (low.includes('kim_vocal_2')) return 'Kim Vocal 2';
  if (low.includes('inst_hq_3')) return 'Inst HQ 3';
  if (low.includes('inst_hq_4')) return 'Inst HQ 4';
  if (low.includes('voc_ft')) return 'Vocals FT';
  if (low.includes('kara_2')) return 'Karaoke ONNX';
  if (low.includes('mel_band_roformer_karaoke')) return 'RoFormer Karaoke';
  if (low.includes('vocals_mel_band_roformer')) return 'Mel-Band Kim';
  if (low.includes('mel_band_roformer')) return 'Mel-Band RoFormer';
  if (low.includes('bs_roformer_ep_368')) return 'BS-RoFormer 1296';
  if (low.includes('bs_roformer')) return 'BS-RoFormer';
  if (low.includes('mdx23c')) return 'MDX23C HQ';
  if (low.includes('htdemucs_6s')) return 'Demucs 6s';
  if (low.includes('htdemucs')) return 'Demucs 4s';
  return filename.replace(/\.(?:ckpt|onnx|yaml|pth)$/i, '');
}

function formatEta(seconds?: number): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return `~${Math.round(seconds)}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `~${mins}m ${secs}s left` : `~${mins}m left`;
}

function formatPrecision(precision?: string): string | null {
  if (!precision) return null;
  if (precision === 'native_fp16') return 'FP16';
  if (precision === 'autocast') return 'AMP';
  if (precision === 'fp32') return 'FP32';
  return precision.toUpperCase();
}

@Component({
  selector: 'app-queue-track-summary',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [QueuePartyControls, Tooltip, LucideMusic],
  templateUrl: './queue-track-summary.html',
  styleUrl: './queue-track-summary.scss',
})
export class QueueTrackSummary {
  readonly item = input.required<QueueItem>();
  readonly variant = input<'karaoke' | 'processing'>('karaoke');
  readonly duetPrompt = input(false);
  readonly duetPromptHandled = output<void>();

  private readonly library = inject(LibraryService);
  private readonly lyrics = inject(LyricsService);
  private readonly songs = inject(SongsService);

  private readonly librarySong = computed(
    () => this.library.songByKey().get(songKey(this.item())) ?? null,
  );

  readonly coverSrc = computed(() => sizedImageUrl(this.item().cover_url, 128));

  readonly isMidiOnly = computed(() => this.librarySong()?.is_midi_only === true);
  readonly isHybridMidi = computed(() => {
    const song = this.librarySong();
    return Boolean(song?.has_midi_karaoke && !song.is_midi_only);
  });

  readonly lyricsLevel = computed<LyricsLevel>(() => {
    const item = this.item();
    const own = item.lyrics_level;
    if (own && own !== 'none') return own;
    const fromLibrary = this.librarySong()?.lyrics_level;
    if (fromLibrary && fromLibrary !== 'none') return fromLibrary;
    if (item.task_id === this.songs.currentQueueTaskId()) return this.lyrics.lyricsLevel();
    return 'none';
  });

  readonly isDuet = computed(() => {
    const item = this.item();
    if (item.is_duet === true) return true;
    const song = this.librarySong();
    if (song?.is_duet === true) return true;
    if (item.is_duet === false || song?.is_duet === false) return false;
    return (
      item.task_id === this.songs.currentQueueTaskId() &&
      (this.lyrics
        .lyrics()
        ?.some((line) => line.agent === 'v2' || line.agent === 'v3' || line.agent === 'v1000') ??
        false)
    );
  });

  readonly lyricsLevelLabel = computed(() => {
    switch (this.lyricsLevel()) {
      case 'word':
        return 'Word';
      case 'line':
        return 'Line';
      default:
        return this.variant() === 'karaoke' && this.item().status === 'completed'
          ? 'No lyrics'
          : null;
    }
  });

  readonly showProgressOverlay = computed(() => {
    const st = this.item().status;
    return st === 'processing' || st === 'paused' || st === 'cancelling';
  });

  readonly pipelineBadge = computed<PipelineBadge | null>(() => {
    const item = this.item();
    if (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') {
      return null;
    }
    if (item.status === 'cancelling') {
      return { label: 'Cancelling', tone: 'danger', pulsing: true };
    }
    if (item.status === 'paused') {
      return { label: 'Paused', tone: 'warn', pulsing: false };
    }
    if (item.status === 'pending') {
      return this.variant() === 'processing'
        ? { label: 'Queued', tone: 'muted', pulsing: false }
        : null;
    }

    const p = item.pipeline;
    const stage: PipelineStage | undefined = p?.stage;
    switch (stage) {
      case 'downloading_model':
        return { label: 'Downloading', tone: 'download', pulsing: true };
      case 'loading_model':
        return { label: 'Loading model', tone: 'loading', pulsing: true };
      case 'metadata':
      case 'cover_art':
      case 'lyrics':
      case 'encoding_original':
        return { label: 'Preparing', tone: 'loading', pulsing: true };
      case 'separating': {
        const pass =
          p?.pass_index && p?.pass_total && p.pass_total > 1
            ? `Pass ${p.pass_index}/${p.pass_total}`
            : 'Separating';
        return { label: pass, tone: 'active', pulsing: true };
      }
      case 'encoding_stems':
        return { label: 'Encoding', tone: 'active', pulsing: true };
      case 'analyzing_vocals':
      case 'analyzing_lead_split':
        return { label: 'Analyzing', tone: 'active', pulsing: true };
      case 'finalizing':
        return { label: 'Finalizing', tone: 'active', pulsing: false };
      default:
        return { label: 'Starting', tone: 'loading', pulsing: true };
    }
  });

  readonly isIndeterminateProgress = computed(() => {
    const item = this.item();
    if (item.status === 'cancelling') return true;
    if (item.status !== 'processing') return false;
    const stage = item.pipeline?.stage;
    if (stage === 'loading_model' || !stage) return true;
    return item.progress <= 0;
  });

  readonly progressPercent = computed(() => {
    const item = this.item();
    const p = item.pipeline;
    if (
      item.status === 'processing' &&
      p?.stage === 'downloading_model' &&
      p.download_total_mb &&
      p.download_total_mb > 0
    ) {
      return Math.max(0, Math.min(100, Math.round(((p.download_done_mb ?? 0) / p.download_total_mb) * 100)));
    }
    return Math.max(0, Math.min(100, Math.round(item.progress || 0)));
  });

  readonly telemetryLine = computed<string | null>(() => {
    const item = this.item();
    if (this.variant() !== 'processing') return null;
    if (item.status !== 'processing' && item.status !== 'paused' && item.status !== 'cancelling') {
      return null;
    }
    if (item.status === 'cancelling') {
      return 'Stopping after current step…';
    }
    const p = item.pipeline;
    if (!p) return item.step || null;

    if (p.stage === 'downloading_model') {
      const mb =
        p.download_total_mb && p.download_total_mb > 0
          ? `${Math.round(p.download_done_mb ?? 0)}/${Math.round(p.download_total_mb)} MB`
          : null;
      const spd = p.download_mb_per_s ? `${p.download_mb_per_s.toFixed(1)} MB/s` : null;
      const model = shortModelName(p.active_model);
      return [model, mb, spd].filter(Boolean).join(' · ') || item.step;
    }

    if (p.stage === 'loading_model') {
      const model = shortModelName(p.active_model);
      const dev = p.device?.toUpperCase();
      return [model, dev].filter(Boolean).join(' · ') || 'Initializing model…';
    }

    if (p.stage === 'separating') {
      const model = shortModelName(p.active_model);
      const dev = p.device?.toUpperCase();
      const prec = formatPrecision(p.precision);
      const chunks =
        p.chunk_total && p.chunk_total > 0 ? `${p.chunk_current ?? 0}/${p.chunk_total}` : null;
      const speed = p.sec_per_iter ? `${p.sec_per_iter.toFixed(1)}s/it` : null;
      const eta = formatEta(p.eta_seconds);
      return [model, dev, prec, chunks, speed, eta].filter(Boolean).join(' · ') || item.step;
    }

    return item.step || null;
  });

  readonly subtitle = computed(() => {
    const item = this.item();
    if (this.variant() === 'processing') {
      if (item.status === 'processing') {
        return `${item.raw_artist} · ${this.progressPercent()}%`;
      }
      if (item.status === 'paused') {
        return `${item.raw_artist} · Paused${item.progress > 0 ? ` (${Math.round(item.progress)}%)` : ''}`;
      }
      if (item.status === 'cancelling') {
        return `${item.raw_artist} · Cancelling…`;
      }
      const mode = item.priority === 1 ? 'Karaoke priority' : 'Stem separation';
      return `${item.raw_artist} · ${mode}`;
    }

    const badge = this.pipelineBadge();
    if (badge && item.status === 'processing') {
      const pct = this.progressPercent();
      return `${item.raw_artist} · ${badge.label}${pct > 0 ? ` (${pct}%)` : ''}`;
    }
    if (item.status === 'pending') return `${item.raw_artist} · Queued`;
    if (item.status === 'paused') return `${item.raw_artist} · Paused`;
    if (item.status === 'cancelling') return `${item.raw_artist} · Cancelling…`;
    return item.raw_artist;
  });
}