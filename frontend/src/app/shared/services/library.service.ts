import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { QueueService } from '../../features/queue/data-access/queue.service';
import type { QueueItem } from '../../features/queue/interfaces/queue.models';
import { PlaylistsService } from './playlists.service';
import { SettingsService } from './settings.service';
import { ToastService } from './toast.service';
import {
  AlbumSummary,
  ArtistSummary,
  GenreSummary,
  SongManifest,
  SongsPageParams,
  SongsService,
  hasVocalRange,
  hasVocalStem,
  songAlbum,
  songArtist,
  songTitle,
} from './songs.service';
import type { LibraryTab, LyricsFilter, SortMode } from '../../features/library/data/library-entries';
import {
  DEFAULT_ARTIST_DELIMITER_LIST,
  DEFAULT_GENRE_DELIMITER_LIST,
  metadataValueKey,
  splitMetadataValues,
} from '../util/metadata-delimiters';
import { readCachedSongs, writeCachedSongs } from '../util/library-cache';

export type ProcessingQueueMap = Map<string, QueueItem>;

export interface SongRef {
  artist: string;
  album: string;
  title: string;
  is_duet?: boolean;
}

export interface AlbumEntry {
  key: string;
  artist: string;
  album: string;
  displayArtist: string;
  displayAlbum: string;
  coverUrl: string | null;
  songs: SongManifest[];
}

export interface ArtistEntry {
  key: string;
  artist: string;
  displayArtist: string;
  coverUrl: string | null;
  albums: AlbumEntry[];
  songs: SongManifest[];
}

export interface GenreEntry {
  key: string;
  displayGenre: string;
  coverUrls: string[];
  songs: SongManifest[];
}

export interface SearchHit {
  kind: 'song' | 'album' | 'artist' | 'playlist';
  key: string;
  title: string;
  subtitle: string;
  coverUrl: string | null;
  songs: SongManifest[];
  songCount?: number;
  artistRaw?: string;
  playlistId?: string;
}

export interface PagedSongsQuery {
  sort: string;
  lyricsFilter: string;
  sourceFilter: string;
  singerMinHz?: number | null;
  singerMaxHz?: number | null;
}

interface PagedBucket<T> {
  total: number;
  initialized: boolean;
  items: Map<number, T>;
  loadedPages: Set<number>;
  inflightPages: Set<number>;
}

/** Above this threshold, the catalog switches automatically to SQLite windowed pagination + FTS5 search. */
export const PAGED_MODE_THRESHOLD = 2000;
const PAGE_SIZE = 150;

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

export const songKey = (song: SongRef): string => `${song.artist}\u0000${song.album}\u0000${song.title}`;
export const songCover = (song: SongManifest): string | null =>
  song.cover_url
  ?? (song.covers.find((cover) => /\.(?:jpe?g|png|webp|gif|bmp|avif|svg)$/i.test(cover.name)) ?? song.covers[0])?.url
  ?? null;

const hasCompleteStems = (song: SongManifest): boolean =>
  song.stems.some((f) => /\(vocals\)\.[a-z0-9]+$/i.test(f.name)) &&
  song.stems.some((f) => /\(instrumental\)\.[a-z0-9]+$/i.test(f.name));

@Injectable({ providedIn: 'root' })
export class LibraryService {
  private readonly songsService = inject(SongsService);
  private readonly playlistsService = inject(PlaylistsService);
  private readonly settingsService = inject(SettingsService);
  private readonly queueService = inject(QueueService);
  private readonly toast = inject(ToastService);

  readonly songs = signal<SongManifest[]>([]);
  /** Automatically enabled when catalog size exceeds 2,000 songs to keep RAM & load times tiny at 100k+. */
  readonly pagedMode = signal(false);
  readonly totalSongsCount = signal(0);
  /** Bumped whenever any server-paged bucket or group-songs cache changes. */
  readonly pagedVersion = signal(0);
  readonly loadingPage = signal(false);

  private readonly knownSongs = signal(new Map() as Map<string, SongManifest>);
  readonly songByKey = computed(() => {
    if (!this.pagedMode()) {
      return new Map(this.songs().map((song) => [songKey(song), song]));
    }
    return this.knownSongs();
  });

  /** Live map of songs currently queued/processing in the separation pipeline, keyed by songKey(). */
  readonly processingByKey = signal(new Map() as ProcessingQueueMap);
  readonly loaded = signal(false);
  readonly loading = signal(false);
  readonly sorts = signal<Record<LibraryTab, SortMode>>({
    songs: 'az', genres: 'az', albums: 'az', artists: 'az', playlists: 'az',
  });
  readonly activeTab = signal<LibraryTab>('songs');
  readonly lyricsFilter = signal<LyricsFilter>('all');
  readonly pendingOpen = signal<string | null>(null);
  readonly refreshSeq = signal(0);

