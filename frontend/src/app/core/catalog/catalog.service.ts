import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type { CatalogTab, LyricsFilter, SortMode } from './catalog.models';
import { QueueService } from './queue.service';
import { readCachedSongs, writeCachedSongs } from '../../shared/util/catalog-cache';
import {
  DEFAULT_ARTIST_DELIMITER_LIST,
  DEFAULT_GENRE_DELIMITER_LIST,
  canonicalArtistKey,
  isAlbumPlaceholder,
  metadataValueKey,
  preferArtistDisplayName,
  splitMetadataValues,
} from '../../shared/util/metadata-delimiters';
import { CatalogPagedStore } from './catalog-paged-store';
import {
  applySearchHeuristics as rankSearchHits,
  buildLocalSearchIndex,
  searchLocalCatalog,
} from './catalog-search.util';
import {
  AlbumEntry,
  ArtistEntry,
  CatalogLanguage,
  GenreEntry,
  PAGE_SIZE,
  PAGED_MODE_THRESHOLD,
  PagedSongsQuery,
  ProcessingQueueMap,
  SearchFilters,
  SearchHit,
  SearchKindFilter,
  SearchSourceFilter,
  SongRef,
  canonicalAlbumKey,
  hasCompleteStems,
  songCover,
  songKey,
} from './catalog.models';
import { PlaylistsService } from '../api/playlists.service';
import { SearchHistoryService } from './search-history.service';
import { SettingsService } from '../api/settings.service';
import {
  AlbumSummary,
  ArtistSummary,
  GenreSummary,
  SearchCatalogFilters,
  SongManifest,
  SongsService,
  hasVocalRange,
  hasVocalStem,
  songAlbum,
  songArtist,
  songTitle,
} from '../api/songs.service';
import { ToastService } from '../shell/toast.service';

export {
  PAGED_MODE_THRESHOLD,
  canonicalAlbumKey,
  songCover,
  songKey,
};
export type {
  AlbumEntry,
  ArtistEntry,
  CatalogLanguage,
  GenreEntry,
  PagedSongsQuery,
  ProcessingQueueMap,
  SearchFilters,
  SearchHit,
  SearchKindFilter,
  SearchSourceFilter,
  SongRef,
};

export interface ReplacedSongsBatch {
  seq: number;
  pairs: readonly { previous: SongRef; updated: SongManifest }[];
  facetsDirty: boolean;
}

const SCAN_POLL_INITIAL_MS = 1200;
const SCAN_POLL_STEADY_MS = 1600;

@Injectable({ providedIn: 'root' })
export class CatalogService {
  private readonly songsService = inject(SongsService);
  private readonly playlistsService = inject(PlaylistsService);
  private readonly settingsService = inject(SettingsService);
  private readonly searchHistory = inject(SearchHistoryService);
  private readonly queueService = inject(QueueService);
  private readonly toast = inject(ToastService);

  private readonly pagedStore = new CatalogPagedStore(this.songsService, (isScanning) => {
    if (isScanning) this.noteBackendScanning();
  });

  readonly songs = signal<SongManifest[]>([]);
  /** Automatically enabled when catalog size exceeds 2,000 songs to keep RAM & load times tiny at 100k+. */
  readonly pagedMode = signal(false);
  readonly totalSongsCount = signal(0);
  readonly pagedVersion = this.pagedStore.pagedVersion;
  readonly loadingPage = this.pagedStore.loadingPage;

  private readonly serverLanguages = signal<CatalogLanguage[]>([]);
  private languagesLoaded = false;
  private languagesInflight: Promise<CatalogLanguage[]> | null = null;

  readonly catalogLanguages = computed<CatalogLanguage[]>(() => {
    if (this.pagedMode()) return this.serverLanguages();
    const counts = new Map<string, number>();
    for (const song of this.songs()) {
      const lang = song.language?.trim();
      if (!lang) continue;
      counts.set(lang, (counts.get(lang) ?? 0) + 1);
    }
    if (!counts.size && this.serverLanguages().length) {
      return this.serverLanguages();
    }
    return [...counts.entries()]
      .map(([language, count]) => ({ language, count }))
      .sort((a, b) => b.count - a.count || a.language.localeCompare(b.language));
  });

