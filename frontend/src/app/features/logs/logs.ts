import { HttpClient } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideChevronDown,
  LucideChevronRight,
  LucideCircleAlert,
  LucideCopy,
  LucideDownload,
  LucideLayers,
  LucidePause,
  LucidePlay,
  LucideRotateCcw,
  LucideSearch,
  LucideTag,
  LucideTerminal,
  LucideTrash2,
  LucideX,
} from '@lucide/angular';

import { API_URL } from '../../core/api/api-config';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL' | 'MARKER';
export type MinFilterLevel = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';
export type OriginFilter = 'all' | 'backend' | 'frontend';

export interface LogEntry {
  id: number;
  ts: number;
  level: LogLevel | string;
  source: string;
  origin?: 'backend' | 'frontend' | string;
  category?: string;
  message: string;
}

export interface DisplayLogRow {
  id: number;
  entry: LogEntry;
  levelNorm: string;
  levelShort: string;
  origin: 'backend' | 'frontend';
  category: string;
  categoryLabel: string;
  isMarker: boolean;
  isMultiline: boolean;
  firstLine: string;
  restText: string;
  extraLineCount: number;
  count: number;
  firstTs: number;
  lastTs: number;
}

interface LevelOption {
  id: MinFilterLevel;
  label: string;
}

interface CategoryOption {
  id: string;
  label: string;
}

const LEVEL_ORDER: readonly string[] = ['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'];
const LEVEL_SHORT: Record<string, string> = {
  DEBUG: 'DBG',
  INFO: 'INF',
  WARNING: 'WRN',
  ERROR: 'ERR',
  CRITICAL: 'CRT',
  MARKER: 'MRK',
};

const LEVEL_OPTIONS: readonly LevelOption[] = [
  { id: 'DEBUG', label: 'Debug' },
  { id: 'INFO', label: 'Info' },
  { id: 'WARNING', label: 'Warn' },
  { id: 'ERROR', label: 'Error' },
];

const CATEGORY_OPTIONS: readonly CategoryOption[] = [
  { id: 'all', label: 'All' },
  { id: 'api', label: 'API' },
  { id: 'audio', label: 'Audio' },
  { id: 'midi', label: 'MIDI' },
  { id: 'lyrics', label: 'Lyrics' },
  { id: 'library', label: 'Library' },
  { id: 'queue', label: 'Queue' },
  { id: 'ui', label: 'UI' },
  { id: 'system', label: 'System' },
];

const CATEGORY_LABELS: Record<string, string> = {
  api: 'API',
  audio: 'AUDIO',
  midi: 'MIDI',
  lyrics: 'LYRICS',
  library: 'LIB',
  queue: 'QUEUE',
  ui: 'UI',
  system: 'SYS',
};

const MAX_ENTRIES = 4000;

