import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  LucideListPlus,
  LucideMic,
  LucideMoreHorizontal,
  LucideRotateCcw,
  LucideSearch,
  LucideSkipForward,
  LucideX,
} from '@lucide/angular';

import { ArtistInfoService } from '../../../core/api/artist-info.service';
import { EntryActionsService } from '../../../core/catalog/entry-actions.service';
import { LayoutService } from '../../../core/shell/layout.service';
import { foldSearchText } from '../../../core/catalog/catalog-search.util';
import {
  CatalogService,
  SearchFilters,
  SearchHit,
  SearchKindFilter,
  SearchSourceFilter,
} from '../../../core/catalog/catalog.service';
import { PartySessionService } from '../../../core/party/party-session.service';
import { PlaybackActions, isPlayable } from '../../../core/playback/playback-actions.service';
import { PlaylistsService } from '../../../core/api/playlists.service';
import { SearchHistoryService } from '../../../core/catalog/search-history.service';
import { SearchLyricsFilter, SearchStateService } from '../../../core/catalog/search-state.service';
import { ShortcutsService } from '../../../core/shell/shortcuts.service';
import { SongManifest, songArtist, songTitle } from '../../../core/api/songs.service';
import { Tooltip } from '../../directives/tooltip.directive';
import { setQueueItemDragImage, writeDragPayload } from '../../util/drag-payload';
import { sizedImageUrl } from '../../util/image-url';
import { canonicalArtistKey } from '../../util/metadata-delimiters';
import { SongChip, buildSongChips } from '../../util/song-chips';
import { Dropdown, DropdownOption } from '../dropdown/dropdown';
import { EntryAction, EntryMenu } from '../entry-menu/entry-menu';

export type { SearchKindFilter, SearchLyricsFilter, SearchSourceFilter };

interface HighlightPart {
  text: string;
  match: boolean;
}

interface RenderedSearchHit {
  hit: SearchHit;
  titleParts: HighlightPart[];
  subtitleParts: HighlightPart[];
  chips: SongChip[];
  kindBadge: string | null;
  playable: boolean;
}

const KIND_OPTIONS: readonly DropdownOption<SearchKindFilter>[] = [
  { value: 'all', label: 'All types' },
  { value: 'songs', label: 'Songs' },
  { value: 'artists', label: 'Artists' },
  { value: 'albums', label: 'Albums' },
  { value: 'playlists', label: 'Playlists' },
];

const SOURCE_OPTIONS: readonly DropdownOption<SearchSourceFilter>[] = [
  { value: 'all', label: 'All sources' },
  { value: 'audio', label: 'Audio' },
  { value: 'midi', label: 'MIDI' },
  { value: 'hybrid', label: 'Hybrid' },
];

const LYRICS_OPTIONS: readonly DropdownOption<SearchLyricsFilter>[] = [
  { value: 'all', label: 'All lyrics' },
  { value: 'word', label: 'Word' },
  { value: 'duet', label: 'Duets' },
  { value: 'word-duet', label: 'Word duets' },
];

const COLLAPSE_LEAVE_DELAY_MS = 220;
const LOCAL_SEARCH_DEBOUNCE_MS = 110;
const SERVER_SEARCH_DEBOUNCE_MS = 165;
const SERVER_SEARCH_SINGLE_CHAR_DEBOUNCE_MS = 220;
const PLAYLIST_REFRESH_COOLDOWN_MS = 30_000;
const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;
const PANEL_TABBABLE_SELECTOR =
  'button:not(:disabled):not([tabindex="-1"]), li[role="option"][tabindex="0"]';

/**
 * Punctuation- and diacritic-aware highlight splitter:
 * Typing "didnt" highlights "Didn't", "acdc" highlights "AC/DC", "pink" highlights "P!nk".
 */
