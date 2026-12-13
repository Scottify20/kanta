import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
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
  LucideSquare,
  LucideTrash2,
  LucideUpload,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';

import { InfoTip } from '../../ui/info-tip/info-tip';
import { Tooltip } from '../../directives/tooltip.directive';
import {
  LyricsFetchMode,
  LyricsProviderCandidate,
  SongManifest,
  SongsService,
  hasVocalStem,
} from '../../../core/api/songs.service';
import { SongEditorTasksService } from '../../../core/catalog/song-editor-tasks.service';

interface PreviewLine {
  time: string;
  text: string;
}

interface RankedCandidate extends LyricsProviderCandidate {
  _key: string;
  _score: number[];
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
  if (value.endsWith('ms')) {
    const n = parseFloat(value.slice(0, -2));
    return Number.isFinite(n) ? n / 1000 : 0;
  }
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

function parsePreviewLines(candidate: LyricsProviderCandidate | null): PreviewLine[] {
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
      // Fall through to LRC fallback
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

function compareScoresDesc(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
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
    LucideSquare,
    LucideTrash2,
    LucideUpload,
  ],
  templateUrl: './lyrics-files-panel.html',
  styleUrl: './lyrics-files-panel.scss',
})
export class LyricsFilesPanel {
  readonly song = input.required<SongManifest>();
  readonly changed = output<SongManifest | null>();
  readonly busyChange = output<boolean>();

  private readonly songsService = inject(SongsService);
  private readonly tasks = inject(SongEditorTasksService);
  private readonly destroyRef = inject(DestroyRef);

  readonly busy = computed(() => this.tasks.isTaskRunning(this.song(), 'lyrics-write'));
  readonly autoSyncing = computed(() => this.tasks.isTaskRunning(this.song(), 'lyrics-sync'));
  readonly reconcilingMidi = computed(() => this.tasks.isTaskRunning(this.song(), 'lyrics-reflow'));
  readonly over = signal(false);
  readonly searching = signal(false);
  readonly searchCompleted = signal(0);
  readonly searchTotal = signal(0);
  readonly savingOffset = signal(false);
  readonly notFound = signal(false);
  readonly fetchMode = signal<LyricsFetchMode>('auto');
  readonly candidates = signal<RankedCandidate[]>([]);
  readonly expandedKey = signal<string | null>(null);
  readonly applyingKey = signal<string | null>(null);
  readonly error = signal('');

  readonly previewLines = computed(() => {
    const key = this.expandedKey();
    if (!key) return [];
    const match = this.candidates().find((c) => c._key === key) ?? null;
    return parsePreviewLines(match);
  });

  readonly isMidiOnly = computed(() => this.song().is_midi_only === true);
  readonly hasMidiKaraoke = computed(
    () => Boolean(this.song().has_midi_karaoke || this.song().is_midi_only),
  );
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

