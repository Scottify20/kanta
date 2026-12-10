import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { LayoutService } from '../../../shared/services/layout.service';
import { songCover, songKey } from '../../../shared/services/library.service';
import { ProcessingStatusService } from '../../../shared/services/processing-status.service';
import { SongManifest, songArtist, songTitle } from '../../../shared/services/songs.service';
import { setQueueItemDragImage, writeDragPayload } from '../../../shared/util/drag-payload';
import {
  MarqueeBox,
  MarqueeController,
  applyExplorerClick,
} from '../../../shared/util/explorer-selection';
import type { VirtualMetrics } from './catalog-virtualizer';
import { LibraryEntry } from './library-entries';

const PAGED_ID_PREFIX = 'idx:';
/** Auto-prefetch up to 3 SQLite pages (450 items) when a paged selection changes so drags are instant. */
const AUTO_PREFETCH_SELECTION_CAP = 450;

export function pagedSelectionId(index: number): string {
  return `${PAGED_ID_PREFIX}${index}`;
}

export function parsePagedSelectionId(id: string): number | null {
  if (!id.startsWith(PAGED_ID_PREFIX)) return null;
  const parsed = Number(id.slice(PAGED_ID_PREFIX.length));
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

export interface CatalogMarqueeHost {
  getBoxHost: () => HTMLElement | null;
  getScrollContainer: () => HTMLElement | null;
  getEntriesElement: () => HTMLElement | null;
  isPagedMode: () => boolean;
  getTotalCount: () => number;
  getVisibleEntries: () => LibraryEntry[];
  getEntryKind: () => LibraryEntry['kind'];
  getVirtualMetrics: () => VirtualMetrics | null;
  isPagedIndexProcessing?: (index: number) => boolean;
  getLoadedPagedSongs?: (indices: readonly number[]) => SongManifest[];
  prefetchPagedIndices?: (indices: readonly number[]) => void;
}

@Injectable()
export class CatalogSelectionService {
  private readonly layoutService = inject(LayoutService);
  private readonly processing = inject(ProcessingStatusService);
  private readonly destroyRef = inject(DestroyRef);

  /** Holds `entry.key` in local/collection mode, or `idx:<globalIndex>` in server-paged mode. */
  readonly selection = signal<ReadonlySet<string>>(new Set());
  readonly selectedKind = signal<string | null>(null);
  readonly marqueeBox = signal<MarqueeBox | null>(null);
  readonly marqueeActive = computed(() => this.marqueeBox() !== null);

  private host: CatalogMarqueeHost | null = null;
  private anchorId: string | null = null;
  private anchorIndex: number | null = null;
  private focusIndex: number | null = null;
  private temporaryDragId: string | null = null;
  private marquee: MarqueeController | null = null;

  constructor() {
    this.layoutService.dropCompleted$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.clear());

    this.layoutService.clearLibrarySelection$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.clear());

    this.destroyRef.onDestroy(() => {
      this.marquee?.destroy();
      this.marquee = null;
    });
  }

  bind(host: CatalogMarqueeHost): void {
    this.host = host;
    this.marquee?.destroy();
    this.marquee = new MarqueeController({
      getBoxHost: host.getBoxHost,
      getScrollContainer: host.getScrollContainer,
      ignoreSelector:
        'app-library-item, .catalog-header-wrap, .catalog-toolbar-sticky, app-library-toolbar, app-library-detail-header, .album-heading, .playlist-form, .library-floating-pill, button, input, a',
      getIntersectingIds: (box) => this.computeHybridIntersection(host, box),
      getTargets: () => {
        const container = host.getBoxHost();
        if (!container) return [];
        const isPaged = host.isPagedMode();
        const byKey = isPaged
          ? null
          : new Map(host.getVisibleEntries().map((entry) => [entry.key, entry]));
        const elements = Array.from(
          container.querySelectorAll<HTMLElement>('app-library-item[data-entry-key]'),
        );
        const targets: { id: string; element: HTMLElement }[] = [];
        for (const element of elements) {
          if (isPaged) {
            const rawIdx = element.getAttribute('data-entry-index');
            const idx = rawIdx !== null ? Number(rawIdx) : -1;
            if (!Number.isInteger(idx) || idx < 0) continue;
            if (host.isPagedIndexProcessing?.(idx)) continue;
            targets.push({ id: pagedSelectionId(idx), element });
          } else {
            const key = element.getAttribute('data-entry-key');
            const entry = key ? byKey?.get(key) : undefined;
            if (entry && !this.processing.isEntryProcessing(entry)) {
              targets.push({ id: entry.key, element });
            }
          }
        }
        return targets;
      },
      getSelection: () => this.selection(),
      setSelection: (next) => {
        this.selection.set(next);
        if (next.size === 0) {
          this.selectedKind.set(null);
          this.anchorId = null;
          this.anchorIndex = null;
          this.focusIndex = null;
        } else {
          this.selectedKind.set(host.getEntryKind());
          if (host.isPagedMode()) {
            const indices = this.extractPagedIndices(next);
            if (indices.length) {
              this.anchorIndex ??= indices[0];
              this.focusIndex = indices[indices.length - 1];
              this.anchorId = pagedSelectionId(this.anchorIndex);
              this.maybePrefetchPagedIndices(indices);
            }
          } else {
            const firstKey = next.values().next().value;
            const firstEntry = host.getVisibleEntries().find((entry) => entry.key === firstKey);
            if (firstEntry) this.selectedKind.set(firstEntry.kind);
          }
        }
      },
      onMarqueeStart: () => {
        this.layoutService.clearQueueSelection$.next();
        this.layoutService.clearProcessingSelection$.next();
      },
      onEmptyClick: () => this.clear(),
      onBoxChange: (box) => this.marqueeBox.set(box),
    });
  }

  startMarquee(event: PointerEvent): void {
    const edgeGuardPx = typeof window !== 'undefined' && window.innerWidth >= 2200 ? 32 : 24;
    if (
      typeof window !== 'undefined' &&
      (event.clientX <= edgeGuardPx || event.clientX >= window.innerWidth - edgeGuardPx)
    ) {
      return;
    }
    this.marquee?.handlePointerDown(event);
  }

  clear(): void {
    this.selection.set(new Set());
    this.selectedKind.set(null);
    this.anchorId = null;
    this.anchorIndex = null;
    this.focusIndex = null;
  }

  isEntrySelected(entry: LibraryEntry, index?: number | null): boolean {
    if (this.host?.isPagedMode()) {
      return (
        typeof index === 'number' &&
        index >= 0 &&
        this.selection().has(pagedSelectionId(index))
      );
    }
    return this.selection().has(entry.key);
  }

  getSelectedPagedIndices(): number[] {
    return this.extractPagedIndices(this.selection());
  }

  selectOnly(entry: LibraryEntry, index?: number | null): void {
    this.layoutService.clearQueueSelection$.next();
    this.layoutService.clearProcessingSelection$.next();

    if (this.host?.isPagedMode() && typeof index === 'number' && index >= 0) {
      const id = pagedSelectionId(index);
      this.selection.set(new Set([id]));
      this.selectedKind.set(entry.kind);
      this.anchorId = id;
      this.anchorIndex = index;
      this.focusIndex = index;
      return;
    }

    this.selection.set(new Set([entry.key]));
    this.selectedKind.set(entry.kind);
    this.anchorId = entry.key;
    this.anchorIndex = typeof index === 'number' && index >= 0 ? index : null;
    this.focusIndex = this.anchorIndex;
  }

  selectAll(): void {
    const host = this.host;
    if (!host) return;

    if (host.isPagedMode()) {
      const total = host.getTotalCount();
      if (total <= 0) return;
      const next = new Set<string>();
      for (let i = 0; i < total; i++) {
        if (host.isPagedIndexProcessing?.(i)) continue;
        next.add(pagedSelectionId(i));
      }
      if (!next.size) return;
      this.selection.set(next);
      this.selectedKind.set(host.getEntryKind());
      this.anchorIndex = 0;
      this.focusIndex = total - 1;
      this.anchorId = pagedSelectionId(0);
      this.layoutService.clearQueueSelection$.next();
      this.layoutService.clearProcessingSelection$.next();
      return;
    }

    const selectable = host
      .getVisibleEntries()
      .filter((entry) => !this.processing.isEntryProcessing(entry));
    if (!selectable.length) return;
    this.selection.set(new Set(selectable.map((entry) => entry.key)));
    this.selectedKind.set(selectable[0].kind);
    this.anchorId = selectable[0].key;
    this.anchorIndex = 0;
    this.focusIndex = selectable.length - 1;
    this.layoutService.clearQueueSelection$.next();
    this.layoutService.clearProcessingSelection$.next();
  }

  pruneKeys(hiddenKeys: ReadonlySet<string>): void {
    this.selection.update((selected) => {
      const next = new Set([...selected].filter((key) => !hiddenKeys.has(key)));
      if (next.size === 0) this.selectedKind.set(null);
      return next;
    });
    this.anchorId = null;
    this.anchorIndex = null;
    this.focusIndex = null;
  }

  handleClick(
    entry: LibraryEntry,
    event: MouseEvent | KeyboardEvent,
    index?: number | null,
  ): boolean {
    const host = this.host;
    if (!host || this.processing.isEntryProcessing(entry)) return false;

    this.layoutService.clearQueueSelection$.next();
    this.layoutService.clearProcessingSelection$.next();

    if (this.selectedKind() !== null && this.selectedKind() !== entry.kind) {
      this.clear();
    }

    const ctrl = event.ctrlKey || event.metaKey;
    const shift = event.shiftKey;

    if (host.isPagedMode() && typeof index === 'number' && index >= 0) {
      const id = pagedSelectionId(index);

      if (shift) {
        const anchor = this.anchorIndex ?? index;
        const from = Math.min(anchor, index);
        const to = Math.max(anchor, index);
        const next = ctrl ? new Set(this.selection()) : new Set<string>();
        const addedIndices: number[] = [];
        for (let i = from; i <= to; i++) {
          if (host.isPagedIndexProcessing?.(i)) continue;
          next.add(pagedSelectionId(i));
          addedIndices.push(i);
        }
        this.anchorIndex = anchor;
        this.anchorId = pagedSelectionId(anchor);
        this.focusIndex = index;
        this.selection.set(next);
        this.selectedKind.set(next.size ? entry.kind : null);
        this.maybePrefetchPagedIndices(addedIndices);
        return false;
      }

      if (ctrl) {
        const next = new Set(this.selection());
        if (next.has(id)) next.delete(id);
        else next.add(id);
        this.anchorIndex = index;
        this.anchorId = id;
        this.focusIndex = index;
        this.selection.set(next);
        this.selectedKind.set(next.size ? entry.kind : null);
        return false;
      }

      this.anchorIndex = index;
      this.anchorId = id;
      this.focusIndex = index;
      this.selection.set(new Set());
      this.selectedKind.set(null);
      return !this.processing.isEntryUnavailable(entry);
    }

    const visibleEntries = host.getVisibleEntries();
    const selectableIds = visibleEntries
      .filter((item) => !this.processing.isEntryProcessing(item))
      .map((item) => item.key);

    const result = applyExplorerClick(
      selectableIds,
      entry.key,
      this.selection(),
      this.anchorId,
      { ctrl, shift },
      'clear-and-activate',
    );
    this.anchorId = result.anchorId;
    this.anchorIndex = result.anchorId ? selectableIds.indexOf(result.anchorId) : null;
    const clickedSelectableIdx = selectableIds.indexOf(entry.key);
    this.focusIndex = clickedSelectableIdx >= 0 ? clickedSelectableIdx : null;
    this.selection.set(result.selection);
    this.selectedKind.set(result.selection.size ? entry.kind : null);

    return result.activate && !this.processing.isEntryUnavailable(entry);
  }

  /**
   * Keyboard selection navigation (`ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`/`Home`/`End`,
   * with optional `Shift` to extend range across the entire local or server-paged list).
   * Returns the newly focused global index so the caller can scroll it into view.
   */
  handleArrowNavigation(
    key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End',
    shift: boolean,
    isGrid: boolean,
  ): number | null {
    const host = this.host;
    if (!host) return null;

    const isPaged = host.isPagedMode();
    const localSelectable = isPaged
      ? null
      : host.getVisibleEntries().filter((e) => !this.processing.isEntryProcessing(e));
    const total = isPaged ? host.getTotalCount() : (localSelectable?.length ?? 0);
    if (total <= 0) return null;

    const metrics = host.getVirtualMetrics();
    const cols = isGrid ? Math.max(1, metrics?.columns ?? 1) : 1;

    let current = this.focusIndex ?? this.anchorIndex;
    if (current === null || current < 0 || current >= total) {
      if (isPaged) {
        const indices = this.getSelectedPagedIndices();
        current = indices.length ? indices[indices.length - 1] : null;
      } else if (localSelectable) {
        const sel = this.selection();
        for (let i = localSelectable.length - 1; i >= 0; i--) {
          if (sel.has(localSelectable[i].key)) {
            current = i;
            break;
          }
        }
      }
    }

    let next: number;
    if (key === 'Home') {
      next = 0;
    } else if (key === 'End') {
      next = total - 1;
    } else if (current === null) {
      next = key === 'ArrowUp' || key === 'ArrowLeft' ? total - 1 : 0;
    } else {
      const step =
        key === 'ArrowDown'
          ? cols
          : key === 'ArrowUp'
            ? -cols
            : key === 'ArrowRight'
              ? 1
              : -1;
      next = Math.max(0, Math.min(total - 1, current + step));
    }

    if (isPaged) {
      const anchor = shift ? (this.anchorIndex ?? current ?? next) : next;
      const from = Math.min(anchor, next);
      const to = Math.max(anchor, next);
      const nextSet = new Set<string>();
      const selectedIndices: number[] = [];
      for (let i = from; i <= to; i++) {
        if (host.isPagedIndexProcessing?.(i)) continue;
        nextSet.add(pagedSelectionId(i));
        selectedIndices.push(i);
      }
      this.anchorIndex = anchor;
      this.anchorId = pagedSelectionId(anchor);
      this.focusIndex = next;
      this.selection.set(nextSet);
      this.selectedKind.set(nextSet.size ? host.getEntryKind() : null);
      this.maybePrefetchPagedIndices(selectedIndices);
    } else if (localSelectable) {
      const anchor = shift ? (this.anchorIndex ?? current ?? next) : next;
      const from = Math.min(anchor, next);
      const to = Math.max(anchor, next);
      const nextSet = new Set<string>();
      for (let i = from; i <= to; i++) {
        nextSet.add(localSelectable[i].key);
      }
      this.anchorIndex = anchor;
      this.anchorId = localSelectable[anchor]?.key ?? null;
      this.focusIndex = next;
      this.selection.set(nextSet);
      this.selectedKind.set(nextSet.size ? localSelectable[next].kind : null);
    }

    this.layoutService.clearQueueSelection$.next();
    this.layoutService.clearProcessingSelection$.next();
    return next;
  }

  selectedSongs(entries: LibraryEntry[]): SongManifest[] {
    const selected = this.selection();
    return this.processing.playable(
      this.uniqueSongs(entries.filter((entry) => selected.has(entry.key))),
    );
  }

  actionSongs(entry: LibraryEntry, entries: LibraryEntry[]): SongManifest[] {
    const selected = this.selection();
    return selected.has(entry.key)
      ? this.uniqueSongs(entries.filter((item) => selected.has(item.key)))
      : entry.songs;
  }

  startDrag(event: DragEvent, entry: LibraryEntry, index?: number | null): void {
    if (event.ctrlKey || event.metaKey || this.processing.isEntryUnavailable(entry)) {
      event.preventDefault();
      return;
    }

    const host = this.host;
    if (!host) {
      event.preventDefault();
      return;
    }

    if (host.isPagedMode()) {
      const selected = this.selection();
      const clickedId = typeof index === 'number' && index >= 0 ? pagedSelectionId(index) : null;
      const usingSelection = Boolean(clickedId && selected.has(clickedId) && selected.size > 0);
      const targetIndices = usingSelection
        ? this.getSelectedPagedIndices()
        : typeof index === 'number' && index >= 0
          ? [index]
          : [];

      let songs =
        host.getLoadedPagedSongs && targetIndices.length
          ? this.processing.playable(host.getLoadedPagedSongs(targetIndices))
          : [];
      if (!songs.length && entry.songs.length) {
        songs = this.processing.playable(entry.songs);
      }
      if (!songs.length) {
        event.preventDefault();
        this.temporaryDragId = null;
        return;
      }

      this.temporaryDragId = usingSelection ? null : clickedId;
      writeDragPayload(event, songs);

      const previewSongs = songs.slice(0, 3).map((song) => ({
        title: songTitle(song),
        artist: songArtist(song),
        coverUrl: songCover(song) ?? null,
      }));
      setQueueItemDragImage(event, {
        songs: previewSongs,
        count: songs.length,
      });
      this.layoutService.beginDrag(songs);
      return;
    }

    const entries = host.getVisibleEntries();
    const selected = this.selection();
    let dragged = entries.filter((item) => selected.has(item.key));
    if (!selected.has(entry.key)) {
      dragged = [entry];
      this.temporaryDragId = entry.key;
    } else {
      this.temporaryDragId = null;
    }

    const songs = this.processing.playable(this.uniqueSongs(dragged));
    if (!songs.length) {
      event.preventDefault();
      this.temporaryDragId = null;
      return;
    }

    writeDragPayload(event, songs);

    const previewSongs =
      dragged.length === 1 && songs.length > 1
        ? songs.slice(0, 3).map((song) => ({
            title: songTitle(song),
            artist: songArtist(song),
            coverUrl: songCover(song) ?? null,
          }))
        : dragged.slice(0, 3).map((item) => ({
            title: item.title,
            artist: item.kind === 'song' ? songArtist(item.songs[0]) : item.subtitle,
            coverUrl: item.covers[0] ?? null,
          }));

    setQueueItemDragImage(event, {
      songs: previewSongs,
      count: songs.length,
    });
    this.layoutService.beginDrag(songs);
  }

  endDrag(): void {
    this.layoutService.endDrag();
    if (!this.temporaryDragId) return;
    const id = this.temporaryDragId;
    this.temporaryDragId = null;
    this.selection.update((set) => {
      if (!set.has(id)) return set;
      const next = new Set(set);
      next.delete(id);
      return next;
    });
  }

  /**
   * Hybrid marquee hit-test across both local and server-paged virtualized views:
   *  1. Always uses exact live DOM bounding boxes for every currently mounted item.
   *  2. Anchors off-screen unmounted rows/cards to the first rendered item's true DOM
   *     position & global index so auto-scroll and mouse-wheel drags select the entire
   *     intersecting range without capping to the mounted viewport window.
   */
  private computeHybridIntersection(
    host: CatalogMarqueeHost,
    box: MarqueeBox,
  ): ReadonlySet<string> | null {
    const entriesEl = host.getEntriesElement();
    const boxHost = host.getBoxHost();
    if (!entriesEl || !boxHost) return null;

    const isPaged = host.isPagedMode();
    const localEntries = isPaged ? null : host.getVisibleEntries();
    const totalCount = isPaged ? host.getTotalCount() : (localEntries?.length ?? 0);
    if (totalCount <= 0) return new Set();

    const hostRect = boxHost.getBoundingClientRect();
    const boxRight = box.left + box.width;
    const boxBottom = box.top + box.height;

    const localIndexByKey = localEntries
      ? new Map(localEntries.map((entry, idx) => [entry.key, idx]))
      : null;

    const renderedElements = Array.from(
      entriesEl.querySelectorAll<HTMLElement>('app-library-item[data-entry-key]'),
    );
    const renderedIndices = new Set<number>();
    const result = new Set<string>();

    let firstElRect: DOMRect | null = null;
    let firstElIdx = -1;

    for (const element of renderedElements) {
      const rawIdx = element.getAttribute('data-entry-index');
      let idx = rawIdx !== null ? Number(rawIdx) : -1;
      if ((!Number.isInteger(idx) || idx < 0) && localIndexByKey) {
        const key = element.getAttribute('data-entry-key');
        idx = key ? (localIndexByKey.get(key) ?? -1) : -1;
      }
      if (idx < 0 || idx >= totalCount) continue;
      renderedIndices.add(idx);

      const r = element.getBoundingClientRect();
      if (firstElRect === null) {
        firstElRect = r;
        firstElIdx = idx;
      }

      const itemLeft = r.left - hostRect.left + boxHost.scrollLeft;
      const itemTop = r.top - hostRect.top + boxHost.scrollTop;
      const itemRight = itemLeft + r.width;
      const itemBottom = itemTop + r.height;

      if (box.left >= itemRight || boxRight <= itemLeft || box.top >= itemBottom || boxBottom <= itemTop) {
        continue;
      }

      if (isPaged) {
        if (!host.isPagedIndexProcessing?.(idx)) {
          result.add(pagedSelectionId(idx));
        }
      } else if (localEntries) {
        const entry = localEntries[idx];
        if (entry && !this.processing.isEntryProcessing(entry)) {
          result.add(entry.key);
        }
      }
    }

    // All items in the view are mounted in the DOM -> exact DOM hit-test above is complete.
    if (renderedIndices.size >= totalCount) {
      return result;
    }

    const metrics = host.getVirtualMetrics();
    if (!metrics) return result;

    const style = getComputedStyle(entriesEl);
    const isGrid = entriesEl.classList.contains('grid');
    let cols = 1;
    if (isGrid) {
      const tracks = style.gridTemplateColumns.trim().split(/\s+/).filter(Boolean);
      cols = tracks.length > 0 && tracks[0] !== 'none' ? tracks.length : Math.max(1, metrics.columns);
    }

    const rowGap = parseFloat(style.rowGap) || 0;
    const colGap = parseFloat(style.columnGap) || 0;
    const rowHeight = firstElRect && firstElRect.height > 10 ? firstElRect.height : metrics.rowHeight;
    const colWidth = firstElRect && firstElRect.width > 10 ? firstElRect.width : metrics.colWidth;
    const rowStride = Math.max(24, rowHeight + rowGap);
    const colStride = Math.max(24, colWidth + colGap);

    const listRect = entriesEl.getBoundingClientRect();
    const listLeft = listRect.left - hostRect.left + boxHost.scrollLeft;
    const listRight = listLeft + listRect.width;
    if (boxRight <= listLeft || box.left >= listRight) return result;

    // Anchor row 0 directly from the first rendered item's true DOM top & global index to prevent drift.
    let originTop = listRect.top - hostRect.top + boxHost.scrollTop;
    if (firstElRect && firstElIdx >= 0) {
      const firstRow = Math.floor(firstElIdx / cols);
      originTop = firstElRect.top - hostRect.top + boxHost.scrollTop - firstRow * rowStride;
    }

    const totalRows = Math.ceil(totalCount / cols);
    const rMin = Math.max(0, Math.floor((box.top - originTop) / rowStride));
    const rMax = Math.min(totalRows - 1, Math.floor((boxBottom - originTop) / rowStride));
    if (rMax < rMin) return result;

    const cMin = cols === 1 ? 0 : Math.max(0, Math.floor((box.left - listLeft) / colStride));
    const cMax = cols === 1 ? 0 : Math.min(cols - 1, Math.floor((boxRight - listLeft) / colStride));

    for (let r = rMin; r <= rMax; r++) {
      const itemTop = originTop + r * rowStride;
      if (box.top >= itemTop + rowHeight || boxBottom <= itemTop) continue;
      for (let c = cMin; c <= cMax; c++) {
        const idx = r * cols + c;
        if (idx >= totalCount || renderedIndices.has(idx)) continue;
        if (cols > 1) {
          const itemLeft = listLeft + c * colStride;
          if (box.left >= itemLeft + colWidth || boxRight <= itemLeft) continue;
        }
        if (isPaged) {
          if (!host.isPagedIndexProcessing?.(idx)) {
            result.add(pagedSelectionId(idx));
          }
        } else if (localEntries) {
          const entry = localEntries[idx];
          if (entry && !this.processing.isEntryProcessing(entry)) {
            result.add(entry.key);
          }
        }
      }
    }
    return result;
  }

  private extractPagedIndices(ids: ReadonlySet<string>): number[] {
    const out: number[] = [];
    for (const id of ids) {
      const idx = parsePagedSelectionId(id);
      if (idx !== null) out.push(idx);
    }
    out.sort((a, b) => a - b);
    return out;
  }

  private maybePrefetchPagedIndices(indices: readonly number[]): void {
    if (!this.host?.prefetchPagedIndices || !indices.length) return;
    if (indices.length > AUTO_PREFETCH_SELECTION_CAP) return;
    this.host.prefetchPagedIndices(indices);
  }

  private uniqueSongs(entries: LibraryEntry[]): SongManifest[] {
    const seen = new Map<string, SongManifest>();
    for (const entry of entries) {
      for (const song of entry.songs) {
        seen.set(songKey(song), song);
      }
    }
    return [...seen.values()];
  }
}