function buildHighlightParts(text: string, rawQuery: string): HighlightPart[] {
  if (!text) return [];
  const foldedQ = foldSearchText(rawQuery);
  if (!foldedQ) return [{ text, match: false }];

  const tokens = foldedQ.split(' ').filter((t) => t.length >= 2);
  const needles = tokens.length ? tokens : [foldedQ];

  // Build compact folded string while tracking each character's original index in `text`.
  let compact = '';
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const base = ch
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    let foldedCh = '';
    if (base === '!' && i > 0 && i + 1 < text.length && /[a-z]/i.test(text[i - 1]) && /[a-z]/i.test(text[i + 1])) {
      foldedCh = 'i';
    } else if (base === '@' && i > 0 && i + 1 < text.length && /[a-z]/i.test(text[i - 1]) && /[a-z]/i.test(text[i + 1])) {
      foldedCh = 'a';
    } else if (base === '$' && ((i > 0 && /[a-z0-9]/i.test(text[i - 1])) || (i + 1 < text.length && /[a-z]/i.test(text[i + 1])))) {
      foldedCh = 's';
    } else {
      foldedCh = base.replace(/[^\p{L}\p{N}]/gu, '');
    }
    for (let k = 0; k < foldedCh.length; k++) {
      compact += foldedCh[k];
      origStarts.push(i);
      origEnds.push(i + 1);
    }
  }

  if (!compact) return [{ text, match: false }];

  const ranges: [number, number][] = [];
  const compactPhrase = foldedQ.replace(/\s+/g, '');
  const searchTerms =
    compactPhrase.length >= 3 ? [compactPhrase, ...needles] : needles;

  for (const term of searchTerms) {
    if (!term) continue;
    let from = 0;
    while (from < compact.length) {
      const hit = compact.indexOf(term, from);
      if (hit < 0) break;
      const s = origStarts[hit];
      const e = origEnds[hit + term.length - 1];
      ranges.push([s, e]);
      from = hit + term.length;
    }
  }

  if (!ranges.length) return [{ text, match: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const merged: [number, number][] = [];
  for (const [s, e] of ranges) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) parts.push({ text: text.slice(cursor, s), match: false });
    parts.push({ text: text.slice(s, e), match: true });
    cursor = e;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}

@Component({
  selector: 'app-search-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CdkConnectedOverlay,
    CdkOverlayOrigin,
    Dropdown,
    LucideListPlus,
    LucideMic,
    LucideMoreHorizontal,
    LucideRotateCcw,
    LucideSearch,
    LucideSkipForward,
    LucideX,
    EntryMenu,
    Tooltip,
  ],
  templateUrl: './search-bar.html',
  styleUrl: './search-bar.scss',
})
export class SearchBar {
  private static nextInstanceId = 0;

  private readonly library = inject(CatalogService);
  private readonly actions = inject(PlaybackActions);
  private readonly layout = inject(LayoutService);
  private readonly entryActions = inject(EntryActionsService);
  private readonly playlistsService = inject(PlaylistsService);
  private readonly partySession = inject(PartySessionService);
  private readonly artistInfo = inject(ArtistInfoService);
  private readonly searchHistory = inject(SearchHistoryService);
  private readonly searchState = inject(SearchStateService);
  private readonly shortcuts = inject(ShortcutsService);
  private readonly destroyRef = inject(DestroyRef);
  readonly playlists = this.playlistsService.playlists;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  private readonly clearBtn = viewChild<ElementRef<HTMLButtonElement>>('clearBtn');
  private readonly searchPanel = viewChild<ElementRef<HTMLElement>>('searchPanel');
  private readonly sharedMenu = viewChild<EntryMenu>('sharedMenu');

  readonly menuPopupId = `search-entry-menu:${++SearchBar.nextInstanceId}`;
  readonly placeholder = input('Search title, artist, album, or #code…');
  /** When true (e.g. Fullscreen Now Playing), collapses into a circular glass button that morphs open on hover/focus. */
  readonly collapsible = input(false);
  readonly kindOptions = KIND_OPTIONS;
  readonly sourceOptions = SOURCE_OPTIONS;
  readonly lyricsOptions = LYRICS_OPTIONS;
  readonly skeletonRows = SKELETON_ROWS;

  readonly searchShortcutLabel = computed(() => this.shortcuts.labelFor('open-search'));

  // Shared across all mounted search bars so query & filters stay synced between Player and Catalog.
  readonly query = this.searchState.query;
  readonly kindFilter = this.searchState.kindFilter;
  readonly sourceFilter = this.searchState.sourceFilter;
  readonly lyricsFilter = this.searchState.lyricsFilter;
  readonly naturalFitOnly = this.searchState.naturalFitOnly;
  readonly languageFilter = this.searchState.languageFilter;