  readonly songByKey = computed(() =>
    this.pagedMode()
      ? this.pagedStore.knownSongs()
      : new Map(this.songs().map((song) => [songKey(song), song])),
  );

  readonly processingByKey = signal<ProcessingQueueMap>(new Map());
  readonly loaded = signal(false);
  /** True only during initial cold load before any items exist to render. */
  readonly loading = signal(false);
  /** True while quietly hydrating or refreshing catalog data in the background with items already visible. */
  readonly refreshing = signal(false);
  /** True while the backend is scanning newly attached or unindexed music folders in the background. */
  readonly scanning = signal(false);
  /** Emitted whenever single or batch metadata edits replace songs so open collection views sync live. */
  readonly lastReplacedBatch = signal<ReplacedSongsBatch | null>(null);

  readonly sorts = signal<Record<CatalogTab, SortMode>>({
    songs: 'az',
    genres: 'az',
    albums: 'az',
    artists: 'az',
    playlists: 'az',
  });
  readonly activeTab = signal<CatalogTab>('songs');
  readonly lyricsFilter = signal<LyricsFilter>('all');
  readonly languageFilter = signal<string>('all');
  readonly pendingOpen = signal<string | null>(null);
  readonly refreshSeq = signal(0);

  private inflight: Promise<void> | null = null;
  private pendingForceReload = false;
  private readonly cacheHydration: Promise<void>;
  private vocalRangeAnalysisQueue: Promise<void> = Promise.resolve();
  private readonly vocalRangeRequests = new Map<string, Promise<SongManifest | null>>();
  private lastSeenCompletedSeq: number | null = null;
  private readonly knownTasksById = new Map<string, SongRef>();
  private scanPollTimer: ReturnType<typeof setTimeout> | null = null;
  private lastKnownEtag = '';
  private lastKnownTotal = -1;
  private replaceBatchSeq = 0;

