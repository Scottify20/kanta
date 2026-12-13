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
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideImage,
  LucideRefreshCw,
  LucideSearch,
  LucideTrash2,
  LucideUpload,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';

import { InfoTip } from '../../ui/info-tip/info-tip';
import { Tooltip } from '../../directives/tooltip.directive';
import { songCover } from '../../../core/catalog/catalog.service';
import {
  CoverCandidate,
  SongManifest,
  SongsService,
  songAlbum,
  songArtist,
  songTitle,
} from '../../../core/api/songs.service';
import { sizedImageUrl } from '../../util/image-url';
import { SongEditorTasksService } from '../../../core/catalog/song-editor-tasks.service';

const MAX_COVER_BYTES = 20 * 1024 * 1024;

type CoverCandidateWithDims = CoverCandidate & {
  width?: number | null;
  height?: number | null;
};

@Component({
  selector: 'app-cover-drop-zone',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    InfoTip,
    Tooltip,
    LucideCheck,
    LucideImage,
    LucideRefreshCw,
    LucideSearch,
    LucideTrash2,
    LucideUpload,
  ],
  templateUrl: './cover-drop-zone.html',
  styleUrl: './cover-drop-zone.scss',
})
export class CoverDropZone {
  readonly song = input.required<SongManifest>();
  readonly changed = output<SongManifest | null>();
  readonly busyChange = output<boolean>();

  private readonly songsService = inject(SongsService);
  private readonly tasks = inject(SongEditorTasksService);
  private readonly destroyRef = inject(DestroyRef);

  readonly busy = computed(() => this.tasks.isTaskRunning(this.song(), 'cover'));
  readonly over = signal(false);
  readonly error = signal('');
  readonly dimensions = signal<string | null>(null);
  private readonly coverVersion = signal(0);

  // Online cover search state (preserved across tab switches)
  readonly queryArtist = signal('');
  readonly queryAlbum = signal('');
  readonly queryTitle = signal('');
  readonly searching = signal(false);
  readonly searched = signal(false);
  readonly candidates = signal<CoverCandidateWithDims[]>([]);
  readonly candidateDims = signal<Record<string, string>>({});
  readonly applyingUrl = signal<string | null>(null);
  readonly searchError = signal('');

  readonly displayAlbumOrTitle = computed(() => {
    const s = this.song();
    const album = songAlbum(s);
    const low = album.toLowerCase();
    return low && low !== 'unknown album' && low !== 'midi karaoke' ? album : songTitle(s);
  });

  readonly rawCoverUrl = computed(() => {
    const raw = songCover(this.song());
    if (!raw) return null;
    const v = this.coverVersion();
    if (!v) return raw;
    return raw.includes('?') ? `${raw}&_v=${v}` : `${raw}?_v=${v}`;
  });

  readonly coverUrl = computed(() => {
    const raw = songCover(this.song());
    if (!raw) return null;
    const sized = sizedImageUrl(raw, 512);
    if (!sized) return null;
    const v = this.coverVersion();
    if (!v) return sized;
    return sized.includes('?') ? `${sized}&_v=${v}` : `${sized}?_v=${v}`;
  });

  readonly hasCover = computed(
    () => Boolean(this.song().cover_url || this.song().covers?.length),
  );

