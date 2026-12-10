import { DOCUMENT } from '@angular/common';
import { Injectable, inject, signal } from '@angular/core';

const MIN_THUMB = 30;
const TRACK_INSET = 8;
const GUTTER_PROXIMITY_PX = 26;
const IDLE_HIDE_MS = 680;

@Injectable({ providedIn: 'root' })
export class OverlayScrollbarService {
  private readonly doc = inject(DOCUMENT);

  readonly dragging = signal(false);

  private layer: HTMLElement | null = null;
  private trackEl: HTMLElement | null = null;
  private thumb: HTMLElement | null = null;
  private target: HTMLElement | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private frame = 0;
  private dragPointerId: number | null = null;
  private dragStartY = 0;
  private dragStartScroll = 0;
  private thumbHovered = false;

  constructor() {
    const win = this.doc.defaultView;
    if (!win || typeof win.requestAnimationFrame !== 'function') return;

    this.layer = this.doc.createElement('div');
    this.layer.className = 'kanta-overlay-scrollbar';

    this.trackEl = this.doc.createElement('div');
    this.trackEl.className = 'kanta-overlay-scrollbar-track';

    this.thumb = this.doc.createElement('div');
    this.thumb.className = 'kanta-overlay-scrollbar-thumb';

    this.layer.appendChild(this.trackEl);
    this.layer.appendChild(this.thumb);
    this.doc.body.appendChild(this.layer);

    this.doc.addEventListener('pointermove', (event) => this.onPointerMove(event), {
      capture: true,
      passive: true,
    });
    this.doc.addEventListener('scroll', (event) => this.onScroll(event), true);
    win.addEventListener('resize', () => this.update());

    this.thumb.addEventListener('pointerdown', (event) => this.startDrag(event));
    this.thumb.addEventListener('pointermove', (event) => this.moveDrag(event));
    this.thumb.addEventListener('pointerup', (event) => this.endDrag(event));
    this.thumb.addEventListener('pointercancel', (event) => this.endDrag(event));
    this.thumb.addEventListener('lostpointercapture', (event) => this.endDrag(event));
    this.thumb.addEventListener('pointerenter', () => {
      this.thumbHovered = true;
      this.trackEl?.classList.add('active');
      this.cancelHide();
    });
    this.thumb.addEventListener('pointerleave', () => {
      this.thumbHovered = false;
      if (this.dragPointerId === null) {
        this.trackEl?.classList.remove('active');
        this.scheduleHide();
      }
    });
  }

  isScrollbarInside(node: Element, selector: string): boolean {
    return !!this.layer?.contains(node) && !!this.target?.closest(selector);
  }

  private onPointerMove(event: PointerEvent): void {
    if (this.dragPointerId !== null || this.thumbHovered) return;
    const node = event.target as Node | null;
    if (!node || (this.layer && this.layer.contains(node))) return;

    const scroller = this.findScrollable(node instanceof HTMLElement ? node : node.parentElement);
    if (!scroller) return;

    const rect = scroller.getBoundingClientRect();
    const distFromRight = rect.right - event.clientX;
    if (distFromRight >= 0 && distFromRight <= GUTTER_PROXIMITY_PX) {
      this.target = scroller;
      this.update();
      this.scheduleHide();
    }
  }

  private onScroll(event: Event): void {
    const el = event.target;
    if (!(el instanceof HTMLElement) || (this.layer && this.layer.contains(el))) return;
    if (this.dragPointerId !== null && el !== this.target) return;
    if (el !== this.target) {
      if (!this.isScrollable(el)) return;
      this.target = el;
    }
    this.update();
    this.scheduleHide();
  }

  private findScrollable(start: HTMLElement | null): HTMLElement | null {
    for (
      let el = start;
      el && el !== this.doc.body && el !== this.doc.documentElement;
      el = el.parentElement
    ) {
      if (this.isScrollable(el)) return el;
    }
    return null;
  }

