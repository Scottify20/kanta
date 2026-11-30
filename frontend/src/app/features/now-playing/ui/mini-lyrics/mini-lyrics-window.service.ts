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
const MARGIN = 20;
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

const DEFAULT_ANCHORED: AnchoredBounds = {
  anchorX: 'right',
  anchorY: 'bottom',
  offsetX: MARGIN,
  offsetY: MARGIN,
  ratioX: 1,
  ratioY: 1,
  pinnedX: true,
  pinnedY: true,
  width: WINDOW_PRESETS.standard.width,
  height: WINDOW_PRESETS.standard.height,
};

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
    const maxW = Math.max(0, vp.width - 2 * MARGIN);
    const maxH = Math.max(0, vp.height - 2 * MARGIN);
    const width = Math.min(maxW, Math.max(Math.min(MIN_WIDTH, maxW), a.width));
    const height = Math.min(maxH, Math.max(Math.min(MIN_HEIGHT, maxH), a.height));
    return this.resolveBoundsForSize(a, vp, width, height);
  });

  readonly pillBounds = computed<WindowBounds>(() => {
    const a = this.anchored();
    const vp = this.viewport();
    const maxW = Math.max(220, vp.width - 2 * MARGIN);
    const targetW = this.measuredPillWidth() ?? PILL_WIDTH;
    const width = Math.min(maxW, Math.max(220, targetW));
    return this.resolveBoundsForSize(a, vp, width, PILL_HEIGHT);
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
      const next = active.minimized
        ? this.constrainRect(
            { ...active.startBounds, x: active.startBounds.x + dx, y: active.startBounds.y + dy },
            vp,
            active.startBounds.width,
            PILL_HEIGHT,
          )
        : this.applyGesture(active.startBounds, active.kind, dx, dy, vp);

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
        const snapped = wasMove ? this.snapRect(finalBounds, vp) : finalBounds;
        const expandedW = g.minimized ? startAnchored.width : snapped.width;
        const expandedH = g.minimized ? startAnchored.height : snapped.height;
        this.anchored.set(this.anchorFromRect(snapped, vp, expandedW, expandedH));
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
    const queueWidth = Math.min(544, vp.width * 0.9);
    const safeRight = vp.width - queueWidth - MARGIN;
    if (base.x + base.width <= safeRight) return base;

    return {
      ...base,
      x: Math.max(MARGIN, safeRight - base.width),
    };
  }

  applyPreset(preset: WindowPreset): void {
    const { width, height } = WINDOW_PRESETS[preset];
    this.anchored.update((cur) => ({ ...cur, width, height }));
    this.saveAnchored();
  }

  resetPosition(): void {
    this.anchored.set(DEFAULT_ANCHORED);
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

    if (kind === 'move' && minimized) {
      const pill = this.pillBounds();
      const next = this.constrainRect(
        { ...pill, x: pill.x + dx, y: pill.y + dy },
        vp,
        pill.width,
        PILL_HEIGHT,
      );
      const cur = this.anchored();
      this.anchored.set(this.anchorFromRect(next, vp, cur.width, cur.height));
      this.saveAnchored();
      return true;
    }

    const next = this.applyGesture(this.expandedBounds(), kind, dx, dy, vp);
    this.anchored.set(this.anchorFromRect(next, vp, next.width, next.height));
    this.saveAnchored();
    return true;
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

  private snapRect(rect: WindowBounds, vp: { width: number; height: number }): WindowBounds {
    let x = rect.x;
    let y = rect.y;
    const distRight = vp.width - (rect.x + rect.width);
    const distBottom = vp.height - (rect.y + rect.height);

    if (rect.x <= MARGIN + SNAP_THRESHOLD) x = MARGIN;
    else if (distRight <= MARGIN + SNAP_THRESHOLD) x = vp.width - rect.width - MARGIN;

    if (rect.y <= MARGIN + SNAP_THRESHOLD) y = MARGIN;
    else if (distBottom <= MARGIN + SNAP_THRESHOLD) y = vp.height - rect.height - MARGIN;

    return { ...rect, x, y };
  }

  private applyGesture(
    original: WindowBounds,
    kind: GestureKind,
    dx: number,
    dy: number,
    vp: { width: number; height: number },
  ): WindowBounds {
    if (kind === 'move') {
      return this.constrainRect(
        { ...original, x: original.x + dx, y: original.y + dy },
        vp,
        MIN_WIDTH,
        MIN_HEIGHT,
      );
    }

    const right = original.x + original.width;
    const bottom = original.y + original.height;
    const maxW = Math.max(0, vp.width - 2 * MARGIN);
    const maxH = Math.max(0, vp.height - 2 * MARGIN);
    const minW = Math.min(MIN_WIDTH, maxW);
    const minH = Math.min(MIN_HEIGHT, maxH);

    let x = original.x;
    let y = original.y;
    let width = original.width;
    let height = original.height;

    if (kind === 'se' || kind === 'ne') {
      width = Math.max(minW, Math.min(vp.width - MARGIN - x, original.width + dx));
    } else {
      width = Math.max(minW, Math.min(right - MARGIN, original.width - dx));
      x = right - width;
    }

    if (kind === 'se' || kind === 'sw') {
      height = Math.max(minH, Math.min(vp.height - MARGIN - y, original.height + dy));
    } else {
      height = Math.max(minH, Math.min(bottom - MARGIN, original.height - dy));
      y = bottom - height;
    }

    return { x, y, width, height };
  }

  private anchorFromRect(
    rect: WindowBounds,
    vp: { width: number; height: number },
    expandedWidth: number,
    expandedHeight: number,
  ): AnchoredBounds {
    const distLeft = Math.max(MARGIN, rect.x);
    const distRight = Math.max(MARGIN, vp.width - (rect.x + rect.width));
    const distTop = Math.max(MARGIN, rect.y);
    const distBottom = Math.max(MARGIN, vp.height - (rect.y + rect.height));

    const anchorX: 'left' | 'right' = distRight <= distLeft ? 'right' : 'left';
    const anchorY: 'top' | 'bottom' = distBottom <= distTop ? 'bottom' : 'top';
    const offsetX = anchorX === 'left' ? distLeft : distRight;
    const offsetY = anchorY === 'top' ? distTop : distBottom;

    const travelX = Math.max(1, vp.width - rect.width - 2 * MARGIN);
    const travelY = Math.max(1, vp.height - rect.height - 2 * MARGIN);

    return {
      anchorX,
      anchorY,
      offsetX,
      offsetY,
      ratioX: Math.max(0, Math.min(1, (rect.x - MARGIN) / travelX)),
      ratioY: Math.max(0, Math.min(1, (rect.y - MARGIN) / travelY)),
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
  ): WindowBounds {
    const travelX = Math.max(0, vp.width - width - 2 * MARGIN);
    const travelY = Math.max(0, vp.height - height - 2 * MARGIN);

    const rawX = a.pinnedX
      ? a.anchorX === 'right'
        ? vp.width - width - a.offsetX
        : a.offsetX
      : MARGIN + a.ratioX * travelX;

    const rawY = a.pinnedY
      ? a.anchorY === 'bottom'
        ? vp.height - height - a.offsetY
        : a.offsetY
      : MARGIN + a.ratioY * travelY;

    return {
      width,
      height,
      x: Math.max(MARGIN, Math.min(rawX, vp.width - width - MARGIN)),
      y: Math.max(MARGIN, Math.min(rawY, vp.height - height - MARGIN)),
    };
  }

  private constrainRect(
    rect: WindowBounds,
    vp: { width: number; height: number },
    minW: number,
    minH: number,
  ): WindowBounds {
    const maxW = Math.max(0, vp.width - 2 * MARGIN);
    const maxH = Math.max(0, vp.height - 2 * MARGIN);
    const width = Math.min(maxW, Math.max(Math.min(minW, maxW), rect.width));
    const height = Math.min(maxH, Math.max(Math.min(minH, maxH), rect.height));
    return {
      width,
      height,
      x: Math.max(MARGIN, Math.min(rect.x, vp.width - width - MARGIN)),
      y: Math.max(MARGIN, Math.min(rect.y, vp.height - height - MARGIN)),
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
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return DEFAULT_ANCHORED;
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
        return {
          anchorX: v.anchorX,
          anchorY: v.anchorY,
          offsetX: v.offsetX,
          offsetY: v.offsetY,
          ratioX: typeof v.ratioX === 'number' && Number.isFinite(v.ratioX) ? v.ratioX : 1,
          ratioY: typeof v.ratioY === 'number' && Number.isFinite(v.ratioY) ? v.ratioY : 1,
          pinnedX: typeof v.pinnedX === 'boolean' ? v.pinnedX : true,
          pinnedY: typeof v.pinnedY === 'boolean' ? v.pinnedY : true,
          width: v.width,
          height: v.height,
        };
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
        );
      }
    } catch (error) {
      console.warn('Could not load mini lyrics position:', error);
    }
    return DEFAULT_ANCHORED;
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