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
import { LibraryService, songKey } from '../../shared/services/library.service';
import { EntryActionsService } from '../../shared/services/entry-actions.service';
import { PlaybackActions } from '../../shared/services/playback-actions.service';
import { PlaylistsService } from '../../shared/services/playlists.service';
import { PopupStateService } from '../../shared/services/popup-state.service';
import { ProcessingStatusService } from '../../shared/services/processing-status.service';
import { PartySessionService } from '../../shared/services/party-session.service';
import { SongManifest, SongsService } from '../../shared/services/songs.service';
import { CatalogSelectionService } from './data/catalog-selection.service';
import { CatalogVirtualizer } from './data/catalog-virtualizer';
import {
  LibraryEntry,
  LibraryTab,
  SortMode,
  albumEntry,
  artistEntry,
  playlistEntry,
  songEntry,
  sortSongsByVocalFit,
  sortArtistSongs,
  sortEntries,
  genreGroupEntry,
} from './data/library-entries';
import { EntryAction, LibraryItem, QuickEntryAction } from './ui/library-item/library-item';
import { LibraryDetailHeader } from './ui/library-detail-header/library-detail-header';
import { LibraryToolbar } from './ui/library-toolbar/library-toolbar';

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
  readonly detail = signal<LibraryEntry | null>(null);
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
    return target ? !this.processing.isEntryUnavailable(target) : false;
  });

  readonly showAlbumColumn = computed(() => {
    const detail = this.detail();
    return !detail || detail.kind === 'playlist' || detail.kind === 'genre';
  });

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

  readonly entries = computed<LibraryEntry[]>(() => {
    const detail = this.detail();
    if (detail) return this.detailSongs(detail);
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
        const songs = this.library.songs().filter((song) => {
          const level = song.lyrics_level ?? 'none';
          return filter === 'all' || (filter === 'duet' ? song.is_duet === true : level === filter);
        });
        if (this.sort() === 'best-fit') {
          return sortSongsByVocalFit(songs, this.fitSinger()).map(songEntry);
        }
        return sortEntries(songs.map(songEntry), this.sort());
      }
    }
  });

  readonly effectiveLayout = computed(() =>
    this.detail() || this.tab() === 'songs' ? 'list' : this.layout(),
  );

  readonly virtualRange = this.virtualizer.range;

  readonly renderedEntries = computed<LibraryEntry[]>(() => {
    const all = this.entries();
    const { active, start, end } = this.virtualRange();
    return active ? all.slice(start, end) : all;
  });

  readonly visibleEntries = computed(() =>
    this.detail()?.kind === 'artist'
      ? this.entries().filter((entry) => !this.isAlbumCollapsed(entry))
      : this.entries(),
  );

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
    const count = this.entries().length;
    if (this.detail()) return '';
    if (this.tab() === 'songs') {
      const singer = this.fitSinger();
      const base = `${count} ${count === 1 ? 'song' : 'songs'}`;
      if (singer) return `${base} · Fit for ${singer.name}`;
      if (this.lyricsFilter() !== 'all') return `${base} matching filter`;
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
    return `${count} ${count === 1 ? unit[0] : unit[1]}`;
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
      const count = this.entries().length;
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
      const hasEntries = this.entries().length > 0;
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

        // Always stagger when entering Catalog from another page.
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
      if (detail?.kind === 'artist' && detail.songs[0]) {
        this.artistInfo.request(detail.title, detail.songs[0].artist);
      } else if (!detail && this.tab() === 'artists') {
        for (const entry of this.renderedEntries()) {
          if (entry.kind === 'artist') {
            this.artistInfo.request(entry.title, entry.songs[0]?.artist);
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
        this.catalogSelection.clear();
        this.applyScrollTop(0);

        const isFirstVisit = !this.visitedTabs.has(activeTab);
        this.visitedTabs.add(activeTab);
        this.initialDataAnimated = true;
        this.scheduleEntranceAnimation(isFirstVisit ? 'stagger' : 'fade');
      });
    });

    // Grid <-> List layout toggle: fade only (no staggered shifting).
    effect(() => {
      this.layout();
      if (!this.layoutInitialized) {
        this.layoutInitialized = true;
        return;
      }
      untracked(() => this.scheduleEntranceAnimation('fade'));
    });

    // Lyrics filter changes: fade only.
    effect(() => {
      this.lyricsFilter();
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

    // Opening a collection via Go to Artist / Go to Album / Search: always stagger.
    effect(() => {
      const key = this.library.pendingOpen();
      if (!key) return;
      const entry = this.findEntry(key);
      if (!entry) {
        if (this.library.loaded()) this.library.pendingOpen.set(null);
        return;
      }
      untracked(() => {
        if (!this.detail()) {
          this.detailScrollTop = this.savedScrollTop;
          this.detailScrollTab = this.tab();
        }
        this.catalogSelection.clear();
        this.toolbarHidden.set(false);
        this.detail.set(entry);
        this.library.pendingOpen.set(null);
        this.initialDataAnimated = true;
        this.applyScrollTop(0);
        this.scheduleEntranceAnimation('stagger');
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

  /**
   * 'stagger': GPU-only micro-stagger on visible items (first tab load, route entry, collections).
   * 'fade': Smooth, non-shifting opacity dissolve on visible items (revisited tabs, layout, filter, sort).
   */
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
                [
                  { opacity: 0 },
                  { opacity: 1 },
                ],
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
    this.scheduleEntranceAnimation('fade');
  }

  back(): void {
    if (this.detail()) {
      const scrollTop = this.detailScrollTop ?? 0;
      const targetTab = this.detailScrollTab ?? this.tab();
      this.detailScrollTop = null;
      this.detailScrollTab = null;
      this.detail.set(null);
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
      if (!this.detail()) {
        this.detailScrollTop = this.savedScrollTop;
        this.detailScrollTab = this.tab();
      }
      this.detail.set(entry);
      this.toolbarHidden.set(false);
      this.catalogSelection.clear();
      this.applyScrollTop(0);
      this.scheduleEntranceAnimation('stagger');
    }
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
      const songs = this.catalogSelection.selectedSongs(this.entries());
      if (songs.length) void this.run(() => this.actions.playSongs(songs));
    }
  }

  onAction(entry: LibraryEntry, action: EntryAction): void {
    if (this.processing.isEntryProcessing(entry)) return;
    const isPlaybackAction = ['play', 'shuffle', 'play-next', 'queue'].includes(action);
    if (isPlaybackAction && this.processing.isEntryUnavailable(entry)) return;

    if (action === 'rename-playlist' && entry.playlistId) {
      this.playlistDraft.set({ id: entry.playlistId, name: entry.title });
    } else if (action === 'remove-from-playlist') {
      this.removeFromPlaylist(entry);
    } else {
      const ownSongsOnly = ['edit', 'open', 'go-album', 'go-artist'].includes(action);
      const allowUnplayable = ['edit', 'open', 'go-album', 'go-artist', 'delete', 'delete-playlist'].includes(action);
      const source = ownSongsOnly ? entry.songs : this.catalogSelection.actionSongs(entry, this.entries());
      const songs = allowUnplayable ? source : this.processing.playable(source);
      if (!songs.length && action !== 'delete-playlist') return;
      const target = { kind: entry.kind, title: entry.title, songs, playlistId: entry.playlistId };
      void this.run(async () => {
        await this.entryActions.perform(target, action);
        if (action === 'delete') {
          this.dropDeletedFromDetail();
        } else if (['queue', 'play-next', 'play', 'shuffle'].includes(action)) {
          this.catalogSelection.clear();
        }
      });
    }
  }

  detailAction(action: 'play' | 'shuffle' | 'queue' | 'next', anchor?: HTMLElement | void): void {
    const detail = this.detail();
    if (!detail) return;
    let songs = this.processing.playable(detail.songs);
    const targetAnchor = anchor instanceof HTMLElement ? anchor : null;
    if (action === 'shuffle') songs = [...songs].sort(() => Math.random() - 0.5);
    if (action === 'queue') void this.run(() => this.actions.enqueue(songs, null, false, targetAnchor));
    else if (action === 'next') {
      void this.run(() => this.actions.enqueue(songs, this.songsService.currentQueueTaskId(), true, targetAnchor));
    } else {
      void this.run(() => this.actions.playSongs(songs, targetAnchor));
    }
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
              subtitle: `${d.songs.length - 1} songs`,
            }
          : d,
      );
    });
  }

  private dropDeletedFromDetail(): void {
    const index = this.library.songByKey();
    this.detail.update((d) =>
      d ? { ...d, songs: d.songs.filter((song) => index.has(songKey(song))) } : d,
    );
    this.catalogSelection.clear();
  }

  private findEntry(key: string): LibraryEntry | null {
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
    const current = detail.songs
      .map((song) => index.get(songKey(song)))
      .filter((song): song is SongManifest => !!song);
    const songs = detail.kind === 'artist' || detail.kind === 'genre' ? sortArtistSongs(current) : current;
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