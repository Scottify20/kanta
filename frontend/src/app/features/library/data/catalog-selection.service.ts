import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { LayoutService } from '../../../shared/services/layout.service';
import { songKey,songCover} from '../../../shared/services/library.service';
import { ProcessingStatusService } from '../../../shared/services/processing-status.service';
import { SongManifest, songArtist, songTitle } from '../../../shared/services/songs.service';
import { setQueueItemDragImage, writeDragPayload } from '../../../shared/util/drag-payload';
import { MarqueeBox, MarqueeController, applyExplorerClick } from '../../../shared/util/explorer-selection';
import type { VirtualMetrics } from './catalog-virtualizer';
import { LibraryEntry } from './library-entries';


export interface CatalogMarqueeHost {
  getBoxHost: () => HTMLElement | null;
  getScrollContainer: () => HTMLElement | null;
  getEntriesElement: () => HTMLElement | null;
  getVisibleEntries: () => LibraryEntry[];
  getVirtualMetrics: () => VirtualMetrics | null;
}

@Injectable()
export class CatalogSelectionService {
  private readonly layoutService = inject(LayoutService);
  private readonly processing = inject(ProcessingStatusService);
  private readonly destroyRef = inject(DestroyRef);

  readonly selection = signal<ReadonlySet<string>>(new Set());
  readonly selectedKind = signal<string | null>(null);
  readonly marqueeBox = signal<MarqueeBox | null>(null);
  readonly marqueeActive = computed(() => this.marqueeBox() !== null);