  constructor() {
    this.cacheHydration = this.hydrateFromCache();
    this.settingsService.getBootstrapSettings().subscribe({
      next: (settings) => {
        this.settingsService.artistDelimiters.set(
          settings.artist_delimiters ?? DEFAULT_ARTIST_DELIMITER_LIST,
        );
        this.settingsService.genreDelimiters.set(
          settings.genre_delimiters ?? DEFAULT_GENRE_DELIMITER_LIST,
        );
        this.settingsService.setProtectedNamesLocal(settings.protected_names ?? []);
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
        if (target) void this.syncProcessedSongs([target]);
        else void this.load(true);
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
    const delimiters = this.settingsService.artistDelimiters();
    const protectedNames = this.settingsService.protectedNames();
    const groups = new Map<string, AlbumEntry & { hasAlbumArtist: boolean }>();

    for (const song of this.songs()) {
      const albName = songAlbum(song);
      if (metadataValueKey(albName) === 'midi karaoke') continue;
      if (song.is_midi_only && isAlbumPlaceholder(albName)) continue;

      const key = canonicalAlbumKey(song, delimiters);
      const explicitAlbumArtist = song.album_artist?.trim() || '';
      const primaryArtist =
        splitMetadataValues(songArtist(song), delimiters, 'artist', protectedNames)[0] ??
        songArtist(song);
      const displayArtistCandidate = explicitAlbumArtist || primaryArtist;

      let entry = groups.get(key);
      if (!entry) {
        entry = {
          key,
          artist: song.artist,
          album: song.album,
          displayArtist: displayArtistCandidate,
          displayAlbum: albName,
          coverUrl: null,
          songs: [],
          hasAlbumArtist: !!explicitAlbumArtist,
        };
        groups.set(key, entry);
      } else if (explicitAlbumArtist && !entry.hasAlbumArtist) {
        entry.displayArtist = explicitAlbumArtist;
        entry.hasAlbumArtist = true;
      } else if (!entry.hasAlbumArtist) {
        entry.displayArtist = preferArtistDisplayName(entry.displayArtist, displayArtistCandidate);
      }
      entry.songs.push(song);
      entry.coverUrl ??= songCover(song);
    }
    return [...groups.values()];
  });

  readonly artists = computed<ArtistEntry[]>(() => {
    if (this.pagedMode()) return [];
    const delimiters = this.settingsService.artistDelimiters();
    const protectedNames = this.settingsService.protectedNames();
    const groups = new Map<string, { entry: ArtistEntry; albumsByNorm: Map<string, AlbumEntry> }>();

    for (const song of this.songs()) {
      const albName = songAlbum(song);
      const albNormKey = metadataValueKey(albName) || 'unknown album';
      const songArtists = splitMetadataValues(songArtist(song), delimiters, 'artist', protectedNames);

      for (const artistName of songArtists.length ? songArtists : [songArtist(song)]) {
        const key = canonicalArtistKey(artistName) || 'unknown artist';
        let bucket = groups.get(key);
        if (!bucket) {
          bucket = {
            entry: {
              key,
              artist: song.artist,
              displayArtist: artistName,
              coverUrl: null,
              albums: [],
              songs: [],
            },
            albumsByNorm: new Map(),
          };
          groups.set(key, bucket);
        } else {
          bucket.entry.displayArtist = preferArtistDisplayName(
            bucket.entry.displayArtist,
            artistName,
          );
        }

        bucket.entry.songs.push(song);
        bucket.entry.coverUrl ??= songCover(song);

        let artistAlbum = bucket.albumsByNorm.get(albNormKey);
        if (!artistAlbum) {
          artistAlbum = {
            key: canonicalAlbumKey(song, delimiters),
            artist: song.artist,
            album: song.album,
            displayArtist: bucket.entry.displayArtist,
            displayAlbum: albName,
            coverUrl: null,
            songs: [],
          };
          bucket.albumsByNorm.set(albNormKey, artistAlbum);
          bucket.entry.albums.push(artistAlbum);
        }
        artistAlbum.songs.push(song);
        artistAlbum.coverUrl ??= songCover(song);
      }
    }

    return [...groups.values()].map(({ entry }) => {
      entry.albums.sort((a, b) => {
        const aUnk = isAlbumPlaceholder(a.displayAlbum) ? 1 : 0;
        const bUnk = isAlbumPlaceholder(b.displayAlbum) ? 1 : 0;
        if (aUnk !== bUnk) return aUnk - bUnk;
        return a.displayAlbum.localeCompare(b.displayAlbum, undefined, { sensitivity: 'base' });
      });
      return entry;
    });
  });

  readonly genres = computed<GenreEntry[]>(() => {
    if (this.pagedMode()) return [];
    const grouped = new Map<string, { displayGenre: string; songs: SongManifest[] }>();
    const delimiters = this.settingsService.genreDelimiters();
    const protectedNames = this.settingsService.protectedNames();
    for (const song of this.songs()) {
      const labels = splitMetadataValues(song.genre, delimiters, 'genre', protectedNames);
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
      coverUrls: [
        ...new Set(songs.map(songCover).filter((cover): cover is string => !!cover)),
      ].slice(0, 4),
      songs,
    }));
  });

  private readonly localSearchIndex = computed(() =>
    buildLocalSearchIndex(this.songs(), this.albums(), this.artists()),
  );

  load(force = false): Promise<void> {
    if (this.loaded() && !force) return Promise.resolve();
    if (force) this.languagesLoaded = false;
    if (this.inflight) {
      if (force) this.pendingForceReload = true;
      return this.inflight;
    }

    this.inflight = this.runLoad(false).finally(() => {
      this.inflight = null;
      if (this.pendingForceReload) {
        this.pendingForceReload = false;
        void this.load(true);
      }
    });
    return this.inflight;
  }

  async loadCatalogLanguages(force = false): Promise<CatalogLanguage[]> {
    if (this.languagesLoaded && !force) return this.serverLanguages();
    if (this.languagesInflight && !force) return this.languagesInflight;

    const req = firstValueFrom(this.songsService.getCatalogLanguages())
      .then(({ languages }) => {
        const list = Array.isArray(languages) ? languages : [];
        this.serverLanguages.set(list);
        this.languagesLoaded = true;
        return list;
      })
      .catch(() => this.serverLanguages())
      .finally(() => {
        this.languagesInflight = null;
      });
    this.languagesInflight = req;
    return req;
  }

