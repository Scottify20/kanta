import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { LucideMusic } from '@lucide/angular';

import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { CatalogService, songCover, songKey } from '../../../../core/catalog/catalog.service';
import { LyricsService } from '../../../../core/api/lyrics.service';
import {
  LyricsLevel,
  SongsService,
  songAlbum,
  songArtist,
  songTitle,
} from '../../../../core/api/songs.service';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import {
  SongChip,
  duetChip,
  lyricsChipFor,
  sourceChipFor,
} from '../../../../shared/util/song-chips';
import { PipelineStage, QueueItem } from '../../../../core/catalog/queue.models';
import { QueuePartyControls } from './queue-party-controls';

type PipelineBadgeTone = 'active' | 'download' | 'loading' | 'warn' | 'danger' | 'muted';

interface PipelineBadge {
  label: string;
  tone: PipelineBadgeTone;
  pulsing: boolean;
}

interface ProcessingLogRow {
  message: string;
  metrics: string | null;
  tooltip: string;
}

const LYRICS_RANK: Record<LyricsLevel, number> = { none: 0, line: 1, word: 2 };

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
  if (seconds < 60) return `~${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `~${mins}m ${secs}s` : `~${mins}m`;
}

function formatDuration(seconds?: number | null): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = (total % 60).toString().padStart(2, '0');
  return `${mins}:${secs}`;
}

function formatPrecision(precision?: string): string | null {
  if (!precision) return null;
  if (precision === 'native_fp16') return 'FP16';
  if (precision === 'autocast') return 'AMP';
  if (precision === 'fp32') return 'FP32';
  return precision.toUpperCase();
}

function cleanStepPrefix(step?: string | null): string {
  if (!step) return '';
  return step
    .replace(/\s*\[\d+\/\d+\s+chunks\].*$/i, '')
    .replace(/\s*-\s*~\d+s\s+left$/i, '')
    .replace(/\s*\(\d+\/\d+\s*MB\)$/i, '')
    .trim();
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

  private readonly library = inject(CatalogService);
  private readonly lyrics = inject(LyricsService);
  private readonly songs = inject(SongsService);

  private readonly librarySong = computed(
    () => this.library.songByKey().get(songKey(this.item())) ?? null,
  );

  readonly displayTitle = computed(() => {
    const song = this.librarySong();
    return song ? songTitle(song) : (this.item().raw_title || this.item().title);
  });

  readonly displayArtist = computed(() => {
    const song = this.librarySong();
    return song ? songArtist(song) : (this.item().raw_artist || this.item().artist);
  });

  readonly displayAlbum = computed(() => {
    const song = this.librarySong();
    return song ? songAlbum(song) : (this.item().raw_album || this.item().album);
  });

  readonly coverSrc = computed(() => {
    const song = this.librarySong();
    const raw = (song ? songCover(song) : null) ?? this.item().cover_url ?? null;
    return sizedImageUrl(raw, 128);
  });

  readonly isMidiOnly = computed(() => this.librarySong()?.is_midi_only === true);
  readonly isHybridMidi = computed(() => {
    const song = this.librarySong();
    return Boolean(song?.has_midi_karaoke && !song.is_midi_only);
  });

  readonly lyricsLevel = computed<LyricsLevel>(() => {
    const fromLibrary: LyricsLevel = this.librarySong()?.lyrics_level ?? 'none';
    const item = this.item();
    const fromItem: LyricsLevel = item.lyrics_level ?? 'none';
    const fromActive: LyricsLevel =
      item.task_id === this.songs.currentQueueTaskId() ? this.lyrics.lyricsLevel() : 'none';

    let best: LyricsLevel = fromLibrary;
    if (LYRICS_RANK[fromItem] > LYRICS_RANK[best]) best = fromItem;
    if (LYRICS_RANK[fromActive] > LYRICS_RANK[best]) best = fromActive;
    return best;
  });

  readonly isDuet = computed(() => {
    const song = this.librarySong();
    if (song?.is_duet === true) return true;
    const item = this.item();
    if (item.is_duet === true) return true;
    if (
      item.task_id === this.songs.currentQueueTaskId() &&
      (this.lyrics
        .lyrics()
        ?.some((line) => line.agent === 'v2' || line.agent === 'v3' || line.agent === 'v1000') ??
        false)
    ) {
      return true;
    }
    return false;
  });

  readonly chips = computed<SongChip[]>(() => {
    const list: SongChip[] = [];
    const source = sourceChipFor(this.isMidiOnly(), this.isHybridMidi());
    if (source) list.push(source);

    const includeNoLyrics =
      this.variant() === 'karaoke' && this.item().status === 'completed';
    const lyrics = lyricsChipFor(this.lyricsLevel(), includeNoLyrics);
    if (lyrics) list.push(lyrics);

    if (this.isDuet()) {
      list.push(duetChip());
    }
    return list;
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
        return { label: 'Loading', tone: 'loading', pulsing: true };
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
      return Math.max(
        0,
        Math.min(100, Math.round(((p.download_done_mb ?? 0) / p.download_total_mb) * 100)),
      );
    }
    return Math.max(0, Math.min(100, Math.round(item.progress || 0)));
  });

  /** Right-aligned status metric on the subtitle row (never truncated by long artist names). */
  readonly statusMetric = computed<string | null>(() => {
    const item = this.item();
    const p = item.pipeline;

    if (this.variant() === 'processing') {
      if (item.status === 'processing') {
        if (p?.stage === 'downloading_model' && p.download_total_mb && p.download_total_mb > 0) {
          return `${Math.round(p.download_done_mb ?? 0)}/${Math.round(p.download_total_mb)} MB`;
        }
        const pct = `${this.progressPercent()}%`;
        const eta = formatEta(p?.eta_seconds);
        return eta ? `${pct} · ${eta}` : pct;
      }
      if (item.status === 'paused') {
        return item.progress > 0 ? `${Math.round(item.progress)}%` : null;
      }
      if (item.status === 'pending') {
        const dur = formatDuration(item.duration_seconds);
        const mode = item.priority === 1 ? 'Karaoke' : 'Batch';
        return dur ? `${dur} · ${mode}` : mode;
      }
      return null;
    }

    if (item.status === 'processing') {
      const pct = this.progressPercent();
      return pct > 0 ? `${pct}%` : null;
    }
    return null;
  });

  /** Structured live processing log line + full technical hover tooltip. */
  readonly processingLog = computed<ProcessingLogRow | null>(() => {
    const item = this.item();
    if (this.variant() !== 'processing') return null;
    if (item.status !== 'processing' && item.status !== 'paused' && item.status !== 'cancelling') {
      return null;
    }
    if (item.status === 'cancelling') {
      return {
        message: 'Stopping after current chunk…',
        metrics: null,
        tooltip: item.step || 'Cancellation requested',
      };
    }

    const p = item.pipeline;
    const model = shortModelName(p?.active_model);
    const dev = p?.device?.toUpperCase();
    const prec = formatPrecision(p?.precision);
    const hwTag = [dev, prec].filter(Boolean).join(' ');
    const cleanStep = cleanStepPrefix(item.step);

    if (item.status === 'paused') {
      const msg = cleanStep && cleanStep.toLowerCase() !== 'paused.' ? `Paused · ${cleanStep}` : 'Paused';
      return {
        message: msg,
        metrics: item.progress > 0 ? `${Math.round(item.progress)}%` : null,
        tooltip: [msg, model, hwTag].filter(Boolean).join(' · '),
      };
    }

    if (!p) {
      return {
        message: cleanStep || 'Initializing separation…',
        metrics: null,
        tooltip: item.step || 'Initializing separation',
      };
    }

    const stage = p.stage;

    const fullTooltip = [
      cleanStep || stage?.replace(/_/g, ' '),
      model,
      hwTag,
      p.pass_index && p.pass_total && p.pass_total > 1 ? `Pass ${p.pass_index}/${p.pass_total}` : null,
      p.chunk_total && p.chunk_total > 0 ? `${p.chunk_current ?? 0}/${p.chunk_total} chunks` : null,
      p.sec_per_iter ? `${p.sec_per_iter.toFixed(1)}s/it` : null,
      formatEta(p.eta_seconds) ? `${formatEta(p.eta_seconds)} left` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    if (stage === 'downloading_model') {
      const spd = p.download_mb_per_s ? `${p.download_mb_per_s.toFixed(1)} MB/s` : null;
      return {
        message: model ? `Downloading ${model}` : 'Downloading model',
        metrics: spd,
        tooltip: fullTooltip || item.step || 'Downloading model weights',
      };
    }

    if (stage === 'loading_model') {
      const isWaiting = /waiting/i.test(cleanStep);
      return {
        message: isWaiting
          ? cleanStep
          : model
            ? `Loading ${model}`
            : cleanStep || 'Loading separation model…',
        metrics: hwTag || null,
        tooltip: fullTooltip || item.step || 'Loading separation model',
      };
    }

    if (stage === 'separating') {
      const chunks =
        p.chunk_total && p.chunk_total > 0 ? `${p.chunk_current ?? 0}/${p.chunk_total}` : null;
      const speed = p.sec_per_iter ? `${p.sec_per_iter.toFixed(1)}s/it` : null;
      const metrics = [chunks, speed].filter(Boolean).join(' · ') || hwTag || null;
      const message = model
        ? hwTag
          ? `${model} · ${hwTag}`
          : model
        : cleanStep || 'Separating stems';
      return {
        message,
        metrics,
        tooltip: fullTooltip || item.step || 'Separating audio stems',
      };
    }

    const stageFallback: Partial<Record<PipelineStage, string>> = {
      metadata: 'Reading metadata & cover art',
      cover_art: 'Extracting album artwork',
      lyrics: 'Fetching synchronized lyrics',
      encoding_original: 'Saving master copy',
      encoding_stems: 'Encoding & tagging stems',
      analyzing_vocals: 'Analyzing vocal range & FX',
      analyzing_lead_split: 'Isolating lead vocal for analysis',
      finalizing: 'Finalizing catalog entry',
    };

    return {
      message: cleanStep || (stage ? stageFallback[stage] : undefined) || 'Processing…',
      metrics: model && stage === 'analyzing_lead_split' ? model : null,
      tooltip: fullTooltip || item.step || 'Processing track',
    };
  });

  readonly subtitle = computed(() => {
    const item = this.item();
    const artist = this.displayArtist();
    if (this.variant() === 'processing') {
      return artist;
    }

    const badge = this.pipelineBadge();
    if (badge && item.status === 'processing') {
      return `${artist} · ${badge.label}`;
    }
    if (item.status === 'pending') return `${artist} · Queued`;
    if (item.status === 'paused') return `${artist} · Paused`;
    if (item.status === 'cancelling') return `${artist} · Cancelling…`;
    return artist;
  });
}