  private readonly songBuckets = new Map<string, PagedBucket<SongManifest>>();
  private readonly albumBuckets = new Map<string, PagedBucket<AlbumSummary>>();
  private readonly artistBuckets = new Map<string, PagedBucket<ArtistSummary>>();
  private readonly genreBuckets = new Map<string, PagedBucket<GenreSummary>>();
  private readonly groupSongsCache = new Map<string, SongManifest[]>();
  private readonly groupSongsInflight = new Map<string, Promise<SongManifest[]>>();

  private inflight: Promise<void> | null = null;
  private pendingForceReload = false;
  private readonly cacheHydration: Promise<void>;
  private vocalRangeAnalysisQueue: Promise<void> = Promise.resolve();
  private readonly vocalRangeRequests = new Map<string, Promise<SongManifest | null>>();
  private lastSeenCompletedSeq: number | null = null;
  private readonly knownTasksById = new Map<string, SongRef>();
  private activePageRequests = 0;

  constructor() {
    this.cacheHydration = this.hydrateFromCache();
    this.settingsService.getSettings().subscribe({
      next: (settings) => {
        this.settingsService.artistDelimiters.set(settings.artist_delimiters ?? DEFAULT_ARTIST_DELIMITER_LIST);
        this.settingsService.genreDelimiters.set(settings.genre_delimiters ?? DEFAULT_GENRE_DELIMITER_LIST);
      },
      error: (error: unknown) => console.error('Could not load metadata delimiters:', error),
    });

    this.queueService.queue$.subscribe((snapshot) => {
      const activeMap: ProcessingQueueMap = new Map();
      for (const item of snapshot.processing_queue ?? []) {
        this.knownTasksById.set(item.task_id, {
          artist: item.artist,
          album: item.album,
          title: item.title,
        });
        activeMap.set(songKey(item), item);
      }
      if (snapshot.current_task) {
        this.knownTasksById.set(snapshot.current_task.task_id, {
          artist: snapshot.current_task.artist,
          album: snapshot.current_task.album,
          title: snapshot.current_task.title,
        });
        activeMap.set(songKey(snapshot.current_task), snapshot.current_task);
      }
      this.processingByKey.set(activeMap);

      const seq = snapshot.completed_seq;
      if (typeof seq !== 'number') return;
      if (this.lastSeenCompletedSeq === null) {
        this.lastSeenCompletedSeq = seq;
        return;
      }
      if (seq > this.lastSeenCompletedSeq) {
        this.lastSeenCompletedSeq = seq;
        const completedId = snapshot.last_completed?.task_id;
        const target = completedId ? this.knownTasksById.get(completedId) : undefined;
        if (completedId) this.knownTasksById.delete(completedId);
        if (target) {
          void this.syncProcessedSongs([target]);
        } else {
          void this.load(true);
        }
      }
    });
  }

  private async hydrateFromCache(): Promise<void> {
    try {
      const cached = await readCachedSongs();
      if (cached?.length && cached.length <= PAGED_MODE_THRESHOLD && this.songs().length === 0) {
        this.songs.set(cached);
        this.totalSongsCount.set(cached.length);
      }
    } catch (error) {
      console.error('Could not read cached library:', error);
    }
  }