  private syncedSongKey = '';
  private destroyed = false;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
    });

    effect(() => {
      this.busyChange.emit(this.busy() || this.searching());
    });

    effect(() => {
      const current = this.song();
      const key = `${current.artist}\u0000${current.album}\u0000${current.title}`;
      if (key === this.syncedSongKey) return;
      this.syncedSongKey = key;
      untracked(() => {
        const artist = songArtist(current);
        const album = songAlbum(current);
        const albumLower = album.toLowerCase();
        this.queryArtist.set(artist.toLowerCase() === 'unknown artist' ? '' : artist);
        this.queryAlbum.set(
          albumLower === 'unknown album' || albumLower === 'midi karaoke' ? '' : album,
        );
        this.queryTitle.set(songTitle(current));
        this.candidates.set([]);
        this.candidateDims.set({});
        this.searched.set(false);
        this.searchError.set('');
        this.error.set('');
        this.dimensions.set(null);
        this.coverVersion.set(0);
      });
    });

    // Probe the full-resolution stored cover for true dimensions instead of the 512px preview.
    effect((onCleanup) => {
      const fullUrl = this.rawCoverUrl();
      if (!fullUrl) {
        this.dimensions.set(null);
        return;
      }
      if (typeof Image === 'undefined') return;
      let cancelled = false;
      const probe = new Image();
      probe.decoding = 'async';
      probe.onload = () => {
        if (!cancelled && probe.naturalWidth > 0 && probe.naturalHeight > 0) {
          this.dimensions.set(`${probe.naturalWidth} × ${probe.naturalHeight}`);
        }
      };
      probe.src = fullUrl;
      onCleanup(() => {
        cancelled = true;
      });
    });
  }

  candidateResolution(item: CoverCandidateWithDims): string | null {
    if (item.width && item.height) return `${item.width} × ${item.height}`;
    return this.candidateDims()[item.url] ?? null;
  }

  onCandidateImageLoad(item: CoverCandidateWithDims, event: Event): void {
    if (item.width && item.height) return;
    const img = event.target as HTMLImageElement | null;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      this.candidateDims.update((map) => ({
        ...map,
        [item.url]: `${img.naturalWidth} × ${img.naturalHeight}`,
      }));
    }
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
    if (this.busy() || !this.hasCover() || this.destroyed) return;
    this.error.set('');
    try {
      const updated = await this.tasks.deleteCover(this.song());
      if (this.destroyed) return;
      this.dimensions.set(null);
      this.coverVersion.set(Date.now());
      this.changed.emit(updated);
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not remove cover.'));
    }
  }

  async searchOnline(): Promise<void> {
    if (this.searching() || this.destroyed) return;
    const artist = this.queryArtist().trim();
    const album = this.queryAlbum().trim();
    const title = this.queryTitle().trim();
    if (!artist && !album && !title) {
      this.searchError.set('Enter at least an artist, album, or title.');
      return;
    }

    this.searching.set(true);
    this.searchError.set('');
    try {
      const { candidates } = await firstValueFrom(
        this.songsService.searchSongCovers(this.song(), {
          artist,
          album,
          title,
          limit: 12,
        }),
      );
      if (this.destroyed) return;
      this.candidateDims.set({});
      this.candidates.set((candidates ?? []) as CoverCandidateWithDims[]);
      this.searched.set(true);
    } catch (err) {
      if (this.destroyed) return;
      this.searchError.set(this.extractError(err, 'Cover search failed.'));
    } finally {
      if (!this.destroyed) this.searching.set(false);
    }
  }

  async applyCandidate(candidate: CoverCandidateWithDims): Promise<void> {
    if (this.busy() || this.applyingUrl() || this.destroyed) return;
    this.applyingUrl.set(candidate.url);
    this.searchError.set('');
    this.error.set('');
    try {
      const updated = await this.tasks.applyCoverUrl(
        this.song(),
        candidate.url,
        candidate.source,
      );
      if (this.destroyed) return;
      this.dimensions.set(null);
      this.coverVersion.set(Date.now());
      this.changed.emit(updated);
    } catch (err) {
      if (this.destroyed) return;
      this.searchError.set(this.extractError(err, 'Could not apply selected cover.'));
    } finally {
      if (!this.destroyed) this.applyingUrl.set(null);
    }
  }

  private async uploadFile(file: File): Promise<void> {
    if (this.busy() || this.destroyed) return;
    if (!file.type.startsWith('image/')) {
      this.error.set('Choose a valid image file (JPG, PNG, or WebP).');
      return;
    }
    if (file.size > MAX_COVER_BYTES) {
      this.error.set('Image must be 20 MB or smaller.');
      return;
    }

    this.error.set('');
    try {
      const updated = await this.tasks.uploadCoverFile(this.song(), file);
      if (this.destroyed) return;
      this.dimensions.set(null);
      this.coverVersion.set(Date.now());
      this.changed.emit(updated);
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not upload cover.'));
    }
  }

  private extractError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      return err.error?.detail || err.message || fallback;
    }
    return err instanceof Error ? err.message : fallback;
  }
}