export interface EdgeRevealOptions {
  edge: 'left' | 'right';
  isOpen: () => boolean;
  isSuppressed: () => boolean;
  getTabElement?: () => HTMLElement | null;
  onApproachChange?: (approaching: boolean) => void;
  onTrigger: () => void;
}

const FAST_PUSH_DELAY_MS = 45;
const DWELL_DELAY_MS = 145;
const FAST_VELOCITY_PX_MS = 0.28;
/** Middle 50% of viewport height (25%–75%) keeps top & bottom chrome clear. */
const VERTICAL_BAND_START = 0.25;
const VERTICAL_BAND_END = 0.75;

export class EdgeRevealDetector {
  private lastX: number | null = null;
  private lastY: number | null = null;
  private lastTime = 0;
  private approaching = false;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingKind: 'fast' | 'dwell' | null = null;
  private active = false;
  private vw = 0;
  private vh = 0;

  constructor(private readonly options: EdgeRevealOptions) {}

  attach(): void {
    if (this.active || typeof document === 'undefined') return;
    this.active = true;
    this.updateViewport();
    document.addEventListener('pointermove', this.onPointerMove, { passive: true });
    document.documentElement.addEventListener('mouseleave', this.onWindowLeave);
    window.addEventListener('resize', this.updateViewport, { passive: true });
  }

  destroy(): void {
    if (!this.active) return;
    this.active = false;
    this.reset();
    document.removeEventListener('pointermove', this.onPointerMove);
    document.documentElement.removeEventListener('mouseleave', this.onWindowLeave);
    window.removeEventListener('resize', this.updateViewport);
  }

  private readonly updateViewport = (): void => {
    this.vw = window.innerWidth;
    this.vh = window.innerHeight;
  };

  reset(): void {
    this.clearTimer();
    this.setApproaching(false);
    this.lastX = null;
    this.lastY = null;
    this.lastTime = 0;
  }

  private readonly onWindowLeave = (): void => {
    this.clearTimer();
    this.setApproaching(false);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;

    const vw = this.vw || window.innerWidth;
    const vh = this.vh || window.innerHeight;
    const wide = vw >= 2200;
    const glowZone = wide ? 88 : 64;
    const dist = this.options.edge === 'left' ? event.clientX : vw - event.clientX;
    const inVerticalBand =
      event.clientY >= vh * VERTICAL_BAND_START && event.clientY <= vh * VERTICAL_BAND_END;

    // Fast geometric early exit: skip DOM queries & suppression checks away from the edge.
    if (!this.approaching && (!inVerticalBand || dist > glowZone)) {
      this.lastX = event.clientX;
      this.lastY = event.clientY;
      return;
    }

    const now = performance.now();
    const prevX = this.lastX;
    const prevY = this.lastY;
    const prevTime = this.lastTime;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.lastTime = now;

    // Suppress while already open, suppressed (drag/scrollbar/popup), or holding mouse buttons.
    if (this.options.isOpen() || this.options.isSuppressed() || event.buttons !== 0) {
      this.clearTimer();
      this.setApproaching(false);
      return;
    }

    const slamZone = wide ? 10 : 7;
    const dwellZone = wide ? 24 : 18;
    const overTab = dist <= glowZone * 1.4 && this.isOverTab(event.clientX, event.clientY);

    this.setApproaching((inVerticalBand && dist <= glowZone) || overTab);

    if ((!inVerticalBand || dist > dwellZone) && !overTab) {
      this.clearTimer();
      return;
    }

    // Compute motion vector & horizontal velocity toward this edge.
    const dt = prevTime > 0 ? Math.max(1, now - prevTime) : 16;
    const dx = prevX !== null ? event.clientX - prevX : 0;
    const dy = prevY !== null ? event.clientY - prevY : 0;
    const towardEdge = this.options.edge === 'left' ? -dx : dx;
    const vxToward = towardEdge / dt;

    // Ignore vertical scrolling or grazing vertically near the screen edge.
    const movingVertically = Math.abs(dy) > Math.max(4, Math.abs(dx) * 1.35);
    if (movingVertically && !overTab) {
      this.clearTimer();
      return;
    }

    // Moving clearly away from the edge cancels any pending trigger.
    if (towardEdge < -2 && !overTab) {
      this.clearTimer();
      return;
    }

    // Deliberate push into the edge opens crisply; gentle hover uses a brief dwell.
    const isFastPush =
      (dist <= slamZone && vxToward >= FAST_VELOCITY_PX_MS && towardEdge >= 2) ||
      (overTab && vxToward >= FAST_VELOCITY_PX_MS * 0.8);

    if (isFastPush) {
      if (this.pendingKind !== 'fast') {
        this.scheduleTrigger('fast', FAST_PUSH_DELAY_MS);
      }
    } else if (!this.pendingTimer) {
      this.scheduleTrigger('dwell', DWELL_DELAY_MS);
    }
  };

  private isOverTab(x: number, y: number): boolean {
    const tab = this.options.getTabElement?.();
    if (!tab) return false;
    const rect = tab.getBoundingClientRect();
    return x >= rect.left - 4 && x <= rect.right + 4 && y >= rect.top - 4 && y <= rect.bottom + 4;
  }

  private scheduleTrigger(kind: 'fast' | 'dwell', delayMs: number): void {
    this.clearTimer();
    this.pendingKind = kind;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      this.pendingKind = null;
      if (this.options.isOpen() || this.options.isSuppressed()) return;
      this.setApproaching(false);
      this.options.onTrigger();
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.pendingKind = null;
  }

  private setApproaching(next: boolean): void {
    if (this.approaching === next) return;
    this.approaching = next;
    this.options.onApproachChange?.(next);
  }
}