  // Server-paged window & multi-selection delegates
  getPagedSongsMeta(query: PagedSongsQuery): { total: number; initialized: boolean } {
    return this.pagedStore.getSongsMeta(query);
  }
  getPagedSongsSlice(query: PagedSongsQuery, start: number, end: number): SongManifest[] {
    return this.pagedStore.getSongsSlice(query, start, end);
  }
  getLoadedPagedSongAt(query: PagedSongsQuery, index: number): SongManifest | undefined {
    return this.pagedStore.getLoadedSongAt(query, index);
  }
  getLoadedPagedSongsAtIndices(query: PagedSongsQuery, indices: Iterable<number>): SongManifest[] {
    return this.pagedStore.getLoadedSongsAtIndices(query, indices);
  }
  loadPagedSongsAtIndices(
    query: PagedSongsQuery,
    indices: readonly number[],
  ): Promise<SongManifest[]> {
    return this.pagedStore.loadSongsAtIndices(query, indices);
  }
  isPagedSongsWindowLoading(query: PagedSongsQuery, start: number, end: number): boolean {
    return this.pagedStore.isSongsWindowLoading(query, start, end);
  }
  ensureSongsWindow(query: PagedSongsQuery, start: number, end: number): void {
    this.pagedStore.ensureSongsWindow(query, start, end);
  }

  getPagedAlbumsMeta(sort: string): { total: number; initialized: boolean } {
    return this.pagedStore.getAlbumsMeta(sort);
  }
  getPagedAlbumsSlice(sort: string, start: number, end: number): AlbumSummary[] {
    return this.pagedStore.getAlbumsSlice(sort, start, end);
  }
  getLoadedPagedAlbumsAtIndices(sort: string, indices: Iterable<number>): AlbumSummary[] {
    return this.pagedStore.getLoadedAlbumsAtIndices(sort, indices);
  }
  loadPagedAlbumsAtIndices(sort: string, indices: readonly number[]): Promise<AlbumSummary[]> {
    return this.pagedStore.loadAlbumsAtIndices(sort, indices);
  }
  isPagedAlbumsWindowLoading(sort: string, start: number, end: number): boolean {
    return this.pagedStore.isAlbumsWindowLoading(sort, start, end);
  }
  ensureAlbumsWindow(sort: string, start: number, end: number): void {
    this.pagedStore.ensureAlbumsWindow(sort, start, end);
  }

  getPagedArtistsMeta(sort: string): { total: number; initialized: boolean } {
    return this.pagedStore.getArtistsMeta(sort);
  }
  getPagedArtistsSlice(sort: string, start: number, end: number): ArtistSummary[] {
    return this.pagedStore.getArtistsSlice(sort, start, end);
  }
  getLoadedPagedArtistsAtIndices(sort: string, indices: Iterable<number>): ArtistSummary[] {
    return this.pagedStore.getLoadedArtistsAtIndices(sort, indices);
  }
  loadPagedArtistsAtIndices(sort: string, indices: readonly number[]): Promise<ArtistSummary[]> {
    return this.pagedStore.loadArtistsAtIndices(sort, indices);
  }
  isPagedArtistsWindowLoading(sort: string, start: number, end: number): boolean {
    return this.pagedStore.isArtistsWindowLoading(sort, start, end);
  }
  ensureArtistsWindow(sort: string, start: number, end: number): void {
    this.pagedStore.ensureArtistsWindow(sort, start, end);
  }

  getPagedGenresMeta(sort: string): { total: number; initialized: boolean } {
    return this.pagedStore.getGenresMeta(sort);
  }
  getPagedGenresSlice(sort: string, start: number, end: number): GenreSummary[] {
    return this.pagedStore.getGenresSlice(sort, start, end);
  }
  getLoadedPagedGenresAtIndices(sort: string, indices: Iterable<number>): GenreSummary[] {
    return this.pagedStore.getLoadedGenresAtIndices(sort, indices);
  }
  loadPagedGenresAtIndices(sort: string, indices: readonly number[]): Promise<GenreSummary[]> {
    return this.pagedStore.loadGenresAtIndices(sort, indices);
  }
  isPagedGenresWindowLoading(sort: string, start: number, end: number): boolean {
    return this.pagedStore.isGenresWindowLoading(sort, start, end);
  }
  ensureGenresWindow(sort: string, start: number, end: number): void {
    this.pagedStore.ensureGenresWindow(sort, start, end);
  }