  private isScrollable(el: HTMLElement): boolean {
    if (el.scrollHeight <= el.clientHeight + 2) return false;
    const style = getComputedStyle(el);
    if (style.getPropertyValue('--no-overlay-scrollbar').trim()) return false;
    if (style.pointerEvents === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const overflow = style.overflowY;
    return overflow === 'auto' || overflow === 'scroll';
  }

  private update(): void {
    const { target, thumb, trackEl } = this;
    if (!thumb || !trackEl) return;
    if (!target || !target.isConnected || target.scrollHeight <= target.clientHeight + 2) {
      this.cancelDrag();
      this.hide();
      return;
    }

    const rect = target.getBoundingClientRect();
    const view = this.doc.defaultView;
    if (
      rect.width < 48 ||
      rect.height < 48 ||
      target.closest('[inert]') ||
      (view &&
        (rect.right <= 0 ||
          rect.left >= view.innerWidth ||
          rect.bottom <= 0 ||
          rect.top >= view.innerHeight))
    ) {
      this.cancelDrag();
      this.target = null;
      this.hide();
      return;
    }

    const trackTop = rect.top + target.clientTop;
    const trackHeight = target.clientHeight;
    const usableHeight = Math.max(MIN_THUMB, trackHeight - TRACK_INSET * 2);
    const ratio = target.clientHeight / target.scrollHeight;
    const thumbHeight = Math.min(usableHeight, Math.max(MIN_THUMB, usableHeight * ratio));
    const maxScroll = target.scrollHeight - target.clientHeight;
    const top =
      trackTop +
      TRACK_INSET +
      (maxScroll ? (target.scrollTop / maxScroll) * (usableHeight - thumbHeight) : 0);
    const x = Math.round(rect.left + target.clientLeft + target.clientWidth - 14);

    trackEl.style.height = `${Math.round(trackHeight)}px`;
    trackEl.style.transform = `translate3d(${x}px, ${Math.round(trackTop)}px, 0)`;

    thumb.style.height = `${Math.round(thumbHeight)}px`;
    thumb.style.transform = `translate3d(${x}px, ${Math.round(top)}px, 0)`;
    thumb.classList.add('visible');

    if (this.thumbHovered || this.dragPointerId !== null) {
      trackEl.classList.add('active');
    }

    this.track();
  }

  private track(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.thumb?.classList.contains('visible')) this.update();
    });
  }

  private hide(): void {
    this.cancelHide();
    if (this.dragPointerId === null) {
      this.thumb?.classList.remove('visible');
      this.trackEl?.classList.remove('active');
    }
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  }

  private scheduleHide(): void {
    this.cancelHide();
    this.hideTimer = setTimeout(() => {
      if (this.dragPointerId === null && !this.thumbHovered) this.hide();
    }, IDLE_HIDE_MS);
  }

  private cancelHide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private startDrag(event: PointerEvent): void {
    if (!this.target || !this.thumb || this.dragPointerId !== null || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.dragPointerId = event.pointerId;
    this.dragStartY = event.clientY;
    this.dragStartScroll = this.target.scrollTop;
    this.dragging.set(true);
    this.thumb.classList.add('dragging');
    this.trackEl?.classList.add('active');
    this.thumb.setPointerCapture(event.pointerId);
  }

  private moveDrag(event: PointerEvent): void {
    const { target, thumb } = this;
    if (this.dragPointerId !== event.pointerId || !target || !thumb) return;
    const usableHeight = Math.max(MIN_THUMB, target.clientHeight - TRACK_INSET * 2);
    const thumbHeight = thumb.offsetHeight;
    const scrollable = target.scrollHeight - target.clientHeight;
    const travel = usableHeight - thumbHeight;
    if (travel <= 0) return;
    target.scrollTop =
      this.dragStartScroll + ((event.clientY - this.dragStartY) / travel) * scrollable;
  }

  private endDrag(event: PointerEvent): void {
    if (this.dragPointerId !== event.pointerId) return;
    this.cancelDrag();
    this.scheduleHide();
  }

  private cancelDrag(): void {
    const pointerId = this.dragPointerId;
    if (pointerId === null) return;
    this.dragPointerId = null;
    this.dragging.set(false);
    this.thumb?.classList.remove('dragging');
    if (!this.thumbHovered) {
      this.trackEl?.classList.remove('active');
    }
    if (this.thumb?.hasPointerCapture(pointerId)) {
      this.thumb.releasePointerCapture(pointerId);
    }
  }
}