@Component({
  selector: 'app-logs',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    LucideCheck,
    LucideChevronDown,
    LucideChevronRight,
    LucideCircleAlert,
    LucideCopy,
    LucideDownload,
    LucideLayers,
    LucidePause,
    LucidePlay,
    LucideRotateCcw,
    LucideSearch,
    LucideTag,
    LucideTerminal,
    LucideTrash2,
    LucideX,
  ],
  templateUrl: './logs.html',
  styleUrl: './logs.scss',
})
export class Logs implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly list = viewChild<ElementRef<HTMLElement>>('list');
  private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('searchInput');
  private readonly markerInput = viewChild<ElementRef<HTMLInputElement>>('markerInput');

  private source: EventSource | null = null;
  private lastId = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;
  private copiedRowTimer: ReturnType<typeof setTimeout> | null = null;

  readonly levelOptions = LEVEL_OPTIONS;
  readonly categoryOptions = CATEGORY_OPTIONS;

  readonly entries = signal<LogEntry[]>([]);
  readonly bufferedEntries = signal<LogEntry[]>([]);
  readonly paused = signal(false);

  readonly minLevel = signal<MinFilterLevel>('INFO');
  readonly originFilter = signal<OriginFilter>('all');
  readonly activeCategory = signal<string>('all');
  readonly search = signal('');
  readonly regexMode = signal(false);
  readonly invertSearch = signal(false);
  readonly groupDuplicates = signal(true);
  readonly wrapLines = signal(true);
  readonly autoScroll = signal(true);

  readonly connected = signal(false);
  readonly copied = signal(false);
  readonly copiedRowId = signal<number | null>(null);
  readonly expandedIds = signal<ReadonlySet<number>>(new Set());
  readonly markerBarOpen = signal(false);
  readonly markerLabel = signal('');

  readonly searchMatcher = computed<{
    fn: ((text: string) => boolean) | null;
    invalidRegex: boolean;
  }>(() => {
    const raw = this.search().trim();
    if (!raw) return { fn: null, invalidRegex: false };

    if (this.regexMode()) {
      try {
        const re = new RegExp(raw, 'i');
        return { fn: (text: string) => re.test(text), invalidRegex: false };
      } catch {
        return { fn: null, invalidRegex: true };
      }
    }

    const needle = raw.toLowerCase();
    return { fn: (text: string) => text.toLowerCase().includes(needle), invalidRegex: false };
  });

  readonly stats = computed(() => {
    let warnings = 0;
    let errors = 0;
    let backend = 0;
    let frontend = 0;
    const minIdx = LEVEL_ORDER.indexOf(this.minLevel());
    const originWant = this.originFilter();
    const byCategory: Record<string, number> = { all: 0 };

    for (const entry of this.entries()) {
      const level = (entry.level || 'INFO').toUpperCase();
      const origin: 'backend' | 'frontend' = entry.origin === 'frontend' ? 'frontend' : 'backend';
      const cat = entry.category || 'system';

      if (level === 'WARNING') warnings++;
      else if (level === 'ERROR' || level === 'CRITICAL') errors++;

      if (level !== 'MARKER') {
        if (origin === 'frontend') frontend++;
        else backend++;
      }

      const lvlIdx = LEVEL_ORDER.indexOf(level);
      const passesLevel = level === 'MARKER' || lvlIdx < 0 || lvlIdx >= minIdx;
      const passesOrigin =
        level === 'MARKER' || originWant === 'all' || origin === originWant;

      if (passesLevel && passesOrigin && level !== 'MARKER') {
        byCategory['all'] = (byCategory['all'] ?? 0) + 1;
        byCategory[cat] = (byCategory[cat] ?? 0) + 1;
      }
    }

    return { warnings, errors, backend, frontend, byCategory };
  });

  readonly hasActiveFilters = computed(
    () =>
      this.minLevel() !== 'INFO' ||
      this.originFilter() !== 'all' ||
      this.activeCategory() !== 'all' ||
      this.search().trim().length > 0 ||
      this.invertSearch(),
  );

  readonly visibleRows = computed<DisplayLogRow[]>(() => {
    const minIdx = LEVEL_ORDER.indexOf(this.minLevel());
    const originWant = this.originFilter();
    const catWant = this.activeCategory();
    const { fn: matchFn } = this.searchMatcher();
    const invert = this.invertSearch();
    const group = this.groupDuplicates();

    const rows: DisplayLogRow[] = [];

    for (const entry of this.entries()) {
      const levelNorm = (entry.level || 'INFO').toUpperCase();
      const isMarker = levelNorm === 'MARKER';
      const origin: 'backend' | 'frontend' = entry.origin === 'frontend' ? 'frontend' : 'backend';
      const category = entry.category || 'system';

      if (!isMarker) {
        const lvlIdx = LEVEL_ORDER.indexOf(levelNorm);
        if (lvlIdx >= 0 && lvlIdx < minIdx) continue;
        if (originWant !== 'all' && origin !== originWant) continue;
        if (catWant !== 'all' && category !== catWant) continue;

        if (matchFn) {
          const haystack = `${entry.source} ${category} ${entry.message}`;
          const matched = matchFn(haystack);
          if (invert ? matched : !matched) continue;
        }
      }

      if (group && !isMarker && rows.length > 0) {
        const prev = rows[rows.length - 1];
        if (
          !prev.isMarker &&
          prev.levelNorm === levelNorm &&
          prev.origin === origin &&
          prev.category === category &&
          prev.entry.source === entry.source &&
          prev.entry.message === entry.message
        ) {
          prev.count += 1;
          prev.lastTs = entry.ts;
          continue;
        }
      }

      const nlIndex = entry.message.indexOf('\n');
      const isMultiline = nlIndex !== -1;
      const firstLine = isMultiline ? entry.message.slice(0, nlIndex) : entry.message;
      const restText = isMultiline ? entry.message.slice(nlIndex + 1) : '';
      const extraLineCount = isMultiline ? restText.split('\n').length : 0;

      rows.push({
        id: entry.id,
        entry,
        levelNorm,
        levelShort: LEVEL_SHORT[levelNorm] ?? levelNorm.slice(0, 3),
        origin,
        category,
        categoryLabel: CATEGORY_LABELS[category] ?? category.slice(0, 6).toUpperCase(),
        isMarker,
        isMultiline,
        firstLine,
        restText,
        extraLineCount,
        count: 1,
        firstTs: entry.ts,
        lastTs: entry.ts,
      });
    }

    return rows;
  });

  constructor() {
    document.title = 'Kanta Developer Logs';
    this.connect();
  }

  ngOnDestroy(): void {
    this.source?.close();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.copiedTimer) clearTimeout(this.copiedTimer);
    if (this.copiedRowTimer) clearTimeout(this.copiedRowTimer);
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      this.searchInput()?.nativeElement.focus();
      this.searchInput()?.nativeElement.select();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'm') {
      event.preventDefault();
      this.dropMarker();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      this.clear();
      return;
    }
    if (event.key === 'Escape' && this.markerBarOpen()) {
      event.preventDefault();
      this.markerBarOpen.set(false);
    }
  }

  formatTime(ts: number): string {
    const date = new Date(ts * 1000);
    return `${date.toLocaleTimeString([], { hour12: false })}.${String(date.getMilliseconds()).padStart(3, '0')}`;
  }

  togglePause(): void {
    if (!this.paused()) {
      this.paused.set(true);
      return;
    }
    this.paused.set(false);
    const buffered = this.bufferedEntries();
    if (buffered.length) {
      this.bufferedEntries.set([]);
      this.entries.update((current) => [...current, ...buffered].slice(-MAX_ENTRIES));
      if (this.autoScroll()) queueMicrotask(() => this.scrollToEnd());
    }
  }

  toggleCategory(id: string): void {
    if (id === 'all' || this.activeCategory() === id) {
      this.activeCategory.set('all');
    } else {
      this.activeCategory.set(id);
    }
  }

  quickFilterSeverity(level: 'WARNING' | 'ERROR'): void {
    this.minLevel.update((current) => (current === level ? 'INFO' : level));
  }

  filterBySource(source: string, event: MouseEvent): void {
    event.stopPropagation();
    this.regexMode.set(false);
    this.invertSearch.set(false);
    this.search.set(source);
  }

  resetFilters(): void {
    this.minLevel.set('INFO');
    this.originFilter.set('all');
    this.activeCategory.set('all');
    this.search.set('');
    this.regexMode.set(false);
    this.invertSearch.set(false);
  }

  toggleExpand(id: number): void {
    this.expandedIds.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  isExpanded(id: number): boolean {
    return this.expandedIds().has(id);
  }

  openMarkerBar(): void {
    const next = !this.markerBarOpen();
    this.markerBarOpen.set(next);
    if (next) {
      queueMicrotask(() => this.markerInput()?.nativeElement.focus());
    }
  }

  dropMarker(customLabel?: string): void {
    const label = (customLabel ?? this.markerLabel()).trim();
    this.http
      .post(`${API_URL}/api/logs/marker`, { label })
      .subscribe({ error: () => undefined });
    this.markerLabel.set('');
    this.markerBarOpen.set(false);
  }

  clear(): void {
    this.http.delete(`${API_URL}/api/logs`).subscribe({ error: () => undefined });
    this.entries.set([]);
    this.bufferedEntries.set([]);
    this.expandedIds.set(new Set());
  }

  async copyVisible(): Promise<void> {
    const text = this.formatExportText(this.visibleRows());
    try {
      await navigator.clipboard.writeText(text);
      this.copied.set(true);
      if (this.copiedTimer) clearTimeout(this.copiedTimer);
      this.copiedTimer = setTimeout(() => this.copied.set(false), 1500);
    } catch {
      // clipboard unavailable
    }
  }

  async copyRow(row: DisplayLogRow, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    const text = this.formatExportText([row]);
    try {
      await navigator.clipboard.writeText(text);
      this.copiedRowId.set(row.id);
      if (this.copiedRowTimer) clearTimeout(this.copiedRowTimer);
      this.copiedRowTimer = setTimeout(() => this.copiedRowId.set(null), 1200);
    } catch {
      // clipboard unavailable
    }
  }

  downloadLogs(): void {
    const text = this.formatExportText(this.visibleRows());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `kanta-logs-${stamp}.log`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  jumpToBottom(): void {
    this.autoScroll.set(true);
    this.scrollToEnd();
  }

  onScroll(): void {
    const element = this.list()?.nativeElement;
    if (!element) return;
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 44;
    if (this.autoScroll() !== atBottom) {
      this.autoScroll.set(atBottom);
    }
  }

  private formatExportText(rows: readonly DisplayLogRow[]): string {
    return rows
      .map((row) => {
        if (row.isMarker) {
          return `--- ${this.formatTime(row.lastTs)} [MARKER] ${row.entry.message} ---`;
        }
        const repeat = row.count > 1 ? ` (x${row.count})` : '';
        const originTag = row.origin === 'frontend' ? 'UI' : 'API';
        return `${this.formatTime(row.lastTs)} ${row.levelNorm.padEnd(8)} [${originTag}/${row.categoryLabel}] ${row.entry.source}: ${row.entry.message}${repeat}`;
      })
      .join('\n');
  }

  private connect(): void {
    this.source?.close();
    const source = new EventSource(`${API_URL}/api/logs/stream?after=${this.lastId}`);
    this.source = source;
    source.onopen = () => this.connected.set(true);
    source.onmessage = (event) => {
      const batch = JSON.parse(event.data) as LogEntry[];
      if (!batch.length) return;
      this.lastId = batch[batch.length - 1].id;
      if (this.paused()) {
        this.bufferedEntries.update((cur) => [...cur, ...batch].slice(-MAX_ENTRIES));
        return;
      }
      this.entries.update((current) => [...current, ...batch].slice(-MAX_ENTRIES));
      if (this.autoScroll()) queueMicrotask(() => this.scrollToEnd());
    };
    source.onerror = () => {
      this.connected.set(false);
      source.close();
      this.reconnectTimer = setTimeout(() => this.connect(), 2000);
    };
  }

  private scrollToEnd(): void {
    const element = this.list()?.nativeElement;
    if (element) element.scrollTop = element.scrollHeight;
  }
}