import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  LucideArrowLeft,
  LucideArrowLeftRight,
  LucideArrowUpDown,
  LucideArrowUpToLine,
  LucideCheck,
  LucideChevronDown,
  LucideDisc3,
  LucideLanguages,
  LucideMoreHorizontal,
  LucideMusic,
  LucidePencil,
  LucidePlus,
  LucideSearch,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideUsers,
  LucideX,
} from '@lucide/angular';

import { describeDuetParts } from '../../../../core/party/vocal-fit';
import {
  DEFAULT_ARTIST_DELIMITER_LIST,
  canonicalArtistKey,
  splitMetadataValues,
} from '../../../../shared/util/metadata-delimiters';
import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteHapticsService } from '../../data-access/remote-haptics.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';
import {
  RemoteAlbumItem,
  RemoteArtistItem,
  RemoteBrowseSort,
  RemoteBrowseView,
  RemoteGenreItem,
  RemoteLanguageOption,
  RemoteLyricsFilter,
  RemoteSongItem,
  RemoteSourceFilter,
  remoteSongKey,
} from '../../data-access/remote.models';
import {
  VoiceFitBadge,
  computeRemoteVoiceFitBadge,
  formatDuration,
} from '../../data-access/remote-voice-fit.util';
import {
  BrowseChromeScrollState,
  isNearScrollBottom,
  stepBrowseChromeScroll,
} from '../../data-access/remote-browse-scroll.util';
import { RemoteSelect, RemoteSelectOption } from '../remote-select/remote-select';

const PAGE_SIZE = 40;
const SEARCH_DEBOUNCE_MS = 200;
const SKELETON_ROWS = [0, 1, 2, 3, 4, 5, 6, 7];

const BROWSE_VIEW_OPTIONS: readonly RemoteSelectOption<RemoteBrowseView>[] = [
  { value: 'songs', label: 'Songs' },
  { value: 'artists', label: 'Artists' },
  { value: 'albums', label: 'Albums' },
  { value: 'genres', label: 'Genres' },
];

// 'best-fit' is intentionally excluded here because Best Fit has its own dedicated toggle chip!
const SONG_SORT_OPTIONS: readonly RemoteSelectOption<RemoteBrowseSort>[] = [
  { value: 'az', label: 'Title A–Z' },
  { value: 'za', label: 'Title Z–A' },
  { value: 'recent', label: 'Recently added' },
  { value: 'artist', label: 'Artist A–Z' },
  { value: 'album', label: 'Album A–Z' },
  { value: 'year-new', label: 'Newest year' },
  { value: 'year-old', label: 'Oldest year' },
  { value: 'longest', label: 'Longest' },
  { value: 'shortest', label: 'Shortest' },
];

const ARTIST_SORT_OPTIONS: readonly RemoteSelectOption<RemoteBrowseSort>[] = [
  { value: 'az', label: 'Artist A–Z' },
  { value: 'za', label: 'Artist Z–A' },
  { value: 'most-songs', label: 'Most songs' },
  { value: 'recent', label: 'Recently added' },
];

const ALBUM_SORT_OPTIONS: readonly RemoteSelectOption<RemoteBrowseSort>[] = [
  { value: 'az', label: 'Album A–Z' },
  { value: 'za', label: 'Album Z–A' },
  { value: 'artist', label: 'Artist A–Z' },
  { value: 'most-songs', label: 'Most songs' },
  { value: 'year-new', label: 'Newest year' },
  { value: 'year-old', label: 'Oldest year' },
  { value: 'recent', label: 'Recently added' },
];

const GENRE_SORT_OPTIONS: readonly RemoteSelectOption<RemoteBrowseSort>[] = [
  { value: 'az', label: 'Genre A–Z' },
  { value: 'za', label: 'Genre Z–A' },
  { value: 'most-songs', label: 'Most songs' },
  { value: 'recent', label: 'Recently added' },
];

const LYRICS_FILTER_OPTIONS: readonly { value: RemoteLyricsFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'word', label: 'Word-sync' },
  { value: 'duet', label: 'Duets' },
];

const SOURCE_FILTER_OPTIONS: readonly { value: RemoteSourceFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'audio', label: 'Studio' },
  { value: 'midi', label: 'MIDI' },
  { value: 'hybrid', label: 'Hybrid' },
];

interface GroupSelection {
  kind: 'artist' | 'album' | 'genre';
  key: string;
  title: string;
  subtitle?: string;
}

