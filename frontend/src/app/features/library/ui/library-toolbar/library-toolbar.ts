import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import {
  LucideArrowUpDown,
  LucideCaptions,
  LucideCheck,
  LucideChevronDown,
  LucideLayoutGrid,
  LucideList,
  LucideMic,
  LucideMusic,
  LucidePlus,
  LucideX,
} from '@lucide/angular';

import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import {
  LibraryTab,
  LyricsFilter,
  SORT_LABELS,
  SORT_MODES,
  SortMode,
} from '../../data/library-entries';
import {
  PartySessionService,
  UserProfile,
} from '../../../../shared/services/party-session.service';

export type SourceFilter = 'all' | 'audio' | 'midi' | 'hybrid' | 'melody';

@Component({
  selector: 'app-library-toolbar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    Tooltip,
    LucideArrowUpDown,
    LucideCaptions,
    LucideCheck,
    LucideChevronDown,
    LucideLayoutGrid,
    LucideList,
    LucideMic,
    LucideMusic,
    LucidePlus,
    LucideX,
  ],
  templateUrl: './library-toolbar.html',
  styleUrl: './library-toolbar.scss',
})
export class LibraryToolbar implements AfterViewInit {
  readonly party = inject(PartySessionService, { optional: true });
  private readonly destroyRef = inject(DestroyRef);

  readonly tab = model.required<LibraryTab>();
  readonly sort = model.required<SortMode>();
  readonly layout = model.required<'grid' | 'list'>();
  readonly lyricsFilter = model.required<LyricsFilter>();
  readonly sourceFilter = model<SourceFilter>('all');
  readonly showNewPlaylist = input(true);
  readonly createPlaylist = output<void>();
  readonly tabDoubleClick = output<LibraryTab>();

  private readonly tabsEl = viewChild<ElementRef<HTMLElement>>('tabsEl');
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');

  readonly indicatorLeft = signal(0);
  readonly indicatorWidth = signal(0);
  readonly indicatorReady = signal(false);

  private resizeObserver: ResizeObserver | null = null;
  private measureFrame: number | null = null;

  readonly tabs: readonly { id: LibraryTab; label: string }[] = [
    { id: 'songs', label: 'Songs' },
    { id: 'albums', label: 'Albums' },
    { id: 'artists', label: 'Artists' },
    { id: 'genres', label: 'Genres' },
    { id: 'playlists', label: 'Playlists' },
  ];

  readonly lyricsFilters: readonly {
    value: LyricsFilter;
    label: string;
    shortLabel: string;
    hint: string;
  }[] = [
    { value: 'all', label: 'All songs', shortLabel: 'All', hint: 'Every track in catalog' },
    { value: 'word', label: 'Word-synced', shortLabel: 'Word sync', hint: 'Syllable-level timing' },
    { value: 'line', label: 'Line-synced', shortLabel: 'Line sync', hint: 'Line-by-line timing' },
    { value: 'duet', label: 'Duets', shortLabel: 'Duets', hint: 'Two-part vocal tracks' },
    { value: 'none', label: 'No lyrics', shortLabel: 'No lyrics', hint: 'Instrumental or audio only' },
  ];

  readonly sourceFilters: readonly {
    value: SourceFilter;
    label: string;
    shortLabel: string;
    hint: string;
  }[] = [
    { value: 'all', label: 'All sources', shortLabel: 'All', hint: 'Studio audio & MIDI karaoke' },
    { value: 'audio', label: 'Studio audio', shortLabel: 'Audio', hint: 'Separated original recordings' },
    { value: 'midi', label: 'Karaoke MIDI', shortLabel: 'MIDI', hint: 'Tracks with playable .mid / .kar' },
    { value: 'hybrid', label: 'Audio + MIDI', shortLabel: 'Hybrid', hint: 'Switchable original & MIDI' },
    { value: 'melody', label: 'Has melody guide', shortLabel: 'Melody', hint: 'Symbolic MIDI melody & scoring' },
  ];

  readonly sortModes = computed(() => SORT_MODES[this.tab()]);
  readonly sortLabel = computed(() => SORT_LABELS[this.sort()]);
  readonly filterLabel = computed(
    () =>
      this.lyricsFilters.find((option) => option.value === this.lyricsFilter())?.shortLabel ?? 'All',
  );
  readonly sourceFilterLabel = computed(
    () =>
      this.sourceFilters.find((option) => option.value === this.sourceFilter())?.shortLabel ?? 'All',
  );
  readonly labelOf = (mode: SortMode): string => SORT_LABELS[mode];
  readonly showLayoutToggle = computed(() => this.tab() !== 'songs');
  readonly fitSinger = computed(() => this.party?.singerForFitSorting() ?? null);

  readonly fitProfiles = computed(() => {
    const roster = this.party?.roster() ?? [];
    const ids = new Set(roster.map((profile) => profile.id));
    return [
      ...roster,
      ...(this.party?.savedProfiles() ?? []).filter((profile) => !ids.has(profile.id)),
    ];
  });

  constructor() {
    effect(() => {
      this.tab();
      this.scheduleIndicatorMeasure();
    });

    this.destroyRef.onDestroy(() => {
      this.resizeObserver?.disconnect();
      if (this.measureFrame !== null) cancelAnimationFrame(this.measureFrame);
    });
  }

  ngAfterViewInit(): void {
    const container = this.tabsEl()?.nativeElement;
    if (container && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.measureIndicator(false));
      this.resizeObserver.observe(container);
    }
    this.measureIndicator(true);
  }

  private scheduleIndicatorMeasure(): void {
    if (this.measureFrame !== null) cancelAnimationFrame(this.measureFrame);
    this.measureFrame = requestAnimationFrame(() => {
      this.measureFrame = null;
      this.measureIndicator(false);
    });
  }

  private measureIndicator(initial: boolean): void {
    const buttons = this.tabButtons();
    const activeIndex = this.tabs.findIndex((item) => item.id === this.tab());
    const activeEl = activeIndex >= 0 ? buttons[activeIndex]?.nativeElement : null;
    if (!activeEl) return;

    this.indicatorLeft.set(activeEl.offsetLeft);
    this.indicatorWidth.set(activeEl.offsetWidth);

    if (initial && !this.indicatorReady()) {
      requestAnimationFrame(() => this.indicatorReady.set(true));
    }
  }

  selectSinger(profile: UserProfile | null): void {
    if (!this.party) return;
    if (!profile) {
      this.party.clearSingerforFitSortingId();
      return;
    }
    if (!this.party.roster().some((singer) => singer.id === profile.id)) {
      this.party.addSavedProfile(profile.id);
    }
    this.party.setSingerforFitSortingId(profile);
  }

  clearSinger(event: MouseEvent): void {
    event.stopPropagation();
    this.party?.clearSingerforFitSortingId();
  }

  selectFilter(value: LyricsFilter): void {
    this.lyricsFilter.set(value);
  }

  clearFilter(event: MouseEvent): void {
    event.stopPropagation();
    this.lyricsFilter.set('all');
  }

  selectSourceFilter(value: SourceFilter): void {
    this.sourceFilter.set(value);
  }

  clearSourceFilter(event: MouseEvent): void {
    event.stopPropagation();
    this.sourceFilter.set('all');
  }
}