  getCachedGroupSongs(kind: 'album' | 'artist' | 'genre', key: string): SongManifest[] | null {
    return this.pagedStore.getCachedGroupSongs(kind, key);
  }
  loadGroupSongs(kind: 'album' | 'artist' | 'genre', key: string, force = false): Promise<SongManifest[]> {
    return this.pagedStore.loadGroupSongs(kind, key, force);
  }
  clearPagedCaches(): void {
    this.pagedStore.clear();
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
    if (resolved.length) this.pagedStore.mergeKnownSongs(resolved);
    const updatedMap = this.songByKey();
    return refs
      .map((ref) => updatedMap.get(songKey(ref)))
      .filter((song): song is SongManifest => !!song);
  }

  async searchServer(query: string, limit = 24, filters?: SearchFilters): Promise<SearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const kind = filters?.kind ?? 'all';
    const singer = filters?.singer ?? null;
    const apiFilters: SearchCatalogFilters = {
      kind,
      source: filters?.source ?? 'all',
      word_sync: Boolean(filters?.wordSync),
      duets: Boolean(filters?.duets),
      natural_fit: Boolean(filters?.naturalFit),
      language: filters?.language && filters.language !== 'all' ? filters.language : undefined,
      singer_min_hz: singer?.minHz ?? null,
      singer_max_hz: singer?.maxHz ?? null,
      singer_tessitura_max_hz: singer?.tessituraMaxHz ?? null,
    };

    const fetchLimit = Math.min(60, Math.max(limit, 36));
    const res = await firstValueFrom(this.songsService.searchCatalog(trimmed, fetchLimit, apiFilters));
    if (res.songs.length) this.pagedStore.mergeKnownSongs(res.songs);

    const songCap = kind === 'songs' ? limit : 16;
    const artistCap = kind === 'artists' ? limit : 6;
    const albumCap = kind === 'albums' ? limit : 6;
    const playlistCap = kind === 'playlists' ? limit : 4;

    const songHits: SearchHit[] = res.songs.slice(0, songCap).map((song) => ({
      kind: 'song',
      key: `song:${songKey(song)}`,
      title: songTitle(song),
      subtitle: `${songArtist(song)} • ${songAlbum(song)}`,
      coverUrl: songCover(song),
      songs: [song],
      songCount: 1,
    }));

    const artistHits: SearchHit[] = res.artists.slice(0, artistCap).map((artist) => ({
      kind: 'artist',
      key: `artist:${artist.key}`,
      title: artist.display_artist,
      subtitle: `Artist • ${artist.song_count} ${artist.song_count === 1 ? 'song' : 'songs'}`,
      coverUrl: artist.artist_photo_url || artist.cover_url,
      songs: [],
      songCount: artist.song_count,
      artistRaw: artist.artist,
    }));

    const albumHits: SearchHit[] = res.albums.slice(0, albumCap).map((album) => ({
      kind: 'album',
      key: `album:${album.key ?? `${album.artist}\u0000${album.album}`}`,
      title: album.display_album,
      subtitle: `Album • ${album.display_artist}`,
      coverUrl: album.cover_url,
      songs: [],
      songCount: album.song_count,
    }));

