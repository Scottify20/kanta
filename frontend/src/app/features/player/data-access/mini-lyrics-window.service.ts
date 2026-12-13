import { DestroyRef, Injectable, NgZone, computed, inject, signal, untracked } from '@angular/core';

import { ToastService } from '../../../core/shell/toast.service';

export type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';
export type GestureKind = 'move' | ResizeCorner;
export type WindowPreset = 'compact' | 'standard' | 'wide';

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AnchoredBounds {
  version?: number;
  anchorX: 'left' | 'right';
  anchorY: 'top' | 'bottom';
  offsetX: number;
  offsetY: number;
  ratioX: number;
  ratioY: number;
  pinnedX: boolean;
  pinnedY: boolean;
  width: number;
  height: number;
}

const STORAGE_KEY = 'kanta.miniLyrics.bounds';
const STORAGE_VERSION = 2;
/** Matches .queue-drawer-shell and .nav-rail-shell 0.9rem viewport margin. */
const EDGE_MARGIN_REM = 0.9;
/** Matches .mini-header { height: 3.75rem } so collapsed pill tracks unified UI Scale cleanly. */
const PILL_HEIGHT_REM = 3.75;
/** Extra right-edge clearance so Mini Lyrics never clips or overlaps the Queue peek tab. */
const RIGHT_EDGE_MIN_PX = 24;
const EDGE_PIN_THRESHOLD = 96;
const SNAP_THRESHOLD = 38;
const DRAG_THRESHOLD_PX = 3;
const MIN_WIDTH = 340;
const MIN_HEIGHT = 220;
export const PILL_WIDTH = 380;
export const PILL_HEIGHT = 60;

export const WINDOW_PRESETS: Record<
  WindowPreset,
  { label: string; width: number; height: number; lyricsScale: number }
> = {
  compact: { label: 'Compact', width: 420, height: 270, lyricsScale: 1 },
  standard: { label: 'Standard', width: 540, height: 350, lyricsScale: 1.3 },
  wide: { label: 'Theater', width: 720, height: 460, lyricsScale: 1.6 },
};

function readRootFontPx(): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 16;
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

function readEdgeMarginPx(rootFont = readRootFontPx()): number {
  return Math.round(rootFont * EDGE_MARGIN_REM);
}

function readPillHeightPx(rootFont = readRootFontPx()): number {
  return Math.round(rootFont * PILL_HEIGHT_REM);
}

function readRightMarginPx(margin: number): number {
  return Math.max(margin, RIGHT_EDGE_MIN_PX);
}

function createDefaultAnchored(margin = readEdgeMarginPx()): AnchoredBounds {
  return {
    version: STORAGE_VERSION,
    anchorX: 'right',
    anchorY: 'bottom',
    offsetX: readRightMarginPx(margin),
    offsetY: margin,
    ratioX: 1,
    ratioY: 1,
    pinnedX: true,
    pinnedY: true,
    width: WINDOW_PRESETS.standard.width,
    height: WINDOW_PRESETS.standard.height,
  };
}

interface ActiveGesture {
  pointerId: number;
  target: HTMLElement;
  kind: GestureKind;
  minimized: boolean;
  moved: boolean;
  startX: number;
  startY: number;
  startBounds: WindowBounds;
  latestBounds: WindowBounds;
  startAnchored: AnchoredBounds;
  pendingClientX: number;
  pendingClientY: number;
  rafId: number | null;
}