  private anchorId: string | null = null;
  private temporaryDragKey: string | null = null;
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
    this.marquee?.destroy();
    this.marquee = new MarqueeController({
      getBoxHost: host.getBoxHost,
      getScrollContainer: host.getScrollContainer,
      ignoreSelector:
        'app-library-item, .catalog-header-wrap, .catalog-toolbar-sticky, app-library-toolbar, app-library-detail-header, .album-heading, .playlist-form, .library-floating-pill, button, input, a',
      getIntersectingIds: (box) => this.computeVirtualizedIntersection(host, box),
      getTargets: () => {
        const container = host.getBoxHost();
        if (!container) return [];
        const byKey = new Map(host.getVisibleEntries().map((entry) => [entry.key, entry]));
        const elements = Array.from(container.querySelectorAll<HTMLElement>('app-library-item[data-entry-key]'));
        const targets: { id: string; element: HTMLElement }[] = [];
        for (const element of elements) {
          const key = element.getAttribute('data-entry-key');
          const entry = key ? byKey.get(key) : undefined;
          if (entry && !this.processing.isEntryProcessing(entry)) {
            targets.push({ id: entry.key, element });
          }
        }
        return targets;
      },
      getSelection: () => this.selection(),
      setSelection: (next) => {
        this.selection.set(next);
        if (next.size === 0) {
          this.selectedKind.set(null);
        } else {
          const firstKey = next.values().next().value;
          const firstEntry = host.getVisibleEntries().find((entry) => entry.key === firstKey);
          if (firstEntry) this.selectedKind.set(firstEntry.kind);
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
  }

  selectOnly(entry: LibraryEntry): void {
    this.layoutService.clearQueueSelection$.next();
    this.layoutService.clearProcessingSelection$.next();
    this.selection.set(new Set([entry.key]));
    this.selectedKind.set(entry.kind);
    this.anchorId = entry.key;
  }

  selectAll(visibleEntries: LibraryEntry[]): void {
    const selectable = visibleEntries.filter((entry) => !this.processing.isEntryProcessing(entry));
    if (!selectable.length) return;
    this.selection.set(new Set(selectable.map((entry) => entry.key)));
    this.selectedKind.set(selectable[0].kind);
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
  }

  handleClick(
    entry: LibraryEntry,
    visibleEntries: LibraryEntry[],
    event: MouseEvent | KeyboardEvent,
  ): boolean {
    if (this.processing.isEntryProcessing(entry)) return false;
    this.layoutService.clearQueueSelection$.next();
    this.layoutService.clearProcessingSelection$.next();

    if (this.selectedKind() !== null && this.selectedKind() !== entry.kind) {
      this.clear();
    }

    const selectableIds = visibleEntries
      .filter((item) => !this.processing.isEntryProcessing(item))
      .map((item) => item.key);

    const result = applyExplorerClick(
      selectableIds,
      entry.key,
      this.selection(),
      this.anchorId,
      { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey },
      'clear-and-activate',
    );
    this.anchorId = result.anchorId;
    this.selection.set(result.selection);
    this.selectedKind.set(result.selection.size ? entry.kind : null);

    return result.activate && !this.processing.isEntryUnavailable(entry);
  }

  selectedSongs(entries: LibraryEntry[]): SongManifest[] {
    const selected = this.selection();
    return this.processing.playable(this.uniqueSongs(entries.filter((entry) => selected.has(entry.key))));
  }

  actionSongs(entry: LibraryEntry, entries: LibraryEntry[]): SongManifest[] {
    const selected = this.selection();
    return selected.has(entry.key)
      ? this.uniqueSongs(entries.filter((item) => selected.has(item.key)))
      : entry.songs;
  }

  startDrag(event: DragEvent, entry: LibraryEntry, entries: LibraryEntry[]): void {
    if (event.ctrlKey || event.metaKey || this.processing.isEntryUnavailable(entry)) {
      event.preventDefault();
      return;
    }

    const selected = this.selection();
    let dragged = entries.filter((item) => selected.has(item.key));
    if (!selected.has(entry.key)) {
      dragged = [entry];
      this.temporaryDragKey = entry.key;
    } else {
      this.temporaryDragKey = null;
    }

    const songs = this.processing.playable(this.uniqueSongs(dragged));
    if (!songs.length) {
      event.preventDefault();
      this.temporaryDragKey = null;
      return;
    }

    writeDragPayload(event, songs);

    // Single collection with multiple songs -> preview its first 3 songs as a stack
    // so the cursor drag image matches the 3-card stack shown inside the queue drop slot.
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
    if (!this.temporaryDragKey) return;
    const key = this.temporaryDragKey;
    this.temporaryDragKey = null;
    this.selection.update((set) => {
      if (!set.has(key)) return set;
      const next = new Set(set);
      next.delete(key);
      return next;
    });
  }

  /** Computes marquee intersections across thousands of items in O(intersecting) with 2 rect reads. */
  private computeVirtualizedIntersection(
    host: CatalogMarqueeHost,
    box: MarqueeBox,
  ): ReadonlySet<string> | null {
    const metrics = host.getVirtualMetrics();
    const entriesEl = host.getEntriesElement();
    const boxHost = host.getBoxHost();
    if (!metrics || !entriesEl || !boxHost) return null;

    const entries = host.getVisibleEntries();
    if (!entries.length) return new Set();

    const listRect = entriesEl.getBoundingClientRect();
    const hostRect = boxHost.getBoundingClientRect();
    const listLeft = listRect.left - hostRect.left + boxHost.scrollLeft;
    const listTop = listRect.top - hostRect.top + boxHost.scrollTop;
    const listRight = listLeft + listRect.width;

    const boxRight = box.left + box.width;
    const boxBottom = box.top + box.height;
    if (boxRight <= listLeft || box.left >= listRight) return new Set();

    const cols = Math.max(1, metrics.columns);
    const totalRows = Math.ceil(entries.length / cols);
    const rMin = Math.max(0, Math.floor((box.top - listTop) / metrics.rowStride));
    const rMax = Math.min(totalRows - 1, Math.floor((boxBottom - listTop) / metrics.rowStride));
    if (rMax < rMin) return new Set();

    const cMin = cols === 1 ? 0 : Math.max(0, Math.floor((box.left - listLeft) / metrics.colStride));
    const cMax = cols === 1 ? 0 : Math.min(cols - 1, Math.floor((boxRight - listLeft) / metrics.colStride));

    const result = new Set<string>();
    for (let r = rMin; r <= rMax; r++) {
      const itemTop = listTop + r * metrics.rowStride;
      if (box.top >= itemTop + metrics.rowHeight || boxBottom <= itemTop) continue;
      for (let c = cMin; c <= cMax; c++) {
        if (cols > 1) {
          const itemLeft = listLeft + c * metrics.colStride;
          if (box.left >= itemLeft + metrics.colWidth || boxRight <= itemLeft) continue;
        }
        const entry = entries[r * cols + c];
        if (entry && !this.processing.isEntryProcessing(entry)) {
          result.add(entry.key);
        }
      }
    }
    return result;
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