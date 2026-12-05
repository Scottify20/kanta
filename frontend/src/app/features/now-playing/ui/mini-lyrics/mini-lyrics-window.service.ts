import { DestroyRef, Injectable, NgZone, computed, inject, signal } from '@angular/core';

import { ToastService } from '../../../../shared/services/toast.service';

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

function readEdgeMarginPx(): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 14;
  const rootFont = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return Math.round(rootFont * EDGE_MARGIN_REM);
}

function createDefaultAnchored(margin = readEdgeMarginPx()): AnchoredBounds {
  return {
    version: STORAGE_VERSION,
    anchorX: 'right',
    anchorY: 'bottom',
    offsetX: margin,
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
  readonly edgeMargin = computed(() => {
    this.viewport();
    return readEdgeMarginPx();
  });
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
    const maxW = Math.max(0, vp.width - 2 * margin);
    const maxH = Math.max(0, vp.height - 2 * margin);
    const width = Math.min(maxW, Math.max(Math.min(MIN_WIDTH, maxW), a.width));
    const height = Math.min(maxH, Math.max(Math.min(MIN_HEIGHT, maxH), a.height));
    return this.resolveBoundsForSize(a, vp, width, height, margin);
  });

  readonly pillBounds = computed<WindowBounds>(() => {
    const a = this.anchored();
    const vp = this.viewport();
    const margin = this.edgeMargin();
    const maxW = Math.max(220, vp.width - 2 * margin);
    const targetW = this.measuredPillWidth() ?? PILL_WIDTH;
    const width = Math.min(maxW, Math.max(220, targetW));
    return this.resolveBoundsForSize(a, vp, width, PILL_HEIGHT, margin);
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

  private readonly onResize = (): void => {
    this.viewport.set(this.readViewport());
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
      const vp = this.viewport();
      const margin = this.edgeMargin();
      const next = active.minimized
        ? this.constrainRect(
            { ...active.startBounds, x: active.startBounds.x + dx, y: active.startBounds.y + dy },
            vp,
            active.startBounds.width,
            PILL_HEIGHT,
            margin,
          )
        : this.applyGesture(active.startBounds, active.kind, dx, dy, vp, margin);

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
      if (moved) {
        const vp = this.viewport();
        const margin = this.edgeMargin();
        const snapped = wasMove ? this.snapRect(finalBounds, vp, margin) : finalBounds;
        const expandedW = g.minimized ? startAnchored.width : snapped.width;
        const expandedH = g.minimized ? startAnchored.height : snapped.height;
        this.anchored.set(this.anchorFromRect(snapped, vp, expandedW, expandedH, margin));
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
      window.addEventListener('resize', this.onResize, { passive: true });
      window.visualViewport?.addEventListener('resize', this.onResize);
      this.destroyRef.onDestroy(() => {
        if (this.gesture) {
          this.detachGestureListeners(this.gesture);
          this.gesture = null;
        }
        window.removeEventListener('resize', this.onResize);
        window.visualViewport?.removeEventListener('resize', this.onResize);
      });
    }
  }

  /** Returns live drag/resize rect directly during interaction; shifts clear of Queue otherwise. */
  resolveDisplayFrame(minimized: boolean, queueOpen: boolean): WindowBounds {
    const live = this.liveRect();
    if (live) return live;

    const base = minimized ? this.pillBounds() : this.expandedBounds();
    if (!queueOpen) return base;

    const vp = this.viewport();
    const margin = this.edgeMargin();
    const queueFootprint = this.readQueueFootprint(vp, margin);
    const safeRight = vp.width - queueFootprint - margin;
    if (base.x + base.width <= safeRight) return base;

    return {
      ...base,
      x: Math.max(margin, safeRight - base.width),
    };
  }

  applyPreset(preset: WindowPreset): void {
    const { width, height } = WINDOW_PRESETS[preset];
    this.anchored.update((cur) => ({ ...cur, version: STORAGE_VERSION, width, height }));
    this.saveAnchored();
  }

  resetPosition(): void {
    this.anchored.set(createDefaultAnchored(this.edgeMargin()));
    this.saveAnchored();
  }

  startGesture(
    event: PointerEvent,
    kind: GestureKind,
    minimized: boolean,
    queueOpen: boolean,
  ): boolean {
    if (event.button !== 0 || this.gesture) return false;
    event.preventDefault();
    event.stopPropagation();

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
    const vp = this.viewport();
    const margin = this.edgeMargin();

    if (kind === 'move' && minimized) {
      const pill = this.pillBounds();
      const next = this.constrainRect(
        { ...pill, x: pill.x + dx, y: pill.y + dy },
        vp,
        pill.width,
        PILL_HEIGHT,
        margin,
      );
      const cur = this.anchored();
      this.anchored.set(this.anchorFromRect(next, vp, cur.width, cur.height, margin));
      this.saveAnchored();
      return true;
    }

    const next = this.applyGesture(this.expandedBounds(), kind, dx, dy, vp, margin);
    this.anchored.set(this.anchorFromRect(next, vp, next.width, next.height, margin));
    this.saveAnchored();
    return true;
  }

  private readQueueFootprint(vp: { width: number; height: number }, margin: number): number {
    if (typeof document !== 'undefined') {
      const drawer = document.querySelector<HTMLElement>('.queue-drawer');
      if (drawer) {
        const w = drawer.offsetWidth;
        if (w > 0) return w + margin;
      }
      const rootFont = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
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
  ): WindowBounds {
    let x = rect.x;
    let y = rect.y;
    const distRight = vp.width - (rect.x + rect.width);
    const distBottom = vp.height - (rect.y + rect.height);

    if (rect.x <= margin + SNAP_THRESHOLD) x = margin;
    else if (distRight <= margin + SNAP_THRESHOLD) x = vp.width - rect.width - margin;

    if (rect.y <= margin + SNAP_THRESHOLD) y = margin;
    else if (distBottom <= margin + SNAP_THRESHOLD) y = vp.height - rect.height - margin;

    return { ...rect, x, y };
  }

  private applyGesture(
    original: WindowBounds,
    kind: GestureKind,
    dx: number,
    dy: number,
    vp: { width: number; height: number },
    margin: number,
  ): WindowBounds {
    if (kind === 'move') {
      return this.constrainRect(
        { ...original, x: original.x + dx, y: original.y + dy },
        vp,
        MIN_WIDTH,
        MIN_HEIGHT,
        margin,
      );
    }

    const right = original.x + original.width;
    const bottom = original.y + original.height;
    const maxW = Math.max(0, vp.width - 2 * margin);
    const maxH = Math.max(0, vp.height - 2 * margin);
    const minW = Math.min(MIN_WIDTH, maxW);
    const minH = Math.min(MIN_HEIGHT, maxH);

    let x = original.x;
    let y = original.y;
    let width = original.width;
    let height = original.height;

    if (kind === 'se' || kind === 'ne') {
      width = Math.max(minW, Math.min(vp.width - margin - x, original.width + dx));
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
  ): AnchoredBounds {
    const distLeft = Math.max(margin, rect.x);
    const distRight = Math.max(margin, vp.width - (rect.x + rect.width));
    const distTop = Math.max(margin, rect.y);
    const distBottom = Math.max(margin, vp.height - (rect.y + rect.height));

    const anchorX: 'left' | 'right' = distRight <= distLeft ? 'right' : 'left';
    const anchorY: 'top' | 'bottom' = distBottom <= distTop ? 'bottom' : 'top';
    const offsetX = anchorX === 'left' ? distLeft : distRight;
    const offsetY = anchorY === 'top' ? distTop : distBottom;

    const travelX = Math.max(1, vp.width - rect.width - 2 * margin);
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

  /** Unified resolver used by both pillBounds and expandedBounds to eliminate center/edge jumps. */
  private resolveBoundsForSize(
    a: AnchoredBounds,
    vp: { width: number; height: number },
    width: number,
    height: number,
    margin: number,
  ): WindowBounds {
    const travelX = Math.max(0, vp.width - width - 2 * margin);
    const travelY = Math.max(0, vp.height - height - 2 * margin);

    const rawX = a.pinnedX
      ? a.anchorX === 'right'
        ? vp.width - width - a.offsetX
        : a.offsetX
      : margin + a.ratioX * travelX;

    const rawY = a.pinnedY
      ? a.anchorY === 'bottom'
        ? vp.height - height - a.offsetY
        : a.offsetY
      : margin + a.ratioY * travelY;

    return {
      width,
      height,
      x: Math.max(margin, Math.min(rawX, vp.width - width - margin)),
      y: Math.max(margin, Math.min(rawY, vp.height - height - margin)),
    };
  }

  private constrainRect(
    rect: WindowBounds,
    vp: { width: number; height: number },
    minW: number,
    minH: number,
    margin: number,
  ): WindowBounds {
    const maxW = Math.max(0, vp.width - 2 * margin);
    const maxH = Math.max(0, vp.height - 2 * margin);
    const width = Math.min(maxW, Math.max(Math.min(minW, maxW), rect.width));
    const height = Math.min(maxH, Math.max(Math.min(minH, maxH), rect.height));
    return {
      width,
      height,
      x: Math.max(margin, Math.min(rect.x, vp.width - width - margin)),
      y: Math.max(margin, Math.min(rect.y, vp.height - height - margin)),
    };
  }

  private readViewport(): { width: number; height: number } {
    if (typeof window === 'undefined') return { width: 1280, height: 720 };
    return {
      width: Math.round(window.visualViewport?.width ?? window.innerWidth),
      height: Math.round(window.visualViewport?.height ?? window.innerHeight),
    };
  }

  private loadAnchored(): AnchoredBounds {
    const margin = readEdgeMarginPx();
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
        const offsetX = needsMarginMigration && pinnedX && v.offsetX <= 24 ? margin : v.offsetX;
        const offsetY = needsMarginMigration && pinnedY && v.offsetY <= 24 ? margin : v.offsetY;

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