@Component({
  selector: 'app-remote-browse',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RemoteSelect,
    LucideArrowLeft,
    LucideArrowLeftRight,
    LucideArrowUpDown,
    LucideArrowUpToLine,
    LucideCheck,
    LucideChevronDown,
    LucideDisc3,
    LucideLanguages,
    LucideMoreHorizontal,
    LucideMusic,
    LucidePencil,
    LucidePlus,
    LucideSearch,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideUsers,
    LucideX,
  ],
  template: `
    <section class="browse-view" aria-label="Browse and search catalog">
      <!-- Sticky Auto-Hiding Search + Scope + Sort/Filter Toolbar -->
      <div
        #stickyChrome
        class="sticky-chrome"
        [class.is-toolbar-hidden]="toolbarHidden() && !selectedGroup()"
      >
        @if (selectedGroup(); as grp) {
          <div class="search-bar">
            <svg class="search-icon" lucideSearch [size]="18" aria-hidden="true"></svg>
            <input
              type="search"
              enterkeyhint="search"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              [placeholder]="searchPlaceholder()"
              aria-label="Filter collection songs"
              [value]="query()"
              (focus)="onSearchFocus()"
              (blur)="searchFocused.set(false)"
              (input)="onSearchInput($any($event.target).value)"
            />
            @if (query()) {
              <button
                type="button"
                class="clear-btn"
                aria-label="Clear search"
                (click)="clearSearch()"
              >
                <svg lucideX [size]="16" aria-hidden="true"></svg>
              </button>
            }
          </div>

          <div class="group-bar">
            <button type="button" class="back-btn" (click)="exitGroup()">
              <svg lucideArrowLeft [size]="16" aria-hidden="true"></svg>
              <span>Back</span>
            </button>
            <div class="group-copy">
              <strong>{{ grp.title }}</strong>
              @if (grp.subtitle) {
                <small>{{ grp.subtitle }}</small>
              }
            </div>
            <span class="total-count tabular">{{ groupSongs().length }}</span>
          </div>
        } @else {
          <!-- Search + Category Dropdown Side by Side -->
          <div class="search-row">
            <div class="search-bar">
              <svg class="search-icon" lucideSearch [size]="18" aria-hidden="true"></svg>
              <input
                type="search"
                enterkeyhint="search"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                [placeholder]="searchPlaceholder()"
                aria-label="Search karaoke catalog"
                [value]="query()"
                (focus)="onSearchFocus()"
                (blur)="searchFocused.set(false)"
                (input)="onSearchInput($any($event.target).value)"
              />
              @if (query()) {
                <button
                  type="button"
                  class="clear-btn"
                  aria-label="Clear search"
                  (click)="clearSearch()"
                >
                  <svg lucideX [size]="16" aria-hidden="true"></svg>
                </button>
              }
            </div>

            <app-remote-select
              label="Browse category"
              [compact]="true"
              [options]="browseViewOptions"
              [value]="view()"
              (openChange)="onToolbarOverlayChange($event)"
              (valueChange)="setView($event)"
            />
          </div>

          <!-- Sort + Best Fit + Filter Sheet Trigger -->
          <div class="toolbar-row">
            <div class="chip-scroll" role="group" aria-label="Sort and filter controls">
              @if (view() === 'songs' && hasCalibratedSinger()) {
                <button
                  type="button"
                  class="filter-chip"
                  [class.is-active]="isBestFit()"
                  (click)="toggleBestFitSort()"
                >
                  <svg lucideSparkles [size]="14" aria-hidden="true"></svg>
                  <span>Best fit</span>
                </button>
              }

              <app-remote-select
                label="Sort order"
                [compact]="true"
                [options]="currentSortOptions()"
                [value]="effectiveSortForSelect()"
                (openChange)="onToolbarOverlayChange($event)"
                (valueChange)="onSortChange($event)"
              >
                <svg select-icon lucideArrowUpDown [size]="14" aria-hidden="true"></svg>
              </app-remote-select>

              @if (view() === 'songs') {
                <button
                  type="button"
                  class="filter-chip"
                  [class.is-active]="filtersOpen() || activeFilterCount() > 0"
                  [attr.aria-expanded]="filtersOpen()"
                  (click)="openFilters()"
                >
                  <svg lucideSlidersHorizontal [size]="14" aria-hidden="true"></svg>
                  <span>Filters</span>
                  @if (activeFilterCount() > 0) {
                    <span class="filter-count tabular">{{ activeFilterCount() }}</span>
                  }
                  <svg
                    lucideChevronDown
                    [size]="14"
                    class="filter-chev"
                    [class.is-open]="filtersOpen()"
                    aria-hidden="true"
                  ></svg>
                </button>
              }
            </div>
            @if (!coldLoading()) {
              <span class="total-count tabular">{{ total() }}</span>
            }
          </div>
        }
      </div>

      <!-- Content Area -->
      @if (selectedGroup()) {
        @if (groupLoading()) {
          <div class="song-list" aria-busy="true">
            @for (n of skeletons; track n) {
              <div class="skeleton-row">
                <div class="sk-art shimmer"></div>
                <div class="sk-lines">
                  <div class="sk-line sk-title shimmer"></div>
                  <div class="sk-line sk-artist shimmer"></div>
                </div>
                <div class="sk-btn shimmer"></div>
              </div>
            }
          </div>
        } @else if (groupSongs().length === 0) {
          <div class="empty-card">
            <svg lucideMusic [size]="28" aria-hidden="true"></svg>
            <strong>No songs found</strong>
          </div>
        } @else {
          <div class="song-list" role="list">
            @for (song of filteredGroupSongs(); track trackSong(song)) {
              @let key = trackSong(song);
              @let fit = voiceFitFor(song);
              @let isPending = api.pendingQueueKeys().has(key);
              @let isQueued = api.recentlyQueuedKeys().has(key);
              <article class="song-row" role="listitem">
                <div class="cover-wrap">
                  @if (coverUrlFor(song.cover_url); as cover) {
                    <img
                      class="cover-img"
                      [src]="cover"
                      alt=""
                      width="48"
                      height="48"
                      loading="lazy"
                      decoding="async"
                    />
                  } @else {
                    <span class="cover-fallback" aria-hidden="true">
                      <svg lucideMusic [size]="18"></svg>
                    </span>
                  }
                </div>

                <div class="song-meta">
                  <strong class="song-title">{{ song.display_title }}</strong>
                  <div class="sub-line">
                    <span class="song-artist">{{ song.display_artist }}</span>
                    @if (song.duration_seconds) {
                      <span class="dot" aria-hidden="true">·</span>
                      <span class="dur tabular">{{ formatDur(song.duration_seconds) }}</span>
                    }
                  </div>
                  @if (fit || song.is_duet) {
                    <div class="badge-line">
                      @if (fit) {
                        <span
                          class="fit-badge tabular"
                          [class.is-natural]="fit.tone === 'natural'"
                          [class.is-adjusted]="fit.tone === 'adjusted'"
                          [class.is-reach]="fit.tone === 'reach'"
                        >
                          {{ fit.label }}
                        </span>
                      }
                      @if (song.is_duet) {
                        <span class="duet-badge">Duet</span>
                      }
                    </div>
                  }
                </div>

                <div class="row-actions">
                  <button
                    type="button"
                    class="menu-btn"
                    [attr.aria-label]="'More actions for ' + song.display_title"
                    (click)="openSongMenu(song)"
                  >
                    <svg lucideMoreHorizontal [size]="18" aria-hidden="true"></svg>
                  </button>
                  @if (api.hasPermission('queue_add')) {
                    <button
                      type="button"
                      class="queue-btn"
                      [class.is-queued]="isQueued"
                      [disabled]="isPending"
                      [attr.aria-label]="'Queue ' + song.display_title"
                      (click)="onQueue(song)"
                    >
                      @if (isQueued) {
                        <svg lucideCheck [size]="20" aria-hidden="true"></svg>
                      } @else {
                        <svg lucidePlus [size]="20" aria-hidden="true"></svg>
                      }
                    </button>
                  }
                </div>
              </article>
            }
          </div>
        }
      } @else if (coldLoading()) {
        <div class="song-list" aria-busy="true" aria-label="Loading catalog">
          @for (n of skeletons; track n) {
            <div class="skeleton-row">
              <div class="sk-art shimmer"></div>
              <div class="sk-lines">
                <div class="sk-line sk-title shimmer"></div>
                <div class="sk-line sk-artist shimmer"></div>
              </div>
              <div class="sk-btn shimmer"></div>
            </div>
          }
        </div>
      } @else if (errorMessage()) {
        <div class="empty-card">
          <p>{{ errorMessage() }}</p>
          <button type="button" class="retry-btn" (click)="reload()">Try again</button>
        </div>
      } @else if (view() === 'songs') {
        @if (songs().length === 0) {
          <div class="empty-card">
            <svg lucideMusic [size]="28" aria-hidden="true"></svg>
            <strong>No matching songs</strong>
            <p>
              {{
                query().trim() || activeFilterCount() > 0
                  ? 'Try clearing filters or using a shorter keyword.'
                  : 'No songs are available in this view yet.'
              }}
            </p>
            @if (activeFilterCount() > 0) {
              <button type="button" class="retry-btn" (click)="resetFilters()">Clear filters</button>
            }
          </div>
        } @else {
          <div class="song-list" [class.is-refreshing]="refreshing()" role="list">
            @for (song of songs(); track trackSong(song)) {
              @let key = trackSong(song);
              @let fit = voiceFitFor(song);
              @let isPending = api.pendingQueueKeys().has(key);
              @let isQueued = api.recentlyQueuedKeys().has(key);
              <article class="song-row" role="listitem">
                <div class="cover-wrap">
                  @if (coverUrlFor(song.cover_url); as cover) {
                    <img
                      class="cover-img"
                      [src]="cover"
                      alt=""
                      width="48"
                      height="48"
                      loading="lazy"
                      decoding="async"
                    />
                  } @else {
                    <span class="cover-fallback" aria-hidden="true">
                      <svg lucideMusic [size]="18"></svg>
                    </span>
                  }
                </div>

                <div class="song-meta">
                  <strong class="song-title">{{ song.display_title }}</strong>
                  <div class="sub-line">
                    <span class="song-artist">{{ song.display_artist }}</span>
                    @if (song.duration_seconds) {
                      <span class="dot" aria-hidden="true">·</span>
                      <span class="dur tabular">{{ formatDur(song.duration_seconds) }}</span>
                    }
                  </div>
                  @if (fit || song.is_duet) {
                    <div class="badge-line">
                      @if (fit) {
                        <span
                          class="fit-badge tabular"
                          [class.is-natural]="fit.tone === 'natural'"
                          [class.is-adjusted]="fit.tone === 'adjusted'"
                          [class.is-reach]="fit.tone === 'reach'"
                        >
                          {{ fit.label }}
                        </span>
                      }
                      @if (song.is_duet) {
                        <span class="duet-badge">Duet</span>
                      }
                    </div>
                  }
                </div>

                <div class="row-actions">
                  <button
                    type="button"
                    class="menu-btn"
                    [attr.aria-label]="'More actions for ' + song.display_title"
                    (click)="openSongMenu(song)"
                  >
                    <svg lucideMoreHorizontal [size]="18" aria-hidden="true"></svg>
                  </button>
                  @if (api.hasPermission('queue_add')) {
                    <button
                      type="button"
                      class="queue-btn"
                      [class.is-queued]="isQueued"
                      [disabled]="isPending"
                      [attr.aria-label]="'Queue ' + song.display_title + ' by ' + song.display_artist"
                      (click)="onQueue(song)"
                    >
                      @if (isQueued) {
                        <svg lucideCheck [size]="20" aria-hidden="true"></svg>
                      } @else {
                        <svg lucidePlus [size]="20" aria-hidden="true"></svg>
                      }
                    </button>
                  }
                </div>
              </article>
            }
          </div>
        }
      } @else if (view() === 'artists') {
        @if (artists().length === 0) {
          <div class="empty-card">
            <svg lucideUsers [size]="28" aria-hidden="true"></svg>
            <strong>No artists found</strong>
          </div>
        } @else {
          <div class="collection-grid" [class.is-refreshing]="refreshing()" role="list">
            @for (art of artists(); track art.key) {
              <button type="button" class="collection-card" role="listitem" (click)="openArtist(art)">
                <div class="col-art is-round">
                  @if (coverUrlFor(art.cover_url); as cover) {
                    <img [src]="cover" alt="" loading="lazy" decoding="async" />
                  } @else {
                    <svg lucideUsers [size]="22" aria-hidden="true"></svg>
                  }
                </div>
                <strong class="col-title">{{ art.display_artist }}</strong>
                <small class="col-sub tabular">
                  {{ art.song_count }} {{ art.song_count === 1 ? 'song' : 'songs' }}
                </small>
              </button>
            }
          </div>
        }
      } @else if (view() === 'albums') {
        @if (albums().length === 0) {
          <div class="empty-card">
            <svg lucideDisc3 [size]="28" aria-hidden="true"></svg>
            <strong>No albums found</strong>
          </div>
        } @else {
          <div class="collection-grid" [class.is-refreshing]="refreshing()" role="list">
            @for (alb of albums(); track alb.key) {
              <button type="button" class="collection-card" role="listitem" (click)="openAlbum(alb)">
                <div class="col-art">
                  @if (coverUrlFor(alb.cover_url); as cover) {
                    <img [src]="cover" alt="" loading="lazy" decoding="async" />
                  } @else {
                    <svg lucideDisc3 [size]="22" aria-hidden="true"></svg>
                  }
                </div>
                <strong class="col-title">{{ alb.display_album }}</strong>
                <small class="col-sub">{{ alb.display_artist }}</small>
              </button>
            }
          </div>
        }
      } @else if (view() === 'genres') {
        @if (genres().length === 0) {
          <div class="empty-card">
            <svg lucideMusic [size]="28" aria-hidden="true"></svg>
            <strong>No genres found</strong>
          </div>
        } @else {
          <div class="collection-grid" [class.is-refreshing]="refreshing()" role="list">
            @for (g of genres(); track g.key) {
              <button type="button" class="collection-card" role="listitem" (click)="openGenre(g)">
                <div class="col-art">
                  @if (g.cover_urls.length > 0 && coverUrlFor(g.cover_urls[0]); as c0) {
                    <img [src]="c0" alt="" loading="lazy" decoding="async" />
                  } @else {
                    <svg lucideMusic [size]="22" aria-hidden="true"></svg>
                  }
                </div>
                <strong class="col-title">{{ g.display_genre }}</strong>
                <small class="col-sub tabular">
                  {{ g.song_count }} {{ g.song_count === 1 ? 'song' : 'songs' }}
                </small>
              </button>
            }
          </div>
        }
      }

      @if (!selectedGroup() && hasMore() && !coldLoading()) {
        <div #sentinel class="load-more-wrap">
          <button
            type="button"
            class="load-more-btn"
            [disabled]="loadingMore()"
            (click)="loadMore()"
          >
            {{ loadingMore() ? 'Loading more…' : 'Load more' }}
          </button>
        </div>
      }
    </section>

    <!-- Filters Bottom Sheet -->
    @if (filtersOpen()) {
      <div
        class="sheet-backdrop"
        animate.enter="rsheet-enter"
        animate.leave="rsheet-leave"
        role="presentation"
        (click)="closeFilters()"
      >
        <section
          class="sheet-panel"
          role="dialog"
          aria-modal="true"
          aria-label="Filter songs"
          (click)="$event.stopPropagation()"
        >
          <div class="sheet-handle" aria-hidden="true"></div>
          <header class="sheet-head">
            <div class="sheet-title-col">
              <h3>Filters</h3>
              <p>{{ total() }} matching tracks</p>
            </div>
            <button
              type="button"
              class="sheet-close"
              aria-label="Close filters"
              (click)="closeFilters()"
            >
              <svg lucideX [size]="18" aria-hidden="true"></svg>
            </button>
          </header>

          <div class="filters-sheet-body">
            @if (hasCalibratedSinger()) {
              <label class="filter-toggle-row">
                <span class="filter-label">Natural voice fit only</span>
                <input
                  type="checkbox"
                  class="r-switch"
                  [checked]="naturalFitOnly()"
                  (change)="onNaturalFitChange($any($event.target).checked)"
                />
              </label>
            }

            <div class="filter-group">
              <span class="filter-group-label">Lyrics</span>
              <div class="pill-wrap">
                @for (opt of lyricsFilterOptions; track opt.value) {
                  <button
                    type="button"
                    class="drawer-pill"
                    [class.is-active]="lyricsFilter() === opt.value"
                    (click)="setLyricsFilter(opt.value)"
                  >
                    {{ opt.label }}
                  </button>
                }
              </div>
            </div>

            <div class="filter-group">
              <span class="filter-group-label">Track type</span>
              <div class="pill-wrap">
                @for (opt of sourceFilterOptions; track opt.value) {
                  <button
                    type="button"
                    class="drawer-pill"
                    [class.is-active]="sourceFilter() === opt.value"
                    (click)="setSourceFilter(opt.value)"
                  >
                    {{ opt.label }}
                  </button>
                }
              </div>
            </div>

            @if (languageSelectOptions().length > 1) {
              <div class="filter-group">
                <span class="filter-group-label">Language</span>
                <app-remote-select
                  label="Filter by language"
                  [fullWidth]="true"
                  [options]="languageSelectOptions()"
                  [value]="language()"
                  (valueChange)="onLanguageChange($event)"
                />
              </div>
            }
          </div>

          <div class="filters-sheet-foot">
            @if (activeFilterCount() > 0) {
              <button type="button" class="reset-filters-btn" (click)="resetFilters()">
                Reset filters
              </button>
            }
            <button type="button" class="cta-queue-btn" (click)="closeFilters()">
              Done
            </button>
          </div>
        </section>
      </div>
    }

    <!-- Song Actions Bottom Sheet -->
    @if (menuSong(); as mSong) {
      <div
        class="sheet-backdrop"
        animate.enter="rsheet-enter"
        animate.leave="rsheet-leave"
        role="presentation"
        (click)="closeSongMenu()"
      >
        <section
          class="sheet-panel"
          role="dialog"
          aria-modal="true"
          aria-label="Song actions"
          (click)="$event.stopPropagation()"
        >
          <div class="sheet-handle" aria-hidden="true"></div>
          <header class="sheet-head">
            <div class="sheet-song-row">
              <div class="cover-wrap is-lg">
                @if (coverUrlFor(mSong.cover_url); as cover) {
                  <img class="cover-img" [src]="cover" alt="" />
                } @else {
                  <span class="cover-fallback"><svg lucideMusic [size]="20"></svg></span>
                }
              </div>
              <div class="sheet-title-col">
                <h3>{{ mSong.display_title }}</h3>
                <p>{{ mSong.display_artist }}</p>
                <small>{{ mSong.display_album }}@if (mSong.year) { · {{ mSong.year }} }</small>
              </div>
            </div>
            <button
              type="button"
              class="sheet-close"
              aria-label="Close song actions"
              (click)="closeSongMenu()"
            >
              <svg lucideX [size]="18" aria-hidden="true"></svg>
            </button>
          </header>

          <div class="sheet-info-pills tabular">
            @if (mSong.musical_key) {
              <span class="meta-pill">Key: {{ mSong.musical_key }}</span>
            }
            @if (mSong.vocal_min_note && mSong.vocal_max_note) {
              <span class="meta-pill">Range: {{ mSong.vocal_min_note }}–{{ mSong.vocal_max_note }}</span>
            }
            @if (mSong.genre) {
              <span class="meta-pill">{{ mSong.genre }}</span>
            }
            @if (mSong.language) {
              <span class="meta-pill">{{ mSong.language }}</span>
            }
          </div>

          <div class="sheet-actions">
            @if (api.hasPermission('queue_add')) {
              <button type="button" class="sheet-act-btn is-primary" (click)="queueFromMenu(mSong)">
                <svg lucidePlus [size]="18" aria-hidden="true"></svg>
                <span>{{ mSong.is_duet ? 'Assign duet & add to queue' : 'Add to queue' }}</span>
              </button>
            }

            @if (api.hasPermission('queue_add') && api.hasPermission('queue_manage_all') && !mSong.is_duet) {
              <button type="button" class="sheet-act-btn" (click)="playNextFromMenu(mSong)">
                <svg lucideArrowUpToLine [size]="18" aria-hidden="true"></svg>
                <span>Play next</span>
              </button>
            }

            @if (api.hasPermission('catalog_edit_metadata')) {
              <button type="button" class="sheet-act-btn" (click)="editMetadataFromMenu(mSong)">
                <svg lucidePencil [size]="18" aria-hidden="true"></svg>
                <span>Edit metadata &amp; cover</span>
              </button>
              <button type="button" class="sheet-act-btn" (click)="editLyricsFromMenu(mSong)">
                <svg lucideLanguages [size]="18" aria-hidden="true"></svg>
                <span>Fetch lyrics &amp; sync</span>
              </button>
            }

            @let artistTargets = artistsForSong(mSong);
            @if (artistTargets.length > 1) {
              @for (artName of artistTargets; track artName) {
                <button type="button" class="sheet-act-btn" (click)="goToArtistFromMenu(mSong, artName)">
                  <svg lucideUsers [size]="18" aria-hidden="true"></svg>
                  <span>Go to {{ artName }}</span>
                </button>
              }
            } @else {
              <button type="button" class="sheet-act-btn" (click)="goToArtistFromMenu(mSong, artistTargets[0])">
                <svg lucideUsers [size]="18" aria-hidden="true"></svg>
                <span>Go to artist</span>
              </button>
            }

            @if (mSong.album) {
              <button type="button" class="sheet-act-btn" (click)="goToAlbumFromMenu(mSong)">
                <svg lucideDisc3 [size]="18" aria-hidden="true"></svg>
                <span>Go to album</span>
              </button>
            }
          </div>
        </section>
      </div>
    }

    <!-- Duet Partner Assignment Bottom Sheet -->
    @if (duetSheetSong(); as duetSong) {
      <div
        class="sheet-backdrop"
        animate.enter="rsheet-enter"
        animate.leave="rsheet-leave"
        role="presentation"
        (click)="closeDuetSheet()"
      >
        <section
          class="sheet-panel"
          role="dialog"
          aria-modal="true"
          aria-label="Assign duet singers"
          (click)="$event.stopPropagation()"
        >
          <div class="sheet-handle" aria-hidden="true"></div>
          <header class="sheet-head">
            <div class="sheet-title-col">
              <span class="duet-eyebrow">Assign Duet</span>
              <h3>{{ duetSong.display_title }}</h3>
              <p>{{ duetSong.display_artist }}</p>
            </div>
            <button
              type="button"
              class="sheet-close"
              aria-label="Cancel duet assignment"
              (click)="closeDuetSheet()"
            >
              <svg lucideX [size]="18" aria-hidden="true"></svg>
            </button>
          </header>

          @if (duetPartsHint(); as parts) {
            <div class="duet-parts-bar">
              @if (parts.part1Hint) {
                <span><strong>Part 1:</strong> {{ parts.part1Hint }}</span>
              }
              @if (parts.part2Hint) {
                <span><strong>Part 2:</strong> {{ parts.part2Hint }}</span>
              }
            </div>
          }

          <div class="duet-picker-block">
            <div class="duet-slot-head">
              <span class="slot-label">Part 1 (Lead)</span>
              <button type="button" class="swap-btn" (click)="swapDuetSingers()">
                <svg lucideArrowLeftRight [size]="14" aria-hidden="true"></svg>
                <span>Swap</span>
              </button>
            </div>
            <div class="singer-chip-grid">
              @for (s of api.allSingers(); track s.id) {
                <button
                  type="button"
                  class="singer-pick-chip"
                  [class.is-selected]="duetPrimaryId() === s.id"
                  (click)="selectDuetPrimary(s.id)"
                >
                  <i class="chip-dot" [style.background]="s.accentColor">{{ s.initials }}</i>
                  <span>{{ s.name }}</span>
                </button>
              }
              <button
                type="button"
                class="singer-pick-chip"
                [class.is-selected]="duetPrimaryId() === null"
                (click)="duetPrimaryId.set(null)"
              >
                <span>Anyone</span>
              </button>
            </div>
          </div>

          <div class="duet-picker-block">
            <span class="slot-label">Part 2 (Partner)</span>
            <div class="singer-chip-grid">
              @for (s of api.allSingers(); track s.id) {
                <button
                  type="button"
                  class="singer-pick-chip"
                  [class.is-selected]="duetSecondaryId() === s.id"
                  [disabled]="duetPrimaryId() === s.id"
                  (click)="duetSecondaryId.set(s.id)"
                >
                  <i class="chip-dot" [style.background]="s.accentColor">{{ s.initials }}</i>
                  <span>{{ s.name }}</span>
                </button>
              }
              <button
                type="button"
                class="singer-pick-chip"
                [class.is-selected]="duetSecondaryId() === null"
                (click)="duetSecondaryId.set(null)"
              >
                <span>Solo / Open</span>
              </button>
            </div>
          </div>

          <button type="button" class="cta-queue-btn" (click)="confirmDuetQueue()">
            <svg lucidePlus [size]="18" aria-hidden="true"></svg>
            <span>{{ duetSecondaryId() ? 'Queue Duet' : 'Queue Song' }}</span>
          </button>
        </section>
      </div>
    }
  `,
  styles: `
    .browse-view {
      display: flex;
      flex-direction: column;
      gap: 0.72rem;
      overflow-anchor: none;
    }

    /* Sticky glass toolbar inside scrollable browse tab panel; compositor-only auto-hide keeps flow height constant */
    .sticky-chrome {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      flex-direction: column;
      gap: 0.52rem;
      margin: 0 -0.9rem 0.1rem;
      padding: 0.55rem 0.9rem 0.45rem;
      background: var(--remote-chrome, rgba(18, 22, 29, 0.9));
      backdrop-filter: var(--remote-chrome-blur);
      -webkit-backdrop-filter: var(--remote-chrome-blur);
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      overflow-anchor: none;
      transform: translate3d(0, 0, 0);
      opacity: 1;
      transition: transform 220ms var(--ease-out), opacity 170ms var(--ease-out);

      &.is-toolbar-hidden {
        transform: translate3d(0, calc(-100% - 2px), 0);
        opacity: 0;
        pointer-events: none;
      }
    }

    .search-row {
      display: flex;
      align-items: center;
      gap: 0.45rem;

      .search-bar {
        flex: 1 1 auto;
        min-width: 0;
      }
    }

    .search-bar {
      position: relative;
      display: flex;
      align-items: center;
      min-height: 2.95rem;
      border-radius: 1rem;
      background: rgba(255, 255, 255, 0.09);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);

      input {
        width: 100%;
        min-height: 2.95rem;
        padding: 0 3rem 0 2.75rem;
        border: 0;
        border-radius: inherit;
        background: transparent;
        color: #fff;
        font-family: inherit;
        font-size: 16px;

        &::placeholder {
          color: rgba(255, 255, 255, 0.44);
        }

        &::-webkit-search-cancel-button {
          -webkit-appearance: none;
        }
      }
    }

    .search-icon {
      position: absolute;
      left: 0.9rem;
      color: rgba(255, 255, 255, 0.52);
      pointer-events: none;
    }

    .clear-btn {
      position: absolute;
      right: 0;
      display: grid;
      place-items: center;
      width: 2.95rem;
      height: 2.95rem;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: rgba(255, 255, 255, 0.7);
      cursor: pointer;
    }

    .view-strip {
      display: flex;
      align-items: center;
      gap: 0.38rem;
      overflow-x: auto;
      scrollbar-width: none;

      &::-webkit-scrollbar {
        display: none;
      }
    }

    .view-pill {
      min-height: 2.45rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 99rem;
      background: transparent;
      color: rgba(255, 255, 255, 0.62);
      font: inherit;
      font-size: 0.82rem;
      font-weight: 640;
      white-space: nowrap;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .toolbar-row {
      display: flex;
      align-items: center;
      gap: 0.45rem;
    }

    .chip-scroll {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      overflow-x: auto;
      scrollbar-width: none;
      flex: 1 1 auto;
      min-width: 0;

      &::-webkit-scrollbar {
        display: none;
      }
    }

    .filter-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      min-height: 2.75rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 99rem;
      background: var(--remote-card-elevated);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
      color: rgba(255, 255, 255, 0.84);
      font: inherit;
      font-size: 0.82rem;
      font-weight: 600;
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .filter-count {
      display: inline-grid;
      place-items: center;
      min-width: 1.25rem;
      height: 1.25rem;
      padding: 0 0.32rem;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.28);
      color: #c2f4fc;
      font-size: 0.7rem;
      font-weight: 700;
    }

    .filter-chev {
      color: rgba(255, 255, 255, 0.62);
      transition: transform 180ms var(--ease-spring-soft);

      &.is-open {
        transform: rotate(180deg);
      }
    }

    .total-count {
      margin-left: auto;
      padding-left: 0.35rem;
      font-size: 0.76rem;
      font-weight: 650;
      color: rgba(255, 255, 255, 0.46);
      flex-shrink: 0;
    }

    .group-bar {
      display: flex;
      align-items: center;
      gap: 0.65rem;
      padding-top: 0.1rem;
    }

    .back-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
      min-height: 2.75rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 99rem;
      background: var(--remote-card-elevated);
      color: #fff;
      font: inherit;
      font-size: 0.82rem;
      font-weight: 640;
      cursor: pointer;
    }

    .group-copy {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;

      strong {
        font-size: 0.94rem;
        font-weight: 700;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      small {
        font-size: 0.74rem;
        color: rgba(255, 255, 255, 0.56);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .filters-sheet-body {
      display: grid;
      gap: 0.85rem;
    }

    .filters-sheet-foot {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 0.6rem;

      .cta-queue-btn {
        flex: 1 1 auto;
      }
    }

    .filter-toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      min-height: 2.65rem;
    }

    .filter-label {
      font-size: 0.84rem;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.92);
    }

    .r-switch {
      appearance: none;
      width: 2.95rem;
      height: 1.7rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.18);
      position: relative;
      cursor: pointer;

      &::after {
        content: '';
        position: absolute;
        top: 0.18rem;
        left: 0.18rem;
        width: 1.34rem;
        height: 1.34rem;
        border-radius: 50%;
        background: #fff;
        transition: transform 200ms var(--ease-spring-soft);
      }

      &:checked {
        background: #71cfa9;

        &::after {
          transform: translate3d(1.25rem, 0, 0);
        }
      }
    }

    .filter-group {
      display: grid;
      gap: 0.38rem;
    }

    .filter-group-label {
      font-size: 0.7rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.5);
    }

    .pill-wrap {
      display: flex;
      flex-wrap: wrap;
      gap: 0.42rem;
    }

    .drawer-pill {
      min-height: 2.65rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.78);
      font: inherit;
      font-size: 0.8rem;
      font-weight: 600;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        color: #fff;
        box-shadow: var(--liquid-glass-active-sheen);
      }
    }

    .reset-filters-btn {
      justify-self: start;
      min-height: 2.65rem;
      padding: 0 0.9rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(242, 114, 114, 0.16);
      color: #ffc5c5;
      font: inherit;
      font-size: 0.8rem;
      font-weight: 620;
      cursor: pointer;
    }

    /* Zero backdrop-filter on scrolling rows or collection cards */
    .song-list {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      transition: opacity 160ms var(--ease-out);

      &.is-refreshing {
        opacity: 0.58;
      }
    }

    .collection-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(9.5rem, 1fr));
      gap: 0.6rem;
      transition: opacity 160ms var(--ease-out);

      &.is-refreshing {
        opacity: 0.58;
      }
    }

    .collection-card {
      display: grid;
      gap: 0.45rem;
      padding: 0.75rem;
      border: 0;
      border-radius: 1rem;
      background: var(--remote-card);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
      color: #fff;
      font: inherit;
      text-align: left;
      cursor: pointer;
      contain: layout style;

      &:active {
        transform: scale(0.97);
      }
    }

    .col-art {
      width: 100%;
      aspect-ratio: 1;
      border-radius: 0.72rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.07);
      display: grid;
      place-items: center;
      color: rgba(255, 255, 255, 0.42);

      &.is-round {
        border-radius: 50%;
      }

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
    }

    .col-title {
      font-size: 0.88rem;
      font-weight: 650;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .col-sub {
      font-size: 0.74rem;
      color: rgba(255, 255, 255, 0.54);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      margin-top: -0.25rem;
    }

    .song-row {
      display: flex;
      align-items: center;
      gap: 0.7rem;
      min-height: 4.25rem;
      padding: 0.55rem 0.5rem 0.55rem 0.65rem;
      border-radius: 1rem;
      background: var(--remote-row-bg);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.055);
      contain: layout style;
    }

    .cover-wrap {
      width: 3rem;
      height: 3rem;
      aspect-ratio: 1;
      flex-shrink: 0;
      border-radius: 0.62rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.07);
      display: grid;
      place-items: center;

      &.is-lg {
        width: 3.4rem;
        height: 3.4rem;
      }
    }

    .cover-img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }

    .cover-fallback {
      color: rgba(255, 255, 255, 0.36);
      display: grid;
      place-items: center;
    }

    .song-meta {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;
      gap: 0.14rem;
    }

    .song-title {
      display: block;
      font-size: 0.94rem;
      font-weight: 630;
      line-height: 1.25;
      color: rgba(255, 255, 255, 0.96);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .sub-line {
      display: flex;
      align-items: center;
      gap: 0.32rem;
      min-width: 0;
      font-size: 0.8rem;
      color: rgba(255, 255, 255, 0.58);
    }

    .song-artist {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .dot,
    .dur {
      flex-shrink: 0;
    }

    .badge-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-top: 0.12rem;
    }

    .fit-badge,
    .duet-badge {
      display: inline-flex;
      align-items: center;
      padding: 0.12rem 0.48rem;
      border-radius: 99rem;
      font-size: 0.7rem;
      font-weight: 650;
      line-height: 1.3;
    }

    .fit-badge.is-natural {
      background: rgba(113, 207, 169, 0.18);
      color: #a9f4d5;
    }

    .fit-badge.is-adjusted {
      background: rgba(111, 211, 227, 0.16);
      color: #a4ebf7;
    }

    .fit-badge.is-reach {
      background: rgba(242, 169, 114, 0.18);
      color: #ffd0a8;
    }

    .duet-badge {
      background: rgba(182, 168, 230, 0.18);
      color: #dfd6ff;
    }

    .row-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      flex-shrink: 0;
    }

    .menu-btn,
    .queue-btn {
      display: grid;
      place-items: center;
      width: 2.85rem;
      height: 2.85rem;
      border: 0;
      border-radius: 0.85rem;
      cursor: pointer;
      transition: transform 140ms var(--ease-out), background-color 160ms ease, color 160ms ease;

      &:active:not(:disabled) {
        transform: scale(0.94);
      }

      &:disabled {
        opacity: 0.55;
      }
    }

    .menu-btn {
      background: rgba(255, 255, 255, 0.07);
      color: rgba(255, 255, 255, 0.78);
    }

    .queue-btn {
      background: rgba(255, 255, 255, 0.12);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
      color: #fff;

      &.is-queued {
        background: rgba(113, 207, 169, 0.26);
        color: #b7f7dc;
        box-shadow: inset 0 1px 0 rgba(155, 240, 204, 0.36);
      }
    }

    /* Bottom sheets (top-level chrome) */
    .sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 95;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding: 0.75rem 0.75rem calc(0.75rem + var(--remote-safe-bottom));
      box-sizing: border-box;
      background: rgba(6, 9, 14, 0.74);
    }

    @media (min-width: 560px) {
      .sheet-backdrop {
        align-items: center;
      }
    }

    .sheet-panel {
      width: min(30rem, 100%);
      max-height: 85dvh;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      touch-action: pan-y;
      display: grid;
      gap: 0.85rem;
      padding: 0.6rem 1.1rem 1.15rem;
      border-radius: 1.45rem;
      background: var(--remote-chrome);
      box-shadow: var(--liquid-glass-sheen), 0 24px 58px rgba(0, 0, 0, 0.56);
      -webkit-backdrop-filter: var(--remote-chrome-blur);
      backdrop-filter: var(--remote-chrome-blur);
    }

    .sheet-handle {
      width: 2.5rem;
      height: 0.24rem;
      margin: 0.1rem auto 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.24);
    }

    .sheet-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
    }

    .sheet-song-row {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      min-width: 0;
    }

    .sheet-title-col {
      min-width: 0;

      h3 {
        margin: 0.08rem 0 0;
        font-size: 1.02rem;
        font-weight: 700;
      }

      p {
        margin: 0.12rem 0 0;
        font-size: 0.82rem;
        color: rgba(255, 255, 255, 0.64);
      }

      small {
        display: block;
        margin-top: 0.1rem;
        font-size: 0.74rem;
        color: rgba(255, 255, 255, 0.48);
      }
    }

    .duet-eyebrow {
      font-size: 0.68rem;
      font-weight: 750;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #dfd6ff;
    }

    .sheet-close {
      display: grid;
      place-items: center;
      width: 2.75rem;
      height: 2.75rem;
      flex-shrink: 0;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.1);
      color: #fff;
      cursor: pointer;
    }

    .sheet-info-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
    }

    .meta-pill {
      padding: 0.2rem 0.6rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      font-size: 0.74rem;
      color: rgba(255, 255, 255, 0.8);
    }

    .sheet-actions {
      display: grid;
      gap: 0.5rem;
    }

    .sheet-act-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      min-height: 3.05rem;
      padding: 0 1rem;
      border: 0;
      border-radius: 1rem;
      background: rgba(255, 255, 255, 0.09);
      color: #fff;
      font: inherit;
      font-size: 0.9rem;
      font-weight: 620;
      cursor: pointer;

      &.is-primary {
        background: var(--liquid-glass-cta);
        box-shadow: var(--liquid-glass-cta-sheen);
      }
    }

    .duet-parts-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem 0.9rem;
      padding: 0.6rem 0.8rem;
      border-radius: 0.82rem;
      background: rgba(182, 168, 230, 0.14);
      font-size: 0.78rem;
      color: rgba(255, 255, 255, 0.86);
    }

    .duet-picker-block {
      display: grid;
      gap: 0.45rem;
    }

    .duet-slot-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }

    .slot-label {
      font-size: 0.76rem;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.58);
    }

    .swap-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      min-height: 2.4rem;
      padding: 0 0.72rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.9);
      font: inherit;
      font-size: 0.76rem;
      font-weight: 620;
      cursor: pointer;
    }

    .singer-chip-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 0.48rem;
    }

    .singer-pick-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      min-height: 2.75rem;
      padding: 0 0.85rem 0 0.42rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.84);
      font: inherit;
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;

      &:disabled {
        opacity: 0.38;
      }

      &.is-selected {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .chip-dot {
      display: grid;
      place-items: center;
      width: 1.65rem;
      height: 1.65rem;
      border-radius: 50%;
      font-style: normal;
      font-size: 0.68rem;
      font-weight: 750;
      color: #fff;
    }

    .cta-queue-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      min-height: 3.15rem;
      border: 0;
      border-radius: 99rem;
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
      color: #fff;
      font: inherit;
      font-size: 0.94rem;
      font-weight: 680;
      cursor: pointer;
    }

    /* Zero-blur GPU shimmer skeletons */
    .skeleton-row {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      min-height: 4.25rem;
      padding: 0.55rem 0.55rem 0.55rem 0.65rem;
      border-radius: 1rem;
      background: var(--remote-card);
    }

    .sk-art {
      width: 3rem;
      height: 3rem;
      border-radius: 0.62rem;
      flex-shrink: 0;
    }

    .sk-lines {
      flex: 1;
      display: grid;
      gap: 0.42rem;
    }

    .sk-line {
      height: 0.78rem;
      border-radius: 99rem;
    }

    .sk-title {
      width: 64%;
    }

    .sk-artist {
      width: 42%;
    }

    .sk-btn {
      width: 3rem;
      height: 3rem;
      border-radius: 0.85rem;
      flex-shrink: 0;
    }

    .shimmer {
      position: relative;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.08);

      &::after {
        content: '';
        position: absolute;
        inset: 0;
        transform: translate3d(-100%, 0, 0);
        background: linear-gradient(
          90deg,
          transparent 0%,
          rgba(255, 255, 255, 0.12) 50%,
          transparent 100%
        );
        animation: sk-sweep 1.25s linear infinite;
      }
    }

    @keyframes sk-sweep {
      from { transform: translate3d(-100%, 0, 0); }
      to { transform: translate3d(100%, 0, 0); }
    }

    .load-more-wrap {
      display: flex;
      justify-content: center;
      padding: 0.35rem 0 0.6rem;
    }

    .load-more-btn,
    .retry-btn {
      min-height: 3rem;
      padding: 0 1.25rem;
      border: 0;
      border-radius: 99rem;
      background: var(--liquid-glass-surface);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2);
      color: #fff;
      font: inherit;
      font-size: 0.88rem;
      font-weight: 600;
      cursor: pointer;
    }

    .empty-card {
      display: grid;
      justify-items: center;
      gap: 0.45rem;
      padding: 2.25rem 1.25rem;
      border-radius: 1.15rem;
      background: var(--remote-card);
      text-align: center;
      color: rgba(255, 255, 255, 0.72);

      strong {
        color: #fff;
        font-size: 0.98rem;
      }

      p {
        margin: 0;
        font-size: 0.85rem;
        color: rgba(255, 255, 255, 0.56);
      }
    }
  `,
})
export class RemoteBrowse {
  readonly api = inject(RemoteApiService);
  private readonly haptics = inject(RemoteHapticsService);
  private readonly scrollLock = inject(RemoteSheetLockService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly skeletons = SKELETON_ROWS;
  readonly browseViewOptions = BROWSE_VIEW_OPTIONS;
  readonly lyricsFilterOptions = LYRICS_FILTER_OPTIONS;
  readonly sourceFilterOptions = SOURCE_FILTER_OPTIONS;

  readonly view = signal<RemoteBrowseView>('songs');
  readonly selectedGroup = signal<GroupSelection | null>(null);
  readonly groupSongs = signal<RemoteSongItem[]>([]);
  readonly groupLoading = signal(false);

  readonly query = signal('');
  readonly sort = signal<RemoteBrowseSort>('az');
  readonly lyricsFilter = signal<RemoteLyricsFilter>('all');
  readonly sourceFilter = signal<RemoteSourceFilter>('all');
  readonly naturalFitOnly = signal(false);
  readonly language = signal('');
  readonly languages = signal<RemoteLanguageOption[]>([]);
  readonly filtersOpen = signal(false);

  // Sticky toolbar + search auto-hide state on downward scroll
  readonly toolbarHidden = signal(false);
  readonly searchFocused = signal(false);
  readonly sortDropdownOpen = signal(false);

  readonly songs = signal<RemoteSongItem[]>([]);
  readonly artists = signal<RemoteArtistItem[]>([]);
  readonly albums = signal<RemoteAlbumItem[]>([]);
  readonly genres = signal<RemoteGenreItem[]>([]);
  readonly total = signal(0);
  readonly coldLoading = signal(true);
  readonly refreshing = signal(false);
  readonly loadingMore = signal(false);
  readonly errorMessage = signal('');

  // Song Menu & Duet sheets
  readonly menuSong = signal<RemoteSongItem | null>(null);
  readonly duetSheetSong = signal<RemoteSongItem | null>(null);
  readonly duetPrimaryId = signal<string | null>(null);
  readonly duetSecondaryId = signal<string | null>(null);

  readonly isBestFit = computed(() => this.view() === 'songs' && this.sort() === 'best-fit');

  readonly hasCalibratedSinger = computed(() => {
    const s = this.api.currentSinger();
    return Boolean(s && (s.maxHz != null || s.tessituraMaxHz != null));
  });

  readonly currentSortOptions = computed<readonly RemoteSelectOption<RemoteBrowseSort>[]>(() => {
    switch (this.view()) {
      case 'artists':
        return ARTIST_SORT_OPTIONS;
      case 'albums':
        return ALBUM_SORT_OPTIONS;
      case 'genres':
        return GENRE_SORT_OPTIONS;
      default:
        return SONG_SORT_OPTIONS;
    }
  });

  readonly effectiveSortForSelect = computed<RemoteBrowseSort>(() => {
    const s = this.sort();
    const valid = this.currentSortOptions();
    if (s === 'best-fit' || !valid.some((o) => o.value === s)) {
      return 'az';
    }
    return s;
  });

  readonly languageSelectOptions = computed<RemoteSelectOption<string>[]>(() => [
    { value: '', label: 'All languages' },
    ...this.languages().map((l) => ({
      value: l.language,
      label: l.language,
      badge: l.count > 0 ? l.count : null,
    })),
  ]);

  readonly searchPlaceholder = computed(() => {
    if (this.selectedGroup()) return `Filter within ${this.selectedGroup()!.title}…`;
    switch (this.view()) {
      case 'artists':
        return 'Search artists…';
      case 'albums':
        return 'Search albums…';
      case 'genres':
        return 'Search genres…';
      default:
        return 'Search songs, artists, albums…';
    }
  });

  readonly filteredGroupSongs = computed(() => {
    const q = this.query().trim().toLowerCase();
    const list = this.groupSongs();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.display_title.toLowerCase().includes(q) ||
        s.display_artist.toLowerCase().includes(q) ||
        s.display_album.toLowerCase().includes(q),
    );
  });