  readonly albums = computed<AlbumEntry[]>(() => {
    if (this.pagedMode()) return [];
    const groups = new Map<string, AlbumEntry>();
    for (const song of this.songs()) {
      const key = `${song.artist}\u0000${song.album}`;
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          key,
          artist: song.artist,
          album: song.album,
          displayArtist: songArtist(song),
          displayAlbum: songAlbum(song),
          coverUrl: null,
          songs: [],
        };
        groups.set(key, entry);
      }
      entry.songs.push(song);
      entry.coverUrl ??= songCover(song);
    }
    return [...groups.values()];
  });

  readonly artists = computed<ArtistEntry[]>(() => {
    if (this.pagedMode()) return [];
    const groups = new Map<string, ArtistEntry>();
    for (const album of this.albums()) {
      const albumsByArtist = new Map<string, AlbumEntry>();
      for (const song of album.songs) {
        for (const artistName of splitMetadataValues(songArtist(song), this.settingsService.artistDelimiters())) {
          const key = metadataValueKey(artistName);
          let entry = groups.get(key);
          if (!entry) {
            entry = { key, artist: song.artist, displayArtist: artistName, coverUrl: null, albums: [], songs: [] };
            groups.set(key, entry);
          }
          entry.songs.push(song);
          entry.coverUrl ??= songCover(song);

          let artistAlbum = albumsByArtist.get(key);
          if (!artistAlbum) {
            artistAlbum = { ...album, displayArtist: artistName, coverUrl: songCover(song), songs: [] };
            albumsByArtist.set(key, artistAlbum);
            entry.albums.push(artistAlbum);
          }
          artistAlbum.songs.push(song);
        }
      }
    }
    return [...groups.values()];
  });

  readonly genres = computed<GenreEntry[]>(() => {
    if (this.pagedMode()) return [];
    const grouped = new Map<string, { displayGenre: string; songs: SongManifest[] }>();
    const delimiters = this.settingsService.genreDelimiters();
    for (const song of this.songs()) {
      const labels = splitMetadataValues(song.genre, delimiters);
      for (const label of labels.length ? labels : ['Unknown genre']) {
        const key = metadataValueKey(label);
        const group = grouped.get(key);
        if (group) group.songs.push(song);
        else grouped.set(key, { displayGenre: label, songs: [song] });
      }
    }
    return [...grouped.entries()].map(([key, { displayGenre, songs }]) => ({
      key,
      displayGenre,
      coverUrls: [...new Set(songs.map(songCover).filter((cover): cover is string => !!cover))].slice(0, 4),
      songs,
    }));
  });

  private readonly index = computed(() => ({
    songs: this.songs().map((song) => ({
      song,
      text: normalize(`${songTitle(song)} ${songArtist(song)} ${songAlbum(song)}`),
      title: normalize(songTitle(song)),
    })),
    albums: this.albums().map((album) => ({
      album,
      text: normalize(`${album.displayAlbum} ${album.displayArtist}`),
      title: normalize(album.displayAlbum),
    })),
    artists: this.artists().map((artist) => ({
      artist,
      text: normalize(artist.displayArtist),
      title: normalize(artist.displayArtist),
    })),
  }));

  load(force = false): Promise<void> {
    if (this.loaded() && !force) return Promise.resolve();
    if (this.inflight) {
      if (force) this.pendingForceReload = true;
      return this.inflight;
    }

    this.inflight = this.runLoad().finally(() => {
      this.inflight = null;
      if (this.pendingForceReload) {
        this.pendingForceReload = false;
        void this.load(true);
      }
    });
    return this.inflight;
  }

  // ---------------------------------------------------------------------------
  // Server-Paged Windowed Accessors (used automatically when pagedMode() === true)
  // ---------------------------------------------------------------------------

  private songsQueryKey(q: PagedSongsQuery): string {
    const minH = q.singerMinHz ? Math.round(q.singerMinHz) : 0;
    const maxH = q.singerMaxHz ? Math.round(q.singerMaxHz) : 0;
    return `${q.sort}|${q.lyricsFilter}|${q.sourceFilter}|${minH}|${maxH}`;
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

  getPagedSongsMeta(query: PagedSongsQuery): { total: number; initialized: boolean } {
    this.pagedVersion();
    const bucket = this.songBuckets.get(this.songsQueryKey(query));
    return bucket
      ? { total: bucket.total, initialized: bucket.initialized }
      : { total: 0, initialized: false };
  }

  getPagedSongsSlice(query: PagedSongsQuery, start: number, end: number): SongManifest[] {
    this.pagedVersion();
    const bucket = this.songBuckets.get(this.songsQueryKey(query));
    if (!bucket) return [];
    const out: SongManifest[] = [];
    for (let i = Math.max(0, start); i < end; i++) {
      const item = bucket.items.get(i);
      if (item) out.push(item);
    }
    return out;
  }

  ensureSongsWindow(query: PagedSongsQuery, start: number, end: number): void {
    const key = this.songsQueryKey(query);
    const bucket = this.getOrCreateBucket(this.songBuckets, key);
    const firstPage = Math.max(0, Math.floor(Math.max(0, start) / PAGE_SIZE));
    const lastPage = Math.max(firstPage, Math.floor(Math.max(0, end) / PAGE_SIZE));

    for (let page = firstPage; page <= lastPage; page++) {
      if (bucket.loadedPages.has(page) || bucket.inflightPages.has(page)) continue;
      if (bucket.initialized && page * PAGE_SIZE >= bucket.total) continue;
      bucket.inflightPages.add(page);
      this.trackPageRequest(1);
      const params: SongsPageParams = {
        offset: page * PAGE_SIZE,
        limit: PAGE_SIZE,
        sort: query.sort,
        lyrics_filter: query.lyricsFilter,
        source_filter: query.sourceFilter,
        singer_min_hz: query.singerMinHz,
        singer_max_hz: query.singerMaxHz,
      };
      this.songsService.getSongsPage(params).subscribe({
        next: (res) => {
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((song, idx) => bucket.items.set(res.offset + idx, song));
          this.mergeKnownSongs(res.items);
          this.pagedVersion.update((v) => v + 1);
          this.trackPageRequest(-1);
        },
        error: () => {
          bucket.inflightPages.delete(page);
          this.trackPageRequest(-1);
        },
      });
    }
  }

  getPagedAlbumsMeta(sort: string): { total: number; initialized: boolean } {
    this.pagedVersion();
    const bucket = this.albumBuckets.get(sort);
    return bucket
      ? { total: bucket.total, initialized: bucket.initialized }
      : { total: 0, initialized: false };
  }

  getPagedAlbumsSlice(sort: string, start: number, end: number): AlbumSummary[] {
    this.pagedVersion();
    const bucket = this.albumBuckets.get(sort);
    if (!bucket) return [];
    const out: AlbumSummary[] = [];
    for (let i = Math.max(0, start); i < end; i++) {
      const item = bucket.items.get(i);
      if (item) out.push(item);
    }
    return out;
  }

  ensureAlbumsWindow(sort: string, start: number, end: number): void {
    const bucket = this.getOrCreateBucket(this.albumBuckets, sort);
    const firstPage = Math.max(0, Math.floor(Math.max(0, start) / PAGE_SIZE));
    const lastPage = Math.max(firstPage, Math.floor(Math.max(0, end) / PAGE_SIZE));
    for (let page = firstPage; page <= lastPage; page++) {
      if (bucket.loadedPages.has(page) || bucket.inflightPages.has(page)) continue;
      if (bucket.initialized && page * PAGE_SIZE >= bucket.total) continue;
      bucket.inflightPages.add(page);
      this.trackPageRequest(1);
      this.songsService.getAlbumsPage(page * PAGE_SIZE, PAGE_SIZE, sort).subscribe({
        next: (res) => {
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((item, idx) => bucket.items.set(res.offset + idx, item));
          this.pagedVersion.update((v) => v + 1);
          this.trackPageRequest(-1);
        },
        error: () => {
          bucket.inflightPages.delete(page);
          this.trackPageRequest(-1);
        },
      });
    }
  }

  getPagedArtistsMeta(sort: string): { total: number; initialized: boolean } {
    this.pagedVersion();
    const bucket = this.artistBuckets.get(sort);
    return bucket
      ? { total: bucket.total, initialized: bucket.initialized }
      : { total: 0, initialized: false };
  }

  getPagedArtistsSlice(sort: string, start: number, end: number): ArtistSummary[] {
    this.pagedVersion();
    const bucket = this.artistBuckets.get(sort);
    if (!bucket) return [];
    const out: ArtistSummary[] = [];
    for (let i = Math.max(0, start); i < end; i++) {
      const item = bucket.items.get(i);
      if (item) out.push(item);
    }
    return out;
  }

  ensureArtistsWindow(sort: string, start: number, end: number): void {
    const bucket = this.getOrCreateBucket(this.artistBuckets, sort);
    const firstPage = Math.max(0, Math.floor(Math.max(0, start) / PAGE_SIZE));
    const lastPage = Math.max(firstPage, Math.floor(Math.max(0, end) / PAGE_SIZE));
    for (let page = firstPage; page <= lastPage; page++) {
      if (bucket.loadedPages.has(page) || bucket.inflightPages.has(page)) continue;
      if (bucket.initialized && page * PAGE_SIZE >= bucket.total) continue;
      bucket.inflightPages.add(page);
      this.trackPageRequest(1);
      this.songsService.getArtistsPage(page * PAGE_SIZE, PAGE_SIZE, sort).subscribe({
        next: (res) => {
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((item, idx) => bucket.items.set(res.offset + idx, item));
          this.pagedVersion.update((v) => v + 1);
          this.trackPageRequest(-1);
        },
        error: () => {
          bucket.inflightPages.delete(page);
          this.trackPageRequest(-1);
        },
      });
    }
  }

  getPagedGenresMeta(sort: string): { total: number; initialized: boolean } {
    this.pagedVersion();
    const bucket = this.genreBuckets.get(sort);
    return bucket
      ? { total: bucket.total, initialized: bucket.initialized }
      : { total: 0, initialized: false };
  }

  getPagedGenresSlice(sort: string, start: number, end: number): GenreSummary[] {
    this.pagedVersion();
    const bucket = this.genreBuckets.get(sort);
    if (!bucket) return [];
    const out: GenreSummary[] = [];
    for (let i = Math.max(0, start); i < end; i++) {
      const item = bucket.items.get(i);
      if (item) out.push(item);
    }
    return out;
  }

  ensureGenresWindow(sort: string, start: number, end: number): void {
    const bucket = this.getOrCreateBucket(this.genreBuckets, sort);
    const firstPage = Math.max(0, Math.floor(Math.max(0, start) / PAGE_SIZE));
    const lastPage = Math.max(firstPage, Math.floor(Math.max(0, end) / PAGE_SIZE));
    for (let page = firstPage; page <= lastPage; page++) {
      if (bucket.loadedPages.has(page) || bucket.inflightPages.has(page)) continue;
      if (bucket.initialized && page * PAGE_SIZE >= bucket.total) continue;
      bucket.inflightPages.add(page);
      this.trackPageRequest(1);
      this.songsService.getGenresPage(page * PAGE_SIZE, PAGE_SIZE, sort).subscribe({
        next: (res) => {
          bucket.inflightPages.delete(page);
          bucket.loadedPages.add(page);
          bucket.initialized = true;
          bucket.total = res.total;
          res.items.forEach((item, idx) => bucket.items.set(res.offset + idx, item));
          this.pagedVersion.update((v) => v + 1);
          this.trackPageRequest(-1);
        },
        error: () => {
          bucket.inflightPages.delete(page);
          this.trackPageRequest(-1);
        },
      });
    }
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
    }
    const existing = this.groupSongsInflight.get(cacheKey);
    if (existing) return existing;

    const req = firstValueFrom(this.songsService.getGroupSongs(kind, key))
      .then((songs) => {
        this.groupSongsCache.set(cacheKey, songs);
        this.mergeKnownSongs(songs);
        this.pagedVersion.update((v) => v + 1);
        return songs;
      })
      .finally(() => {
        this.groupSongsInflight.delete(cacheKey);
      });
    this.groupSongsInflight.set(cacheKey, req);
    return req;
  }

  async resolveSongManifests(refs: readonly SongRef[]): Promise<SongManifest[]> {
    const known = this.songByKey();
    const out: SongManifest[] = [];
    const missing: SongRef[] = [];
    for (const ref of refs) {
      const hit = known.get(songKey(ref));
      if (hit) out.push(hit);
      else missing.push(ref);
    }
    if (!missing.length) return out;

    const fetched = await Promise.all(
      missing.map((ref) =>
        firstValueFrom(this.songsService.getManifest(ref.artist, ref.album, ref.title)).catch(
          () => null,
        ),
      ),
    );
    const resolved = fetched.filter((m): m is SongManifest => !!m);
    if (resolved.length) {
      this.mergeKnownSongs(resolved);
    }
    const updatedMap = this.songByKey();
    return refs
      .map((ref) => updatedMap.get(songKey(ref)))
      .filter((song): song is SongManifest => !!song);
  }

  /** Sub-10 ms SQLite FTS5 server search across 100,000+ songs, albums, artists, and playlists. */
  async searchServer(query: string, limit = 15): Promise<SearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const res = await firstValueFrom(this.songsService.searchCatalog(trimmed, limit));
    if (res.songs.length) {
      this.mergeKnownSongs(res.songs);
    }

    const songHits: SearchHit[] = res.songs.slice(0, 6).map((song) => ({
      kind: 'song',
      key: `song:${songKey(song)}`,
      title: songTitle(song),
      subtitle: `${songArtist(song)} • ${songAlbum(song)}`,
      coverUrl: songCover(song),
      songs: [song],
      songCount: 1,
    }));

    const artistHits: SearchHit[] = res.artists.slice(0, 4).map((artist) => ({
      kind: 'artist',
      key: `artist:${artist.key}`,
      title: artist.display_artist,
      subtitle: `Artist • ${artist.song_count} ${artist.song_count === 1 ? 'song' : 'songs'}`,
      coverUrl: artist.cover_url,
      songs: [],
      songCount: artist.song_count,
      artistRaw: artist.artist,
    }));

    const albumHits: SearchHit[] = res.albums.slice(0, 4).map((album) => ({
      kind: 'album',
      key: `album:${album.artist}\u0000${album.album}`,
      title: album.display_album,
      subtitle: `Album • ${album.display_artist}`,
      coverUrl: album.cover_url,
      songs: [],
      songCount: album.song_count,
    }));

    const knownMap = this.songByKey();
    const allPlaylists = this.playlistsService.playlists();
    const playlistHits: SearchHit[] = res.playlists.slice(0, 3).map((pl) => {
      const fullPl = allPlaylists.find((p) => p.id === pl.id);
      const members = fullPl
        ? fullPl.songs
            .map((ref) => knownMap.get(songKey(ref)))
            .filter((s): s is SongManifest => !!s)
        : [];
      return {
        kind: 'playlist',
        key: `playlist:${pl.id}`,
        title: pl.name,
        subtitle: `Playlist • ${pl.song_count} ${pl.song_count === 1 ? 'song' : 'songs'}`,
        coverUrl: pl.cover_urls[0] ?? null,
        songs: members,
        songCount: pl.song_count,
        playlistId: pl.id,
      };
    });

    return [...songHits, ...artistHits, ...albumHits, ...playlistHits].slice(0, limit);
  }

  // ---------------------------------------------------------------------------
  // Sync, Rescan & Mutations
  // ---------------------------------------------------------------------------

  async syncProcessedSongs(targets: readonly SongRef[]): Promise<void> {
    await this.cacheHydration;

    const freshManifests = new Map<string, SongManifest>();
    const retryTargets: SongRef[] = [];

    await Promise.all(
      targets.map(async (ref) => {
        if (!ref.artist || !ref.album || !ref.title) return;
        try {
          const manifest = await firstValueFrom(
            this.songsService.getManifest(ref.artist, ref.album, ref.title),
          );
          freshManifests.set(songKey(manifest), manifest);
          if (!hasCompleteStems(manifest) && !manifest.is_midi_only) {
            retryTargets.push(ref);
          }
        } catch {
          retryTargets.push(ref);
        }
      }),
    );

    if (freshManifests.size > 0) {
      this.upsertManifests([...freshManifests.values()]);
    }

    await this.load(true);
    if (freshManifests.size > 0) {
      this.upsertManifests([...freshManifests.values()], true);
    }

    if (retryTargets.length > 0) {
      setTimeout(() => {
        void Promise.all(
          retryTargets.map(async (ref) => {
            try {
              return await firstValueFrom(
                this.songsService.getManifest(ref.artist, ref.album, ref.title),
              );
            } catch {
              return null;
            }
          }),
        ).then((manifests) => {
          const resolved = manifests.filter((m): m is SongManifest => !!m);
          if (resolved.length > 0) {
            this.upsertManifests(resolved, true);
          }
        });
      }, 900);
    }
  }

  /** Forces an incremental disk rescan into kanta.db and reloads the active view. */
  async refreshFromDisk(): Promise<void> {
    this.refreshSeq.update((v) => v + 1);
    const toastId = this.toast.show('Scanning library…', 'info', null, {
      detail: 'Checking folders on disk…',
      loading: true,
    });

    try {
      const { total_songs } = await firstValueFrom(this.songsService.rescanLibrary());
      this.clearPagedCaches();
      await this.load(true);
      this.playlistsService.refresh();
      this.toast.update(
        toastId,
        {
          kind: 'success',
          message: 'Library scan complete',
          detail: `${total_songs.toLocaleString()} ${total_songs === 1 ? 'song' : 'songs'} indexed`,
          loading: false,
        },
        4500,
      );
    } catch (error) {
      this.toast.update(
        toastId,
        {
          kind: 'error',
          message: 'Could not refresh the library',
          detail: 'Check that your music folder is accessible.',
          loading: false,
        },
        8000,
      );
      throw error;
    }
  }

  /** Immediately removes deleted songs from local/paged state and IndexedDB cache. */
  removeSongs(targets: readonly SongRef[]): void {
    if (!targets.length) return;
    const keys = new Set(targets.map(songKey));
    if (this.pagedMode()) {
      this.knownSongs.update((cur) => {
        const next = new Map(cur);
        for (const k of keys) next.delete(k);
        return next;
      });
      this.totalSongsCount.update((n) => Math.max(0, n - keys.size));
      this.clearPagedCaches();
      return;
    }
    this.songs.update((songs) => songs.filter((song) => !keys.has(songKey(song))));
    this.totalSongsCount.set(this.songs().length);
    void writeCachedSongs(this.songs());
  }

  /** Immediately patches a single song across local/paged caches and IndexedDB. */
  patchSong(target: SongRef, patch: Partial<SongManifest>): void {
    const key = songKey(target);
    if (this.pagedMode()) {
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
      return;
    }

    let changed = false;
    this.songs.update((songs) =>
      songs.map((song) => {
        if (songKey(song) !== key) return song;
        changed = true;
        return { ...song, ...patch };
      }),
    );
    if (changed) {
      void writeCachedSongs(this.songs());
    }
  }

  clearPagedCaches(): void {
    this.songBuckets.clear();
    this.albumBuckets.clear();
    this.artistBuckets.clear();
    this.genreBuckets.clear();
    this.groupSongsCache.clear();
    this.pagedVersion.update((v) => v + 1);
  }

  private mergeKnownSongs(list: readonly SongManifest[]): void {
    if (!list.length) return;
    this.knownSongs.update((cur) => {
      const next = new Map(cur);
      for (const song of list) {
        next.set(songKey(song), song);
      }
      return next;
    });
  }

  private trackPageRequest(delta: number): void {
    this.activePageRequests = Math.max(0, this.activePageRequests + delta);
    this.loadingPage.set(this.activePageRequests > 0);
  }

  private upsertManifests(manifests: readonly SongManifest[], preferCompleteOnly = false): void {
    if (!manifests.length) return;
    if (this.pagedMode()) {
      this.mergeKnownSongs(manifests);
      this.clearPagedCaches();
      return;
    }

    const incoming = new Map(manifests.map((m) => [songKey(m), m]));
    let changed = false;

    this.songs.update((current) => {
      const next = current.map((existing) => {
        const key = songKey(existing);
        const replacement = incoming.get(key);
        if (!replacement) return existing;
        incoming.delete(key);
        if (preferCompleteOnly && hasCompleteStems(existing) && !hasCompleteStems(replacement)) {
          return existing;
        }
        changed = true;
        return replacement;
      });
      for (const added of incoming.values()) {
        changed = true;
        next.push(added);
      }
      return changed ? next : current;
    });

    if (changed) {
      this.totalSongsCount.set(this.songs().length);
      void writeCachedSongs(this.songs());
    }
  }

  private async runLoad(): Promise<void> {
    await this.cacheHydration;

    const previousByKey = new Map(this.songs().map((song) => [songKey(song), song]));
    const showSpinner = this.songs().length === 0 && !this.pagedMode();
    if (showSpinner) this.loading.set(true);

    try {
      // Probe page 0 via SQLite (<10 ms) to decide between local full-RAM mode and 100k paged mode.
      const firstPage = await firstValueFrom(
        this.songsService.getSongsPage({ offset: 0, limit: PAGE_SIZE, sort: 'az' }),
      );
      this.totalSongsCount.set(firstPage.total);

      if (firstPage.total > PAGED_MODE_THRESHOLD) {
        this.pagedMode.set(true);
        this.songs.set([]);
        this.clearPagedCaches();
        const defaultKey = this.songsQueryKey({
          sort: 'az',
          lyricsFilter: 'all',
          sourceFilter: 'all',
        });
        const bucket = this.getOrCreateBucket(this.songBuckets, defaultKey);
        bucket.total = firstPage.total;
        bucket.initialized = true;
        bucket.loadedPages.add(0);
        firstPage.items.forEach((song, idx) => bucket.items.set(idx, song));
        this.mergeKnownSongs(firstPage.items);
        this.loaded.set(true);
        this.pagedVersion.update((v) => v + 1);
        return;
      }

      // Small/medium library (<= 2,000 songs): load full list cleanly into RAM + IndexedDB.
      this.pagedMode.set(false);
      const fresh =
        firstPage.total <= firstPage.items.length
          ? firstPage.items
          : await firstValueFrom(this.songsService.listSongs());

      const merged = fresh.map((song) => {
        const prev = previousByKey.get(songKey(song));
        return prev && hasCompleteStems(prev) && !hasCompleteStems(song) ? prev : song;
      });
      this.songs.set(merged);
      this.totalSongsCount.set(merged.length);
      this.loaded.set(true);
      void writeCachedSongs(merged);
    } finally {
      this.loading.set(false);
    }
  }

  async requestVocalRangeAnalysis(song: SongManifest, force = false): Promise<SongManifest | null> {
    if ((!force && hasVocalRange(song)) || !hasVocalStem(song)) return song;
    const key = songKey(song);
    const pending = this.vocalRangeRequests.get(key);
    if (pending) return pending;
    const analysis = this.vocalRangeAnalysisQueue.then(() =>
      this.songsService.analyzeSongVocalRange(song, force),
    );
    this.vocalRangeAnalysisQueue = analysis.then(() => undefined, () => undefined);
    const request = analysis
      .then((updated) => {
        if (updated) {
          if (this.pagedMode()) {
            this.patchSong(song, updated);
          } else {
            this.songs.update((songs) =>
              songs.map((existing) => (songKey(existing) === key ? updated : existing)),
            );
            void writeCachedSongs(this.songs());
          }
        }
        return updated;
      })
      .catch((error: unknown) => {
        console.error(`Could not analyze vocal range for "${songTitle(song)}":`, error);
        this.toast.error(`Could not analyze vocal range for "${songTitle(song)}".`);
        throw error;
      })
      .finally(() => this.vocalRangeRequests.delete(key));
    this.vocalRangeRequests.set(key, request);
    return request;
  }

  search(query: string, limit = 8): SearchHit[] {
    if (this.pagedMode()) return [];
    const q = normalize(query.trim());
    if (!q) return [];
    const index = this.index();
    const rank = (text: string, title: string): number => {
      if (title.startsWith(q)) return 0;
      if (title.includes(q)) return 1;
      return text.includes(q) ? 2 : -1;
    };
    const collect = <T extends { text: string; title: string }>(items: T[]): { item: T; score: number }[] =>
      items
        .map((item) => ({ item, score: rank(item.text, item.title) }))
        .filter((hit) => hit.score >= 0)
        .sort((a, b) => a.score - b.score);

    const songIndex = this.songByKey();
    const playlists = this.playlistsService.playlists().map((playlist) => {
      const name = normalize(playlist.name);
      return { playlist, text: name, title: name };
    });

    const songs = collect(index.songs);
    const artists = collect(index.artists);
    const albums = collect(index.albums);
    const matchedPlaylists = collect(playlists);

    const songHits = songs.map(({ item }): SearchHit => ({
      kind: 'song',
      key: `song:${songKey(item.song)}`,
      title: songTitle(item.song),
      subtitle: `${songArtist(item.song)} • ${songAlbum(item.song)}`,
      coverUrl: songCover(item.song),
      songs: [item.song],
      songCount: 1,
    }));
    const artistHits = artists.map(({ item }): SearchHit => ({
      kind: 'artist',
      key: `artist:${item.artist.key}`,
      title: item.artist.displayArtist,
      subtitle: `Artist • ${item.artist.songs.length} ${item.artist.songs.length === 1 ? 'song' : 'songs'}`,
      coverUrl: item.artist.coverUrl,
      songs: item.artist.songs,
      songCount: item.artist.songs.length,
    }));
    const albumHits = albums.map(({ item }): SearchHit => ({
      kind: 'album',
      key: `album:${item.album.key}`,
      title: item.album.displayAlbum,
      subtitle: `Album • ${item.album.displayArtist}`,
      coverUrl: item.album.coverUrl,
      songs: item.album.songs,
      songCount: item.album.songs.length,
    }));
    const playlistHits = matchedPlaylists.map(({ item }): SearchHit => {
      const members = item.playlist.songs
        .map((ref) => songIndex.get(songKey(ref)))
        .filter((song): song is SongManifest => !!song);
      return {
        kind: 'playlist',
        key: `playlist:${item.playlist.id}`,
        title: item.playlist.name,
        subtitle: `Playlist • ${item.playlist.song_count} ${item.playlist.song_count === 1 ? 'song' : 'songs'}`,
        coverUrl: item.playlist.cover_urls[0] ?? null,
        songs: members,
        songCount: item.playlist.song_count,
        playlistId: item.playlist.id,
      };
    });

    const stronglyMatchedCollectionKeys = new Set([
      ...artists.filter(({ score }) => score < 2).map(({ item }) => `artist:${item.artist.key}`),
      ...albums.filter(({ score }) => score < 2).map(({ item }) => `album:${item.album.key}`),
    ]);
    const prioritizedCollections = [
      ...artistHits.filter((hit) => stronglyMatchedCollectionKeys.has(hit.key)).slice(0, 3),
      ...albumHits.filter((hit) => stronglyMatchedCollectionKeys.has(hit.key)).slice(0, 3),
    ];
    const prioritizedCollectionKeys = new Set(prioritizedCollections.map(({ key }) => key));

    const titleMatches = songs.filter(({ score }) => score < 2).length;
    const groups: { hits: SearchHit[]; matches: number; cap: number; order: number }[] = [
      { hits: songHits, matches: titleMatches, cap: 5, order: 0 },
      { hits: artistHits, matches: artists.length, cap: 3, order: 1 },
      { hits: albumHits, matches: albums.length, cap: 3, order: 2 },
      { hits: playlistHits, matches: playlistHits.length, cap: 3, order: 3 },
    ];
    const leading = groups
      .filter((group) => group.order > 0 && group.matches > titleMatches)
      .sort((a, b) => b.matches - a.matches || a.order - b.order);
    const rest = groups.filter((group) => !leading.includes(group));
    return [
      ...prioritizedCollections,
      ...[...leading, ...rest].flatMap((group) =>
        group.hits
          .filter((hit) => !prioritizedCollectionKeys.has(hit.key))
          .slice(0, Math.min(group.cap, limit)),
      ),
    ];
  }
}