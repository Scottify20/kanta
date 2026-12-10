export interface ExplorerClickResult {
  selection: ReadonlySet<string>;
  anchorId: string | null;
  activate: boolean;
}

export function applyExplorerClick(
  orderedSelectableIds: readonly string[],
  clickedId: string,
  currentSelection: ReadonlySet<string>,
  anchorId: string | null,
  mods: { ctrl: boolean; shift: boolean },
  plainClickBehavior: 'select-only' | 'clear-and-activate',
): ExplorerClickResult {
  const clickedIdx = orderedSelectableIds.indexOf(clickedId);
  if (clickedIdx === -1) {
    return { selection: currentSelection, anchorId, activate: false };
  }

  if (mods.shift) {
    const existingAnchorIdx = anchorId ? orderedSelectableIds.indexOf(anchorId) : -1;
    const effectiveAnchorIdx = existingAnchorIdx >= 0 ? existingAnchorIdx : clickedIdx;
    const nextAnchorId = existingAnchorIdx >= 0 ? anchorId : clickedId;
    const [from, to] =
      effectiveAnchorIdx <= clickedIdx
        ? [effectiveAnchorIdx, clickedIdx]
        : [clickedIdx, effectiveAnchorIdx];
    const range = orderedSelectableIds.slice(from, to + 1);

    if (mods.ctrl) {
      const next = new Set(currentSelection);
      for (const id of range) next.add(id);
      return { selection: next, anchorId: nextAnchorId, activate: false };
    }
    return { selection: new Set(range), anchorId: nextAnchorId, activate: false };
  }

  if (mods.ctrl) {
    const next = new Set(currentSelection);
    if (next.has(clickedId)) next.delete(clickedId);
    else next.add(clickedId);
    return { selection: next, anchorId: clickedId, activate: false };
  }

  if (plainClickBehavior === 'select-only') {
    return { selection: new Set([clickedId]), anchorId: clickedId, activate: false };
  }

  return { selection: new Set(), anchorId: clickedId, activate: true };
}

export interface MarqueeBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MarqueeTarget {
  id: string;
  element: HTMLElement;
}

export interface MarqueeControllerOptions {
  getBoxHost: () => HTMLElement | null;
  getScrollContainer: () => HTMLElement | null;
  ignoreSelector: string;
  getTargets: () => MarqueeTarget[];
  /** Optional fast path for virtualized lists/grids (returns null to fall back to DOM targets). */
  getIntersectingIds?: (box: MarqueeBox) => ReadonlySet<string> | null;
  getSelection: () => ReadonlySet<string>;
  setSelection: (next: ReadonlySet<string>) => void;
  onMarqueeStart?: () => void;
  onEmptyClick?: () => void;
  onBoxChange: (box: MarqueeBox | null) => void;
}

export class MarqueeController {
  private pointerDown = false;
  private active = false;
  private mode: 'replace' | 'add' | 'toggle' = 'replace';
  private startClientX = 0;
  private startClientY = 0;
  private startHostX = 0;
  private startHostY = 0;
  private maxHostX = 0;
  private maxHostY = 0;
  private maxScrollTop = 0;
  private currentClientX = 0;
  private currentClientY = 0;
  private initialSelection = new Set<string>();
  private rafId: number | null = null;
  private boundScroller: HTMLElement | null = null;
  private scrollSyncPending = false;

  constructor(private readonly options: MarqueeControllerOptions) {}

  handlePointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest(this.options.ignoreSelector)) return;

    const host = this.options.getBoxHost();
    if (!host) return;
    const scroller = this.options.getScrollContainer();

    this.pointerDown = true;
    this.active = false;
    this.mode = event.ctrlKey || event.metaKey ? 'toggle' : event.shiftKey ? 'add' : 'replace';
    this.startClientX = event.clientX;
    this.startClientY = event.clientY;
    this.currentClientX = event.clientX;
    this.currentClientY = event.clientY;

    // Snapshot true content bounds BEFORE the marquee overlay mounts so it can never inflate scrollHeight.
    this.maxHostX = Math.max(0, host.clientWidth);
    this.maxHostY = Math.max(host.clientHeight, host.scrollHeight);
    this.maxScrollTop = scroller
      ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      : 0;

    const hostRect = host.getBoundingClientRect();
    this.startHostX = this.clamp(event.clientX - hostRect.left + host.scrollLeft, 0, this.maxHostX);
    this.startHostY = this.clamp(event.clientY - hostRect.top + host.scrollTop, 0, this.maxHostY);
    this.initialSelection = new Set(this.options.getSelection());

    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp, { once: true });
    window.addEventListener('pointercancel', this.onPointerUp, { once: true });
  }

  destroy(): void {
    this.cleanup();
  }

  private onPointerMove = (event: PointerEvent): void => {
    if (!this.pointerDown) return;
    this.currentClientX = event.clientX;
    this.currentClientY = event.clientY;

    if (!this.active) {
      const dist = Math.hypot(event.clientX - this.startClientX, event.clientY - this.startClientY);
      if (dist < 4) return;
      this.active = true;
      this.options.onMarqueeStart?.();
      this.attachScrollListener();
      this.startAutoScrollLoop();
    }

    event.preventDefault();
    this.updateBoxAndSelection();
  };

  private onScrollerScroll = (): void => {
    if (!this.active || this.scrollSyncPending) return;
    this.scrollSyncPending = true;
    requestAnimationFrame(() => {
      this.scrollSyncPending = false;
      if (this.active) {
        this.updateBoxAndSelection();
      }
    });
  };

  private onPointerUp = (): void => {
    const wasActive = this.active;
    const mode = this.mode;
    this.cleanup();
    if (!wasActive && mode === 'replace') {
      this.options.onEmptyClick?.();
    }
  };

  private attachScrollListener(): void {
    this.detachScrollListener();
    const scroller = this.options.getScrollContainer();
    if (!scroller) return;
    this.boundScroller = scroller;
    scroller.addEventListener('scroll', this.onScrollerScroll, { passive: true });
  }

  private detachScrollListener(): void {
    if (this.boundScroller) {
      this.boundScroller.removeEventListener('scroll', this.onScrollerScroll);
      this.boundScroller = null;
    }
    this.scrollSyncPending = false;
  }

  private updateBoxAndSelection(): void {
    const host = this.options.getBoxHost();
    if (!host) return;

    const hostRect = host.getBoundingClientRect();
    const scroller = this.options.getScrollContainer();
    const viewRect = scroller ? scroller.getBoundingClientRect() : hostRect;

    const clampedClientX = this.clamp(this.currentClientX, viewRect.left, viewRect.right);
    const clampedClientY = this.clamp(this.currentClientY, viewRect.top, viewRect.bottom);

    const curX = this.clamp(clampedClientX - hostRect.left + host.scrollLeft, 0, this.maxHostX);
    const curY = this.clamp(clampedClientY - hostRect.top + host.scrollTop, 0, this.maxHostY);

    const left = Math.min(this.startHostX, curX);
    const top = Math.min(this.startHostY, curY);
    const width = Math.abs(curX - this.startHostX);
    const height = Math.abs(curY - this.startHostY);
    const box: MarqueeBox = { left, top, width, height };

    this.options.onBoxChange(box);

    let intersecting = this.options.getIntersectingIds?.(box) ?? null;

    if (!intersecting) {
      const right = left + width;
      const bottom = top + height;
      const found = new Set<string>();
      for (const { id, element } of this.options.getTargets()) {
        const r = element.getBoundingClientRect();
        const itemLeft = r.left - hostRect.left + host.scrollLeft;
        const itemTop = r.top - hostRect.top + host.scrollTop;
        const itemRight = itemLeft + r.width;
        const itemBottom = itemTop + r.height;

        if (left < itemRight && right > itemLeft && top < itemBottom && bottom > itemTop) {
          found.add(id);
        }
      }
      intersecting = found;
    }

    if (this.mode === 'replace') {
      this.options.setSelection(intersecting);
    } else if (this.mode === 'add') {
      const next = new Set(this.initialSelection);
      for (const id of intersecting) next.add(id);
      this.options.setSelection(next);
    } else {
      const next = new Set(this.initialSelection);
      for (const id of intersecting) {
        if (next.has(id)) next.delete(id);
        else next.add(id);
      }
      this.options.setSelection(next);
    }
  }

  private startAutoScrollLoop(): void {
    this.stopAutoScrollLoop();
    const tick = (): void => {
      if (!this.active) return;
      const scroller = this.options.getScrollContainer();
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        const threshold = 85;
        const topDist = this.currentClientY - rect.top;
        const bottomDist = rect.bottom - this.currentClientY;
        let delta = 0;

        if (topDist < threshold) {
          const ratio = Math.min(1, Math.max(0, (threshold - topDist) / threshold));
          delta = -Math.round(ratio * ratio * 28 + 3);
        } else if (bottomDist < threshold) {
          const ratio = Math.min(1, Math.max(0, (threshold - bottomDist) / threshold));
          delta = Math.round(ratio * ratio * 28 + 3);
        }

        if (delta !== 0) {
          const before = scroller.scrollTop;
          const nextTop = this.clamp(before + delta, 0, this.maxScrollTop);
          scroller.scrollTop = nextTop;
          if (scroller.scrollTop !== before) {
            this.updateBoxAndSelection();
          }
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopAutoScrollLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
  }

  private cleanup(): void {
    this.pointerDown = false;
    this.active = false;
    this.stopAutoScrollLoop();
    this.detachScrollListener();
    this.options.onBoxChange(null);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
  }
}