  readonly activeFilterCount = computed(() => {
    let count = 0;
    if (this.naturalFitOnly()) count += 1;
    if (this.lyricsFilter() !== 'all') count += 1;
    if (this.sourceFilter() !== 'all') count += 1;
    if (this.language().trim()) count += 1;
    return count;
  });

  readonly duetPartsHint = computed(() => {
    const song = this.duetSheetSong();
    if (!song) return null;
    const desc = describeDuetParts(song);
    const p1 = [desc.v1.roleLabel, desc.v1.noteSpan].filter(Boolean).join(' · ') || null;
    const p2 = [desc.v2.roleLabel, desc.v2.noteSpan].filter(Boolean).join(' · ') || null;
    if (!p1 && !p2) return null;
    return { part1Hint: p1, part2Hint: p2 };
  });

  readonly currentLoadedLength = computed(() => {
    switch (this.view()) {
      case 'artists':
        return this.artists().length;
      case 'albums':
        return this.albums().length;
      case 'genres':
        return this.genres().length;
      default:
        return this.songs().length;
    }
  });

  readonly hasMore = computed(() => this.currentLoadedLength() < this.total());

  readonly scrollContainer = input<HTMLElement | null>(null);

  private readonly sentinelEl = viewChild<ElementRef<HTMLElement>>('sentinel');
  private readonly stickyChromeEl = viewChild<ElementRef<HTMLElement>>('stickyChrome');
  private observer: IntersectionObserver | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private activeController: AbortController | null = null;
  private initialLoaded = false;
  private languagesLoaded = false;
  private releaseMenuLock: (() => void) | null = null;
  private savedCollectionScrollTop = 0;
  private chromeScrollState: BrowseChromeScrollState = {
    hidden: false,
    lastScrollY: 0,
    scrollAccum: 0,
  };
  private ignoreScrollUntil = 0;
  private nearBottomRafId: number | null = null;

