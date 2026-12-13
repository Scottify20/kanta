import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  Injector,
  NgZone,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationStart, Router } from '@angular/router';
import { LucideChevronDown, LucideChevronLeft, LucidePlus } from '@lucide/angular';

import { EntryMenu } from '../../shared/ui/entry-menu/entry-menu';
import { SearchBar } from '../../shared/ui/search-bar/search-bar';
import { LayoutService } from '../../core/shell/layout.service';
import { ArtistInfoService } from '../../core/api/artist-info.service';
import {
  CatalogService,
  PagedSongsQuery,
  canonicalAlbumKey,
  songCover,
  songKey,
} from '../../core/catalog/catalog.service';
import { EntryActionsService } from '../../core/catalog/entry-actions.service';
import { PlaybackActions, hasAudioStems } from '../../core/playback/playback-actions.service';
import { PlaylistsService } from '../../core/api/playlists.service';
import { PopupStateService } from '../../core/shell/popup-state.service';
import { ProcessingStatusService } from '../../core/catalog/processing-status.service';
import { PartySessionService, type UserProfile } from '../../core/party/party-session.service';
import { SettingsService } from '../../core/api/settings.service';
import {
  AlbumSummary,
  ArtistSummary,
  GenreSummary,
  SongManifest,
  SongsService,
  songAlbum,
  songArtist,
} from '../../core/api/songs.service';
import {
  canonicalArtistKey,
  metadataValueKey,
  preferArtistDisplayName,
  splitMetadataValues,
} from '../../shared/util/metadata-delimiters';
import { CatalogSelectionService } from './data-access/catalog-selection.service';
import { CatalogVirtualizer } from './data-access/catalog-virtualizer.service';
import {
  CatalogEntry,
  CatalogTab,
  SortMode,
  albumEntry,
  artistEntry,
  genreEntry,
  genreGroupEntry,
  playlistEntry,
  songEntry,
  sortArtistSongs,
  sortEntries,
  sortSongsByVocalFit,
} from './data-access/catalog-entries';
import { CatalogDetailHeader } from './ui/catalog-detail-header/catalog-detail-header';
import { EntryAction, CatalogItem, QuickEntryAction } from './ui/catalog-item/catalog-item';
import { CatalogToolbar, SourceFilter } from './ui/catalog-toolbar/catalog-toolbar';
import { requestArtistPhotoTarget } from '../../shared/modals/metadata-editor/artist-photo-panel';
import { requestEditorInitialTab } from '../../shared/modals/metadata-editor/metadata-editor';

const LIST_SKELETON_SLOTS = Array.from({ length: 12 }, (_, i) => i);
const GRID_SKELETON_SLOTS = Array.from({ length: 14 }, (_, i) => i);
const GROUP_FETCH_CONCURRENCY = 6;

interface StaleEntriesSnapshot {
  tab: CatalogTab;
  layout: 'grid' | 'list';
  entries: CatalogEntry[];
  summary: string;
}

interface MenuTargetState {
  entry: CatalogEntry;
  index: number | null;
}

function extractSingerRangeHz(
  singer: UserProfile | null,
): { minHz: number | null; maxHz: number | null; tessituraMaxHz: number | null } {
  if (!singer || typeof singer !== 'object') {
    return { minHz: null, maxHz: null, tessituraMaxHz: null };
  }
  const obj = singer as unknown as Record<string, unknown>;
  const nested = (obj['vocal_range'] ?? obj['vocalRange'] ?? obj['range']) as
    | Record<string, unknown>
    | undefined;
  const pick = (...vals: unknown[]): number | null => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    }
    return null;
  };
  return {
    minHz: pick(
      obj['min_hz'],
      obj['vocal_min_hz'],
      obj['minHz'],
      obj['vocalMinHz'],
      nested?.['min_hz'],
      nested?.['minHz'],
    ),
    maxHz: pick(
      obj['max_hz'],
      obj['vocal_max_hz'],
      obj['maxHz'],
      obj['vocalMaxHz'],
      nested?.['max_hz'],
      nested?.['maxHz'],
    ),
    tessituraMaxHz: pick(
      obj['tessituraMaxHz'],
      obj['tessitura_max_hz'],
      obj['vocalTessituraMaxHz'],
      obj['vocal_tessitura_max_hz'],
      nested?.['tessituraMaxHz'],
      nested?.['tessitura_max_hz'],
    ),
  };
}

function albumSummaryEntry(item: AlbumSummary): CatalogEntry {
  return {
    key: `album:${item.key}`,
    kind: 'album',
    title: item.display_album,
    subtitle: item.display_artist,
    covers: item.cover_url ? [item.cover_url] : [],
    songs: [],
    added: item.added,
    artist: item.display_artist,
    album: item.display_album,
    year: item.year,
    duration: item.duration,
    count: item.song_count,
  };
}

function artistSummaryEntry(item: ArtistSummary): CatalogEntry {
  const initialCover = item.artist_photo_url || item.cover_url;
  return {
    key: `artist:${item.key}`,
    kind: 'artist',
    title: item.display_artist,
    subtitle: `${item.song_count} ${item.song_count === 1 ? 'song' : 'songs'}`,
    covers: initialCover ? [initialCover] : [],
    songs: [],
    added: item.added,
    artist: item.artist,
    album: '',
    year: item.year,
    duration: item.duration,
    count: item.song_count,
  };
}

function genreSummaryEntry(item: GenreSummary): CatalogEntry {
  return {
    key: `genre:${item.key}`,
    kind: 'genre',
    title: item.display_genre,
    subtitle: `${item.song_count} ${item.song_count === 1 ? 'song' : 'songs'}`,
    covers: item.cover_urls ?? [],
    songs: [],
    added: item.added,
    artist: '',
    album: '',
    year: item.year,
    duration: item.duration,
    count: item.song_count,
  };
}

function dedupeSongs(songs: readonly SongManifest[]): SongManifest[] {
  const seen = new Map<string, SongManifest>();
  for (const song of songs) {
    const key = songKey(song);
    if (!seen.has(key)) seen.set(key, song);
  }
  return [...seen.values()];
}

@Component({
  selector: 'app-catalog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [CatalogSelectionService, CatalogVirtualizer],
  imports: [
    SearchBar,
    EntryMenu,
    CatalogItem,
    CatalogToolbar,
    CatalogDetailHeader,
    NgTemplateOutlet,
    LucideChevronLeft,
    LucideChevronDown,
    LucidePlus,
  ],
  templateUrl: './catalog.html',
  styleUrl: './catalog.scss',
})
export class Catalog implements AfterViewInit {
  protected readonly library = inject(CatalogService);
  protected readonly layoutService = inject(LayoutService);
  protected readonly processing = inject(ProcessingStatusService);
  protected readonly catalogSelection = inject(CatalogSelectionService);
  protected readonly virtualizer = inject(CatalogVirtualizer);