@Injectable()
export class MiniLyricsWindowService {
  private readonly toast = inject(ToastService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly viewport = signal(this.readViewport());
  readonly rootFontPx = signal(readRootFontPx());
  readonly edgeMargin = computed(() => readEdgeMarginPx(this.rootFontPx()));
  readonly rightMargin = computed(() => readRightMarginPx(this.edgeMargin()));
  readonly pillHeight = computed(() => readPillHeightPx(this.rootFontPx()));
  readonly anchored = signal<AnchoredBounds>(this.loadAnchored());
  readonly liveRect = signal<WindowBounds | null>(null);
  readonly dragging = signal(false);
  readonly resizing = signal(false);
  readonly interacting = computed(() => this.dragging() || this.resizing());
  readonly frozenStageSize = signal<{ width: number; height: number } | null>(null);
  readonly measuredPillWidth = signal<number | null>(null);

  readonly expandedBounds = computed<WindowBounds>(() => {
    const a = this.anchored();
    const vp = this.viewport();
    const margin = this.edgeMargin();
    const rightMargin = this.rightMargin();
    const maxW = Math.max(0, vp.width - margin - rightMargin);
    const maxH = Math.max(0, vp.height - 2 * margin);
    const width = Math.min(maxW, Math.max(Math.min(MIN_WIDTH, maxW), a.width));
    const height = Math.min(maxH, Math.max(Math.min(MIN_HEIGHT, maxH), a.height));
    return this.resolveBoundsForSize(a, vp, width, height, margin, rightMargin);
  });

  readonly pillBounds = computed<WindowBounds>(() => {
    const a = this.anchored();
    const vp = this.viewport();
    const margin = this.edgeMargin();
    const rightMargin = this.rightMargin();
    const pillH = this.pillHeight();
    const maxW = Math.max(220, vp.width - margin - rightMargin);
    const targetW = this.measuredPillWidth() ?? PILL_WIDTH;
    const width = Math.min(maxW, Math.max(220, targetW));
    return this.resolveBoundsForSize(a, vp, width, pillH, margin, rightMargin);
  });

  setMeasuredPillWidth(width: number): void {
    const rounded = Math.ceil(width);
    if (!Number.isFinite(rounded) || rounded < 180) return;
    if (this.measuredPillWidth() !== rounded) {
      this.measuredPillWidth.set(rounded);
    }
  }

  readonly activePreset = computed<WindowPreset | null>(() => {
    const { width, height } = this.anchored();
    for (const key of ['compact', 'standard', 'wide'] as const) {
      const p = WINDOW_PRESETS[key];
      if (Math.abs(width - p.width) <= 8 && Math.abs(height - p.height) <= 8) return key;
    }
    return null;
  });

  private gesture: ActiveGesture | null = null;
  private rootResizeObserver: ResizeObserver | null = null;
  private rootStyleObserver: MutationObserver | null = null;
  private viewportSyncFrame: number | null = null;

  private readonly onResize = (): void => {
    this.syncViewportOutsideZone();
  };

  private readonly onGestureMove = (event: PointerEvent): void => {
    const g = this.gesture;
    if (!g || g.pointerId !== event.pointerId) return;

    g.pendingClientX = event.clientX;
    g.pendingClientY = event.clientY;

    if (!g.moved) {
      const dist = Math.hypot(event.clientX - g.startX, event.clientY - g.startY);
      if (dist < DRAG_THRESHOLD_PX) return;
      g.moved = true;
      this.ngZone.run(() => {
        if (g.kind === 'move') {
          this.dragging.set(true);
        } else {
          const hostEl = g.target.closest('.mini-lyrics');
          const contentEl = hostEl?.querySelector<HTMLElement>('.mini-content');
          if (contentEl) {
            const rect = contentEl.getBoundingClientRect();
            this.frozenStageSize.set({
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            });
          }
          this.resizing.set(true);
        }
      });
    }

    if (g.rafId !== null) return;
    g.rafId = requestAnimationFrame(() => {
      const active = this.gesture;
      if (!active) return;
      active.rafId = null;

      const dx = active.pendingClientX - active.startX;
      const dy = active.pendingClientY - active.startY;
      const vp = this.readViewport();
      const rootFont = readRootFontPx();
      const margin = readEdgeMarginPx(rootFont);
      const rightMargin = readRightMarginPx(margin);
      const pillH = readPillHeightPx(rootFont);
      const next = active.minimized
        ? this.constrainRect(
            { ...active.startBounds, x: active.startBounds.x + dx, y: active.startBounds.y + dy },
            vp,
            active.startBounds.width,
            pillH,
            margin,
            rightMargin,
          )
        : this.applyGesture(active.startBounds, active.kind, dx, dy, vp, margin, rightMargin);

      active.latestBounds = next;
      this.ngZone.run(() => this.liveRect.set(next));
    });
  };

  private readonly onGestureEnd = (event: PointerEvent): void => {
    const g = this.gesture;
    if (!g || g.pointerId !== event.pointerId) return;

    this.detachGestureListeners(g);

    const moved = g.moved;
    const wasMove = g.kind === 'move';
    const finalBounds = g.latestBounds;
    const startAnchored = g.startAnchored;
    this.gesture = null;

    this.ngZone.run(() => {
      this.syncViewport();
      if (moved) {
        const vp = this.viewport();
        const margin = this.edgeMargin();
        const rightMargin = this.rightMargin();
        const snapped = wasMove
          ? this.snapRect(finalBounds, vp, margin, rightMargin)
          : finalBounds;
        const expandedW = g.minimized ? startAnchored.width : snapped.width;
        const expandedH = g.minimized ? startAnchored.height : snapped.height;
        this.anchored.set(
          this.anchorFromRect(snapped, vp, expandedW, expandedH, margin, rightMargin),
        );
        this.saveAnchored();
      }
      this.liveRect.set(null);
      this.dragging.set(false);
      this.resizing.set(false);
      this.frozenStageSize.set(null);
    });
  };

  private readonly onGestureCancel = (event: PointerEvent): void => {
    const g = this.gesture;
    if (!g || g.pointerId !== event.pointerId) return;

    this.detachGestureListeners(g);
    this.gesture = null;

    this.ngZone.run(() => {
      this.liveRect.set(null);
      this.dragging.set(false);
      this.resizing.set(false);
      this.frozenStageSize.set(null);
    });
  };

  constructor() {
    if (typeof window !== 'undefined') {
      this.ngZone.runOutsideAngular(() => {
        window.addEventListener('resize', this.onResize, { passive: true });
        window.visualViewport?.addEventListener('resize', this.onResize);
        if (typeof document !== 'undefined') {
          if (typeof ResizeObserver !== 'undefined') {
            this.rootResizeObserver = new ResizeObserver(() => this.scheduleViewportSync());
            this.rootResizeObserver.observe(document.documentElement);
          }
          if (typeof MutationObserver !== 'undefined') {
            this.rootStyleObserver = new MutationObserver(() => this.syncViewportOutsideZone());
            this.rootStyleObserver.observe(document.documentElement, {
              attributes: true,
              attributeFilter: ['style'],
            });
          }
        }
      });

      this.destroyRef.onDestroy(() => {
        if (this.gesture) {
          this.detachGestureListeners(this.gesture);
          this.gesture = null;
        }
        this.rootResizeObserver?.disconnect();
        this.rootResizeObserver = null;
        this.rootStyleObserver?.disconnect();
        this.rootStyleObserver = null;
        if (this.viewportSyncFrame !== null) {
          cancelAnimationFrame(this.viewportSyncFrame);
          this.viewportSyncFrame = null;
        }
        window.removeEventListener('resize', this.onResize);
        window.visualViewport?.removeEventListener('resize', this.onResize);
      });
    }
  }

  resolveDisplayFrame(minimized: boolean, queueOpen: boolean): WindowBounds {
    const live = this.liveRect();
    if (live) return live;

    const base = minimized ? this.pillBounds() : this.expandedBounds();
    const vp = this.viewport();
    const margin = this.edgeMargin();
    const rightMargin = this.rightMargin();

    if (!queueOpen) {
      return {
        ...base,
        x: Math.max(margin, Math.min(base.x, vp.width - base.width - rightMargin)),
        y: Math.max(margin, Math.min(base.y, vp.height - base.height - margin)),
      };
    }

    const queueFootprint = this.readQueueFootprint(vp, margin);
    const safeRight = vp.width - queueFootprint - margin;
    if (base.x + base.width <= safeRight) return base;

    return {
      ...base,
      x: Math.max(margin, safeRight - base.width),
    };
  }

  applyPreset(preset: WindowPreset): void {
    this.syncViewport();
    const { width, height } = WINDOW_PRESETS[preset];
    this.anchored.update((cur) => ({ ...cur, version: STORAGE_VERSION, width, height }));
    this.saveAnchored();
  }

  resetPosition(): void {
    this.syncViewport();
    this.anchored.set(createDefaultAnchored(this.edgeMargin()));
    this.saveAnchored();
  }

  startGesture(
    event: PointerEvent,
    kind: GestureKind,
    minimized: boolean,
    queueOpen: boolean,
    liveRenderedWidth?: number,
  ): boolean {
    if (event.button !== 0 || this.gesture) return false;
    event.preventDefault();
    event.stopPropagation();

    this.syncViewport();
    if (minimized && typeof liveRenderedWidth === 'number' && liveRenderedWidth > 180) {
      this.setMeasuredPillWidth(liveRenderedWidth);
    }

    const target = event.currentTarget as HTMLElement;
    const startBounds = this.resolveDisplayFrame(minimized, queueOpen);

    this.gesture = {
      pointerId: event.pointerId,
      target,
      kind,
      minimized,
      moved: false,
      startX: event.clientX,
      startY: event.clientY,
      startBounds,
      latestBounds: startBounds,
      startAnchored: this.anchored(),
      pendingClientX: event.clientX,
      pendingClientY: event.clientY,
      rafId: null,
    };

    target.setPointerCapture(event.pointerId);
    this.ngZone.runOutsideAngular(() => {
      target.addEventListener('pointermove', this.onGestureMove, { passive: true });
      target.addEventListener('pointerup', this.onGestureEnd);
      target.addEventListener('pointercancel', this.onGestureCancel);
      target.addEventListener('lostpointercapture', this.onGestureCancel);
    });
    return true;
  }

  nudgeByKeyboard(event: KeyboardEvent, kind: GestureKind, minimized: boolean): boolean {
    const step = event.shiftKey ? 40 : 12;
    const dx = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
    const dy = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0;
    if (!dx && !dy) return false;

    event.preventDefault();
    this.syncViewport();
    const vp = this.viewport();
    const margin = this.edgeMargin();
    const rightMargin = this.rightMargin();

    if (kind === 'move' && minimized) {
      const pill = this.pillBounds();
      const next = this.constrainRect(
        { ...pill, x: pill.x + dx, y: pill.y + dy },
        vp,
        pill.width,
        this.pillHeight(),
        margin,
        rightMargin,
      );
      const cur = this.anchored();
      this.anchored.set(this.anchorFromRect(next, vp, cur.width, cur.height, margin, rightMargin));
      this.saveAnchored();
      return true;
    }

    const next = this.applyGesture(this.expandedBounds(), kind, dx, dy, vp, margin, rightMargin);
    this.anchored.set(this.anchorFromRect(next, vp, next.width, next.height, margin, rightMargin));
    this.saveAnchored();
    return true;
  }

  private scheduleViewportSync(): void {
    if (this.viewportSyncFrame !== null) return;
    this.viewportSyncFrame = requestAnimationFrame(() => {
      this.viewportSyncFrame = null;
      this.syncViewportOutsideZone();
    });
  }

  private syncViewportOutsideZone(): void {
    const next = this.readViewport();
    const cur = untracked(() => this.viewport());
    const nextFont = readRootFontPx();
    const curFont = untracked(() => this.rootFontPx());
    const vpChanged = next.width !== cur.width || next.height !== cur.height;
    const fontChanged = Math.abs(nextFont - curFont) >= 0.05;
    if (!vpChanged && !fontChanged) return;

    this.ngZone.run(() => {
      if (vpChanged) this.viewport.set(next);
      if (fontChanged) this.rootFontPx.set(nextFont);
    });
  }

  private syncViewport(): void {
    const next = this.readViewport();
    const cur = this.viewport();
    if (next.width !== cur.width || next.height !== cur.height) {
      this.viewport.set(next);
    }
    const nextFont = readRootFontPx();
    if (Math.abs(nextFont - this.rootFontPx()) >= 0.05) {
      this.rootFontPx.set(nextFont);
    }
  }

  private readQueueFootprint(vp: { width: number; height: number }, margin: number): number {
    if (typeof document !== 'undefined') {
      const drawer = document.querySelector<HTMLElement>('.queue-drawer');
      if (drawer) {
        const w = drawer.offsetWidth;
        if (w > 0) return w + margin;
      }
      const rootFont = this.rootFontPx();
      return Math.min(32 * rootFont, vp.width - 2 * rootFont) + margin;
    }
    return Math.min(512, vp.width - 32) + margin;
  }

  private detachGestureListeners(g: ActiveGesture): void {
    if (g.rafId !== null) {
      cancelAnimationFrame(g.rafId);
      g.rafId = null;
    }
    g.target.removeEventListener('pointermove', this.onGestureMove);
    g.target.removeEventListener('pointerup', this.onGestureEnd);
    g.target.removeEventListener('pointercancel', this.onGestureCancel);
    g.target.removeEventListener('lostpointercapture', this.onGestureCancel);
    if (g.target.hasPointerCapture(g.pointerId)) {
      g.target.releasePointerCapture(g.pointerId);
    }
  }

  private snapRect(
    rect: WindowBounds,
    vp: { width: number; height: number },
    margin: number,
    rightMargin: number,
  ): WindowBounds {
    let x = rect.x;
    let y = rect.y;
    const distRight = vp.width - (rect.x + rect.width);
    const distBottom = vp.height - (rect.y + rect.height);

    if (rect.x <= margin + SNAP_THRESHOLD) x = margin;
    else if (distRight <= rightMargin + SNAP_THRESHOLD) x = vp.width - rect.width - rightMargin;

    if (rect.y <= margin + SNAP_THRESHOLD) y = margin;
    else if (distBottom <= margin + SNAP_THRESHOLD) y = vp.height - rect.height - margin;

    return {
      ...rect,
      x: Math.max(margin, Math.min(x, vp.width - rect.width - rightMargin)),
      y: Math.max(margin, Math.min(y, vp.height - rect.height - margin)),
    };
  }

  private applyGesture(
    original: WindowBounds,
    kind: GestureKind,
    dx: number,
    dy: number,
    vp: { width: number; height: number },
    margin: number,
    rightMargin: number,
  ): WindowBounds {
    if (kind === 'move') {
      return this.constrainRect(
        { ...original, x: original.x + dx, y: original.y + dy },
        vp,
        MIN_WIDTH,
        MIN_HEIGHT,
        margin,
        rightMargin,
      );
    }

    const right = original.x + original.width;
    const bottom = original.y + original.height;
    const maxW = Math.max(0, vp.width - margin - rightMargin);
    const maxH = Math.max(0, vp.height - 2 * margin);
    const minW = Math.min(MIN_WIDTH, maxW);
    const minH = Math.min(MIN_HEIGHT, maxH);

    let x = original.x;
    let y = original.y;
    let width = original.width;
    let height = original.height;

    if (kind === 'se' || kind === 'ne') {
      width = Math.max(minW, Math.min(vp.width - rightMargin - x, original.width + dx));
    } else {
      width = Math.max(minW, Math.min(right - margin, original.width - dx));
      x = right - width;
    }

    if (kind === 'se' || kind === 'sw') {
      height = Math.max(minH, Math.min(vp.height - margin - y, original.height + dy));
    } else {
      height = Math.max(minH, Math.min(bottom - margin, original.height - dy));
      y = bottom - height;
    }

    return { x, y, width, height };
  }

  private anchorFromRect(
    rect: WindowBounds,
    vp: { width: number; height: number },
    expandedWidth: number,
    expandedHeight: number,
    margin: number,
    rightMargin: number,
  ): AnchoredBounds {
    const distLeft = Math.max(margin, rect.x);
    const distRight = Math.max(rightMargin, vp.width - (rect.x + rect.width));
    const distTop = Math.max(margin, rect.y);
    const distBottom = Math.max(margin, vp.height - (rect.y + rect.height));

    const anchorX: 'left' | 'right' = distRight <= distLeft ? 'right' : 'left';
    const anchorY: 'top' | 'bottom' = distBottom <= distTop ? 'bottom' : 'top';
    const offsetX = anchorX === 'left' ? distLeft : distRight;
    const offsetY = anchorY === 'top' ? distTop : distBottom;

    const travelX = Math.max(1, vp.width - rect.width - margin - rightMargin);
    const travelY = Math.max(1, vp.height - rect.height - 2 * margin);

    return {
      version: STORAGE_VERSION,
      anchorX,
      anchorY,
      offsetX,
      offsetY,
      ratioX: Math.max(0, Math.min(1, (rect.x - margin) / travelX)),
      ratioY: Math.max(0, Math.min(1, (rect.y - margin) / travelY)),
      pinnedX: offsetX <= EDGE_PIN_THRESHOLD,
      pinnedY: offsetY <= EDGE_PIN_THRESHOLD,
      width: expandedWidth,
      height: expandedHeight,
    };
  }

  private resolveBoundsForSize(
    a: AnchoredBounds,
    vp: { width: number; height: number },
    width: number,
    height: number,
    margin: number,
    rightMargin: number,
  ): WindowBounds {
    const travelX = Math.max(0, vp.width - width - margin - rightMargin);
    const travelY = Math.max(0, vp.height - height - 2 * margin);

    const rawX = a.pinnedX
      ? a.anchorX === 'right'
        ? vp.width - width - Math.max(rightMargin, a.offsetX)
        : Math.max(margin, a.offsetX)
      : margin + a.ratioX * travelX;

    const rawY = a.pinnedY
      ? a.anchorY === 'bottom'
        ? vp.height - height - Math.max(margin, a.offsetY)
        : Math.max(margin, a.offsetY)
      : margin + a.ratioY * travelY;

    return {
      width,
      height,
      x: Math.max(margin, Math.min(rawX, vp.width - width - rightMargin)),
      y: Math.max(margin, Math.min(rawY, vp.height - height - margin)),
    };
  }

  private constrainRect(
    rect: WindowBounds,
    vp: { width: number; height: number },
    minW: number,
    minH: number,
    margin: number,
    rightMargin: number,
  ): WindowBounds {
    const maxW = Math.max(0, vp.width - margin - rightMargin);
    const maxH = Math.max(0, vp.height - 2 * margin);
    const width = Math.min(maxW, Math.max(Math.min(minW, maxW), rect.width));
    const height = Math.min(maxH, Math.max(Math.min(minH, maxH), rect.height));
    return {
      width,
      height,
      x: Math.max(margin, Math.min(rect.x, vp.width - width - rightMargin)),
      y: Math.max(margin, Math.min(rect.y, vp.height - height - margin)),
    };
  }

  private readViewport(): { width: number; height: number } {
    if (typeof window === 'undefined') return { width: 1280, height: 720 };
    const docW = typeof document !== 'undefined' ? document.documentElement.clientWidth : 0;
    const docH = typeof document !== 'undefined' ? document.documentElement.clientHeight : 0;
    const vvW = window.visualViewport?.width ?? window.innerWidth;
    const vvH = window.visualViewport?.height ?? window.innerHeight;
    const width = Math.floor(docW > 0 ? Math.min(docW, vvW) : vvW);
    const height = Math.floor(docH > 0 ? Math.min(docH, vvH) : vvH);
    return { width, height };
  }

  private loadAnchored(): AnchoredBounds {
    const margin = readEdgeMarginPx();
    const rightMargin = readRightMarginPx(margin);
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return createDefaultAnchored(margin);
      const v = JSON.parse(raw) as Partial<AnchoredBounds & WindowBounds>;
      if (
        (v.anchorX === 'left' || v.anchorX === 'right') &&
        (v.anchorY === 'top' || v.anchorY === 'bottom') &&
        typeof v.offsetX === 'number' &&
        Number.isFinite(v.offsetX) &&
        typeof v.offsetY === 'number' &&
        Number.isFinite(v.offsetY) &&
        typeof v.width === 'number' &&
        Number.isFinite(v.width) &&
        v.width > 0 &&
        typeof v.height === 'number' &&
        Number.isFinite(v.height) &&
        v.height > 0
      ) {
        const pinnedX = typeof v.pinnedX === 'boolean' ? v.pinnedX : true;
        const pinnedY = typeof v.pinnedY === 'boolean' ? v.pinnedY : true;
        const needsMarginMigration = (v.version ?? 1) < STORAGE_VERSION;
        const baseOffsetX =
          needsMarginMigration && pinnedX && v.offsetX <= 24 ? rightMargin : v.offsetX;
        const offsetX =
          v.anchorX === 'right' ? Math.max(rightMargin, baseOffsetX) : Math.max(margin, baseOffsetX);
        const offsetY =
          needsMarginMigration && pinnedY && v.offsetY <= 24
            ? margin
            : Math.max(margin, v.offsetY);

        const loaded: AnchoredBounds = {
          version: STORAGE_VERSION,
          anchorX: v.anchorX,
          anchorY: v.anchorY,
          offsetX,
          offsetY,
          ratioX: typeof v.ratioX === 'number' && Number.isFinite(v.ratioX) ? v.ratioX : 1,
          ratioY: typeof v.ratioY === 'number' && Number.isFinite(v.ratioY) ? v.ratioY : 1,
          pinnedX,
          pinnedY,
          width: v.width,
          height: v.height,
        };
        if (needsMarginMigration) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(loaded));
        }
        return loaded;
      }
      if (
        typeof v.x === 'number' &&
        Number.isFinite(v.x) &&
        typeof v.y === 'number' &&
        Number.isFinite(v.y) &&
        typeof v.width === 'number' &&
        Number.isFinite(v.width) &&
        v.width > 0 &&
        typeof v.height === 'number' &&
        Number.isFinite(v.height) &&
        v.height > 0
      ) {
        return this.anchorFromRect(
          { x: v.x, y: v.y, width: v.width, height: v.height },
          this.readViewport(),
          v.width,
          v.height,
          margin,
          rightMargin,
        );
      }
    } catch (error) {
      console.warn('Could not load mini lyrics position:', error);
    }
    return createDefaultAnchored(margin);
  }

  private saveAnchored(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.anchored()));
    } catch (error) {
      console.warn('Could not save mini lyrics position:', error);
      this.toast.error('Could not save mini lyrics layout.');
    }
  }
}