  private syncedSongKey = '';
  private searchAbort: AbortController | null = null;
  private searchSeq = 0;
  private destroyed = false;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.abortSearch();
    });

    effect(() => {
      this.busyChange.emit(
        this.busy() ||
          this.searching() ||
          this.savingOffset() ||
          this.autoSyncing() ||
          this.reconcilingMidi(),
      );
    });

    effect(() => {
      const current = this.song();
      const key = `${current.artist}\u0000${current.album}\u0000${current.title}`;
      if (key === this.syncedSongKey) return;
      this.syncedSongKey = key;
      untracked(() => {
        this.abortSearch();
        this.candidates.set([]);
        this.expandedKey.set(null);
        this.applyingKey.set(null);
        this.notFound.set(false);
        this.error.set('');
      });
    });
  }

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
    if (this.busy() || this.destroyed) return;
    this.error.set('');
    try {
      const updated = await this.tasks.deleteLyrics(this.song());
      if (this.destroyed) return;
      this.candidates.set([]);
      this.expandedKey.set(null);
      this.changed.emit(updated);
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not remove lyrics.'));
    }
  }

  stopSearch(): void {
    this.abortSearch();
    this.searching.set(false);
  }

  async refetch(): Promise<void> {
    if (this.busy() || this.searching()) return;
    this.abortSearch();
    const seq = ++this.searchSeq;
    const controller = new AbortController();
    this.searchAbort = controller;

    this.searching.set(true);
    this.searchCompleted.set(0);
    this.searchTotal.set(0);
    this.notFound.set(false);
    this.error.set('');
    this.candidates.set([]);
    this.expandedKey.set(null);

    try {
      await this.songsService.streamRefetchSongLyrics(
        this.song(),
        this.fetchMode(),
        (evt) => {
          if (seq !== this.searchSeq) return;
          if (evt.type === 'start') {
            this.searchTotal.set(evt.total);
            return;
          }
          if (evt.type === 'progress') {
            this.searchCompleted.set(evt.completed);
            this.searchTotal.set(evt.total);
            return;
          }
          if (evt.type === 'candidate') {
            this.searchCompleted.set(evt.completed);
            this.searchTotal.set(evt.total);
            const c = evt.candidate;
            const key = `${c.provider_id || c.provider}:${c.format}:${c.level}`;
            const score = evt.score ?? [
              c.level === 'word' ? 3 : 1,
              c.is_duet ? 1 : 0,
              0,
              c.line_count ?? 0,
            ];
            this.candidates.update((list) => {
              const filtered = list.filter((item) => item._key !== key);
              return [...filtered, { ...c, _key: key, _score: score }].sort((a, b) =>
                compareScoresDesc(a._score, b._score),
              );
            });
            return;
          }
          if (evt.type === 'done') {
            this.searchCompleted.set(evt.completed);
            this.searchTotal.set(evt.total);
          }
        },
        controller.signal,
      );

      if (seq === this.searchSeq && this.candidates().length === 0) {
        this.notFound.set(true);
      }
    } catch (err) {
      if (seq === this.searchSeq && !controller.signal.aborted) {
        this.error.set(this.extractError(err, 'Could not search lyrics providers.'));
      }
    } finally {
      if (this.searchAbort === controller) {
        this.searchAbort = null;
      }
      if (seq === this.searchSeq) {
        this.searching.set(false);
      }
    }
  }

  togglePreview(key: string): void {
    this.expandedKey.update((cur) => (cur === key ? null : key));
  }

  discardCandidates(): void {
    this.abortSearch();
    this.searching.set(false);
    this.candidates.set([]);
    this.expandedKey.set(null);
  }

  async applyCandidate(cand: RankedCandidate): Promise<void> {
    if (!cand.content || !cand.format || this.busy() || this.destroyed) return;
    this.abortSearch();
    this.searching.set(false);
    this.applyingKey.set(cand._key);
    this.error.set('');
    try {
      const updated = await this.tasks.applyLyricsCandidate(
        this.song(),
        cand.format,
        cand.content,
        cand.provider,
      );
      if (this.destroyed) return;
      this.candidates.set([]);
      this.expandedKey.set(null);
      this.changed.emit(updated);
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not apply lyrics.'));
    } finally {
      if (!this.destroyed) this.applyingKey.set(null);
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
    if (
      !this.canAutoSync() ||
      this.autoSyncing() ||
      this.savingOffset() ||
      this.reconcilingMidi() ||
      this.destroyed
    ) {
      return;
    }
    this.error.set('');
    try {
      const res = await this.tasks.autoSyncLyrics(this.song());
      if (this.destroyed) return;
      if (res.applied) {
        this.changed.emit(res.song ?? null);
      }
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not auto-sync lyrics.'));
    }
  }

  async reconcileMidiLyrics(): Promise<void> {
    if (
      !this.hasMidiKaraoke() ||
      this.reconcilingMidi() ||
      this.busy() ||
      this.autoSyncing() ||
      this.destroyed
    ) {
      return;
    }
    this.error.set('');
    try {
      const res = await this.tasks.reconcileMidiLyrics(this.song());
      if (this.destroyed) return;
      this.changed.emit(res.song ?? null);
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not align MIDI lyrics.'));
    }
  }

  private abortSearch(): void {
    this.searchSeq++;
    if (this.searchAbort) {
      this.searchAbort.abort();
      this.searchAbort = null;
    }
  }

  private async saveOffset(targetMs: number): Promise<void> {
    if (this.savingOffset() || this.destroyed) return;
    this.savingOffset.set(true);
    this.error.set('');
    try {
      const res = await firstValueFrom(this.songsService.saveLyricsTiming(this.song(), targetMs));
      if (this.destroyed) return;
      this.changed.emit(res.song ?? null);
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not update lyrics timing.'));
    } finally {
      if (!this.destroyed) this.savingOffset.set(false);
    }
  }

  private async uploadFile(file: File): Promise<void> {
    if (this.busy() || this.destroyed) return;
    if (!ALLOWED_EXT.test(file.name)) {
      this.error.set('Upload a .lrc, .ttml, .srt, or .vtt file.');
      return;
    }
    if (file.size > MAX_LYRICS_BYTES) {
      this.error.set('Lyrics file must be 5 MB or smaller.');
      return;
    }

    this.error.set('');
    try {
      const updated = await this.tasks.uploadLyricsFile(this.song(), file);
      if (this.destroyed) return;
      this.candidates.set([]);
      this.expandedKey.set(null);
      this.changed.emit(updated);
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not upload lyrics.'));
    }
  }

  private extractError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      return err.error?.detail || err.message || fallback;
    }
    return err instanceof Error ? err.message : fallback;
  }
}