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

import { EntryMenu } from '../../shared/components/entry-menu/entry-menu';
import { SearchBar } from '../../shared/components/search-bar/search-bar';
import { LayoutService } from '../../shared/services/layout.service';
import { ArtistInfoService } from '../../shared/services/artist-info.service';
import {
  LibraryService,
  PagedSongsQuery,
  songKey,
} from '../../shared/services/library.service';
import { EntryActionsService } from '../../shared/services/entry-actions.service';
import { PlaybackActions, hasAudioStems } from '../../shared/services/playback-actions.service';
import { PlaylistsService } from '../../shared/services/playlists.service';
import { PopupStateService } from '../../shared/services/popup-state.service';
import { ProcessingStatusService } from '../../shared/services/processing-status.service';
import { PartySessionService, type UserProfile } from '../../shared/services/party-session.service';
import {
  AlbumSummary,
  ArtistSummary,
  GenreSummary,
  SongManifest,
  SongsService,
} from '../../shared/services/songs.service';
import { CatalogSelectionService } from './data/catalog-selection.service';
import { CatalogVirtualizer } from './data/catalog-virtualizer';
import {
  LibraryEntry,
  LibraryTab,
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
} from './data/library-entries';
import { EntryAction, LibraryItem, QuickEntryAction } from './ui/library-item/library-item';
import { LibraryDetailHeader } from './ui/library-detail-header/library-detail-header';
import { LibraryToolbar, SourceFilter } from './ui/library-toolbar/library-toolbar';

function extractSingerRangeHz(
  singer: UserProfile | null,
): { minHz: number | null; maxHz: number | null } {
  if (!singer || typeof singer !== 'object') return { minHz: null, maxHz: null };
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
  };
}