  // Local to each bar instance so overlays never ghost across inactive views.
  readonly debouncedQuery = signal('');
  readonly focused = signal(false);
  readonly hovered = signal(false);
  readonly activeIndex = signal(0);
  readonly menuHit = signal<SearchHit | null>(null);
  readonly searching = signal(false);

  private readonly serverHits = signal<SearchHit[]>([]);
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private localSearchTimer: ReturnType<typeof setTimeout> | null = null;
  private collapseTimer: ReturnType<typeof setTimeout> | null = null;
  private searchSeq = 0;
  private lastPlaylistsRefreshAt = 0;

  readonly expanded = computed(
    () =>
      !this.collapsible() ||
      this.hovered() ||
      this.focused() ||
      this.query().trim().length > 0,
  );

  readonly fitSinger = computed(() => this.partySession.singerForFitSorting());
  readonly languages = this.library.catalogLanguages;

  readonly languageOptions = computed<readonly DropdownOption<string>[]>(() => [
    { value: 'all', label: 'All languages' },
    ...this.languages().map((item) => ({
      value: item.language,
      label: item.language,
      badge: String(item.count),
    })),
  ]);

  readonly activeFilters = computed<SearchFilters>(() => {
    const lyrics = this.lyricsFilter();
    return {
      kind: this.kindFilter(),
      source: this.sourceFilter(),
      wordSync: lyrics === 'word' || lyrics === 'word-duet',
      duets: lyrics === 'duet' || lyrics === 'word-duet',
      naturalFit: this.naturalFitOnly() && !!this.fitSinger(),
      language: this.languageFilter(),
      singer: this.fitSinger(),
    };
  });

  readonly hasActiveFilters = computed(
    () =>
      this.kindFilter() !== 'all' ||
      this.sourceFilter() !== 'all' ||
      this.lyricsFilter() !== 'all' ||
      (this.naturalFitOnly() && !!this.fitSinger()) ||
      this.languageFilter() !== 'all',
  );

  readonly open = computed(() => this.focused() && this.query().trim().length > 0);

  /** Base search matches (only computed for the actively open bar; zero cost on hidden views). */
  readonly hits = computed<SearchHit[]>(() => {
    if (!this.open()) return [];
    this.searchHistory.version();
    if (this.library.pagedMode()) {
      const q = this.query();
      if (!q.trim()) return [];
      return this.library.applySearchHeuristics(q, this.serverHits(), this.activeFilters().kind);
    }
    const dq = this.debouncedQuery();
    if (!dq.trim()) return [];
    return this.library.search(dq, 24, this.activeFilters());
  });

  readonly renderedHits = computed<RenderedSearchHit[]>(() => {
    const matches = this.hits();
    if (!matches.length) return [];
    const singer = this.fitSinger();
    const activeQuery = this.library.pagedMode() ? this.query() : this.debouncedQuery();
    return matches.map((baseHit) => {
      const hit = this.withArtistPhoto(baseHit);
      return {
        hit,
        titleParts: buildHighlightParts(hit.title, activeQuery),
        subtitleParts: buildHighlightParts(hit.subtitle, activeQuery),
        chips:
          hit.kind === 'song'
            ? buildSongChips(hit.songs[0], {
                includeCode: true,
                includeSource: true,
                includeLyrics: true,
                includeNoLyrics: false,
                includeDuet: true,
                includeLanguage: true,
                fitSinger: singer,
              })
            : [],
        kindBadge: this.kindLabel(hit.kind),
        playable: this.hitPlayable(hit),
      };
    });
  });

