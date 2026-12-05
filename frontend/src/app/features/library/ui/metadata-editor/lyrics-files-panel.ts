import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import {
  LucideCheck,
  LucideClock,
  LucideEye,
  LucideFileText,
  LucideMusic,
  LucideRefreshCw,
  LucideRotateCcw,
  LucideSparkles,
  LucideTrash2,
  LucideUpload,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';

import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { Tooltip } from '../../../../shared/directives/tooltip';
import {
  LyricsCandidate,
  LyricsFetchMode,
  SongManifest,
  SongsService,
  hasVocalStem,
} from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';

interface PreviewLine {
  time: string;
  text: string;
}

const MAX_LYRICS_BYTES = 5 * 1024 * 1024;
const ALLOWED_EXT = /\.(?:lrc|ttml|srt|vtt)$/i;

function formatMmSs(totalSec: number): string {
  const clamped = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function parseTtmlTimestamp(raw: string): number {
  const value = raw.trim();
  if (!value) return 0;
  if (value.endsWith('s')) {
    const n = parseFloat(value.slice(0, -1));
    return Number.isFinite(n) ? n : 0;
  }
  const parts = value.split(':').map((p) => parseFloat(p));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] ?? 0;
}

function parsePreviewLines(candidate: LyricsCandidate | null): PreviewLine[] {
  if (!candidate?.content) return [];
  const lines: PreviewLine[] = [];

  if (candidate.format === 'ttml') {
    try {
      const doc = new DOMParser().parseFromString(candidate.content, 'application/xml');
      const pNodes = Array.from(doc.getElementsByTagName('p'));
      for (const node of pNodes) {
        const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const begin = node.getAttribute('begin') ?? '';
        lines.push({ time: formatMmSs(parseTtmlTimestamp(begin)), text });
        if (lines.length >= 120) break;
      }
      if (lines.length) return lines;
    } catch {
      // Fall through to line fallback
    }
  }

  for (const rawLine of candidate.content.split(/\r?\n/)) {
    const match = rawLine.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
    if (!match) continue;
    const text = match[3]
      .replace(/<\d+:\d+(?:\.\d+)?>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    const sec = Number(match[1]) * 60 + parseFloat(match[2]);
    lines.push({ time: formatMmSs(sec), text });
    if (lines.length >= 120) break;
  }

  return lines;
}

@Component({
  selector: 'app-lyrics-files-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    InfoTip,
    Tooltip,
    LucideCheck,
    LucideClock,
    LucideEye,
    LucideFileText,
    LucideMusic,
    LucideRefreshCw,
    LucideRotateCcw,
    LucideSparkles,
    LucideTrash2,
    LucideUpload,
  ],
  templateUrl: './lyrics-files-panel.html',
  styleUrl: './lyrics-files-panel.scss',
})
export class LyricsFilesPanel {
  readonly song = input.required<SongManifest>();
  readonly changed = output<void>();

  private readonly songsService = inject(SongsService);
  private readonly toast = inject(ToastService);

  readonly busy = signal(false);
  readonly over = signal(false);
  readonly searching = signal(false);
  readonly savingOffset = signal(false);
  readonly autoSyncing = signal(false);
  readonly notFound = signal(false);
  readonly fetchMode = signal<LyricsFetchMode>('auto');
  readonly candidate = signal<LyricsCandidate | null>(null);
  readonly previewing = signal(false);
  readonly error = signal('');

  readonly previewLines = computed(() => parsePreviewLines(this.candidate()));

  readonly isMidiOnly = computed(() => this.song().is_midi_only === true);
  readonly hasMidiLyrics = computed(
    () => Boolean(this.song().has_midi_karaoke && this.song().midi_lyrics_url),
  );
  readonly canAutoSync = computed(
    () =>
      !this.isMidiOnly() &&
      Boolean(this.song().lyrics?.length) &&
      hasVocalStem(this.song()),
  );

  readonly offsetLabel = computed(() => {
    const ms = this.song().lyrics_offset_ms ?? 0;
    if (ms === 0) return '0 ms';
    return `${ms > 0 ? '+' : ''}${ms} ms`;
  });

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (!this.busy()) this.over.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.over.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.over.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void this.uploadFile(file);
  }

  onPicked(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (file) void this.uploadFile(file);
  }

  async remove(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await firstValueFrom(this.songsService.deleteSongLyrics(this.song()));
      this.candidate.set(null);
      this.previewing.set(false);
      this.changed.emit();
      this.toast.show('Lyrics removed.', 'info');
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not remove lyrics.'));
    } finally {
      this.busy.set(false);
    }
  }

  async refetch(): Promise<void> {
    if (this.busy() || this.searching()) return;
    this.searching.set(true);
    this.notFound.set(false);
    this.error.set('');
    this.candidate.set(null);
    this.previewing.set(false);
    try {
      const result = await firstValueFrom(
        this.songsService.refetchSongLyrics(this.song(), this.fetchMode()),
      );
      if (result.found && result.content) {
        this.candidate.set(result);
      } else {
        this.notFound.set(true);
      }
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not search lyrics providers.'));
    } finally {
      this.searching.set(false);
    }
  }

  discardCandidate(): void {
    this.candidate.set(null);
    this.previewing.set(false);
  }

  async replaceWithCandidate(): Promise<void> {
    const found = this.candidate();
    if (!found?.content || !found.format || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await firstValueFrom(
        this.songsService.applySongLyrics(this.song(), {
          format: found.format,
          content: found.content,
        }),
      );
      this.candidate.set(null);
      this.previewing.set(false);
      this.changed.emit();
      this.toast.success('Lyrics applied.');
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not apply lyrics.'));
    } finally {
      this.busy.set(false);
    }
  }

  async adjustOffset(deltaMs: number): Promise<void> {
    const next = (this.song().lyrics_offset_ms ?? 0) + deltaMs;
    await this.saveOffset(next);
  }

  async resetOffset(): Promise<void> {
    if ((this.song().lyrics_offset_ms ?? 0) === 0) return;
    await this.saveOffset(0);
  }

  async autoSync(): Promise<void> {
    if (!this.canAutoSync() || this.autoSyncing() || this.savingOffset()) return;
    this.autoSyncing.set(true);
    this.error.set('');
    try {
      const res = await firstValueFrom(
        this.songsService.autoSyncLyrics(this.song(), { apply: true, force: true }),
      );
      if (res.applied) {
        this.changed.emit();
        const sec = (res.offset_ms / 1000).toFixed(2);
        const sign = res.offset_ms > 0 ? '+' : '';
        const conf = Math.round((res.confidence ?? 0) * 100);
        this.toast.success(`Lyrics synced (${sign}${sec}s · ${conf}% confidence).`);
      } else {
        this.toast.show(res.reason || 'Lyrics timing is already optimal.', 'info');
      }
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not auto-sync lyrics.'));
    } finally {
      this.autoSyncing.set(false);
    }
  }

  private async saveOffset(targetMs: number): Promise<void> {
    if (this.savingOffset()) return;
    this.savingOffset.set(true);
    this.error.set('');
    try {
      await firstValueFrom(this.songsService.saveLyricsTiming(this.song(), targetMs));
      this.changed.emit();
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not update lyrics timing.'));
    } finally {
      this.savingOffset.set(false);
    }
  }

  private async uploadFile(file: File): Promise<void> {
    if (this.busy()) return;
    if (!ALLOWED_EXT.test(file.name)) {
      this.error.set('Upload a .lrc, .ttml, .srt, or .vtt file.');
      return;
    }
    if (file.size > MAX_LYRICS_BYTES) {
      this.error.set('Lyrics file must be 5 MB or smaller.');
      return;
    }

    this.busy.set(true);
    this.error.set('');
    try {
      await firstValueFrom(this.songsService.uploadSongLyrics(this.song(), file));
      this.candidate.set(null);
      this.previewing.set(false);
      this.changed.emit();
      this.toast.success('Lyrics uploaded.');
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not upload lyrics.'));
    } finally {
      this.busy.set(false);
    }
  }

  private extractError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      return err.error?.detail || err.message || fallback;
    }
    return err instanceof Error ? err.message : fallback;
  }
}