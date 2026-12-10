import { DestroyRef, Injectable, NgZone, computed, effect, inject, signal, untracked } from '@angular/core';

export interface VirtualMetrics {
  columns: number;
  rowHeight: number;
  rowStride: number;
  colWidth: number;
  colStride: number;
  viewportHeight: number;
  listOffsetTop: number;
}

export interface VirtualRange {
  active: boolean;
  start: number;
  end: number;
  padTop: number;
  padBottom: number;
}

const VIRTUALIZE_THRESHOLD = 60;

@Injectable()
export class CatalogVirtualizer {
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly totalCount = signal(0);
  readonly layout = signal<'grid' | 'list'>('list');
  readonly enabled = signal(true);

  readonly metrics = signal<VirtualMetrics>({
    columns: 1,
    rowHeight: 86,
    rowStride: 91,
    colWidth: 240,
    colStride: 260,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 900,
    listOffsetTop: 220,
  });

  private readonly scrollRow = signal(0);

  private scroller: HTMLElement | null = null;
  private entriesEl: HTMLElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private measureFrame: number | null = null;
  private lastScrollTop = 0;

  readonly range = computed<VirtualRange>(() => {
    const total = this.totalCount();
    if (!this.enabled() || total <= VIRTUALIZE_THRESHOLD) {
      return { active: false, start: 0, end: total, padTop: 0, padBottom: 0 };
    }

    const m = this.metrics();
    const cols = Math.max(1, this.layout() === 'list' ? 1 : m.columns);
    const totalRows = Math.ceil(total / cols);
    const overscan = this.layout() === 'list' ? 8 : 3;
    const visibleRows = Math.max(1, Math.ceil(m.viewportHeight / Math.max(1, m.rowStride)));

    const firstRow = Math.min(Math.max(0, totalRows - 1), this.scrollRow());
    const startRow = Math.max(0, firstRow - overscan);
    const endRow = Math.min(totalRows, firstRow + visibleRows + overscan + 1);

    return {
      active: true,
      start: startRow * cols,
      end: Math.min(total, endRow * cols),
      padTop: Math.round(startRow * m.rowStride),
      padBottom: Math.round(Math.max(0, (totalRows - endRow) * m.rowStride)),
    };
  });

  constructor() {
    // Re-measure whenever layout mode or item count changes (e.g., switching between Songs list and Albums grid).
    effect(() => {
      this.layout();
      this.totalCount();
      this.enabled();
      untracked(() => this.scheduleMeasure());
    });

    this.destroyRef.onDestroy(() => this.disconnect());
  }

  bind(scroller: HTMLElement | null, entriesEl: HTMLElement | null): void {
    if (this.scroller === scroller && this.entriesEl === entriesEl) return;
    this.disconnect();
    this.scroller = scroller;
    this.entriesEl = entriesEl;

    if (entriesEl && typeof ResizeObserver !== 'undefined') {
      this.ngZone.runOutsideAngular(() => {
        this.resizeObserver = new ResizeObserver(() => this.scheduleMeasure());
        this.resizeObserver.observe(entriesEl);
        if (scroller) this.resizeObserver.observe(scroller);
      });
    }
    this.scheduleMeasure();
  }

  scheduleMeasure(): void {
    if (this.measureFrame !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.measureFrame = requestAnimationFrame(() => {
        this.measureFrame = null;
        this.measureNow();
      });
    });
  }

  /** Called outside NgZone on scroll; only enters Angular when the top row bucket changes. */
  syncScroll(scrollTop: number, force = false): void {
    this.lastScrollTop = Math.max(0, scrollTop);
    const m = untracked(() => this.metrics());
    const currentRow = untracked(() => this.scrollRow());
    const relTop = Math.max(0, this.lastScrollTop - m.listOffsetTop);
    const nextRow = Math.floor(relTop / Math.max(1, m.rowStride));

    if (force || nextRow !== currentRow) {
      this.ngZone.run(() => this.scrollRow.set(nextRow));
    }
  }

  measureNow(): void {
    const entriesEl = this.entriesEl;
    const scroller = this.scroller;
    if (!entriesEl || !entriesEl.isConnected || !scroller || !scroller.isConnected) return;

    const currentLayout = untracked(() => this.layout());
    const prev = untracked(() => this.metrics());
    const entriesStyle = getComputedStyle(entriesEl);
    const rowGap = parseFloat(entriesStyle.rowGap) || 0;
    const colGap = parseFloat(entriesStyle.columnGap) || 0;

    let columns = 1;
    if (currentLayout === 'grid') {
      const tracks = entriesStyle.gridTemplateColumns.trim().split(/\s+/).filter(Boolean);
      if (tracks.length > 0 && tracks[0] !== 'none') {
        columns = tracks.length;
      }
    }

    const firstItem = entriesEl.querySelector<HTMLElement>('app-library-item');
    const rowHeight = firstItem && firstItem.offsetHeight > 20 ? firstItem.offsetHeight : prev.rowHeight;
    const colWidth = firstItem && firstItem.offsetWidth > 20 ? firstItem.offsetWidth : prev.colWidth;
    const rowStride = Math.max(24, rowHeight + rowGap);
    const colStride = Math.max(24, colWidth + colGap);

    const scrollerRect = scroller.getBoundingClientRect();
    const entriesRect = entriesEl.getBoundingClientRect();
    const listOffsetTop = Math.max(0, entriesRect.top - scrollerRect.top + scroller.scrollTop);
    const viewportHeight = Math.max(240, scroller.clientHeight);

    const changed =
      columns !== prev.columns ||
      Math.abs(rowHeight - prev.rowHeight) > 0.5 ||
      Math.abs(rowStride - prev.rowStride) > 0.5 ||
      Math.abs(colWidth - prev.colWidth) > 0.5 ||
      Math.abs(colStride - prev.colStride) > 0.5 ||
      Math.abs(viewportHeight - prev.viewportHeight) > 1 ||
      Math.abs(listOffsetTop - prev.listOffsetTop) > 1;

    if (changed) {
      const relTop = Math.max(0, scroller.scrollTop - listOffsetTop);
      const nextRow = Math.floor(relTop / Math.max(1, rowStride));
      this.ngZone.run(() => {
        this.metrics.set({
          columns,
          rowHeight,
          rowStride,
          colWidth,
          colStride,
          viewportHeight,
          listOffsetTop,
        });
        this.scrollRow.set(nextRow);
      });
    }
  }

  disconnect(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.measureFrame !== null) {
      cancelAnimationFrame(this.measureFrame);
      this.measureFrame = null;
    }
  }
}