  private readonly songsService = inject(SongsService);
  private readonly settingsService = inject(SettingsService);
  private readonly actions = inject(PlaybackActions);
  private readonly entryActions = inject(EntryActionsService);
  private readonly playlistsService = inject(PlaylistsService);
  private readonly popupState = inject(PopupStateService);
  private readonly partySession = inject(PartySessionService);
  private readonly router = inject(Router);
  private readonly artistInfo = inject(ArtistInfoService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly libraryPage = viewChild<ElementRef<HTMLElement>>('libraryPage');
  readonly headerWrap = viewChild<ElementRef<HTMLElement>>('headerWrap');
  readonly toolbarSticky = viewChild<ElementRef<HTMLElement>>('toolbarSticky');
  readonly entriesEl = viewChild<ElementRef<HTMLElement>>('entriesEl');
  readonly sharedMenu = viewChild<EntryMenu>('sharedMenu');

  readonly headerHeight = signal<number | null>(null);
  readonly toolbarHeight = signal<number | null>(null);

  readonly currentSongEntryKey = computed(() => {
    const song = this.songsService.currentSong();
    return song ? `song:${songKey(song)}` : null;
  });

  readonly fitSinger = computed(() => this.partySession.singerForFitSorting());

  readonly tab = this.library.activeTab;
  readonly sort = computed(() => this.library.sorts()[this.tab()]);
  readonly layout = signal<'grid' | 'list'>('grid');
  readonly lyricsFilter = this.library.lyricsFilter;
  readonly languageFilter = this.library.languageFilter;
  readonly sourceFilter = signal<SourceFilter>('all');
  readonly hasActiveSongFilters = computed(
    () =>
      this.lyricsFilter() !== 'all' ||
      this.sourceFilter() !== 'all' ||
      this.languageFilter() !== 'all',
  );
  readonly detail = signal<CatalogEntry | null>(null);
  readonly detailLoading = signal(false);
  readonly collapsedAlbums = signal<ReadonlySet<string>>(new Set());
  readonly playlistDraft = signal<{ id: string | null; name: string } | null>(null);
  readonly actionError = signal('');
  readonly playlists = this.playlistsService.playlists;
  readonly toolbarHidden = signal(false);

  private readonly lastGoodSnapshot = signal<StaleEntriesSnapshot | null>(null);

  readonly menuTarget = signal<MenuTargetState | null>(null);
  readonly menuSelectedCount = computed(() => {
    const target = this.menuTarget();
    return target && this.catalogSelection.isEntrySelected(target.entry, target.index)
      ? this.catalogSelection.selection().size
      : 0;
  });
  readonly menuPlayable = computed(() => {
    const target = this.menuTarget();
    return target ? !this.isEntryDisabled(target.entry) : false;
  });

  readonly showAlbumColumn = computed(() => {
    const detail = this.detail();
    return !detail || detail.kind === 'playlist' || detail.kind === 'genre';
  });

  readonly pagedSongsQuery = computed<PagedSongsQuery>(() => {
    const range = extractSingerRangeHz(this.fitSinger());
    const lang = this.languageFilter();
    return {
      sort: this.sort(),
      lyricsFilter: this.lyricsFilter(),
      sourceFilter: this.sourceFilter(),
      language: lang !== 'all' ? lang : undefined,
      singerMinHz: range.minHz,
      singerMaxHz: range.maxHz,
      singerTessituraMaxHz: range.tessituraMaxHz,
    };
  });

  readonly useServerPaging = computed(
    () => this.library.pagedMode() && !this.detail() && this.tab() !== 'playlists',
  );

  readonly activeEntryKind = computed<CatalogEntry['kind']>(() => {
    if (this.detail()) return 'song';
    switch (this.tab()) {
      case 'albums':
        return 'album';
      case 'artists':
        return 'artist';
      case 'genres':
        return 'genre';
      case 'playlists':
        return 'playlist';
      default:
        return 'song';
    }
  });

  private readonly visitedTabs = new Set<CatalogTab>();
  private tabInitialized = false;
  private filterInitialized = false;
  private fitSingerInitialized = false;
  private layoutInitialized = false;
  private refreshInitialized = false;
  private initialDataAnimated = false;
  private pendingHydrationAnim: 'stagger' | 'fade' | null = null;
  private skipTabReset = false;
  private routeActive = true;
  private savedScrollTop = 0;
  private detailScrollTop: number | null = null;
  private detailScrollTab: CatalogTab | null = null;
  private scrollContainer: HTMLElement | null = null;
  private lastScrollTop = 0;
  private scrollRestoreSeq = 0;
  private detailLoadSeq = 0;
  private animSeq = 0;
  private lastHandledReplaceSeq = 0;
  private activeAnimations: Animation[] = [];

  private readonly onContainerScroll = (): void => {
    if (!this.routeActive || !this.host.nativeElement.isConnected) return;
    const scroller = this.scrollContainer;
    if (!scroller) return;

    const top = Math.max(0, scroller.scrollTop);
    this.savedScrollTop = top;
    this.virtualizer.syncScroll(top);

    if (this.detail()) {
      this.lastScrollTop = top;
      return;
    }

    const delta = top - this.lastScrollTop;
    this.lastScrollTop = top;

    let nextHidden = this.toolbarHidden();
    if (this.hasOpenToolbarPopup() || top <= 56) {
      nextHidden = false;
    } else if (delta > 8) {
      nextHidden = true;
    } else if (delta < -6) {
      nextHidden = false;
    }

    if (nextHidden !== this.toolbarHidden()) {
      this.ngZone.run(() => this.toolbarHidden.set(nextHidden));
    }
  };

  private withPhoto(entry: CatalogEntry): CatalogEntry {
    const photo = entry.kind === 'artist' ? this.artistInfo.info(entry.title)?.photo_url : null;
    return photo ? { ...entry, covers: [photo] } : entry;
  }

  readonly detailEntry = computed(() => {
    const current = this.detail();
    if (!current) return null;
    if (current.kind === 'playlist' && current.playlistId) {
      const livePl = this.playlists().find((p) => p.id === current.playlistId);
      if (livePl) {
        if (!this.library.pagedMode()) {
          return playlistEntry(livePl, this.library.songByKey());
        }
        return {
          ...current,
          title: livePl.name,
          covers: livePl.cover_urls.length ? livePl.cover_urls : current.covers,
          count: livePl.song_count,
          subtitle: `${livePl.song_count} ${livePl.song_count === 1 ? 'song' : 'songs'}`,
        };
      }
    }
    if (!this.library.pagedMode()) {
      const live = this.findLocalEntry(current.key);
      if (live) return this.withPhoto(live);
    }
    return this.withPhoto(current);
  });

  readonly detailBio = computed(() => {
    const current = this.detailEntry();
    return current?.kind === 'artist' ? this.artistInfo.info(current.title) : null;
  });

  /** Full local entries (kept free of artistInfo signal reads so photo loads never re-sort the list). */
  readonly entries = computed<CatalogEntry[]>(() => {
    const detail = this.detailEntry();
    if (detail) return this.detailSongs(detail);
    if (this.useServerPaging()) return [];

    switch (this.tab()) {
      case 'albums':
        return sortEntries(this.library.albums().map(albumEntry), this.sort());
      case 'artists':
        return sortEntries(this.library.artists().map(artistEntry), this.sort());
      case 'genres':
        return sortEntries(this.library.genres().map(genreGroupEntry), this.sort());
      case 'playlists':
        return sortEntries(
          this.playlists().map((p) => playlistEntry(p, this.library.songByKey())),
          this.sort(),
        );
      default: {
        const filter = this.lyricsFilter();
        const source = this.sourceFilter();
        const language = this.languageFilter();
        const languageFold = language !== 'all' ? language.trim().toLowerCase() : '';
        const songs = this.library.songs().filter((song) => {
          const level = song.lyrics_level ?? 'none';
          const lyricsOk =
            filter === 'all' || (filter === 'duet' ? song.is_duet === true : level === filter);
          if (!lyricsOk) return false;
          if (languageFold) {
            const songLang = song.language?.trim().toLowerCase() ?? '';
            if (songLang !== languageFold) return false;
          }
          if (source === 'all') return true;
          if (source === 'audio') return hasAudioStems(song);
          if (source === 'midi') return Boolean(song.has_midi_karaoke || song.is_midi_only);
          if (source === 'hybrid') return Boolean(hasAudioStems(song) && song.has_midi_karaoke);
          if (source === 'melody') return song.has_melody_guide === true;
          return true;
        });
        if (this.sort() === 'best-fit') {
          return sortSongsByVocalFit(songs, this.fitSinger()).map(songEntry);
        }
        return sortEntries(songs.map(songEntry), this.sort());
      }
    }
  });

  readonly pagedMeta = computed<{ total: number; initialized: boolean }>(() => {
    if (!this.useServerPaging()) return { total: 0, initialized: true };
    switch (this.tab()) {
      case 'albums':
        return this.library.getPagedAlbumsMeta(this.sort());
      case 'artists':
        return this.library.getPagedArtistsMeta(this.sort());
      case 'genres':
        return this.library.getPagedGenresMeta(this.sort());
      default:
        return this.library.getPagedSongsMeta(this.pagedSongsQuery());
    }
  });

  readonly totalEntryCount = computed(() =>
    this.useServerPaging() ? this.pagedMeta().total : this.entries().length,
  );

  readonly effectiveLayout = computed(() =>
    this.detail() || this.tab() === 'songs' ? 'list' : this.layout(),
  );

  readonly virtualRange = this.virtualizer.range;

  readonly pagedWindowLoading = computed(() => {
    if (!this.useServerPaging() || !this.library.loaded()) return false;
    const { start, end } = this.virtualRange();
    const sliceEnd = Math.max(end, start + 1);
    switch (this.tab()) {
      case 'albums':
        return this.library.isPagedAlbumsWindowLoading(this.sort(), start, sliceEnd);
      case 'artists':
        return this.library.isPagedArtistsWindowLoading(this.sort(), start, sliceEnd);
      case 'genres':
        return this.library.isPagedGenresWindowLoading(this.sort(), start, sliceEnd);
      default:
        return this.library.isPagedSongsWindowLoading(this.pagedSongsQuery(), start, sliceEnd);
    }
  });

  readonly renderedEntries = computed<CatalogEntry[]>(() => {
    if (this.useServerPaging()) {
      const { start, end } = this.virtualRange();
      const sliceEnd = Math.max(end, start + 1);
      switch (this.tab()) {
        case 'albums':
          return this.library.getPagedAlbumsSlice(this.sort(), start, sliceEnd).map(albumSummaryEntry);
        case 'artists':
          return this.library
            .getPagedArtistsSlice(this.sort(), start, sliceEnd)
            .map((a) => this.withPhoto(artistSummaryEntry(a)));
        case 'genres':
          return this.library.getPagedGenresSlice(this.sort(), start, sliceEnd).map(genreSummaryEntry);
        default:
          return this.library
            .getPagedSongsSlice(this.pagedSongsQuery(), start, sliceEnd)
            .map(songEntry);
      }
    }

    const all = this.entries();
    const { active, start, end } = this.virtualRange();
    const slice = active ? all.slice(start, end) : all;
    if (!this.detail() && this.tab() === 'artists') {
      return slice.map((entry) => this.withPhoto(entry));
    }
    return slice;
  });

  /**
   * Stale-while-revalidate display list: when switching sort/filter in server-paged mode,
   * retains the previous same-tab/same-layout rows softly dimmed until the new page arrives.
   */
  readonly displayedEntries = computed<CatalogEntry[]>(() => {
    const live = this.renderedEntries();
    if (live.length > 0) return live;
    if (this.useServerPaging() && !this.pagedMeta().initialized) {
      const snap = this.lastGoodSnapshot();
      if (snap && snap.tab === this.tab() && snap.layout === this.effectiveLayout()) {
        return snap.entries;
      }
    }
    return live;
  });

  readonly isRevalidating = computed(() => {
    if (!this.useServerPaging()) return false;
    if (!this.pagedMeta().initialized && this.displayedEntries().length > 0) return true;
    return this.pagedWindowLoading() && this.renderedEntries().length > 0;
  });

  readonly showInitialSkeletons = computed(() => {
    if (this.detail()) {
      return this.detailLoading() && this.entries().length === 0;
    }
    if (this.displayedEntries().length > 0 || this.totalEntryCount() > 0) return false;
    if (this.library.loading()) return true;
    if (!this.library.loaded() && this.tab() !== 'playlists') return true;
    if (this.library.scanning() && this.tab() !== 'playlists') return true;
    if (this.useServerPaging() && !this.pagedMeta().initialized) return true;
    return false;
  });

  readonly showVirtualWindowSkeletons = computed(
    () =>
      !this.detail() &&
      this.useServerPaging() &&
      this.totalEntryCount() > 0 &&
      this.displayedEntries().length === 0,
  );

  readonly showEmptyState = computed(() => {
    if (this.detail()) {
      return !this.detailLoading() && this.entries().length === 0;
    }
    if (this.showInitialSkeletons()) return false;
    if (this.totalEntryCount() > 0 || this.displayedEntries().length > 0) return false;
    return (
      !this.library.loading() &&
      !this.library.scanning() &&
      !this.library.loadingPage() &&
      this.pagedMeta().initialized
    );
  });

  readonly skeletonSlots = computed<readonly number[]>(() => {
    const detail = this.detail();
    if (detail) {
      const count = Math.max(4, Math.min(10, detail.count || 8));
      return LIST_SKELETON_SLOTS.slice(0, count);
    }
    return this.effectiveLayout() === 'grid' ? GRID_SKELETON_SLOTS : LIST_SKELETON_SLOTS;
  });

  readonly skeletonRound = computed(() => !this.detail() && this.tab() === 'artists');

  /** Subtle non-blocking header pill while folders are being indexed or catalog is syncing. */
  readonly syncStatusLabel = computed<string | null>(() => {
    if (this.library.scanning()) {
      return this.library.totalSongsCount() > 0 ? 'Updating catalog…' : 'Indexing folders…';
    }
    if (this.library.refreshing() && this.displayedEntries().length > 0) {
      return 'Syncing…';
    }
    return null;
  });

  readonly visibleEntries = computed(() => {
    if (this.useServerPaging()) return this.renderedEntries();
    return this.detail()?.kind === 'artist'
      ? this.entries().filter((entry) => !this.isAlbumCollapsed(entry))
      : this.entries();
  });

  readonly artistGroups = computed(() => {
    if (this.detail()?.kind !== 'artist') return [];
    const groups: { key: string; entries: CatalogEntry[] }[] = [];
    for (const entry of this.entries()) {
      const key = this.albumKey(entry);
      const last = groups[groups.length - 1];
      if (last?.key === key) last.entries.push(entry);
      else groups.push({ key, entries: [entry] });
    }
    return groups;
  });

  readonly resultSummary = computed(() => {
    if (this.detail()) return '';
    if (this.useServerPaging() && !this.pagedMeta().initialized) {
      const snap = this.lastGoodSnapshot();
      return snap && snap.tab === this.tab() ? snap.summary : '';
    }
    if (!this.library.loaded() && this.totalEntryCount() === 0) return '';
    const count = this.totalEntryCount();
    const formatted = count.toLocaleString();
    if (this.tab() === 'songs') {
      const singer = this.fitSinger();
      const lang = this.languageFilter();
      const parts = [`${formatted} ${count === 1 ? 'song' : 'songs'}`];
      if (lang !== 'all') parts.push(lang);
      if (singer) parts.push(`Fit for ${singer.name}`);
      else if (this.lyricsFilter() !== 'all' || this.sourceFilter() !== 'all') {
        parts.push('Filtered');
      }
      return parts.join(' · ');
    }
    const unit =
      this.tab() === 'albums'
        ? ['album', 'albums']
        : this.tab() === 'artists'
          ? ['artist', 'artists']
          : this.tab() === 'genres'
            ? ['genre', 'genres']
            : ['playlist', 'playlists'];
    return `${formatted} ${count === 1 ? unit[0] : unit[1]}`;
  });

  constructor() {
    void this.library.load();
    this.playlistsService.refresh();
    this.routeActive = this.isCatalogUrl(this.router.url);

    this.catalogSelection.bind({
      getBoxHost: () => this.libraryPage()?.nativeElement ?? null,
      getScrollContainer: () => this.getScrollContainer(),
      getEntriesElement: () => this.entriesEl()?.nativeElement ?? null,
      isPagedMode: () => this.useServerPaging(),
      getTotalCount: () => this.totalEntryCount(),
      getVisibleEntries: () => this.visibleEntries(),
      getEntryKind: () => this.activeEntryKind(),
      getVirtualMetrics: () =>
        this.detail()?.kind === 'artist' || !this.entriesEl()
          ? null
          : this.virtualizer.metrics(),
      isPagedIndexProcessing: (index) => {
        if (this.tab() !== 'songs') return false;
        const song = this.library.getLoadedPagedSongAt(this.pagedSongsQuery(), index);
        return song ? this.processing.isEntryProcessing(songEntry(song)) : false;
      },
      getLoadedPagedSongs: (indices) => this.getLoadedPagedSongsForIndices(indices),
      prefetchPagedIndices: (indices) => this.prefetchPagedSelection(indices),
    });

    // Track exact header & multi-row toolbar heights so sticky blur and virtualizer offset stay aligned.
    effect((onCleanup) => {
      this.detail();
      this.tab();
      this.layoutService.uiScale();
      const headerEl = this.headerWrap()?.nativeElement ?? null;
      const toolbarEl = this.toolbarSticky()?.nativeElement ?? null;
      if (!toolbarEl) {
        this.toolbarHeight.set(0);
      }
      if (!headerEl && !toolbarEl) return;

      const syncHeights = (): void => {
        let changed = false;
        if (headerEl?.isConnected) {
          const nextH = Math.ceil(headerEl.getBoundingClientRect().height);
          if (nextH > 0 && nextH !== untracked(() => this.headerHeight())) {
            changed = true;
            this.ngZone.run(() => this.headerHeight.set(nextH));
          }
        }
        if (toolbarEl?.isConnected) {
          const nextT = Math.ceil(toolbarEl.getBoundingClientRect().height);
          if (nextT >= 0 && nextT !== untracked(() => this.toolbarHeight())) {
            changed = true;
            this.ngZone.run(() => this.toolbarHeight.set(nextT));
          }
        }
        if (changed) {
          this.virtualizer.scheduleMeasure();
        }
      };

      syncHeights();
      let roFrame: number | null = null;
      const scheduleSync = (): void => {
        if (roFrame !== null) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = null;
          syncHeights();
        });
      };
      const observer =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
      this.ngZone.runOutsideAngular(() => {
        if (headerEl) observer?.observe(headerEl);
        if (toolbarEl) observer?.observe(toolbarEl);
      });
      const frame = requestAnimationFrame(syncHeights);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        if (roFrame !== null) cancelAnimationFrame(roFrame);
        observer?.disconnect();
      });
    });

    // Ensure server language facets are loaded whenever paged mode is active.
    effect(() => {
      if (this.library.pagedMode() && this.library.loaded() && !this.library.catalogLanguages().length) {
        untracked(() => void this.library.loadCatalogLanguages());
      }
    });

    // Live-sync open collection detail pages (Album / Artist / Genre / Playlist) after metadata edits.
    effect(() => {
      const batch = this.library.lastReplacedBatch();
      if (!batch || batch.seq === this.lastHandledReplaceSeq) return;
      this.lastHandledReplaceSeq = batch.seq;

      untracked(() => this.syncOpenDetailAfterEdit(batch.pairs, batch.facetsDirty));
    });

    // Record latest rendered slice for smooth same-tab stale-while-revalidate transitions.
    effect(() => {
      if (this.detail()) return;
      const live = this.renderedEntries();
      if (!live.length) return;
      const snapshot: StaleEntriesSnapshot = {
        tab: this.tab(),
        layout: this.effectiveLayout(),
        entries: live,
        summary: untracked(() => this.resultSummary()),
      };
      untracked(() => this.lastGoodSnapshot.set(snapshot));
    });

    // Keep virtualizer synced with count, layout, and mounted list container.
    effect(() => {
      const isArtistDetail = this.detail()?.kind === 'artist';
      const count = this.totalEntryCount();
      const mode = this.effectiveLayout();
      const el = this.entriesEl()?.nativeElement ?? null;

      untracked(() => {
        this.virtualizer.enabled.set(!isArtistDetail);
        this.virtualizer.layout.set(mode);
        this.virtualizer.totalCount.set(count);
        this.virtualizer.bind(this.getScrollContainer(), el);
        this.virtualizer.scheduleMeasure();
      });
    });

    // Fetch windowed SQLite pages on demand whenever pagedMode() is active.
    effect(() => {
      if (!this.useServerPaging() || !this.library.loaded()) return;
      const activeTab = this.tab();
      const activeSort = this.sort();
      const songsQuery = this.pagedSongsQuery();
      const range = this.virtualRange();
      const meta = this.pagedMeta();
      const start = range.start;
      const end = meta.initialized ? Math.max(range.end, start + 1) : 1;

      untracked(() => {
        if (activeTab === 'albums') {
          this.library.ensureAlbumsWindow(activeSort, start, end);
        } else if (activeTab === 'artists') {
          this.library.ensureArtistsWindow(activeSort, start, end);
        } else if (activeTab === 'genres') {
          this.library.ensureGenresWindow(activeSort, start, end);
        } else {
          this.library.ensureSongsWindow(songsQuery, start, end);
        }
      });
    });

    // Clear stale selection and scroll to top smoothly whenever the catalog is refreshed from disk.
    effect(() => {
      this.library.refreshSeq();
      if (!this.refreshInitialized) {
        this.refreshInitialized = true;
        return;
      }
      untracked(() => {
        this.catalogSelection.clear();
        if (this.routeActive) {
          this.scrollToTopSmooth();
        } else {
          this.savedScrollTop = 0;
        }
      });
    });

    // Animate on initial cold hydration or when a paged tab/filter receives its first real items.
    effect(() => {
      const hasEntries = this.renderedEntries().length > 0;
      if (!hasEntries) return;
      untracked(() => {
        if (!this.initialDataAnimated) {
          this.initialDataAnimated = true;
          this.pendingHydrationAnim = null;
          if (!this.detail()) this.visitedTabs.add(this.tab());
          this.scheduleEntranceAnimation('stagger');
          return;
        }
        if (this.pendingHydrationAnim) {
          const mode = this.pendingHydrationAnim;
          this.pendingHydrationAnim = null;
          this.scheduleEntranceAnimation(mode);
        }
      });
    });

    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event instanceof NavigationStart) {
        if (this.routeActive && this.host.nativeElement.isConnected) {
          const scroller = this.getScrollContainer();
          if (scroller) this.savedScrollTop = Math.max(0, scroller.scrollTop);
        }
      } else if (event instanceof NavigationEnd) {
        const onCatalog = this.isCatalogUrl(event.urlAfterRedirects);
        const wasActive = this.routeActive;
        this.routeActive = onCatalog;

        if (onCatalog && !wasActive) {
          if (!this.library.pendingOpen()) {
            this.applyScrollTop(this.savedScrollTop, true);
          }
          if (!this.detail()) this.visitedTabs.add(this.tab());
          this.scheduleEntranceAnimation('stagger');
        }
      }
    });

    this.destroyRef.onDestroy(() => {
      this.cancelEntranceAnimation();
      this.scrollContainer?.removeEventListener('scroll', this.onContainerScroll);
      this.scrollContainer = null;
    });

    // Request artist photos only for visible artists (only pass a folder hint when it matches the artist alone).
    effect(() => {
      const detail = this.detailEntry();
      const safeFolder = (entry: CatalogEntry): string | undefined => {
        const targetKey = canonicalArtistKey(entry.title);
        const candidates = [entry.songs[0]?.artist, entry.artist];
        for (const cand of candidates) {
          if (cand && canonicalArtistKey(cand) === targetKey) return cand;
        }
        return undefined;
      };
      if (detail?.kind === 'artist') {
        this.artistInfo.request(detail.title, safeFolder(detail));
      } else if (!detail && this.tab() === 'artists') {
        for (const entry of this.renderedEntries()) {
          if (entry.kind === 'artist') {
            this.artistInfo.request(entry.title, safeFolder(entry));
          }
        }
      }
    });

    // Tab switches: clear selection and stagger only on first visit to that tab.
    effect(() => {
      const activeTab = this.tab();
      if (!this.tabInitialized) {
        this.tabInitialized = true;
        return;
      }
      untracked(() => {
        this.toolbarHidden.set(false);
        if (this.skipTabReset) {
          this.skipTabReset = false;
          return;
        }
        this.detailScrollTop = null;
        this.detailScrollTab = null;
        this.detail.set(null);
        this.detailLoading.set(false);
        this.catalogSelection.clear();
        this.applyScrollTop(0);

        const isFirstVisit = !this.visitedTabs.has(activeTab);
        this.visitedTabs.add(activeTab);
        this.initialDataAnimated = true;
        const mode: 'stagger' | 'fade' = isFirstVisit ? 'stagger' : 'fade';
        if (this.renderedEntries().length > 0) {
          this.pendingHydrationAnim = null;
          this.scheduleEntranceAnimation(mode);
        } else {
          this.pendingHydrationAnim = mode;
        }
      });
    });

    // Grid <-> List layout toggle: fade only.
    effect(() => {
      this.layout();
      if (!this.layoutInitialized) {
        this.layoutInitialized = true;
        return;
      }
      untracked(() => this.scheduleEntranceAnimation('fade'));
    });

    // Lyrics, source & language filter changes: clear selection and fade.
    effect(() => {
      this.lyricsFilter();
      this.sourceFilter();
      this.languageFilter();
      if (!this.filterInitialized) {
        this.filterInitialized = true;
        return;
      }
      untracked(() => {
        this.catalogSelection.clear();
        this.applyScrollTop(0);
        if (this.renderedEntries().length > 0) {
          this.pendingHydrationAnim = null;
          this.scheduleEntranceAnimation('fade');
        } else {
          this.pendingHydrationAnim = 'fade';
        }
      });
    });

    // Voice-fit singer changes can reorder songs when sorted by Voice Fit or in server-paged mode.
    effect(() => {
      this.fitSinger();
      if (!this.fitSingerInitialized) {
        this.fitSingerInitialized = true;
        return;
      }
      untracked(() => {
        if (!this.detail() && this.tab() === 'songs' && (this.sort() === 'best-fit' || this.useServerPaging())) {
          this.catalogSelection.clear();
        }
      });
    });

    // Opening a collection via Go to Artist / Go to Album / Search: works in both local & paged mode.
    effect(() => {
      const key = this.library.pendingOpen();
      if (!key) return;
      const localEntry = this.findLocalEntry(key);
      if (localEntry) {
        untracked(() => {
          this.library.pendingOpen.set(null);
          this.openDetailEntry(localEntry);
        });
        return;
      }
      if (!this.library.loaded()) return;
      untracked(() => {
        this.library.pendingOpen.set(null);
        if (this.library.pagedMode()) {
          void this.openPagedPendingKey(key);
        }
      });
    });
  }

  ngAfterViewInit(): void {
    const scroller = this.getScrollContainer();
    if (scroller) {
      this.lastScrollTop = scroller.scrollTop;
      this.virtualizer.bind(scroller, this.entriesEl()?.nativeElement ?? null);
      this.ngZone.runOutsideAngular(() => {
        scroller.addEventListener('scroll', this.onContainerScroll, { passive: true });
      });
    }
  }

  isEntryDisabled(entry: CatalogEntry): boolean {
    if (entry.kind !== 'song' && entry.songs.length === 0 && entry.count > 0) {
      return false;
    }
    return this.processing.isEntryUnavailable(entry);
  }

  resetSongFilters(): void {
    this.lyricsFilter.set('all');
    this.sourceFilter.set('all');
    this.languageFilter.set('all');
  }

  editArtistPhoto(): void {
    const detail = this.detailEntry();
    if (!detail || detail.kind !== 'artist') return;
    void this.run(async () => {
      const songs = await this.resolveEntrySongs(detail);
      if (!songs.length) return;
      const targetKey = canonicalArtistKey(detail.title);
      const representative =
        songs.find(
          (s) =>
            canonicalArtistKey(s.display_artist || s.artist) === targetKey ||
            canonicalArtistKey(s.artist) === targetKey,
        ) ?? songs[0];
      requestArtistPhotoTarget(detail.title);
      requestEditorInitialTab('cover');
      await this.entryActions.perform(
        { kind: 'song', title: representative.title, songs: [representative] },
        'edit',
      );
    });
  }

  scrollToTopSmooth(): void {
    this.toolbarHidden.set(false);
    this.scrollRestoreSeq++;
    this.savedScrollTop = 0;
    this.lastScrollTop = 0;

    const scroller = this.getScrollContainer();
    if (!scroller || scroller.scrollTop <= 1) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    scroller.scrollTo({
      top: 0,
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
  }

  private getLoadedPagedSongsForIndices(indices: readonly number[]): SongManifest[] {
    if (!indices.length) return [];
    const activeTab = this.tab();
    if (activeTab === 'songs') {
      return this.library.getLoadedPagedSongsAtIndices(this.pagedSongsQuery(), indices);
    }
    if (activeTab === 'albums') {
      const summaries = this.library.getLoadedPagedAlbumsAtIndices(this.sort(), indices);
      return dedupeSongs(
        summaries.flatMap((a) => this.library.getCachedGroupSongs('album', a.key) ?? []),
      );
    }
    if (activeTab === 'artists') {
      const summaries = this.library.getLoadedPagedArtistsAtIndices(this.sort(), indices);
      return dedupeSongs(
        summaries.flatMap((a) => this.library.getCachedGroupSongs('artist', a.key) ?? []),
      );
    }
    if (activeTab === 'genres') {
      const summaries = this.library.getLoadedPagedGenresAtIndices(this.sort(), indices);
      return dedupeSongs(
        summaries.flatMap((g) => this.library.getCachedGroupSongs('genre', g.key) ?? []),
      );
    }
    return [];
  }

  private prefetchPagedSelection(indices: readonly number[]): void {
    if (!this.useServerPaging() || !indices.length) return;
    const activeTab = this.tab();
    if (activeTab === 'songs') {
      void this.library.loadPagedSongsAtIndices(this.pagedSongsQuery(), indices).catch(() => undefined);
    } else if (activeTab === 'albums') {
      void this.library.loadPagedAlbumsAtIndices(this.sort(), indices).catch(() => undefined);
    } else if (activeTab === 'artists') {
      void this.library.loadPagedArtistsAtIndices(this.sort(), indices).catch(() => undefined);
    } else if (activeTab === 'genres') {
      void this.library.loadPagedGenresAtIndices(this.sort(), indices).catch(() => undefined);
    }
  }

  private async resolvePagedSelectedSongs(): Promise<SongManifest[]> {
    const indices = this.catalogSelection.getSelectedPagedIndices();
    if (!indices.length) return [];

    const activeTab = this.tab();
    if (activeTab === 'songs') {
      const songs = await this.library.loadPagedSongsAtIndices(this.pagedSongsQuery(), indices);
      return dedupeSongs(songs);
    }

    const kind =
      activeTab === 'albums' ? 'album' : activeTab === 'artists' ? 'artist' : 'genre';
    let keys: string[];
    if (kind === 'album') {
      keys = (await this.library.loadPagedAlbumsAtIndices(this.sort(), indices)).map((a) => a.key);
    } else if (kind === 'artist') {
      keys = (await this.library.loadPagedArtistsAtIndices(this.sort(), indices)).map((a) => a.key);
    } else {
      keys = (await this.library.loadPagedGenresAtIndices(this.sort(), indices)).map((g) => g.key);
    }

    const collected: SongManifest[] = [];
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < keys.length) {
        const key = keys[cursor++];
        const groupSongs = await this.library.loadGroupSongs(kind, key);
        collected.push(...groupSongs);
      }
    };
    const concurrency = Math.min(GROUP_FETCH_CONCURRENCY, keys.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return dedupeSongs(collected);
  }

  private async resolveSelectedSongsForAction(
    entry: CatalogEntry,
    index: number | null,
    ownSongsOnly: boolean,
  ): Promise<SongManifest[]> {
    if (ownSongsOnly) {
      return this.resolveEntrySongs(entry);
    }

    const inSelection = this.catalogSelection.isEntrySelected(entry, index);
    if (!inSelection) {
      return this.resolveEntrySongs(entry);
    }

    if (this.useServerPaging()) {
      return this.resolvePagedSelectedSongs();
    }

    const selected = this.catalogSelection.selection();
    const chosen = this.visibleEntries().filter((item) => selected.has(item.key));
    if (!chosen.length) return this.resolveEntrySongs(entry);

    if (chosen.some((item) => item.kind !== 'song' && item.songs.length === 0 && item.count > 0)) {
      const resolved = await Promise.all(chosen.map((item) => this.resolveEntrySongs(item)));
      return dedupeSongs(resolved.flat());
    }
    return dedupeSongs(chosen.flatMap((item) => item.songs));
  }

  private scrollIndexIntoView(index: number): void {
    const scroller = this.getScrollContainer();
    if (!scroller) return;

    if (this.detail()?.kind === 'artist') {
      const entries = this.visibleEntries();
      const target = entries[index];
      if (!target) return;
      const el = this.host.nativeElement.querySelector<HTMLElement>(
        `app-catalog-item[data-entry-key="${CSS.escape(target.key)}"]`,
      );
      el?.scrollIntoView({ block: 'nearest' });
      return;
    }

    const m = this.virtualizer.metrics();
    const cols = this.effectiveLayout() === 'grid' ? Math.max(1, m.columns) : 1;
    const row = Math.floor(index / cols);
    const itemTop = m.listOffsetTop + row * m.rowStride;
    const itemBottom = itemTop + m.rowHeight;

    const h = this.headerHeight() ?? 92;
    const t = this.toolbarHeight() ?? 54;
    const topClearance = this.detail() ? h + 16 : h + t + 16;
    const bottomClearance = 88;
    const viewTop = scroller.scrollTop + topClearance;
    const viewBottom = scroller.scrollTop + scroller.clientHeight - bottomClearance;

    let nextTop: number | null = null;
    if (itemTop < viewTop) {
      nextTop = Math.max(0, itemTop - topClearance);
    } else if (itemBottom > viewBottom) {
      nextTop = Math.max(0, itemBottom - scroller.clientHeight + bottomClearance);
    }

    if (nextTop !== null) {
      scroller.scrollTop = nextTop;
      this.savedScrollTop = scroller.scrollTop;
      this.lastScrollTop = scroller.scrollTop;
      this.virtualizer.syncScroll(scroller.scrollTop);
    }
  }

  private syncOpenDetailAfterEdit(
    pairs: readonly { previous: { artist: string; album: string; title: string }; updated: SongManifest }[],
    facetsDirty: boolean,
  ): void {
    const current = this.detail();
    if (!current || !pairs.length) return;

    const byOldKey = new Map(pairs.map((p) => [songKey(p.previous), p.updated]));
    const touched = current.songs.some((s) => byOldKey.has(songKey(s)));
    if (!touched && !facetsDirty) return;

    const updatedSongs = current.songs.map((s) => byOldKey.get(songKey(s)) ?? s);

    if (!this.library.pagedMode()) {
      const liveSame = this.findLocalEntry(current.key);
      if (liveSame) {
        this.detail.set(liveSame);
        return;
      }

      if (current.kind === 'album' && updatedSongs.length) {
        const newKey = `album:${canonicalAlbumKey(updatedSongs[0], this.settingsService.artistDelimiters())}`;
        const liveMoved = this.findLocalEntry(newKey);
        if (liveMoved) {
          this.detail.set(liveMoved);
          return;
        }
      } else if (current.kind === 'artist' && updatedSongs.length) {
        const firstArtists = splitMetadataValues(
          songArtist(updatedSongs[0]),
          this.settingsService.artistDelimiters(),
          'artist',
        );
        const movedKey = `artist:${canonicalArtistKey(firstArtists[0] ?? songArtist(updatedSongs[0]))}`;
        const liveMoved = this.findLocalEntry(movedKey);
        if (liveMoved) {
          this.detail.set(liveMoved);
          return;
        }
      }

      const covers = [...new Set(updatedSongs.map(songCover).filter((c): c is string => !!c))].slice(
        0,
        current.kind === 'genre' || current.kind === 'playlist' ? 4 : 1,
      );
      this.detail.set({
        ...current,
        songs: updatedSongs,
        covers: covers.length ? covers : current.covers,
        count: updatedSongs.length,
        duration: updatedSongs.reduce((sum, s) => sum + Number(s.duration_seconds ?? 0), 0),
      });
      return;
    }

    const nextCovers = [...new Set(updatedSongs.map(songCover).filter((c): c is string => !!c))].slice(
      0,
      current.kind === 'genre' || current.kind === 'playlist' ? 4 : 1,
    );
    const nextDuration = updatedSongs.reduce((sum, s) => sum + Number(s.duration_seconds ?? 0), 0);

    let nextTitle = current.title;
    let nextSubtitle = current.subtitle;
    let nextKey = current.key;

    if (current.kind === 'album' && updatedSongs.length) {
      const first = updatedSongs[0];
      const newAlbKey = canonicalAlbumKey(first, this.settingsService.artistDelimiters());
      const albArtist =
        updatedSongs.map((s) => s.album_artist?.trim()).find(Boolean) ||
        splitMetadataValues(songArtist(first), this.settingsService.artistDelimiters(), 'artist')[0] ||
        songArtist(first);
      nextTitle = songAlbum(first);
      nextSubtitle = albArtist;
      nextKey = `album:${newAlbKey}`;
    }

    this.detail.set({
      ...current,
      key: nextKey,
      title: nextTitle,
      subtitle: nextSubtitle,
      songs: updatedSongs,
      covers: nextCovers.length ? nextCovers : current.covers,
      count: updatedSongs.length,
      duration: nextDuration,
    });

    if (
      facetsDirty &&
      (current.kind === 'album' || current.kind === 'artist' || current.kind === 'genre')
    ) {
      const seq = ++this.detailLoadSeq;
      const rawKey = nextKey.slice(current.kind.length + 1);
      void this.library.loadGroupSongs(current.kind, rawKey, true).then((fresh) => {
        if (seq !== this.detailLoadSeq || !fresh.length) return;
        const refreshedCovers = [
          ...new Set(fresh.map(songCover).filter((c): c is string => !!c)),
        ].slice(0, current.kind === 'genre' ? 4 : 1);
        this.detail.update((cur) =>
          cur && cur.key === nextKey
            ? {
                ...cur,
                songs: fresh,
                covers: refreshedCovers.length ? refreshedCovers : cur.covers,
                count: fresh.length,
                duration: fresh.reduce((sum, s) => sum + Number(s.duration_seconds ?? 0), 0),
                subtitle:
                  current.kind === 'album'
                    ? cur.subtitle
                    : `${fresh.length} ${fresh.length === 1 ? 'song' : 'songs'}`,
              }
            : cur,
        );
      });
    }
  }

  private getScrollContainer(): HTMLElement | null {
    if (this.scrollContainer?.isConnected) return this.scrollContainer;
    this.scrollContainer = this.host.nativeElement.closest<HTMLElement>('.content');
    return this.scrollContainer;
  }

  private isCatalogUrl(url: string): boolean {
    return this.router.parseUrl(url).root.children['primary']?.segments[0]?.path === 'catalog';
  }

  private applyScrollTop(target: number, immediate = false): void {
    const seq = ++this.scrollRestoreSeq;
    const clampedTarget = Math.max(0, Math.round(target));
    this.savedScrollTop = clampedTarget;
    this.lastScrollTop = clampedTarget;
    this.virtualizer.syncScroll(clampedTarget, true);

    const commit = (): void => {
      if (seq !== this.scrollRestoreSeq || !this.routeActive || !this.host.nativeElement.isConnected) {
        return;
      }
      const scroller = this.getScrollContainer();
      if (!scroller) return;
      scroller.scrollTop = clampedTarget;
      this.lastScrollTop = scroller.scrollTop;
      this.virtualizer.syncScroll(scroller.scrollTop);
    };

    if (immediate || clampedTarget === 0) {
      commit();
    }

    afterNextRender(
      () => {
        this.virtualizer.measureNow();
        commit();
        if (clampedTarget > 0) {
          requestAnimationFrame(() => {
            if (seq !== this.scrollRestoreSeq || !this.routeActive || !this.host.nativeElement.isConnected) {
              return;
            }
            const scroller = this.getScrollContainer();
            if (scroller && Math.abs(scroller.scrollTop - clampedTarget) > 4) {
              scroller.scrollTop = clampedTarget;
              this.lastScrollTop = scroller.scrollTop;
              this.virtualizer.syncScroll(scroller.scrollTop);
            }
          });
        }
      },
      { injector: this.injector },
    );
  }

  private scheduleEntranceAnimation(mode: 'stagger' | 'fade'): void {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }

    const seq = ++this.animSeq;
    this.cancelActiveAnimations();

    afterNextRender(
      () => {
        if (seq !== this.animSeq || !this.routeActive || !this.host.nativeElement.isConnected) {
          return;
        }

        this.ngZone.runOutsideAngular(() => {
          const container = this.host.nativeElement.querySelector<HTMLElement>('.catalog-view');
          if (!container) return;

          const allMounted = Array.from(
            container.querySelectorAll<HTMLElement>('app-catalog-item, .album-heading'),
          );

          if (!allMounted.length) return;

          const scroller = this.getScrollContainer();
          const scrollerRect = scroller?.getBoundingClientRect() ?? null;
          const visible = scrollerRect
            ? allMounted.filter((el) => {
                const r = el.getBoundingClientRect();
                return r.bottom > scrollerRect.top && r.top < scrollerRect.bottom;
              })
            : allMounted;

          const isGrid = untracked(() => this.effectiveLayout()) === 'grid';

          if (mode === 'fade') {
            const targets = (visible.length ? visible : allMounted).slice(0, isGrid ? 32 : 24);
            for (const el of targets) {
              const anim = el.animate(
                [{ opacity: 0 }, { opacity: 1 }],
                {
                  duration: 240,
                  easing: 'cubic-bezier(0.25, 0.1, 0.25, 1)',
                  fill: 'backwards',
                },
              );
              this.trackAnimation(anim);
            }
            return;
          }

          const itemTargets = (visible.length ? visible : allMounted)
            .filter((el) => el.tagName === 'APP-CATALOG-ITEM')
            .slice(0, isGrid ? 20 : 16);
          const stepMs = isGrid ? 16 : 12;
          const offsetY = isGrid ? 10 : 7;

          for (let i = 0; i < itemTargets.length; i++) {
            const delay = Math.min(i, 12) * stepMs;
            const anim = itemTargets[i].animate(
              [
                {
                  opacity: 0,
                  transform: `translate3d(0, ${offsetY}px, 0) scale(0.988)`,
                },
                {
                  opacity: 1,
                  transform: 'translate3d(0, 0, 0) scale(1)',
                },
              ],
              {
                duration: 230,
                delay,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                fill: 'backwards',
              },
            );
            this.trackAnimation(anim);
          }
        });
      },
      { injector: this.injector },
    );
  }

  private trackAnimation(anim: Animation): void {
    this.activeAnimations.push(anim);
    anim.finished
      .catch(() => undefined)
      .finally(() => {
        const idx = this.activeAnimations.indexOf(anim);
        if (idx !== -1) this.activeAnimations.splice(idx, 1);
      });
  }

  private cancelActiveAnimations(): void {
    for (const anim of this.activeAnimations) {
      anim.cancel();
    }
    this.activeAnimations = [];
  }

  private cancelEntranceAnimation(): void {
    this.animSeq++;
    this.cancelActiveAnimations();
  }

  /** Group by normalized album name inside Artist view so feat./& artist variants stay in one album section. */
  albumKey(entry: CatalogEntry): string {
    const song = entry.songs[0];
    const albNorm = metadataValueKey(song ? songAlbum(song) : entry.album) || 'unknown album';
    return `${this.detail()?.key ?? ''}\u0000${albNorm}`;
  }

  isAlbumCollapsed(entry: CatalogEntry): boolean {
    return this.collapsedAlbums().has(this.albumKey(entry));
  }

  toggleAlbum(entry: CatalogEntry): void {
    const key = this.albumKey(entry);
    const collapsed = new Set(this.collapsedAlbums());
    if (collapsed.has(key)) {
      collapsed.delete(key);
    } else {
      collapsed.add(key);
      const hidden = new Set(
        this.entries().filter((item) => this.albumKey(item) === key).map((item) => item.key),
      );
      this.catalogSelection.pruneKeys(hidden);
    }
    this.collapsedAlbums.set(collapsed);
  }

  private hasOpenToolbarPopup(): boolean {
    return (
      this.popupState.isOpen('library-toolbar', 'library-fit-singer') ||
      this.popupState.isOpen('library-toolbar', 'library-language-filter') ||
      this.popupState.isOpen('library-toolbar', 'library-source-filter') ||
      this.popupState.isOpen('library-toolbar', 'library-filter') ||
      this.popupState.isOpen('library-toolbar', 'library-sort')
    );
  }

  @HostListener('pointerdown', ['$event'])
  startMarquee(event: PointerEvent): void {
    this.catalogSelection.startMarquee(event);
  }

  setSort(mode: SortMode): void {
    this.library.sorts.update((sorts) => ({ ...sorts, [this.tab()]: mode }));
    this.toolbarHidden.set(false);
    this.catalogSelection.clear();
    this.applyScrollTop(0, true);
    if (this.renderedEntries().length > 0) {
      this.pendingHydrationAnim = null;
      this.scheduleEntranceAnimation('fade');
    } else {
      this.pendingHydrationAnim = 'fade';
    }
  }

  back(): void {
    if (this.detail()) {
      this.detailLoadSeq++;
      const scrollTop = this.detailScrollTop ?? 0;
      const targetTab = this.detailScrollTab ?? this.tab();
      this.detailScrollTop = null;
      this.detailScrollTab = null;
      this.detail.set(null);
      this.detailLoading.set(false);
      this.toolbarHidden.set(false);
      this.catalogSelection.clear();
      if (targetTab !== this.tab()) {
        this.skipTabReset = true;
        this.tab.set(targetTab);
      }
      this.applyScrollTop(scrollTop);

      const isFirstVisit = !this.visitedTabs.has(targetTab);
      this.visitedTabs.add(targetTab);
      this.scheduleEntranceAnimation(isFirstVisit ? 'stagger' : 'fade');
    } else {
      void this.router.navigateByUrl('/');
    }
  }

  activate(entry: CatalogEntry, event: MouseEvent | KeyboardEvent, index: number | null): void {
    if (this.isRevalidating()) return;
    if (this.catalogSelection.handleClick(entry, event, index)) {
      this.open(entry);
    }
  }

  selectOnlyEntry(entry: CatalogEntry, index: number | null): void {
    if (this.isRevalidating()) return;
    this.catalogSelection.selectOnly(entry, index);
  }

  startEntryDrag(event: DragEvent, entry: CatalogEntry, index: number | null): void {
    if (this.isRevalidating()) {
      event.preventDefault();
      return;
    }
    this.catalogSelection.startDrag(event, entry, index);
  }

  openEntryMenu(entry: CatalogEntry, event: MouseEvent, index: number | null): void {
    if (this.isRevalidating() || this.processing.isEntryProcessing(entry)) return;
    this.menuTarget.set({ entry, index });
    setTimeout(() => {
      this.sharedMenu()?.openAt(event);
    }, 0);
  }

  onSharedMenuAction(action: EntryAction): void {
    const target = this.menuTarget();
    if (target) this.onAction(target.entry, action, target.index);
  }

  onQuickAction(entry: CatalogEntry, { action, anchor }: QuickEntryAction, index: number | null): void {
    if (this.isRevalidating()) return;
    this.entryActions.setAnchor(anchor);
    this.onAction(entry, action, index);
  }

  private open(entry: CatalogEntry): void {
    if (entry.kind === 'song') {
      void this.run(() => this.actions.playSongs(entry.songs));
    } else {
      this.openDetailEntry(entry);
    }
  }

  private openDetailEntry(entry: CatalogEntry): void {
    if (!this.detail()) {
      this.detailScrollTop = this.savedScrollTop;
      this.detailScrollTab = this.tab();
    }
    this.detail.set(entry);
    this.toolbarHidden.set(false);
    this.catalogSelection.clear();
    this.initialDataAnimated = true;
    this.applyScrollTop(0);

    // Hydrate songs on demand when opening a paged summary card or playlist in paged mode.
    if (entry.songs.length === 0 && entry.count > 0) {
      const seq = ++this.detailLoadSeq;
      this.detailLoading.set(true);
      void this.resolveEntrySongs(entry)
        .then((songs) => {
          if (seq !== this.detailLoadSeq) return;
          this.detail.update((cur) =>
            cur && cur.key === entry.key
              ? {
                  ...cur,
                  songs,
                  count: songs.length,
                  duration: songs.reduce((sum, s) => sum + Number(s.duration_seconds ?? 0), 0),
                }
              : cur,
          );
          this.scheduleEntranceAnimation('stagger');
        })
        .finally(() => {
          if (seq === this.detailLoadSeq) this.detailLoading.set(false);
        });
    } else {
      this.detailLoading.set(false);
      this.scheduleEntranceAnimation('stagger');
    }
  }

  private async openPagedPendingKey(key: string): Promise<void> {
    const colon = key.indexOf(':');
    if (colon <= 0) return;
    const kind = key.slice(0, colon) as 'album' | 'artist' | 'genre' | 'playlist';
    const rawKey = key.slice(colon + 1);

    if (kind === 'playlist') {
      const pl = this.playlists().find((p) => p.id === rawKey);
      if (!pl) return;
      const stub: CatalogEntry = {
        key,
        kind: 'playlist',
        title: pl.name,
        subtitle: `${pl.song_count} ${pl.song_count === 1 ? 'song' : 'songs'}`,
        covers: pl.cover_urls,
        songs: [],
        playlistId: pl.id,
        added: 0,
        artist: '',
        album: '',
        year: 0,
        duration: 0,
        count: pl.song_count,
      };
      this.openDetailEntry(stub);
      return;
    }

    if (kind !== 'album' && kind !== 'artist' && kind !== 'genre') return;
    const seq = ++this.detailLoadSeq;
    this.detailLoading.set(true);
    try {
      const songs = await this.library.loadGroupSongs(kind, rawKey);
      if (seq !== this.detailLoadSeq || !songs.length) return;
      const first = songs[0];
      let built: CatalogEntry;
      if (kind === 'album') {
        const albArtist = songs.map((s) => s.album_artist?.trim()).find(Boolean);
        built = albumEntry({
          key: rawKey,
          artist: first.artist,
          album: first.album,
          displayArtist: albArtist || first.display_artist || first.artist,
          displayAlbum: first.display_album || first.album,
          coverUrl: first.cover_url ?? null,
          songs,
        });
      } else if (kind === 'artist') {
        const targetKey = canonicalArtistKey(rawKey);
        const delims = this.settingsService.artistDelimiters();
        let bestName = '';
        let soloSong: SongManifest | undefined;
        for (const s of songs) {
          const dispArtist = s.display_artist || s.artist;
          if (!soloSong && canonicalArtistKey(dispArtist) === targetKey) {
            soloSong = s;
          }
          for (const part of splitMetadataValues(dispArtist, delims, 'artist')) {
            if (canonicalArtistKey(part) === targetKey) {
              bestName = preferArtistDisplayName(bestName, part);
            }
          }
        }
        const resolvedTitle =
          bestName ||
          (canonicalArtistKey(first.display_artist || first.artist) === targetKey
            ? first.display_artist || first.artist
            : rawKey.replace(/\b\w/g, (c) => c.toUpperCase()));
        built = artistEntry({
          key: rawKey,
          artist: soloSong ? soloSong.artist : '',
          displayArtist: resolvedTitle,
          coverUrl: (soloSong ?? first).cover_url ?? null,
          albums: [],
          songs,
        });
      } else {
        built = genreEntry(first.genre || rawKey, songs);
        built.key = key;
      }
      this.openDetailEntry(built);
    } finally {
      if (seq === this.detailLoadSeq) this.detailLoading.set(false);
    }
  }

  private async resolveEntrySongs(entry: CatalogEntry): Promise<SongManifest[]> {
    if (entry.songs.length > 0) return entry.songs;
    if (entry.kind === 'playlist' && entry.playlistId) {
      const pl = this.playlists().find((p) => p.id === entry.playlistId);
      return pl ? this.library.resolveSongManifests(pl.songs) : [];
    }
    if (entry.kind === 'album' || entry.kind === 'artist' || entry.kind === 'genre') {
      const rawKey = entry.key.slice(entry.kind.length + 1);
      return this.library.loadGroupSongs(entry.kind, rawKey);
    }
    return [];
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (!this.routeActive || !this.host.nativeElement.isConnected) return;
    if (document.querySelector('[aria-modal="true"], .kanta-dropdown-overlay')) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
      return;
    }

    if (event.key === 'Escape') {
      if (this.catalogSelection.selection().size) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.catalogSelection.clear();
      } else if (this.detail()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.back();
      }
      return;
    }

    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      this.catalogSelection.selectAll();
      return;
    }

    if (event.key === 'Enter' && this.catalogSelection.selection().size && !event.defaultPrevented) {
      event.preventDefault();
      void this.run(async () => {
        let songs: SongManifest[];
        if (this.useServerPaging()) {
          songs = this.processing.playable(await this.resolvePagedSelectedSongs());
        } else {
          const selected = this.catalogSelection.selection();
          const chosen = this.visibleEntries().filter((e) => selected.has(e.key));
          if (chosen.some((item) => item.kind !== 'song' && item.songs.length === 0 && item.count > 0)) {
            const resolved = await Promise.all(chosen.map((item) => this.resolveEntrySongs(item)));
            songs = this.processing.playable(dedupeSongs(resolved.flat()));
          } else {
            songs = this.catalogSelection.selectedSongs(this.visibleEntries());
          }
        }
        if (songs.length) await this.actions.playSongs(songs);
      });
      return;
    }

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const isGrid = this.effectiveLayout() === 'grid';
    const isNavKey =
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      (isGrid && (event.key === 'ArrowLeft' || event.key === 'ArrowRight'));

    if (isNavKey && (this.catalogSelection.selection().size > 0 || event.shiftKey)) {
      event.preventDefault();
      const nextIdx = this.catalogSelection.handleArrowNavigation(
        event.key as 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End',
        event.shiftKey,
        isGrid,
      );
      if (nextIdx !== null) {
        this.scrollIndexIntoView(nextIdx);
      }
    }
  }

  onAction(entry: CatalogEntry, action: EntryAction, index: number | null = null): void {
    if (this.processing.isEntryProcessing(entry)) return;
    const isPlaybackAction = ['play', 'shuffle', 'play-next', 'queue'].includes(action);
    if (isPlaybackAction && this.isEntryDisabled(entry)) return;

    if (action === 'rename-playlist' && entry.playlistId) {
      this.playlistDraft.set({ id: entry.playlistId, name: entry.title });
    } else if (action === 'remove-from-playlist') {
      this.removeFromPlaylist(entry);
    } else {
      const ownSongsOnly = ['open', 'go-album', 'go-artist'].includes(action);
      const allowUnplayable = ['edit', 'open', 'go-album', 'go-artist', 'delete', 'delete-playlist'].includes(action);

      void this.run(async () => {
        const source = await this.resolveSelectedSongsForAction(entry, index, ownSongsOnly);
        const songs = allowUnplayable ? source : this.processing.playable(source);
        if (!songs.length && action !== 'delete-playlist') return;
        const target = { kind: entry.kind, title: entry.title, songs, playlistId: entry.playlistId };
        await this.entryActions.perform(target, action);
        if (action === 'delete') {
          this.dropDeletedFromDetail(new Set(songs.map(songKey)));
        } else if (['queue', 'play-next', 'play', 'shuffle'].includes(action)) {
          this.catalogSelection.clear();
        }
      });
    }
  }

  detailAction(action: 'play' | 'shuffle' | 'queue' | 'next', anchor?: HTMLElement | void): void {
    const detail = this.detailEntry();
    if (!detail) return;
    const targetAnchor = anchor instanceof HTMLElement ? anchor : null;
    void this.run(async () => {
      const resolved = await this.resolveEntrySongs(detail);
      let songs = this.processing.playable(resolved);
      if (!songs.length) return;
      if (action === 'shuffle') songs = [...songs].sort(() => Math.random() - 0.5);
      if (action === 'queue') await this.actions.enqueue(songs, null, false, targetAnchor);
      else if (action === 'next') {
        await this.actions.enqueue(songs, this.songsService.currentQueueTaskId(), true, targetAnchor);
      } else {
        await this.actions.playSongs(songs, targetAnchor);
      }
    });
  }

  savePlaylist(name: string): void {
    const draft = this.playlistDraft();
    const trimmed = name.trim();
    if (!draft || !trimmed) return;
    const request = draft.id
      ? this.playlistsService.rename(draft.id, trimmed)
      : this.playlistsService.create(trimmed);
    request.subscribe({ next: () => this.playlistDraft.set(null) });
  }

  private removeFromPlaylist(entry: CatalogEntry): void {
    const detail = this.detail();
    if (!detail?.playlistId) return;
    const index = detail.songs.findIndex((song) => `song:${songKey(song)}` === entry.key);
    if (index < 0) return;
    this.playlistsService.removeSong(detail.playlistId, index).subscribe(() => {
      this.detail.update((d) =>
        d
          ? {
              ...d,
              songs: d.songs.filter((_, i) => i !== index),
              count: Math.max(0, d.songs.length - 1),
              subtitle: `${Math.max(0, d.songs.length - 1)} songs`,
            }
          : d,
      );
    });
  }

  private dropDeletedFromDetail(deletedKeys?: Set<string>): void {
    const index = this.library.songByKey();
    this.detail.update((d) =>
      d
        ? {
            ...d,
            songs: d.songs.filter((song) => {
              const k = songKey(song);
              if (deletedKeys?.has(k)) return false;
              return this.library.pagedMode() ? true : index.has(k);
            }),
          }
        : d,
    );
    this.catalogSelection.clear();
  }

  private findLocalEntry(key: string): CatalogEntry | null {
    const album = this.library.albums().find((a) => `album:${a.key}` === key);
    if (album) return albumEntry(album);
    const artist = this.library.artists().find((a) => `artist:${a.key}` === key);
    if (artist) return artistEntry(artist);
    const genre = this.library.genres().find((entry) => `genre:${entry.key}` === key);
    if (genre) return genreGroupEntry(genre);
    const playlist = this.playlists().find((p) => `playlist:${p.id}` === key);
    return playlist ? playlistEntry(playlist, this.library.songByKey()) : null;
  }

  private detailSongs(detail: CatalogEntry): CatalogEntry[] {
    const index = this.library.songByKey();
    const current = this.library.pagedMode()
      ? detail.songs.map((song) => index.get(songKey(song)) ?? song)
      : detail.songs
          .map((song) => index.get(songKey(song)))
          .filter((song): song is SongManifest => !!song);
    const songs =
      detail.kind === 'artist' || detail.kind === 'genre' ? sortArtistSongs(current) : [...current];
    if (detail.kind === 'album') {
      songs.sort(
        (a, b) =>
          (a.disc_number ?? 1) - (b.disc_number ?? 1) ||
          (a.track_number ?? 0) - (b.track_number ?? 0),
      );
    }
    return songs.map(songEntry);
  }

  private async run(task: () => Promise<unknown>): Promise<void> {
    this.actionError.set('');
    try {
      await task();
    } catch {
      this.actionError.set('Could not complete that action.');
    }
  }
}