  private readonly getScrollTop = (): number => {
    const el = this.scrollContainer();
    if (el) return el.scrollTop;
    return typeof window !== 'undefined' ? window.scrollY : 0;
  };

  private readonly setScrollTop = (y: number): void => {
    const el = this.scrollContainer();
    if (el) {
      el.scrollTop = y;
    } else if (typeof window !== 'undefined') {
      window.scrollTo({ top: y });
    }
  };

  private getChromeHeight(): number {
    return this.stickyChromeEl()?.nativeElement.offsetHeight || 116;
  }

  private checkNearBottomAndLoadMore(): void {
    if (
      this.loadingMore() ||
      this.coldLoading() ||
      this.refreshing() ||
      !this.hasMore() ||
      this.selectedGroup()
    ) {
      return;
    }
    const el = this.scrollContainer();
    let nearBottom = false;
    if (el) {
      nearBottom = isNearScrollBottom(el.scrollTop, el.clientHeight, el.scrollHeight, 400);
    } else if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      nearBottom = isNearScrollBottom(
        window.scrollY,
        window.innerHeight,
        document.documentElement.scrollHeight,
        400,
      );
    }
    if (nearBottom) {
      void this.loadMore();
    }
  }

  private scheduleNearBottomCheck(): void {
    if (typeof requestAnimationFrame !== 'function') {
      this.checkNearBottomAndLoadMore();
      return;
    }
    if (this.nearBottomRafId !== null) {
      cancelAnimationFrame(this.nearBottomRafId);
    }
    this.nearBottomRafId = requestAnimationFrame(() => {
      this.nearBottomRafId = null;
      this.checkNearBottomAndLoadMore();
    });
  }

  private readonly onViewportResize = (): void => {
    this.ignoreScrollUntil = performance.now() + 260;
    this.chromeScrollState = {
      hidden: this.toolbarHidden(),
      lastScrollY: Math.max(0, this.getScrollTop()),
      scrollAccum: 0,
    };
    this.scheduleNearBottomCheck();
  };

  private readonly onWindowScroll = (): void => {
    if (typeof document === 'undefined' || document.documentElement.classList.contains('remote-sheet-open')) {
      return;
    }

    this.checkNearBottomAndLoadMore();

    const rawScrollTop = this.getScrollTop();
    const now = performance.now();
    if (now < this.ignoreScrollUntil) {
      this.chromeScrollState = {
        hidden: this.toolbarHidden(),
        lastScrollY: Math.max(0, rawScrollTop),
        scrollAccum: 0,
      };
      return;
    }

    const el = this.scrollContainer();
    const clientHeight = el ? el.clientHeight : typeof window !== 'undefined' ? window.innerHeight : 0;
    const scrollHeight = el
      ? el.scrollHeight
      : typeof document !== 'undefined'
        ? document.documentElement.scrollHeight
        : 0;
    const forceVisible = Boolean(
      this.filtersOpen() ||
        this.sortDropdownOpen() ||
        this.selectedGroup() ||
        this.searchFocused() ||
        this.query().trim().length > 0,
    );

    const next = stepBrowseChromeScroll(this.chromeScrollState, {
      rawScrollTop,
      clientHeight,
      scrollHeight,
      chromeHeight: this.getChromeHeight(),
      forceVisible,
    });
    this.chromeScrollState = next;
    if (next.hidden !== this.toolbarHidden()) {
      this.ngZone.run(() => this.toolbarHidden.set(next.hidden));
    }
  };

  constructor() {
    effect(() => {
      const state = this.api.connectionState();
      const singer = this.api.currentSinger();
      const rangeKey = singer
        ? `${singer.id}|${singer.minHz ?? ''}|${singer.maxHz ?? ''}|${singer.tessituraMaxHz ?? ''}`
        : '';
      const activeSort = this.sort();
      const natOnly = this.naturalFitOnly();
      if (state !== 'ready') return;

      untracked(() => {
        if (!this.languagesLoaded) {
          this.languagesLoaded = true;
          void this.api.fetchLanguages().then((langs) => this.languages.set(langs));
        }
        if ((activeSort === 'best-fit' || natOnly) && !this.hasCalibratedSinger()) {
          if (activeSort === 'best-fit') this.sort.set('az');
          if (natOnly) this.naturalFitOnly.set(false);
          return;
        }
        if (!this.initialLoaded || activeSort === 'best-fit' || natOnly) {
          this.initialLoaded = true;
          void this.fetchPage(0, false);
        }
        void rangeKey;
      });
    });

    // Apply in-place metadata edits saved from RemoteMetadataEditor without losing scroll position
    effect(() => {
      const edit = this.api.lastEditedMetadata();
      if (!edit) return;
      untracked(() => {
        const replace = (list: RemoteSongItem[]) =>
          list.map((s) => (remoteSongKey(s) === edit.oldKey ? edit.song : s));
        this.songs.update(replace);
        this.groupSongs.update(replace);
      });
    });

    // Lock body scroll when Filters, Song Menu, or Duet Sheet is open
    effect(() => {
      const anySheetOpen = Boolean(this.menuSong() || this.duetSheetSong() || this.filtersOpen());
      untracked(() => {
        if (anySheetOpen && !this.releaseMenuLock) {
          this.releaseMenuLock = this.scrollLock.acquire();
        } else if (!anySheetOpen && this.releaseMenuLock) {
          this.releaseMenuLock();
          this.releaseMenuLock = null;
        }
      });
    });

    // Infinite scroll IntersectionObserver bound to Browse scroll container outside NgZone
    effect((onCleanup) => {
      const el = this.sentinelEl()?.nativeElement;
      const rootEl = this.scrollContainer();
      if (!el || typeof IntersectionObserver === 'undefined') return;
      this.ngZone.runOutsideAngular(() => {
        this.observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting)) {
              if (
                !this.loadingMore() &&
                !this.coldLoading() &&
                !this.refreshing() &&
                this.hasMore() &&
                !this.selectedGroup()
              ) {
                void this.loadMore();
              }
            }
          },
          { root: rootEl, rootMargin: '400px 0px' },
        );
        this.observer.observe(el);
      });
      onCleanup(() => {
        this.observer?.disconnect();
        this.observer = null;
      });
    });

    // Attach scroll auto-hide listener to the active scrollContainer (or window fallback)
    effect((onCleanup) => {
      const container = this.scrollContainer();
      const target: EventTarget | null =
        container ?? (typeof window !== 'undefined' ? window : null);
      if (!target) return;
      this.chromeScrollState = {
        hidden: this.toolbarHidden(),
        lastScrollY: Math.max(0, this.getScrollTop()),
        scrollAccum: 0,
      };
      this.ngZone.runOutsideAngular(() => {
        target.addEventListener('scroll', this.onWindowScroll, { passive: true });
      });
      onCleanup(() => {
        target.removeEventListener('scroll', this.onWindowScroll);
      });
    });

    this.ngZone.runOutsideAngular(() => {
      if (typeof window !== 'undefined') {
        window.visualViewport?.addEventListener('resize', this.onViewportResize);
      }
    });

    this.destroyRef.onDestroy(() => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      if (this.nearBottomRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.nearBottomRafId);
      }
      this.activeController?.abort();
      this.observer?.disconnect();
      this.releaseMenuLock?.();
      if (typeof window !== 'undefined') {
        window.visualViewport?.removeEventListener('resize', this.onViewportResize);
      }
    });
  }

  trackSong(song: RemoteSongItem): string {
    return remoteSongKey(song);
  }

  coverUrlFor(url: string | null | undefined): string | null {
    return this.api.coverSrc(url);
  }

  formatDur(seconds: number | null): string {
    return formatDuration(seconds);
  }

  voiceFitFor(song: RemoteSongItem): VoiceFitBadge | null {
    return computeRemoteVoiceFitBadge(song, this.api.currentSinger());
  }

  openFilters(): void {
    this.haptics.tap();
    this.filtersOpen.set(true);
  }

  closeFilters(): void {
    this.haptics.tap();
    this.filtersOpen.set(false);
  }

  onSearchFocus(): void {
    this.searchFocused.set(true);
    this.toolbarHidden.set(false);
  }

  collapseFiltersOnOtherAction(): void {
    if (this.filtersOpen()) {
      this.filtersOpen.set(false);
    }
  }

  onToolbarOverlayChange(isOpen: boolean): void {
    this.sortDropdownOpen.set(isOpen);
    if (isOpen) {
      this.collapseFiltersOnOtherAction();
    }
  }

  onSearchInput(value: string): void {
    this.collapseFiltersOnOtherAction();
    this.query.set(value);
    if (this.selectedGroup()) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.fetchPage(0, false);
    }, SEARCH_DEBOUNCE_MS);
  }

  clearSearch(): void {
    this.query.set('');
    if (this.selectedGroup()) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    void this.fetchPage(0, false);
  }

  revealChrome(): void {
    this.ignoreScrollUntil = performance.now() + 300;
    this.chromeScrollState = {
      hidden: false,
      lastScrollY: Math.max(0, this.getScrollTop()),
      scrollAccum: 0,
    };
    this.toolbarHidden.set(false);
  }

  setView(next: RemoteBrowseView): void {
    this.collapseFiltersOnOtherAction();
    if (this.view() === next && !this.selectedGroup()) return;
    this.haptics.tap();
    this.savedCollectionScrollTop = 0;
    this.selectedGroup.set(null);
    this.revealChrome();
    this.setScrollTop(0);
    this.view.set(next);
    const validSorts = this.currentSortOptions().map((o) => o.value);
    if (!validSorts.includes(this.sort())) {
      this.sort.set('az');
    }
    void this.fetchPage(0, false);
  }

  toggleBestFitSort(): void {
    this.collapseFiltersOnOtherAction();
    this.haptics.tap();
    const next: RemoteBrowseSort = this.sort() === 'best-fit' ? 'az' : 'best-fit';
    this.sort.set(next);
    void this.fetchPage(0, false);
  }

  onSortChange(nextSort: RemoteBrowseSort): void {
    this.collapseFiltersOnOtherAction();
    this.haptics.tap();
    this.sort.set(nextSort);
    void this.fetchPage(0, false);
  }

  setLyricsFilter(value: RemoteLyricsFilter): void {
    if (this.lyricsFilter() === value) return;
    this.haptics.tap();
    this.lyricsFilter.set(value);
    void this.fetchPage(0, false);
  }

  setSourceFilter(value: RemoteSourceFilter): void {
    if (this.sourceFilter() === value) return;
    this.haptics.tap();
    this.sourceFilter.set(value);
    void this.fetchPage(0, false);
  }

  onNaturalFitChange(checked: boolean): void {
    this.haptics.tap();
    this.naturalFitOnly.set(checked);
    void this.fetchPage(0, false);
  }

  onLanguageChange(value: string): void {
    this.haptics.tap();
    this.language.set(value);
    void this.fetchPage(0, false);
  }

  resetFilters(): void {
    this.haptics.tap();
    this.naturalFitOnly.set(false);
    this.lyricsFilter.set('all');
    this.sourceFilter.set('all');
    this.language.set('');
    void this.fetchPage(0, false);
  }

  async openArtist(art: RemoteArtistItem): Promise<void> {
    await this.openGroup({
      kind: 'artist',
      key: art.key,
      title: art.display_artist,
      subtitle: `${art.song_count} songs`,
    });
  }

  async openAlbum(alb: RemoteAlbumItem): Promise<void> {
    await this.openGroup({
      kind: 'album',
      key: alb.key,
      title: alb.display_album,
      subtitle: alb.display_artist,
    });
  }

  async openGenre(g: RemoteGenreItem): Promise<void> {
    await this.openGroup({
      kind: 'genre',
      key: g.key,
      title: g.display_genre,
      subtitle: `${g.song_count} songs`,
    });
  }

  exitGroup(): void {
    const restoreY = this.savedCollectionScrollTop;
    this.savedCollectionScrollTop = 0;
    this.ignoreScrollUntil = performance.now() + 300;
    this.chromeScrollState = { hidden: false, lastScrollY: restoreY, scrollAccum: 0 };
    this.toolbarHidden.set(false);
    this.selectedGroup.set(null);
    this.groupSongs.set([]);
    this.query.set('');
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        this.setScrollTop(restoreY);
        this.chromeScrollState = { hidden: false, lastScrollY: restoreY, scrollAccum: 0 };
      });
    } else {
      this.setScrollTop(restoreY);
      this.chromeScrollState = { hidden: false, lastScrollY: restoreY, scrollAccum: 0 };
    }
  }

  private async openGroup(
    group: GroupSelection,
    lookupOpts?: { artist?: string; album?: string },
  ): Promise<void> {
    this.collapseFiltersOnOtherAction();
    if (!this.selectedGroup()) {
      this.savedCollectionScrollTop = this.getScrollTop();
    }
    this.ignoreScrollUntil = performance.now() + 300;
    this.chromeScrollState = { hidden: false, lastScrollY: 0, scrollAccum: 0 };
    this.toolbarHidden.set(false);
    this.query.set('');
    this.selectedGroup.set(group);
    this.setScrollTop(0);
    this.groupLoading.set(true);
    try {
      const items = await this.api.fetchGroupSongs(group.kind, group.key, lookupOpts);
      this.groupSongs.set(items);
    } catch {
      this.groupSongs.set([]);
      this.api.showToast('Could not load songs in this collection.', 'error');
    } finally {
      this.groupLoading.set(false);
    }
  }

  reload(): void {
    void this.fetchPage(0, false);
  }

  async loadMore(): Promise<void> {
    if (
      this.loadingMore() ||
      this.coldLoading() ||
      this.refreshing() ||
      !this.hasMore() ||
      this.selectedGroup()
    ) {
      return;
    }
    await this.fetchPage(this.currentLoadedLength(), true);
  }

  onQueue(song: RemoteSongItem): void {
    if (!this.api.currentSinger()) {
      this.haptics.tap();
      this.api.openSingerPicker();
      return;
    }
    if (song.is_duet) {
      this.haptics.tap();
      const me = this.api.currentSinger();
      const singers = this.api.allSingers();
      const partner = singers.find((s) => s.id !== me?.id) ?? null;
      this.duetPrimaryId.set(me?.id ?? null);
      this.duetSecondaryId.set(partner?.id ?? null);
      this.duetSheetSong.set(song);
      return;
    }
    this.haptics.confirm();
    void this.api.queueSong(song);
  }

  openSongMenu(song: RemoteSongItem): void {
    this.haptics.tap();
    this.menuSong.set(song);
  }

  closeSongMenu(): void {
    this.menuSong.set(null);
  }

  queueFromMenu(song: RemoteSongItem): void {
    this.menuSong.set(null);
    this.onQueue(song);
  }

  async playNextFromMenu(song: RemoteSongItem): Promise<void> {
    this.haptics.confirm();
    this.menuSong.set(null);
    const taskId = await this.api.queueSong(song);
    if (taskId && taskId !== 'queued') {
      await this.api.moveQueueItem(taskId, 'play_next');
    }
  }

  editMetadataFromMenu(song: RemoteSongItem): void {
    this.menuSong.set(null);
    this.api.openMetadataEditor(song, 'metadata');
  }

  editLyricsFromMenu(song: RemoteSongItem): void {
    this.menuSong.set(null);
    this.api.openMetadataEditor(song, 'lyrics');
  }

  artistsForSong(song: RemoteSongItem): string[] {
    const raw = (song.display_artist || song.artist || '').trim();
    if (!raw) return [];
    const split = splitMetadataValues(raw, DEFAULT_ARTIST_DELIMITER_LIST, 'artist');
    return split.length ? split : [raw];
  }

  async goToArtistFromMenu(song: RemoteSongItem, explicitArtist?: string): Promise<void> {
    this.menuSong.set(null);
    const chosen = (explicitArtist || this.artistsForSong(song)[0] || song.display_artist || song.artist).trim();
    if (!chosen) return;
    const key = canonicalArtistKey(chosen) || chosen;
    await this.openGroup(
      {
        kind: 'artist',
        key,
        title: chosen,
        subtitle: 'Artist',
      },
      { artist: chosen },
    );
  }

  async goToAlbumFromMenu(song: RemoteSongItem): Promise<void> {
    this.menuSong.set(null);
    if (!song.album) return;
    const albumLabel = (song.display_album || song.album).trim();
    const artistLabel = (song.display_artist || song.artist).trim();
    await this.openGroup(
      {
        kind: 'album',
        key: '',
        title: albumLabel,
        subtitle: artistLabel,
      },
      { artist: song.artist, album: song.album },
    );
  }

  selectDuetPrimary(id: string): void {
    this.duetPrimaryId.set(id);
    if (this.duetSecondaryId() === id) {
      this.duetSecondaryId.set(null);
    }
  }

  swapDuetSingers(): void {
    const p = this.duetPrimaryId();
    const s = this.duetSecondaryId();
    this.duetPrimaryId.set(s);
    this.duetSecondaryId.set(p);
  }

  closeDuetSheet(): void {
    this.duetSheetSong.set(null);
  }

  async confirmDuetQueue(): Promise<void> {
    const song = this.duetSheetSong();
    if (!song) return;
    this.haptics.confirm();
    this.duetSheetSong.set(null);
    await this.api.queueSong(song, {
      primarySingerId: this.duetPrimaryId(),
      secondarySingerId: this.duetSecondaryId(),
    });
  }

  private async fetchPage(offset: number, append: boolean): Promise<void> {
    if (!append) {
      if (this.nearBottomRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.nearBottomRafId);
        this.nearBottomRafId = null;
      }
      this.activeController?.abort();
      this.loadingMore.set(false);
    }
    const controller = new AbortController();
    this.activeController = controller;

    if (append) {
      this.loadingMore.set(true);
    } else if (this.currentLoadedLength() === 0) {
      this.coldLoading.set(true);
    } else {
      this.refreshing.set(true);
    }
    this.errorMessage.set('');

    let fetchedCount = 0;
    try {
      const currentView = this.view();
      if (currentView === 'artists') {
        const page = await this.api.fetchArtistsPage(
          { q: this.query(), offset, limit: PAGE_SIZE, sort: this.effectiveSortForSelect() },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        fetchedCount = page.items.length;
        this.total.set(page.total);
        this.artists.update((prev) => (append ? [...prev, ...page.items] : page.items));
      } else if (currentView === 'albums') {
        const page = await this.api.fetchAlbumsPage(
          { q: this.query(), offset, limit: PAGE_SIZE, sort: this.effectiveSortForSelect() },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        fetchedCount = page.items.length;
        this.total.set(page.total);
        this.albums.update((prev) => (append ? [...prev, ...page.items] : page.items));
      } else if (currentView === 'genres') {
        const page = await this.api.fetchGenresPage(
          { q: this.query(), offset, limit: PAGE_SIZE, sort: this.effectiveSortForSelect() },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        fetchedCount = page.items.length;
        this.total.set(page.total);
        this.genres.update((prev) => (append ? [...prev, ...page.items] : page.items));
      } else {
        const page = await this.api.fetchSongsPage(
          {
            q: this.query(),
            offset,
            limit: PAGE_SIZE,
            sort: this.sort(),
            lyrics_filter: this.lyricsFilter(),
            source_filter: this.sourceFilter(),
            natural_fit: this.naturalFitOnly(),
            language: this.language(),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        fetchedCount = page.items.length;
        this.total.set(page.total);
        this.songs.update((prev) => (append ? [...prev, ...page.items] : page.items));
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (this.currentLoadedLength() === 0) {
        this.errorMessage.set(err instanceof Error ? err.message : 'Could not load catalog.');
      }
    } finally {
      if (this.activeController === controller) {
        this.coldLoading.set(false);
        this.refreshing.set(false);
        this.loadingMore.set(false);
        if (!controller.signal.aborted && fetchedCount > 0 && this.hasMore() && !this.selectedGroup()) {
          this.scheduleNearBottomCheck();
        }
      }
    }
  }
}