  readonly menuPlayable = computed(() => {
    const hit = this.menuHit();
    return hit ? this.hitPlayable(hit) : false;
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.searchTimer) clearTimeout(this.searchTimer);
      if (this.localSearchTimer) clearTimeout(this.localSearchTimer);
      if (this.collapseTimer) clearTimeout(this.collapseTimer);
    });

    // Clear Natural fit toggle automatically if the active voice-fit singer is cleared.
    effect(() => {
      if (!this.fitSinger() && untracked(() => this.naturalFitOnly())) {
        this.naturalFitOnly.set(false);
      }
    });

    // Debounce local in-memory search strictly while this bar is focused.
    effect(() => {
      const paged = this.library.pagedMode();
      const raw = this.query();
      const trimmed = raw.trim();
      const isFocused = this.focused();

      if (this.localSearchTimer) {
        clearTimeout(this.localSearchTimer);
        this.localSearchTimer = null;
      }

      if (paged) return;

      if (!trimmed || !isFocused) {
        if (!trimmed) {
          untracked(() => {
            this.debouncedQuery.set('');
            this.searching.set(false);
          });
        }
        return;
      }

      if (trimmed === untracked(() => this.debouncedQuery().trim())) return;

      untracked(() => {
        if (this.hits().length === 0) this.searching.set(true);
      });
      this.localSearchTimer = setTimeout(() => {
        this.localSearchTimer = null;
        this.debouncedQuery.set(raw);
        this.activeIndex.set(0);
        this.searching.set(false);
      }, LOCAL_SEARCH_DEBOUNCE_MS);
    });

    // Debounced + shared-cache SQLite FTS5 server search when catalog is in paged mode.
    effect(() => {
      const paged = this.library.pagedMode();
      const q = this.query().trim();
      const isFocused = this.focused();
      const filters = this.activeFilters();
      const catalogVersion = this.library.totalSongsCount();

      if (this.searchTimer) {
        clearTimeout(this.searchTimer);
        this.searchTimer = null;
      }

      if (!paged || !q || !isFocused) {
        if (!q) {
          untracked(() => {
            this.serverHits.set([]);
            this.searching.set(false);
          });
        }
        return;
      }

      const cacheKey = this.searchState.buildServerCacheKey(q, filters, catalogVersion);
      const cached = this.searchState.getCachedServerHits(cacheKey);
      if (cached) {
        untracked(() => {
          this.serverHits.set(cached);
          this.activeIndex.set(0);
          this.searching.set(false);
        });
        return;
      }

      const seq = ++this.searchSeq;
      const delayMs =
        q.length <= 1 ? SERVER_SEARCH_SINGLE_CHAR_DEBOUNCE_MS : SERVER_SEARCH_DEBOUNCE_MS;
      untracked(() => this.searching.set(true));
      this.searchTimer = setTimeout(() => {
        this.searchTimer = null;
        void this.library
          .searchServer(q, 24, filters)
          .then((results) => {
            if (seq !== this.searchSeq) return;
            this.searchState.storeServerHits(cacheKey, results);
            this.serverHits.set(results);
            this.activeIndex.set(0);
            this.searching.set(false);
          })
          .catch(() => {
            if (seq === this.searchSeq) {
              this.serverHits.set([]);
              this.searching.set(false);
            }
          });
      }, delayMs);
    });

    effect(() => {
      if (!this.open()) return;
      for (const hit of this.hits()) {
        if (hit.kind === 'artist') {
          const cand = hit.artistRaw ?? hit.songs[0]?.artist;
          const folder = cand && canonicalArtistKey(cand) === canonicalArtistKey(hit.title) ? cand : undefined;
          this.artistInfo.request(hit.title, folder);
        }
      }
    });
  }

  onPointerEnter(): void {
    if (this.collapseTimer) {
      clearTimeout(this.collapseTimer);
      this.collapseTimer = null;
    }
    this.hovered.set(true);
  }

  onPointerLeave(): void {
    if (!this.collapsible()) {
      this.hovered.set(false);
      return;
    }
    if (this.collapseTimer) clearTimeout(this.collapseTimer);
    this.collapseTimer = setTimeout(() => {
      this.collapseTimer = null;
      this.hovered.set(false);
    }, COLLAPSE_LEAVE_DELAY_MS);
  }

  onBarClick(inputEl: HTMLInputElement): void {
    if (!this.expanded()) {
      this.hovered.set(true);
    }
    inputEl.focus();
  }

  kindLabel(kind: SearchHit['kind']): string | null {
    switch (kind) {
      case 'album':
        return 'Album';
      case 'artist':
        return 'Artist';
      case 'playlist':
        return 'Playlist';
      default:
        return null;
    }
  }

  setKindFilter(kind: SearchKindFilter): void {
    this.kindFilter.set(kind);
    this.activeIndex.set(0);
  }

  setSourceFilter(filter: SearchSourceFilter): void {
    this.sourceFilter.set(filter);
    this.activeIndex.set(0);
  }

  setLyricsFilter(filter: SearchLyricsFilter): void {
    this.lyricsFilter.set(filter);
    this.activeIndex.set(0);
  }

  setLanguageFilter(language: string): void {
    this.languageFilter.set(language || 'all');
    this.activeIndex.set(0);
  }

  toggleNaturalFit(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (!this.fitSinger()) return;
    this.naturalFitOnly.update((v) => !v);
    this.activeIndex.set(0);
  }

  resetFilters(event?: MouseEvent): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.searchState.resetFilters();
    this.activeIndex.set(0);
  }

  hitPlayable(hit: SearchHit): boolean {
    if (hit.kind !== 'song' && hit.songs.length === 0 && (hit.songCount ?? 0) > 0) {
      return true;
    }
    return hit.songs.some(isPlayable);
  }

  onFocus(): void {
    if (this.collapseTimer) {
      clearTimeout(this.collapseTimer);
      this.collapseTimer = null;
    }
    const existing = this.query();
    if (existing.trim() && this.debouncedQuery() !== existing) {
      this.debouncedQuery.set(existing);
    }
    this.focused.set(true);
    if (!this.library.loaded()) {
      void this.library.load();
    }
    if (!this.languages().length) {
      void this.library.loadCatalogLanguages();
    }
    const now = performance.now();
    if (now - this.lastPlaylistsRefreshAt > PLAYLIST_REFRESH_COOLDOWN_MS) {
      this.lastPlaylistsRefreshAt = now;
      this.playlistsService.refresh();
    }
  }

  onInput(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  clear(input: HTMLInputElement): void {
    this.searchSeq++;
    this.searchState.clearQuery();
    this.debouncedQuery.set('');
    this.serverHits.set([]);
    this.searching.set(false);
    this.activeIndex.set(0);
    input.focus();
  }

  onKeydown(event: KeyboardEvent): void {
    const count = this.hits().length;
    if (event.key === 'ArrowDown' && count) {
      event.preventDefault();
      this.activeIndex.update((i) => (i + 1) % count);
      this.scrollActiveHitIntoView();
    } else if (event.key === 'ArrowUp' && count) {
      event.preventDefault();
      this.activeIndex.update((i) => (i - 1 + count) % count);
      this.scrollActiveHitIntoView();
    } else if (event.key === 'Enter' && count) {
      event.preventDefault();
      const active = this.hits()[this.activeIndex()];
      if (!active) return;
      if (event.shiftKey && this.hitPlayable(active)) {
        this.onAction(active, 'queue');
      } else if (event.altKey && this.hitPlayable(active)) {
        this.onAction(active, 'play-next');
      } else {
        this.activate(active);
      }
    } else if (event.key === 'Tab') {
      if (event.shiftKey) {
        this.focused.set(false);
        return;
      }
      if (!this.open()) return;
      const clear = this.clearBtn()?.nativeElement;
      if (clear) {
        event.preventDefault();
        clear.focus({ preventScroll: true });
      } else if (this.focusPanelEdge(false)) {
        event.preventDefault();
      }
    } else if (event.key === 'Escape') {
      (event.target as HTMLInputElement).blur();
      this.focused.set(false);
      this.hovered.set(false);
    }
  }

  onClearKeydown(event: KeyboardEvent): void {
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault();
        this.field()?.nativeElement.focus({ preventScroll: true });
        return;
      }
      if (this.open() && this.focusPanelEdge(false)) {
        event.preventDefault();
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.focused.set(false);
      this.hovered.set(false);
      this.field()?.nativeElement.focus({ preventScroll: true });
    }
  }

  onPanelKeydown(event: KeyboardEvent): void {
    if (!this.open() || this.hasOpenChildOverlay()) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.focused.set(false);
      this.hovered.set(false);
      this.field()?.nativeElement.focus({ preventScroll: true });
      return;
    }

    if (event.key === 'Tab') {
      const tabbables = this.getPanelTabbables();
      if (!tabbables.length) return;
      event.preventDefault();
      event.stopPropagation();

      const active = document.activeElement as HTMLElement | null;
      const idx = active ? tabbables.indexOf(active) : -1;

      if (event.shiftKey) {
        if (idx <= 0) {
          const backTarget = this.clearBtn()?.nativeElement ?? this.field()?.nativeElement;
          backTarget?.focus({ preventScroll: true });
        } else {
          const target = tabbables[idx - 1];
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest' });
        }
      } else {
        if (idx === -1 || idx >= tabbables.length - 1) {
          this.field()?.nativeElement.focus({ preventScroll: true });
        } else {
          const target = tabbables[idx + 1];
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest' });
        }
      }
    }
  }

  onResultKeydown(hit: SearchHit, index: number, event: KeyboardEvent): void {
    if (this.hasOpenChildOverlay()) return;
    const count = this.hits().length;
    const onRowSelf = event.target === event.currentTarget;

    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
      event.preventDefault();
      event.stopPropagation();
      const next =
        event.key === 'ArrowDown' ? (index + 1) % count : (index - 1 + count) % count;
      this.activeIndex.set(next);
      requestAnimationFrame(() => {
        const rows = this.searchPanel()?.nativeElement.querySelectorAll<HTMLElement>(
          '.results li[role="option"]',
        );
        const row = rows?.[next];
        row?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: 'nearest' });
      });
    } else if (onRowSelf && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Enter' && event.shiftKey && this.hitPlayable(hit)) {
        this.onAction(hit, 'queue');
      } else if (event.key === 'Enter' && event.altKey && this.hitPlayable(hit)) {
        this.onAction(hit, 'play-next');
      } else {
        this.activate(hit);
      }
    }
  }

  private hasOpenChildOverlay(): boolean {
    return Boolean(
      document.querySelector(
        '.kanta-dropdown-overlay, .kanta-popup-pane .popup-content:not(.leaving), .kanta-submenu-pane .submenu-flyout:not(.is-leaving)',
      ),
    );
  }

  private getPanelTabbables(): HTMLElement[] {
    const panel = this.searchPanel()?.nativeElement;
    if (!panel || !panel.isConnected) return [];
    return Array.from(panel.querySelectorAll<HTMLElement>(PANEL_TABBABLE_SELECTOR)).filter(
      (el) => el.getClientRects().length > 0 && !el.closest('[inert]'),
    );
  }

  private focusPanelEdge(fromEnd: boolean): boolean {
    const tabbables = this.getPanelTabbables();
    if (!tabbables.length) return false;
    const target = fromEnd ? tabbables[tabbables.length - 1] : tabbables[0];
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
    return true;
  }

  private scrollActiveHitIntoView(): void {
    requestAnimationFrame(() => {
      document
        .querySelector('.kanta-search-pane .results li.active')
        ?.scrollIntoView({ block: 'nearest' });
    });
  }

  @HostListener('document:keydown', ['$event'])
  onGlobalSearchShortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || !this.shortcuts.matches('open-search', event)) {
      return;
    }
    if (this.host.nativeElement.getClientRects().length === 0) return;
    const input = this.field()?.nativeElement;
    if (!input) return;
    event.preventDefault();
    this.onFocus();
    input.focus();
    input.select();
  }

  @HostListener('document:pointerdown', ['$event'])
  onOutside(event: PointerEvent): void {
    if (!this.focused()) return;
    const target = event.target as Node;
    const overlayPane = document.querySelector('.kanta-search-pane');
    const el = target instanceof Element ? target : null;
    const inPopup = !!el?.closest('.kanta-popup-pane, .kanta-submenu-pane, .kanta-dropdown-overlay');
    if (!this.host.nativeElement.contains(target) && !overlayPane?.contains(target) && !inPopup) {
      this.focused.set(false);
    }
  }

  activate(hit: SearchHit): void {
    const currentQuery = this.query();
    this.searchHistory.recordSelection(currentQuery, hit, 1.2);
    this.dismissAndClear();
    if (hit.kind === 'song') {
      void this.actions.playSongs(hit.songs);
    } else {
      this.entryActions.open(hit.key);
    }
  }

  openHitMenu(hit: SearchHit, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.menuHit.set(hit);
    setTimeout(() => {
      this.sharedMenu()?.openAt(event);
    }, 0);
  }

  quickAction(hit: SearchHit, action: 'play-next' | 'queue', event: MouseEvent): void {
    event.stopPropagation();
    if (!this.hitPlayable(hit)) return;
    this.entryActions.setAnchor(event.currentTarget as HTMLElement);
    this.onAction(hit, action);
  }

  onSharedMenuAction(action: EntryAction): void {
    const hit = this.menuHit();
    if (hit) this.onAction(hit, action);
  }

  private dismissAndClear(): void {
    this.searchSeq++;
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    if (this.localSearchTimer) {
      clearTimeout(this.localSearchTimer);
      this.localSearchTimer = null;
    }
    this.searchState.clearQuery();
    this.debouncedQuery.set('');
    this.serverHits.set([]);
    this.searching.set(false);
    this.activeIndex.set(0);
    this.focused.set(false);
    this.hovered.set(false);

    const inputEl = this.field()?.nativeElement;
    inputEl?.blur();
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      (this.host.nativeElement.contains(active) ||
        this.searchPanel()?.nativeElement.contains(active))
    ) {
      active.blur();
    }
  }

  private withArtistPhoto(hit: SearchHit): SearchHit {
    const rawCover =
      hit.kind === 'artist'
        ? (this.artistInfo.info(hit.title)?.photo_url ?? hit.coverUrl)
        : hit.coverUrl;
    return { ...hit, coverUrl: sizedImageUrl(rawCover, 128) };
  }

  private async resolveHitSongs(hit: SearchHit): Promise<SongManifest[]> {
    if (hit.songs.length > 0) return hit.songs;
    if (hit.kind === 'playlist' && hit.playlistId) {
      const pl = this.playlists().find((p) => p.id === hit.playlistId);
      return pl ? this.library.resolveSongManifests(pl.songs) : [];
    }
    if (hit.kind === 'album' || hit.kind === 'artist') {
      const rawKey = hit.key.slice(hit.kind.length + 1);
      return this.library.loadGroupSongs(hit.kind, rawKey);
    }
    return [];
  }

  onAction(hit: SearchHit, action: EntryAction): void {
    const currentQuery = this.query();
    if (
      action === 'play' ||
      action === 'shuffle' ||
      action === 'queue' ||
      action === 'play-next' ||
      action === 'open'
    ) {
      const weight = action === 'play' || action === 'open' ? 1.2 : 0.9;
      this.searchHistory.recordSelection(currentQuery, hit, weight);
    }

    const shouldClear =
      action === 'play' ||
      action === 'shuffle' ||
      action === 'queue' ||
      action === 'play-next' ||
      action === 'open' ||
      action === 'edit' ||
      action.startsWith('go-');

    if (shouldClear) {
      this.dismissAndClear();
    }

    if (action === 'open') {
      this.entryActions.open(hit.key);
      return;
    }

    void (async () => {
      const songs = await this.resolveHitSongs(hit);
      if (!songs.length && action !== 'delete-playlist') return;
      const target = { kind: hit.kind, title: hit.title, songs, playlistId: hit.playlistId };
      await this.entryActions.perform(target, action);
    })();
  }

  dragStart(event: DragEvent, hit: SearchHit): void {
    const playable = hit.songs.filter(isPlayable);
    if (!playable.length) {
      event.preventDefault();
      return;
    }
    this.searchHistory.recordSelection(this.query(), hit, 0.8);
    writeDragPayload(event, playable);
    setQueueItemDragImage(event, {
      songs: playable.map((song) => ({
        title: hit.kind === 'song' ? songTitle(song) : hit.title,
        artist: hit.kind === 'song' ? songArtist(song) : hit.subtitle,
        coverUrl: hit.coverUrl,
      })),
    });
    this.layout.beginDrag(playable);
  }

  dragEnd(): void {
    this.layout.endDrag();
  }
}