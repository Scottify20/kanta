import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import {
  LucideArrowUpDown,
  LucideCaptions,
  LucideCheck,
  LucideChevronDown,
  LucideLanguages,
  LucideLayoutGrid,
  LucideList,
  LucideMic,
  LucideMusic,
  LucidePlus,
  LucideX,
} from '@lucide/angular';

import { PopupHoverGroupService, PopupPanel } from '../../../../shared/ui/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import {
  CatalogTab,
  LyricsFilter,
  SORT_LABELS,
  SORT_MODES,
  SortMode,
} from '../../data-access/catalog-entries';
import { LayoutService } from '../../../../core/shell/layout.service';
import {
  PartySessionService,
  UserProfile,
} from '../../../../core/party/party-session.service';
import type { CatalogLanguage } from '../../../../core/api/songs.service';

export type SourceFilter = 'all' | 'audio' | 'midi' | 'hybrid' | 'melody';

@Component({
  selector: 'app-catalog-toolbar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    Tooltip,
    LucideArrowUpDown,
    LucideCaptions,
    LucideCheck,
    LucideChevronDown,
    LucideLanguages,
    LucideLayoutGrid,
    LucideList,
    LucideMic,
    LucideMusic,
    LucidePlus,
    LucideX,
  ],
  templateUrl: './catalog-toolbar.html',
  styleUrl: './catalog-toolbar.scss',
})
export class CatalogToolbar implements AfterViewInit {
  readonly party = inject(PartySessionService, { optional: true });
  private readonly layoutService = inject(LayoutService);
  private readonly hoverGroups = inject(PopupHoverGroupService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly tab = model.required<CatalogTab>();
  readonly sort = model.required<SortMode>();
  readonly layout = model.required<'grid' | 'list'>();
  readonly lyricsFilter = model.required<LyricsFilter>();
  readonly sourceFilter = model<SourceFilter>('all');
  readonly languageFilter = model<string>('all');
  readonly languages = input<readonly CatalogLanguage[]>([]);
  readonly showNewPlaylist = input(true);
  readonly createPlaylist = output<void>();
  readonly tabDoubleClick = output<CatalogTab>();

  private readonly toolbarPrimaryEl = viewChild<ElementRef<HTMLElement>>('toolbarPrimaryEl');
  private readonly tabsEl = viewChild<ElementRef<HTMLElement>>('tabsEl');
  private readonly controlsEl = viewChild<ElementRef<HTMLElement>>('controlsEl');
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');

  readonly indicatorLeft = signal(0);
  readonly indicatorWidth = signal(0);
  readonly indicatorReady = signal(false);
  readonly compact = signal(false);

  private resizeObserver: ResizeObserver | null = null;
  private measureFrame: number | null = null;
  private readyFrame: number | null = null;
  private fullRowWidthThreshold = 0;
  private lastRootFontPx = 0;

  readonly tabs: readonly { id: CatalogTab; label: string }[] = [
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
    { value: 'audio', label: 'Original audio', shortLabel: 'Original', hint: 'Separated original recordings' },
    { value: 'midi', label: 'MIDI', shortLabel: 'MIDI', hint: 'Tracks with playable .mid / .kar' },
    { value: 'hybrid', label: 'Hybrid', shortLabel: 'Hybrid', hint: 'Switchable original & MIDI' },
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
  readonly languageFilterLabel = computed(() => {
    const active = this.languageFilter();
    return active && active !== 'all' ? active : 'All';
  });
  readonly showLanguageFilter = computed(
    () => this.languages().length > 0 || this.languageFilter() !== 'all',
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
    effect((onCleanup) => {
      const el = this.controlsEl()?.nativeElement;
      if (!el) return;
      onCleanup(this.hoverGroups.registerContainer('catalog-toolbar', el));
    });

    effect(() => {
      this.tab();
      untracked(() => this.hoverGroups.disarm('catalog-toolbar'));
    });

    effect(() => {
      this.tab();
      this.sort();
      this.lyricsFilter();
      this.sourceFilter();
      this.languageFilter();
      this.fitSinger();
      this.showLanguageFilter();
      this.showLayoutToggle();
      this.showNewPlaylist();
      this.layoutService.uiScale();
      this.scheduleMeasure(true);
    });

    this.destroyRef.onDestroy(() => {
      this.hoverGroups.disarm('catalog-toolbar');
      this.resizeObserver?.disconnect();
      if (this.measureFrame !== null) cancelAnimationFrame(this.measureFrame);
      if (this.readyFrame !== null) cancelAnimationFrame(this.readyFrame);
    });
  }

  ngAfterViewInit(): void {
    const primary = this.toolbarPrimaryEl()?.nativeElement;
    const tabs = this.tabsEl()?.nativeElement;
    const controls = this.controlsEl()?.nativeElement;
    if (typeof ResizeObserver !== 'undefined' && (primary || tabs || controls)) {
      this.ngZone.runOutsideAngular(() => {
        this.resizeObserver = new ResizeObserver(() => this.scheduleMeasure(false));
        if (primary) this.resizeObserver.observe(primary);
        if (tabs) this.resizeObserver.observe(tabs);
        if (controls) this.resizeObserver.observe(controls);
      });
    }
    this.measureFit(true);
    this.measureIndicator(true);
  }

  private scheduleMeasure(recheckFullWidth: boolean): void {
    if (recheckFullWidth) {
      this.fullRowWidthThreshold = 0;
    }
    if (this.measureFrame !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.measureFrame = requestAnimationFrame(() => {
        this.measureFrame = null;
        this.measureFit(recheckFullWidth);
        this.measureIndicator(false);
      });
    });
  }

  /** Sums unwrapped natural widths of all direct visible children so wrapped controls never under-report width. */
  private measureSingleLineWidth(container: HTMLElement): number {
    const style = getComputedStyle(container);
    const gap = parseFloat(style.columnGap || style.gap) || 0;
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    let total = padLeft + padRight;
    let count = 0;

    for (const child of Array.from(container.children) as HTMLElement[]) {
      if (child.classList.contains('tab-indicator')) continue;
      const w = child.getBoundingClientRect().width;
      if (w <= 0) continue;
      total += w;
      count++;
    }
    if (count > 1) {
      total += gap * (count - 1);
    }
    return Math.ceil(total);
  }

  private measureFit(forceRecheck: boolean): void {
    const primary = this.toolbarPrimaryEl()?.nativeElement;
    const tabs = this.tabsEl()?.nativeElement;
    const controls = this.controlsEl()?.nativeElement;
    if (!primary || !tabs || !controls) return;

    const available = primary.clientWidth;
    if (available <= 0) return;

    const rootFontPx =
      typeof document !== 'undefined'
        ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
        : 16;
    const scaleChanged = Math.abs(rootFontPx - this.lastRootFontPx) > 0.25;
    this.lastRootFontPx = rootFontPx;

    const recheck = forceRecheck || scaleChanged;
    const isCurrentlyCompact = untracked(() => this.compact());
    const primaryStyle = getComputedStyle(primary);
    const primaryGap = parseFloat(primaryStyle.columnGap || primaryStyle.gap) || 16;
    const tabsWidth = this.measureSingleLineWidth(tabs);
    const controlsWidth = this.measureSingleLineWidth(controls);

    if (!isCurrentlyCompact) {
      const neededFull = Math.ceil(tabsWidth + primaryGap + controlsWidth);
      if (neededFull > available + 1) {
        this.fullRowWidthThreshold = neededFull;
        this.ngZone.run(() => this.compact.set(true));
      } else {
        this.fullRowWidthThreshold = 0;
      }
      return;
    }

    const threshold =
      this.fullRowWidthThreshold > 0 && !recheck
        ? this.fullRowWidthThreshold
        : Math.ceil(tabsWidth + 3.5 * rootFontPx + primaryGap + controlsWidth);
    if (available >= threshold + 12) {
      this.fullRowWidthThreshold = 0;
      this.ngZone.run(() => this.compact.set(false));
    }
  }

  private measureIndicator(initial: boolean): void {
    const buttons = untracked(() => this.tabButtons());
    const activeTab = untracked(() => this.tab());
    const activeIndex = this.tabs.findIndex((item) => item.id === activeTab);
    const activeEl = activeIndex >= 0 ? buttons[activeIndex]?.nativeElement : null;
    if (!activeEl) return;

    const nextLeft = activeEl.offsetLeft;
    const nextWidth = activeEl.offsetWidth;
    const changed =
      nextLeft !== untracked(() => this.indicatorLeft()) ||
      nextWidth !== untracked(() => this.indicatorWidth());

    if (changed) {
      this.ngZone.run(() => {
        this.indicatorLeft.set(nextLeft);
        this.indicatorWidth.set(nextWidth);
      });
    }

    if (initial && !untracked(() => this.indicatorReady())) {
      this.ngZone.runOutsideAngular(() => {
        this.readyFrame = requestAnimationFrame(() => {
          this.readyFrame = null;
          this.ngZone.run(() => this.indicatorReady.set(true));
        });
      });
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
    this.hoverGroups.disarm('catalog-toolbar');
    this.party?.clearSingerforFitSortingId();
  }

  selectFilter(value: LyricsFilter): void {
    this.lyricsFilter.set(value);
  }

  clearFilter(event: MouseEvent): void {
    event.stopPropagation();
    this.hoverGroups.disarm('catalog-toolbar');
    this.lyricsFilter.set('all');
  }

  selectSourceFilter(value: SourceFilter): void {
    this.sourceFilter.set(value);
  }

  clearSourceFilter(event: MouseEvent): void {
    event.stopPropagation();
    this.hoverGroups.disarm('catalog-toolbar');
    this.sourceFilter.set('all');
  }

  selectLanguageFilter(language: string): void {
    this.languageFilter.set(language || 'all');
  }

  clearLanguageFilter(event: MouseEvent): void {
    event.stopPropagation();
    this.hoverGroups.disarm('catalog-toolbar');
    this.languageFilter.set('all');
  }
}