    const knownMap = this.songByKey();
    const allPlaylists = this.playlistsService.playlists();
    const playlistHits: SearchHit[] = res.playlists.slice(0, playlistCap).map((pl) => {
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

    return [...songHits, ...artistHits, ...albumHits, ...playlistHits];
  }

  applySearchHeuristics(
    rawQuery: string,
    hits: readonly SearchHit[],
    kind: SearchKindFilter = 'all',
    limit = 24,
  ): SearchHit[] {
    return rankSearchHits(
      rawQuery,
      hits,
      (q, hit) => this.searchHistory.boostFor(q, hit),
      kind,
      limit,
    );
  }

  search(query: string, limit = 24, filters?: SearchFilters): SearchHit[] {
    if (this.pagedMode()) return [];
    return searchLocalCatalog(
      query,
      this.localSearchIndex(),
      this.songByKey(),
      this.playlistsService.playlists(),
      (q, hit) => this.searchHistory.boostFor(q, hit),
      limit,
      filters,
    );
  }

  replaceSong(previous: SongRef, updated: SongManifest): void {
    this.replaceSongsBatch([{ previous, updated }]);
  }

  replaceSongsBatch(pairs: readonly { previous: SongRef; updated: SongManifest }[]): void {
    if (!pairs.length) return;

    const currentMap = this.songByKey();
    const byOldKey = new Map<string, SongManifest>();
    let facetsDirty = false;
    let languagesDirty = false;

    for (const { previous, updated } of pairs) {
      const oldK = songKey(previous);
      const newK = songKey(updated);
      byOldKey.set(oldK, updated);
      if (oldK !== newK) facetsDirty = true;
      const existing = currentMap.get(oldK);
      if (
        !existing ||
        existing.display_title !== updated.display_title ||
        existing.display_artist !== updated.display_artist ||
        existing.display_album !== updated.display_album ||
        existing.album_artist !== updated.album_artist ||
        existing.genre !== updated.genre ||
        existing.year !== updated.year ||
        existing.cover_url !== updated.cover_url
      ) {
        facetsDirty = true;
      }
      if (!existing || existing.language !== updated.language) {
        languagesDirty = true;
      }
    }

    if (languagesDirty) this.languagesLoaded = false;

    if (this.pagedMode()) {
      this.pagedStore.replaceSongsBatch(pairs, byOldKey, facetsDirty);
    } else {
      this.songs.update((songs) => {
        const consumed = new Set<string>();
        const next = songs.map((song) => {
          const k = songKey(song);
          const replacement = byOldKey.get(k);
          if (!replacement) return song;
          consumed.add(k);
          return replacement;
        });
        for (const [k, replacement] of byOldKey.entries()) {
          if (!consumed.has(k)) next.push(replacement);
        }
        return next;
      });
      this.totalSongsCount.set(this.songs().length);
      void writeCachedSongs(this.songs());
    }

    this.lastReplacedBatch.set({
      seq: ++this.replaceBatchSeq,
      pairs,
      facetsDirty,
    });
  }

  promoteSongCleanup(removedMidi: SongRef, updatedStudio: SongManifest): void {
    const oldMidiKey = songKey(removedMidi);
    const studioKey = songKey(updatedStudio);

    if (this.pagedMode()) {
      this.pagedStore.promoteCleanup(oldMidiKey, studioKey, updatedStudio);
      this.totalSongsCount.update((n) => Math.max(0, n - 1));
    } else {
      this.songs.update((songs) =>
        songs
          .filter((s) => songKey(s) !== oldMidiKey)
          .map((s) => (songKey(s) === studioKey ? updatedStudio : s)),
      );
      this.totalSongsCount.set(this.songs().length);
      void writeCachedSongs(this.songs());
    }

    this.lastReplacedBatch.set({
      seq: ++this.replaceBatchSeq,
      pairs: [{ previous: removedMidi, updated: updatedStudio }],
      facetsDirty: true,
    });
  }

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

    if (freshManifests.size > 0) this.upsertManifests([...freshManifests.values()]);

    await this.load(true);
    if (freshManifests.size > 0) this.upsertManifests([...freshManifests.values()], true);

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
          if (resolved.length > 0) this.upsertManifests(resolved, true);
        });
      }, 900);
    }
  }

  async refreshFromDisk(): Promise<void> {
    this.refreshSeq.update((v) => v + 1);
    const toastId = this.toast.show('Scanning library…', 'info', null, {
      detail: 'Checking folders on disk…',
      loading: true,
    });

    try {
      const { total_songs } = await firstValueFrom(this.songsService.rescanLibrary());
      this.clearPagedCaches();
      this.languagesLoaded = false;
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

  removeSongs(targets: readonly SongRef[]): void {
    if (!targets.length) return;
    const keys = new Set(targets.map(songKey));
    if (this.pagedMode()) {
      this.pagedStore.deleteKnownKeys(keys);
      this.totalSongsCount.update((n) => Math.max(0, n - keys.size));
      this.clearPagedCaches();
      return;
    }
    this.songs.update((songs) => songs.filter((song) => !keys.has(songKey(song))));
    this.totalSongsCount.set(this.songs().length);
    void writeCachedSongs(this.songs());
  }

  patchSong(target: SongRef, patch: Partial<SongManifest>): void {
    const key = songKey(target);
    if (this.pagedMode()) {
      this.pagedStore.patchSong(key, patch);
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
    if (changed) void writeCachedSongs(this.songs());
  }

  async requestVocalRangeAnalysis(song: SongManifest, force = false): Promise<SongManifest | null> {
    if ((!force && hasVocalRange(song)) || !hasVocalStem(song)) return song;
    const key = songKey(song);
    const pending = this.vocalRangeRequests.get(key);
    if (pending) return pending;
    const analysis = this.vocalRangeAnalysisQueue.then(() =>
      this.songsService.analyzeSongVocalRange(song, force),
    );
    this.vocalRangeAnalysisQueue = analysis.then(
      () => undefined,
      () => undefined,
    );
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

  private noteBackendScanning(): void {
    this.scanning.set(true);
    if (this.scanPollTimer === null) {
      this.scheduleScanPoll(SCAN_POLL_INITIAL_MS);
    }
  }

  private scheduleScanPoll(delayMs: number): void {
    if (this.scanPollTimer !== null) clearTimeout(this.scanPollTimer);
    this.scanPollTimer = setTimeout(() => {
      this.scanPollTimer = null;
      void this.pollScanStatus();
    }, delayMs);
  }

  private async pollScanStatus(): Promise<void> {
    try {
      const status = await firstValueFrom(this.songsService.getLibraryStatus());
      const changed =
        status.etag !== this.lastKnownEtag || status.total_songs !== this.lastKnownTotal;

      this.lastKnownEtag = status.etag;
      this.lastKnownTotal = status.total_songs;

      if (changed && !this.inflight) {
        this.inflight = this.runLoad(true).finally(() => {
          this.inflight = null;
        });
        await this.inflight;
      }

      if (status.scanning) {
        this.scanning.set(true);
        this.scheduleScanPoll(SCAN_POLL_STEADY_MS);
      } else {
        this.scanning.set(false);
        if (status.total_songs !== this.totalSongsCount() && !this.inflight) {
          void this.load(true);
        }
      }
    } catch {
      this.scanning.set(false);
    }
  }

  private upsertManifests(manifests: readonly SongManifest[], preferCompleteOnly = false): void {
    if (!manifests.length) return;
    if (this.pagedMode()) {
      this.pagedStore.mergeKnownSongs(manifests);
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

  private async runLoad(quiet = false): Promise<void> {
    await this.cacheHydration;

    const previousByKey = new Map(this.songs().map((song) => [songKey(song), song]));
    const hasExistingItems =
      this.songs().length > 0 || (this.pagedMode() && this.totalSongsCount() > 0);

    if (!quiet && !hasExistingItems) {
      this.loading.set(true);
    } else {
      this.refreshing.set(true);
    }

    try {
      const firstPage = await firstValueFrom(
        this.songsService.getSongsPage({ offset: 0, limit: PAGE_SIZE, sort: 'az' }),
      );
      this.totalSongsCount.set(firstPage.total);
      this.lastKnownEtag = firstPage.etag ?? '';
      this.lastKnownTotal = firstPage.total;

      if (firstPage.scanning) {
        this.noteBackendScanning();
      } else {
        this.scanning.set(false);
      }

      if (firstPage.total > PAGED_MODE_THRESHOLD) {
        this.pagedMode.set(true);
        this.songs.set([]);
        this.pagedStore.seedDefaultSongsPage(firstPage.total, firstPage.items);
        this.loaded.set(true);
        void this.loadCatalogLanguages(true);
        return;
      }

      this.pagedMode.set(false);

      // Paint page 1 immediately on a cold cache so the user never waits for the full catalog payload.
      if (this.songs().length === 0 && firstPage.items.length > 0) {
        this.songs.set(firstPage.items);
        this.loading.set(false);
        if (firstPage.total > firstPage.items.length) {
          this.refreshing.set(true);
        }
      }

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
      this.refreshing.set(false);
    }
  }
}