function albumSummaryEntry(item: AlbumSummary): LibraryEntry {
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

function artistSummaryEntry(item: ArtistSummary): LibraryEntry {
  return {
    key: `artist:${item.key}`,
    kind: 'artist',
    title: item.display_artist,
    subtitle: `${item.song_count} ${item.song_count === 1 ? 'song' : 'songs'}`,
    covers: item.cover_url ? [item.cover_url] : [],
    songs: [],
    added: item.added,
    artist: item.artist,
    album: '',
    year: item.year,
    duration: item.duration,
    count: item.song_count,
  };
}

function genreSummaryEntry(item: GenreSummary): LibraryEntry {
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

@Component({
  selector: 'app-library',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [CatalogSelectionService, CatalogVirtualizer],
  imports: [
    SearchBar,
    EntryMenu,
    LibraryItem,
    LibraryToolbar,
    LibraryDetailHeader,
    NgTemplateOutlet,
    LucideChevronLeft,
    LucideChevronDown,
    LucidePlus,
  ],
  templateUrl: './library.html',
  styleUrl: './library.scss',
})
export class Library implements AfterViewInit {
  protected readonly library = inject(LibraryService);
  protected readonly layoutService = inject(LayoutService);
  protected readonly processing = inject(ProcessingStatusService);
  protected readonly catalogSelection = inject(CatalogSelectionService);
  protected readonly virtualizer = inject(CatalogVirtualizer);

  private readonly songsService = inject(SongsService);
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
  readonly entriesEl = viewChild<ElementRef<HTMLElement>>('entriesEl');
  readonly sharedMenu = viewChild<EntryMenu>('sharedMenu');

  readonly currentSongEntryKey = computed(() => {
    const song = this.songsService.currentSong();
    return song ? `song:${songKey(song)}` : null;
  });

  readonly fitSinger = computed(() => this.partySession.singerForFitSorting());

  readonly tab = this.library.activeTab;
  readonly sort = computed(() => this.library.sorts()[this.tab()]);
  readonly layout = signal<'grid' | 'list'>('grid');
  readonly lyricsFilter = this.library.lyricsFilter;
  readonly sourceFilter = signal<SourceFilter>('all');
  readonly hasActiveSongFilters = computed(
    () => this.lyricsFilter() !== 'all' || this.sourceFilter() !== 'all',
  );
  readonly detail = signal<LibraryEntry | null>(null);
  readonly detailLoading = signal(false);
  readonly collapsedAlbums = signal<ReadonlySet<string>>(new Set());
  readonly playlistDraft = signal<{ id: string | null; name: string } | null>(null);
  readonly actionError = signal('');
  readonly playlists = this.playlistsService.playlists;
  readonly toolbarHidden = signal(false);

  readonly menuTarget = signal<LibraryEntry | null>(null);
  readonly menuSelectedCount = computed(() => {
    const target = this.menuTarget();
    const selected = this.catalogSelection.selection();
    return target && selected.has(target.key) ? selected.size : 0;
  });
  readonly menuPlayable = computed(() => {
    const target = this.menuTarget();
    return target ? !this.isEntryDisabled(target) : false;
  });

  readonly showAlbumColumn = computed(() => {
    const detail = this.detail();
    return !detail || detail.kind === 'playlist' || detail.kind === 'genre';
  });

  readonly pagedSongsQuery = computed<PagedSongsQuery>(() => {
    const range = extractSingerRangeHz(this.fitSinger());
    return {
      sort: this.sort(),
      lyricsFilter: this.lyricsFilter(),
      sourceFilter: this.sourceFilter(),
      singerMinHz: range.minHz,
      singerMaxHz: range.maxHz,
    };
  });

  readonly useServerPaging = computed(
    () => this.library.pagedMode() && !this.detail() && this.tab() !== 'playlists',
  );

  private readonly visitedTabs = new Set<LibraryTab>();
  private tabInitialized = false;
  private filterInitialized = false;
  private layoutInitialized = false;
  private refreshInitialized = false;
  private initialDataAnimated = false;
  private skipTabReset = false;
  private routeActive = true;
  private savedScrollTop = 0;
  private detailScrollTop: number | null = null;
  private detailScrollTab: LibraryTab | null = null;
  private scrollContainer: HTMLElement | null = null;
  private lastScrollTop = 0;
  private scrollRestoreSeq = 0;
  private detailLoadSeq = 0;
  private animSeq = 0;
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

  private withPhoto(entry: LibraryEntry): LibraryEntry {
    const photo = entry.kind === 'artist' ? this.artistInfo.info(entry.title)?.photo_url : null;
    return photo ? { ...entry, covers: [photo] } : entry;
  }

  readonly detailEntry = computed(() => {
    const current = this.detail();
    return current ? this.withPhoto(current) : null;
  });

  readonly detailBio = computed(() => {
    const current = this.detail();
    return current?.kind === 'artist' ? this.artistInfo.info(current.title) : null;
  });

  /** Full local entries (used for local catalogs, playlists, and open detail views). */
  readonly entries = computed<LibraryEntry[]>(() => {
    const detail = this.detail();
    if (detail) return this.detailSongs(detail);
    if (this.useServerPaging()) return [];

    switch (this.tab()) {
      case 'albums':
        return sortEntries(this.library.albums().map(albumEntry), this.sort());
      case 'artists':
        return sortEntries(
          this.library.artists().map((a) => this.withPhoto(artistEntry(a))),
          this.sort(),
        );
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
        const songs = this.library.songs().filter((song) => {
          const level = song.lyrics_level ?? 'none';
          const lyricsOk =
            filter === 'all' || (filter === 'duet' ? song.is_duet === true : level === filter);
          if (!lyricsOk) return false;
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

  readonly renderedEntries = computed<LibraryEntry[]>(() => {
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
    return active ? all.slice(start, end) : all;
  });

  readonly visibleEntries = computed(() => {
    if (this.useServerPaging()) return this.renderedEntries();
    return this.detail()?.kind === 'artist'
      ? this.entries().filter((entry) => !this.isAlbumCollapsed(entry))
      : this.entries();
  });

  readonly artistGroups = computed(() => {
    if (this.detail()?.kind !== 'artist') return [];
    const groups: { key: string; entries: LibraryEntry[] }[] = [];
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
    if (this.useServerPaging() && !this.pagedMeta().initialized) return '';
    const count = this.totalEntryCount();
    const formatted = count.toLocaleString();
    if (this.tab() === 'songs') {
      const singer = this.fitSinger();
      const base = `${formatted} ${count === 1 ? 'song' : 'songs'}`;
      if (singer) return `${base} · Fit for ${singer.name}`;
      if (this.hasActiveSongFilters()) return `${base} matching filter`;
      return base;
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
    this.routeActive = this.isLibraryUrl(this.router.url);

    this.catalogSelection.bind({
      getBoxHost: () => this.libraryPage()?.nativeElement ?? null,
      getScrollContainer: () => this.getScrollContainer(),
      getEntriesElement: () => this.entriesEl()?.nativeElement ?? null,
      getVisibleEntries: () => this.visibleEntries(),
      getVirtualMetrics: () =>
        this.detail()?.kind === 'artist' || !this.entriesEl()
          ? null
          : this.virtualizer.metrics(),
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

    // Scroll to top smoothly whenever the catalog is refreshed from disk.
    effect(() => {
      this.library.refreshSeq();
      if (!this.refreshInitialized) {
        this.refreshInitialized = true;
        return;
      }
      untracked(() => {
        if (this.routeActive) {
          this.scrollToTopSmooth();
        } else {
          this.savedScrollTop = 0;
        }
      });
    });

    // Stagger on initial cold load once items populate.
    effect(() => {
      const hasEntries = this.renderedEntries().length > 0;
      if (hasEntries && !this.initialDataAnimated) {
        this.initialDataAnimated = true;
        untracked(() => {
          if (!this.detail()) this.visitedTabs.add(this.tab());
          this.scheduleEntranceAnimation('stagger');
        });
      }
    });

    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event instanceof NavigationStart) {
        if (this.routeActive && this.host.nativeElement.isConnected) {
          const scroller = this.getScrollContainer();
          if (scroller) this.savedScrollTop = Math.max(0, scroller.scrollTop);
        }
      } else if (event instanceof NavigationEnd) {
        const onLibrary = this.isLibraryUrl(event.urlAfterRedirects);
        const wasActive = this.routeActive;
        this.routeActive = onLibrary;

        if (onLibrary && !wasActive) {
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

    // Request artist photos only for visible artists.
    effect(() => {
      const detail = this.detail();
      if (detail?.kind === 'artist') {
        this.artistInfo.request(detail.title, detail.songs[0]?.artist || detail.artist);
      } else if (!detail && this.tab() === 'artists') {
        for (const entry of this.renderedEntries()) {
          if (entry.kind === 'artist') {
            this.artistInfo.request(entry.title, entry.songs[0]?.artist || entry.artist);
          }
        }
      }
    });

    // Tab switches: stagger only on first visit to that tab; clean fade on subsequent visits.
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
        this.scheduleEntranceAnimation(isFirstVisit ? 'stagger' : 'fade');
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

    // Lyrics & source filter changes: fade only.
    effect(() => {
      this.lyricsFilter();
      this.sourceFilter();
      if (!this.filterInitialized) {
        this.filterInitialized = true;
        return;
      }
      untracked(() => {
        this.catalogSelection.clear();
        this.applyScrollTop(0);
        this.scheduleEntranceAnimation('fade');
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

  isEntryDisabled(entry: LibraryEntry): boolean {
    if (entry.kind !== 'song' && entry.songs.length === 0 && entry.count > 0) {
      return false;
    }
    return this.processing.isEntryUnavailable(entry);
  }

  resetSongFilters(): void {
    this.lyricsFilter.set('all');
    this.sourceFilter.set('all');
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

  private getScrollContainer(): HTMLElement | null {
    if (this.scrollContainer?.isConnected) return this.scrollContainer;
    this.scrollContainer = this.host.nativeElement.closest<HTMLElement>('.content');
    return this.scrollContainer;
  }

  private isLibraryUrl(url: string): boolean {
    return this.router.parseUrl(url).root.children['primary']?.segments[0]?.path === 'library';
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
            container.querySelectorAll<HTMLElement>('app-library-item, .album-heading'),
          );

          if (!allMounted.length) {
            if (mode === 'fade') {
              const anim = container.animate(
                [{ opacity: 0 }, { opacity: 1 }],
                { duration: 300, easing: 'cubic-bezier(0.25, 0.1, 0.25, 1)', fill: 'backwards' },
              );
              this.trackAnimation(anim);
            }
            return;
          }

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
                  duration: 300,
                  easing: 'cubic-bezier(0.25, 0.1, 0.25, 1)',
                  fill: 'backwards',
                },
              );
              this.trackAnimation(anim);
            }
            return;
          }

          const itemTargets = (visible.length ? visible : allMounted)
            .filter((el) => el.tagName === 'APP-LIBRARY-ITEM')
            .slice(0, isGrid ? 20 : 16);
          const stepMs = isGrid ? 18 : 14;
          const offsetY = isGrid ? 12 : 8;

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
                duration: 240,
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

  albumKey(entry: LibraryEntry): string {
    const song = entry.songs[0];
    return `${this.detail()?.key ?? ''}\u0000${song.artist}\u0000${song.album}`;
  }

  isAlbumCollapsed(entry: LibraryEntry): boolean {
    return this.collapsedAlbums().has(this.albumKey(entry));
  }

  toggleAlbum(entry: LibraryEntry): void {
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
    this.applyScrollTop(0, true);
    this.scheduleEntranceAnimation('fade');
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

  activate(entry: LibraryEntry, event: MouseEvent | KeyboardEvent): void {
    if (this.catalogSelection.handleClick(entry, this.visibleEntries(), event)) {
      this.open(entry);
    }
  }

  openEntryMenu(entry: LibraryEntry, event: MouseEvent): void {
    if (this.processing.isEntryProcessing(entry)) return;
    this.menuTarget.set(entry);
    setTimeout(() => {
      this.sharedMenu()?.openAt(event);
    }, 0);
  }

  onSharedMenuAction(action: EntryAction): void {
    const target = this.menuTarget();
    if (target) this.onAction(target, action);
  }

  onQuickAction(entry: LibraryEntry, { action, anchor }: QuickEntryAction): void {
    this.entryActions.setAnchor(anchor);
    this.onAction(entry, action);
  }

  private open(entry: LibraryEntry): void {
    if (entry.kind === 'song') {
      void this.run(() => this.actions.playSongs(entry.songs));
    } else {
      this.openDetailEntry(entry);
    }
  }

  private openDetailEntry(entry: LibraryEntry): void {
    if (!this.detail()) {
      this.detailScrollTop = this.savedScrollTop;
      this.detailScrollTab = this.tab();
    }
    this.detail.set(entry);
    this.toolbarHidden.set(false);
    this.catalogSelection.clear();
    this.initialDataAnimated = true;
    this.applyScrollTop(0);
    this.scheduleEntranceAnimation('stagger');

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
      const stub: LibraryEntry = {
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
      let built: LibraryEntry;
      if (kind === 'album') {
        built = albumEntry({
          key: rawKey,
          artist: first.artist,
          album: first.album,
          displayArtist: first.display_artist || first.artist,
          displayAlbum: first.display_album || first.album,
          coverUrl: first.cover_url ?? null,
          songs,
        });
      } else if (kind === 'artist') {
        built = artistEntry({
          key: rawKey,
          artist: first.artist,
          displayArtist: first.display_artist || first.artist,
          coverUrl: first.cover_url ?? null,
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

  private async resolveEntrySongs(entry: LibraryEntry): Promise<SongManifest[]> {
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
    if (!this.host.nativeElement.isConnected) return;
    const target = event.target as HTMLElement | null;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;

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
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      this.catalogSelection.selectAll(this.visibleEntries());
    } else if (event.key === 'Enter' && this.catalogSelection.selection().size && !event.defaultPrevented) {
      const songs = this.catalogSelection.selectedSongs(this.visibleEntries());
      if (songs.length) void this.run(() => this.actions.playSongs(songs));
    }
  }

  onAction(entry: LibraryEntry, action: EntryAction): void {
    if (this.processing.isEntryProcessing(entry)) return;
    const isPlaybackAction = ['play', 'shuffle', 'play-next', 'queue'].includes(action);
    if (isPlaybackAction && this.isEntryDisabled(entry)) return;

    if (action === 'rename-playlist' && entry.playlistId) {
      this.playlistDraft.set({ id: entry.playlistId, name: entry.title });
    } else if (action === 'remove-from-playlist') {
      this.removeFromPlaylist(entry);
    } else {
      const ownSongsOnly = ['edit', 'open', 'go-album', 'go-artist'].includes(action);
      const allowUnplayable = ['edit', 'open', 'go-album', 'go-artist', 'delete', 'delete-playlist'].includes(action);

      void this.run(async () => {
        let source: SongManifest[];
        if (entry.kind !== 'song' && entry.songs.length === 0 && entry.count > 0) {
          source = await this.resolveEntrySongs(entry);
        } else {
          source = ownSongsOnly
            ? entry.songs
            : this.catalogSelection.actionSongs(entry, this.visibleEntries());
        }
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
    const detail = this.detail();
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

  private removeFromPlaylist(entry: LibraryEntry): void {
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

  private findLocalEntry(key: string): LibraryEntry | null {
    const album = this.library.albums().find((a) => `album:${a.key}` === key);
    if (album) return albumEntry(album);
    const artist = this.library.artists().find((a) => `artist:${a.key}` === key);
    if (artist) return artistEntry(artist);
    const genre = this.library.genres().find((entry) => `genre:${entry.key}` === key);
    if (genre) return genreGroupEntry(genre);
    const playlist = this.playlists().find((p) => `playlist:${p.id}` === key);
    return playlist ? playlistEntry(playlist, this.library.songByKey()) : null;
  }

  private detailSongs(detail: LibraryEntry): LibraryEntry[] {
    const index = this.library.songByKey();
    const current = this.library.pagedMode()
      ? detail.songs.map((song) => index.get(songKey(song)) ?? song)
      : detail.songs
          .map((song) => index.get(songKey(song)))
          .filter((song): song is SongManifest => !!song);
    const songs = detail.kind === 'artist' || detail.kind === 'genre' ? sortArtistSongs(current) : [...current];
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