import { signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { PAGE_SIZE, PagedSongsQuery, SongRef, songKey } from './catalog.models';
import {
  AlbumSummary,
  ArtistSummary,
  GenreSummary,
  SongManifest,
  SongsPageParams,
  SongsService,
} from '../api/songs.service';

interface PagedBucket<T> {
  total: number;
  initialized: boolean;
  items: Map<number, T>;
  loadedPages: Set<number>;
  inflightPages: Set<number>;
}

const PREFETCH_TRIGGER_RATIO = 0.6;
/** 3 * PAGE_SIZE = 450 items per request (stays under backend's 500-item page limit while aligning on page boundaries). */
const MAX_BATCH_PAGES = 3;
const BATCH_FETCH_CONCURRENCY = 4;

export class CatalogPagedStore {
  readonly pagedVersion = signal(0);
  readonly loadingPage = signal(false);
  readonly knownSongs = signal(new Map<string, SongManifest>());

  private readonly songBuckets = new Map<string, PagedBucket<SongManifest>>();
  private readonly albumBuckets = new Map<string, PagedBucket<AlbumSummary>>();
  private readonly artistBuckets = new Map<string, PagedBucket<ArtistSummary>>();
  private readonly genreBuckets = new Map<string, PagedBucket<GenreSummary>>();
  private readonly groupSongsCache = new Map<string, SongManifest[]>();
  private readonly groupSongsInflight = new Map<string, Promise<SongManifest[]>>();
  private activePageRequests = 0;
  private generation = 0;

  constructor(
    private readonly songsService: SongsService,
    private readonly onScanningHint?: (scanning: boolean) => void,
  ) {}

  songsQueryKey(q: PagedSongsQuery): string {
    const minH = q.singerMinHz ? Math.round(q.singerMinHz * 10) : 0;
    const maxH = q.singerMaxHz ? Math.round(q.singerMaxHz * 10) : 0;
    const tessMaxH = q.singerTessituraMaxHz ? Math.round(q.singerTessituraMaxHz * 10) : 0;
    const lang = q.language?.trim().toLowerCase() || 'all';
    return `${q.sort}|${q.lyricsFilter}|${q.sourceFilter}|${lang}|${minH}|${maxH}|${tessMaxH}`;
  }

  seedDefaultSongsPage(total: number, items: readonly SongManifest[]): void {
    this.clear();
    const defaultKey = this.songsQueryKey({
      sort: 'az',
      lyricsFilter: 'all',
      sourceFilter: 'all',
    });
    const bucket = this.getOrCreateBucket(this.songBuckets, defaultKey);
    bucket.total = total;
    bucket.initialized = true;
    bucket.loadedPages.add(0);
    items.forEach((song, idx) => bucket.items.set(idx, song));
    this.mergeKnownSongs(items);
    this.pagedVersion.update((v) => v + 1);
  }

  getSongsMeta(query: PagedSongsQuery): { total: number; initialized: boolean } {
    this.pagedVersion();
    return this.bucketMeta(this.songBuckets.get(this.songsQueryKey(query)));
  }

  getSongsSlice(query: PagedSongsQuery, start: number, end: number): SongManifest[] {
    this.pagedVersion();
    return this.bucketSlice(this.songBuckets.get(this.songsQueryKey(query)), start, end);
  }

  getLoadedSongAt(query: PagedSongsQuery, index: number): SongManifest | undefined {
    return this.songBuckets.get(this.songsQueryKey(query))?.items.get(index);
  }

  getLoadedSongsAtIndices(query: PagedSongsQuery, indices: Iterable<number>): SongManifest[] {
    return this.collectLoadedAtIndices(this.songBuckets.get(this.songsQueryKey(query)), indices);
  }

  loadSongsAtIndices(
    query: PagedSongsQuery,
    indices: readonly number[],
  ): Promise<SongManifest[]> {
    const bucket = this.getOrCreateBucket(this.songBuckets, this.songsQueryKey(query));
    return this.loadBucketAtIndices(
      bucket,
      indices,
      async (offset, limit) => {
        const params: SongsPageParams = {
          offset,
          limit,
          sort: query.sort,
          lyrics_filter: query.lyricsFilter,
          source_filter: query.sourceFilter,
          language: query.language,
          singer_min_hz: query.singerMinHz,
          singer_max_hz: query.singerMaxHz,
          singer_tessitura_max_hz: query.singerTessituraMaxHz,
        };
        const res = await firstValueFrom(this.songsService.getSongsPage(params));
        if (res.items.length) this.mergeKnownSongs(res.items);
        if (res.scanning) this.onScanningHint?.(true);
        return { total: res.total, offset: res.offset, items: res.items };
      },
    );
  }

  isSongsWindowLoading(query: PagedSongsQuery, start: number, end: number): boolean {
    this.pagedVersion();
    return this.isWindowPending(this.songBuckets.get(this.songsQueryKey(query)), start, end);
  }

  ensureSongsWindow(query: PagedSongsQuery, start: number, end: number): void {
    const bucket = this.getOrCreateBucket(this.songBuckets, this.songsQueryKey(query));
    this.fetchPages(bucket, start, end, (page, background, gen) => {
      const params: SongsPageParams = {
        offset: page * PAGE_SIZE,
        limit: PAGE_SIZE,
        sort: query.sort,
        lyrics_filter: query.lyricsFilter,
        source_filter: query.sourceFilter,
        language: query.language,
        singer_min_hz: query.singerMinHz,
        singer_max_hz: query.singerMaxHz,
        singer_tessitura_max_hz: query.singerTessituraMaxHz,
      };
      this.songsService.getSongsPage(params).subscribe({
        next: (res) => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((song, idx) => bucket.items.set(res.offset + idx, song));
          this.mergeKnownSongs(res.items);
          if (res.scanning) this.onScanningHint?.(true);
          this.pagedVersion.update((v) => v + 1);
          if (!background) this.trackPageRequest(-1);
        },
        error: () => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          if (!background) this.trackPageRequest(-1);
        },
      });
    });
  }

  getAlbumsMeta(sort: string): { total: number; initialized: boolean } {
    this.pagedVersion();
    return this.bucketMeta(this.albumBuckets.get(sort));
  }

  getAlbumsSlice(sort: string, start: number, end: number): AlbumSummary[] {
    this.pagedVersion();
    return this.bucketSlice(this.albumBuckets.get(sort), start, end);
  }

  getLoadedAlbumsAtIndices(sort: string, indices: Iterable<number>): AlbumSummary[] {
    return this.collectLoadedAtIndices(this.albumBuckets.get(sort), indices);
  }

  loadAlbumsAtIndices(sort: string, indices: readonly number[]): Promise<AlbumSummary[]> {
    const bucket = this.getOrCreateBucket(this.albumBuckets, sort);
    return this.loadBucketAtIndices(bucket, indices, async (offset, limit) => {
      const res = await firstValueFrom(this.songsService.getAlbumsPage(offset, limit, sort));
      if (res.scanning) this.onScanningHint?.(true);
      return { total: res.total, offset: res.offset, items: res.items };
    });
  }

  isAlbumsWindowLoading(sort: string, start: number, end: number): boolean {
    this.pagedVersion();
    return this.isWindowPending(this.albumBuckets.get(sort), start, end);
  }

  ensureAlbumsWindow(sort: string, start: number, end: number): void {
    const bucket = this.getOrCreateBucket(this.albumBuckets, sort);
    this.fetchPages(bucket, start, end, (page, background, gen) => {
      this.songsService.getAlbumsPage(page * PAGE_SIZE, PAGE_SIZE, sort).subscribe({
        next: (res) => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((item, idx) => bucket.items.set(res.offset + idx, item));
          if (res.scanning) this.onScanningHint?.(true);
          this.pagedVersion.update((v) => v + 1);
          if (!background) this.trackPageRequest(-1);
        },
        error: () => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          if (!background) this.trackPageRequest(-1);
        },
      });
    });
  }

  getArtistsMeta(sort: string): { total: number; initialized: boolean } {
    this.pagedVersion();
    return this.bucketMeta(this.artistBuckets.get(sort));
  }

  getArtistsSlice(sort: string, start: number, end: number): ArtistSummary[] {
    this.pagedVersion();
    return this.bucketSlice(this.artistBuckets.get(sort), start, end);
  }

  getLoadedArtistsAtIndices(sort: string, indices: Iterable<number>): ArtistSummary[] {
    return this.collectLoadedAtIndices(this.artistBuckets.get(sort), indices);
  }

  loadArtistsAtIndices(sort: string, indices: readonly number[]): Promise<ArtistSummary[]> {
    const bucket = this.getOrCreateBucket(this.artistBuckets, sort);
    return this.loadBucketAtIndices(bucket, indices, async (offset, limit) => {
      const res = await firstValueFrom(this.songsService.getArtistsPage(offset, limit, sort));
      if (res.scanning) this.onScanningHint?.(true);
      return { total: res.total, offset: res.offset, items: res.items };
    });
  }

  isArtistsWindowLoading(sort: string, start: number, end: number): boolean {
    this.pagedVersion();
    return this.isWindowPending(this.artistBuckets.get(sort), start, end);
  }

  ensureArtistsWindow(sort: string, start: number, end: number): void {
    const bucket = this.getOrCreateBucket(this.artistBuckets, sort);
    this.fetchPages(bucket, start, end, (page, background, gen) => {
      this.songsService.getArtistsPage(page * PAGE_SIZE, PAGE_SIZE, sort).subscribe({
        next: (res) => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((item, idx) => bucket.items.set(res.offset + idx, item));
          if (res.scanning) this.onScanningHint?.(true);
          this.pagedVersion.update((v) => v + 1);
          if (!background) this.trackPageRequest(-1);
        },
        error: () => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          if (!background) this.trackPageRequest(-1);
        },
      });
    });
  }

  getGenresMeta(sort: string): { total: number; initialized: boolean } {
    this.pagedVersion();
    return this.bucketMeta(this.genreBuckets.get(sort));
  }

  getGenresSlice(sort: string, start: number, end: number): GenreSummary[] {
    this.pagedVersion();
    return this.bucketSlice(this.genreBuckets.get(sort), start, end);
  }

  getLoadedGenresAtIndices(sort: string, indices: Iterable<number>): GenreSummary[] {
    return this.collectLoadedAtIndices(this.genreBuckets.get(sort), indices);
  }

  loadGenresAtIndices(sort: string, indices: readonly number[]): Promise<GenreSummary[]> {
    const bucket = this.getOrCreateBucket(this.genreBuckets, sort);
    return this.loadBucketAtIndices(bucket, indices, async (offset, limit) => {
      const res = await firstValueFrom(this.songsService.getGenresPage(offset, limit, sort));
      if (res.scanning) this.onScanningHint?.(true);
      return { total: res.total, offset: res.offset, items: res.items };
    });
  }

  isGenresWindowLoading(sort: string, start: number, end: number): boolean {
    this.pagedVersion();
    return this.isWindowPending(this.genreBuckets.get(sort), start, end);
  }

  ensureGenresWindow(sort: string, start: number, end: number): void {
    const bucket = this.getOrCreateBucket(this.genreBuckets, sort);
    this.fetchPages(bucket, start, end, (page, background, gen) => {
      this.songsService.getGenresPage(page * PAGE_SIZE, PAGE_SIZE, sort).subscribe({
        next: (res) => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((item, idx) => bucket.items.set(res.offset + idx, item));
          if (res.scanning) this.onScanningHint?.(true);
          this.pagedVersion.update((v) => v + 1);
          if (!background) this.trackPageRequest(-1);
        },
        error: () => {
          if (gen !== this.generation) return;
          bucket.inflightPages.delete(page);
          if (!background) this.trackPageRequest(-1);
        },
      });
    });
  }

  getCachedGroupSongs(kind: 'album' | 'artist' | 'genre', key: string): SongManifest[] | null {
    this.pagedVersion();
    return this.groupSongsCache.get(`${kind}:${key}`) ?? null;
  }

  async loadGroupSongs(
    kind: 'album' | 'artist' | 'genre',
    key: string,
    force = false,
  ): Promise<SongManifest[]> {
    const cacheKey = `${kind}:${key}`;
    if (!force) {
      const hit = this.groupSongsCache.get(cacheKey);
      if (hit) return hit;
      const existing = this.groupSongsInflight.get(cacheKey);
      if (existing) return existing;
    }

    const req = firstValueFrom(this.songsService.getGroupSongs(kind, key))
      .then((songs) => {
        this.groupSongsCache.set(cacheKey, songs);
        this.mergeKnownSongs(songs);
        this.pagedVersion.update((v) => v + 1);
        return songs;
      })
      .finally(() => {
        if (this.groupSongsInflight.get(cacheKey) === req) {
          this.groupSongsInflight.delete(cacheKey);
        }
      });
    this.groupSongsInflight.set(cacheKey, req);
    return req;
  }

  mergeKnownSongs(list: readonly SongManifest[]): void {
    if (!list.length) return;
    this.knownSongs.update((cur) => {
      const next = new Map(cur);
      for (const song of list) {
        next.set(songKey(song), song);
      }
      return next;
    });
  }

  replaceSongsBatch(
    pairs: readonly { previous: SongRef; updated: SongManifest }[],
    byOldKey: ReadonlyMap<string, SongManifest>,
    facetsDirty: boolean,
  ): void {
    this.knownSongs.update((cur) => {
      const next = new Map(cur);
      for (const { previous, updated } of pairs) {
        next.delete(songKey(previous));
        next.set(songKey(updated), updated);
      }
      return next;
    });

    for (const bucket of this.songBuckets.values()) {
      for (const [idx, song] of bucket.items.entries()) {
        const replacement = byOldKey.get(songKey(song));
        if (replacement) bucket.items.set(idx, replacement);
      }
    }

    if (facetsDirty) {
      this.albumBuckets.clear();
      this.artistBuckets.clear();
      this.genreBuckets.clear();
      this.groupSongsCache.clear();
    } else {
      for (const [gKey, list] of this.groupSongsCache.entries()) {
        let hit = false;
        const nextList = list.map((song) => {
          const replacement = byOldKey.get(songKey(song));
          if (!replacement) return song;
          hit = true;
          return replacement;
        });
        if (hit) this.groupSongsCache.set(gKey, nextList);
      }
    }
    this.pagedVersion.update((v) => v + 1);
  }

  patchSong(key: string, patch: Partial<SongManifest>): void {
    let changed = false;
    this.knownSongs.update((cur) => {
      const existing = cur.get(key);
      if (!existing) return cur;
      changed = true;
      const next = new Map(cur);
      next.set(key, { ...existing, ...patch });
      return next;
    });
    for (const bucket of this.songBuckets.values()) {
      for (const [idx, song] of bucket.items.entries()) {
        if (songKey(song) === key) {
          bucket.items.set(idx, { ...song, ...patch });
          changed = true;
        }
      }
    }
    for (const [gKey, list] of this.groupSongsCache.entries()) {
      if (list.some((s) => songKey(s) === key)) {
        this.groupSongsCache.set(
          gKey,
          list.map((s) => (songKey(s) === key ? { ...s, ...patch } : s)),
        );
        changed = true;
      }
    }
    if (changed) this.pagedVersion.update((v) => v + 1);
  }

  deleteKnownKeys(keys: ReadonlySet<string>): void {
    this.knownSongs.update((cur) => {
      const next = new Map(cur);
      for (const k of keys) next.delete(k);
      return next;
    });
  }

  promoteCleanup(oldMidiKey: string, studioKey: string, updatedStudio: SongManifest): void {
    this.knownSongs.update((cur) => {
      const next = new Map(cur);
      next.delete(oldMidiKey);
      next.set(studioKey, updatedStudio);
      return next;
    });
    this.clear();
  }

  clear(): void {
    this.generation++;
    this.activePageRequests = 0;
    this.loadingPage.set(false);
    this.songBuckets.clear();
    this.albumBuckets.clear();
    this.artistBuckets.clear();
    this.genreBuckets.clear();
    this.groupSongsCache.clear();
    this.pagedVersion.update((v) => v + 1);
  }

  private collectLoadedAtIndices<T>(
    bucket: PagedBucket<T> | undefined,
    indices: Iterable<number>,
  ): T[] {
    if (!bucket) return [];
    const sorted = [...new Set(indices)].filter((i) => i >= 0).sort((a, b) => a - b);
    const out: T[] = [];
    for (const idx of sorted) {
      const item = bucket.items.get(idx);
      if (item !== undefined) out.push(item);
    }
    return out;
  }

  private async loadBucketAtIndices<T>(
    bucket: PagedBucket<T>,
    indices: readonly number[],
    fetchRange: (
      offset: number,
      limit: number,
    ) => Promise<{ total: number; offset: number; items: readonly T[] }>,
  ): Promise<T[]> {
    const sorted = [...new Set(indices)]
      .filter((i) => Number.isInteger(i) && i >= 0 && (!bucket.initialized || i < bucket.total))
      .sort((a, b) => a - b);
    if (!sorted.length) return [];

    const missingPagesSet = new Set<number>();
    for (const idx of sorted) {
      if (!bucket.items.has(idx)) {
        missingPagesSet.add(Math.floor(idx / PAGE_SIZE));
      }
    }

    if (missingPagesSet.size > 0) {
      const missingPages = [...missingPagesSet].sort((a, b) => a - b);
      const chunks: { startPage: number; pageCount: number }[] = [];

      let runStart = missingPages[0];
      let runLen = 1;
      for (let i = 1; i < missingPages.length; i++) {
        const page = missingPages[i];
        if (page === runStart + runLen && runLen < MAX_BATCH_PAGES) {
          runLen++;
        } else {
          chunks.push({ startPage: runStart, pageCount: runLen });
          runStart = page;
          runLen = 1;
        }
      }
      chunks.push({ startPage: runStart, pageCount: runLen });

      const gen = this.generation;
      let cursor = 0;
      const runWorker = async (): Promise<void> => {
        while (cursor < chunks.length) {
          const chunk = chunks[cursor++];
          const offset = chunk.startPage * PAGE_SIZE;
          const limit = chunk.pageCount * PAGE_SIZE;
          const res = await fetchRange(offset, limit);
          if (gen !== this.generation) return;
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((item, idx) => bucket.items.set(res.offset + idx, item));
          for (let p = 0; p < chunk.pageCount; p++) {
            bucket.loadedPages.add(chunk.startPage + p);
          }
        }
      };

      const workerCount = Math.min(BATCH_FETCH_CONCURRENCY, chunks.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      if (gen === this.generation) {
        this.pagedVersion.update((v) => v + 1);
      }
    }

    const out: T[] = [];
    for (const idx of sorted) {
      const item = bucket.items.get(idx);
      if (item !== undefined) out.push(item);
    }
    return out;
  }

  private getOrCreateBucket<T>(map: Map<string, PagedBucket<T>>, key: string): PagedBucket<T> {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        total: 0,
        initialized: false,
        items: new Map(),
        loadedPages: new Set(),
        inflightPages: new Set(),
      };
      map.set(key, bucket);
    }
    return bucket;
  }

  private bucketMeta<T>(bucket: PagedBucket<T> | undefined): { total: number; initialized: boolean } {
    return bucket
      ? { total: bucket.total, initialized: bucket.initialized }
      : { total: 0, initialized: false };
  }

  private bucketSlice<T>(bucket: PagedBucket<T> | undefined, start: number, end: number): T[] {
    if (!bucket) return [];
    const out: T[] = [];
    for (let i = Math.max(0, start); i < end; i++) {
      const item = bucket.items.get(i);
      if (item) out.push(item);
    }
    return out;
  }

  private isWindowPending<T>(
    bucket: PagedBucket<T> | undefined,
    start: number,
    end: number,
  ): boolean {
    if (!bucket || !bucket.initialized) return true;
    if (bucket.total === 0) return false;
    const clampedEnd = Math.min(bucket.total, Math.max(start + 1, end));
    const firstPage = Math.max(0, Math.floor(Math.max(0, start) / PAGE_SIZE));
    const lastPage = Math.max(firstPage, Math.floor(Math.max(0, clampedEnd - 1) / PAGE_SIZE));
    for (let page = firstPage; page <= lastPage; page++) {
      if (!bucket.loadedPages.has(page)) return true;
    }
    return false;
  }

  private fetchPages<T>(
    bucket: PagedBucket<T>,
    start: number,
    end: number,
    requestPage: (page: number, background: boolean, gen: number) => void,
  ): void {
    const gen = this.generation;
    const safeStart = Math.max(0, start);
    const safeEnd = Math.max(safeStart + 1, end);
    const firstPage = Math.floor(safeStart / PAGE_SIZE);
    const lastPage = Math.max(firstPage, Math.floor((safeEnd - 1) / PAGE_SIZE));

    for (let page = firstPage; page <= lastPage; page++) {
      if (bucket.loadedPages.has(page) || bucket.inflightPages.has(page)) continue;
      if (bucket.initialized && page * PAGE_SIZE >= bucket.total) continue;
      bucket.inflightPages.add(page);
      this.trackPageRequest(1);
      requestPage(page, false, gen);
    }

    // Quietly prefetch the next page when scrolling past 60% of the current page (or after page 0 warms).
    if (bucket.initialized) {
      const nextPage = lastPage + 1;
      const offsetInLastPage = safeEnd - lastPage * PAGE_SIZE;
      const shouldPrefetch =
        (lastPage === 0 || offsetInLastPage >= Math.floor(PAGE_SIZE * PREFETCH_TRIGGER_RATIO)) &&
        nextPage * PAGE_SIZE < bucket.total &&
        !bucket.loadedPages.has(nextPage) &&
        !bucket.inflightPages.has(nextPage);

      if (shouldPrefetch) {
        bucket.inflightPages.add(nextPage);
        requestPage(nextPage, true, gen);
      }
    }
  }

  private trackPageRequest(delta: number): void {
    this.activePageRequests = Math.max(0, this.activePageRequests + delta);
    this.loadingPage.set(this.activePageRequests > 0);
  }
}