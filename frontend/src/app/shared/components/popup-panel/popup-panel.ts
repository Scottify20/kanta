import { ConnectedPosition, Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  Injectable,
  NgZone,
  TemplateRef,
  ViewContainerRef,
  ViewEncapsulation,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { Subscription } from 'rxjs';

import { PopupStateService } from '../../services/popup-state.service';

const LEAVE_MS = 155;
const HOVER_SWITCH_DELAY_MS = 45;
const HOVER_CLOSE_DELAY_MS = 190;
const HOVER_CLICK_GUARD_MS = 320;
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export type PopupAlign = 'auto' | 'start' | 'center' | 'end';

interface ActiveHoverGroupState {
  group: string;
  activePopupId: string;
  getPanelEl: () => HTMLElement | null;
  close: () => void;
}

/**
 * Coordinates menu-bar-style hover scrubbing for popup button groups:
 * clicking any trigger in a group arms auto-show for that group; moving outside both the
 * button group and active popup closes the popup and disarms until clicked again.
 */
@Injectable({ providedIn: 'root' })
export class PopupHoverGroupService {
  private readonly ngZone = inject(NgZone);
  readonly armedGroup = signal<string | null>(null);

  private readonly containers = new Map<string, Set<HTMLElement>>();
  private activeState: ActiveHoverGroupState | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private draggingInside = false;
  private listening = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' || !this.activeState) return;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    if (this.isPointerInSafeZone(event.clientX, event.clientY, event.target as Node | null)) {
      this.clearCloseTimer();
    } else {
      this.scheduleCloseAndDisarm();
    }
  };

  private readonly onDocumentLeave = (): void => {
    if (!this.activeState) return;
    this.scheduleCloseAndDisarm();
  };

  private readonly onWindowPointerUp = (): void => {
    this.draggingInside = false;
    if (!this.activeState) return;
    if (!this.isPointerInSafeZone(this.lastPointerX, this.lastPointerY, null)) {
      this.scheduleCloseAndDisarm(140);
    }
  };

  isArmed(group: string | null | undefined): boolean {
    return !!group && this.armedGroup() === group;
  }

  registerContainer(group: string, element: HTMLElement): () => void {
    let set = this.containers.get(group);
    if (!set) {
      set = new Set();
      this.containers.set(group, set);
    }
    set.add(element);
    return () => {
      set?.delete(element);
      if (set?.size === 0) this.containers.delete(group);
    };
  }

  arm(
    group: string,
    popupId: string,
    getPanelEl: () => HTMLElement | null,
    close: () => void,
  ): void {
    this.clearCloseTimer();
    this.activeState = { group, activePopupId: popupId, getPanelEl, close };
    if (this.armedGroup() !== group) {
      this.armedGroup.set(group);
    }
    this.attachListeners();
  }

  notifyClosed(group: string, popupId: string): void {
    if (this.activeState?.group === group && this.activeState.activePopupId === popupId) {
      this.disarm(group);
    }
  }

  disarm(group?: string): void {
    if (group && this.activeState?.group !== group && this.armedGroup() !== group) return;
    this.clearCloseTimer();
    this.draggingInside = false;
    this.activeState = null;
    if (this.armedGroup() !== null) {
      this.armedGroup.set(null);
    }
    this.detachListeners();
  }

  beginPanelDrag(): void {
    if (!this.activeState) return;
    this.draggingInside = true;
    this.clearCloseTimer();
    this.ngZone.runOutsideAngular(() => {
      window.addEventListener('pointerup', this.onWindowPointerUp, { once: true });
      window.addEventListener('pointercancel', this.onWindowPointerUp, { once: true });
    });
  }

  checkAfterFocusOut(): void {
    if (!this.activeState) return;
    if (!this.isPointerInSafeZone(this.lastPointerX, this.lastPointerY, null)) {
      this.scheduleCloseAndDisarm(140);
    }
  }

  private hasActiveTextInputInside(): boolean {
    const panelEl = this.activeState?.getPanelEl();
    const active = document.activeElement;
    if (!panelEl || !active || !panelEl.contains(active)) return false;
    if (active instanceof HTMLTextAreaElement) return true;
    if (active instanceof HTMLInputElement) {
      return !['range', 'checkbox', 'radio', 'button', 'submit', 'color'].includes(active.type);
    }
    return false;
  }

  private isPointerInSafeZone(clientX: number, clientY: number, target: Node | null): boolean {
    const state = this.activeState;
    if (!state) return false;
    if (this.draggingInside || this.hasActiveTextInputInside()) return true;

    const targetEl = target instanceof Element ? target : null;
    if (targetEl?.closest('.cdk-overlay-pane:not(.kanta-tooltip-pane)')) {
      return true;
    }

    const panelEl = state.getPanelEl();
    const placement = panelEl?.getAttribute('data-placement');

    if (panelEl && panelEl.isConnected) {
      const rect = panelEl.getBoundingClientRect();
      const padTop = placement === 'below' ? 18 : 6;
      const padBottom = placement === 'above' ? 18 : 6;
      if (
        clientX >= rect.left - 6 &&
        clientX <= rect.right + 6 &&
        clientY >= rect.top - padTop &&
        clientY <= rect.bottom + padBottom
      ) {
        return true;
      }
    }

    const groupContainers = this.containers.get(state.group);
    if (groupContainers) {
      const padTop = placement === 'above' ? 14 : 4;
      const padBottom = placement === 'below' ? 14 : 4;
      for (const el of groupContainers) {
        if (!el.isConnected) continue;
        const rect = el.getBoundingClientRect();
        if (
          clientX >= rect.left - 4 &&
          clientX <= rect.right + 4 &&
          clientY >= rect.top - padTop &&
          clientY <= rect.bottom + padBottom
        ) {
          return true;
        }
      }
    }

    return false;
  }

  private scheduleCloseAndDisarm(delay = HOVER_CLOSE_DELAY_MS): void {
    if (this.closeTimer || !this.activeState) return;
    if (this.draggingInside || this.hasActiveTextInputInside()) return;

    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      const state = this.activeState;
      if (!state || this.draggingInside || this.hasActiveTextInputInside()) return;
      this.ngZone.run(() => {
        const closeFn = state.close;
        this.disarm(state.group);
        closeFn();
      });
    }, delay);
  }

  private clearCloseTimer(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private attachListeners(): void {
    if (this.listening || typeof document === 'undefined') return;
    this.listening = true;
    this.ngZone.runOutsideAngular(() => {
      document.addEventListener('pointermove', this.onPointerMove, { passive: true });
      document.documentElement.addEventListener('mouseleave', this.onDocumentLeave);
    });
  }

  private detachListeners(): void {
    if (!this.listening || typeof document === 'undefined') return;
    this.listening = false;
    document.removeEventListener('pointermove', this.onPointerMove);
    document.documentElement.removeEventListener('mouseleave', this.onDocumentLeave);
    window.removeEventListener('pointerup', this.onWindowPointerUp);
    window.removeEventListener('pointercancel', this.onWindowPointerUp);
  }
}

@Component({
  selector: 'app-popup-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './popup-panel.html',
  styleUrl: './popup-panel.scss',
  encapsulation: ViewEncapsulation.None,
})
export class PopupPanel {
  private readonly popupState = inject(PopupStateService);
  private readonly hoverGroups = inject(PopupHoverGroupService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly ngZone = inject(NgZone);
  private readonly panel = viewChild<TemplateRef<unknown>>('panel');

  readonly popupId = input.required<string>();
  readonly group = input('player');
  readonly hoverGroup = input<string | null>(null);
  readonly label = input('Options');
  readonly placement = input<'above' | 'below'>('above');
  readonly align = input<PopupAlign>('auto');
  readonly closeOnContentClick = input(false);
  readonly background = input<string | null>(null);

  readonly isOpen = computed(() => this.popupState.isOpen(this.group(), this.popupId()));
  readonly leaving = signal(false);
  readonly resolvedPlacement = signal<'above' | 'below'>('below');
  readonly resolvedAlign = signal<'start' | 'center' | 'end'>('center');

  private overlayRef: OverlayRef | null = null;
  private positionSub: Subscription | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private repositionFrame: number | null = null;
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;
  private hoverSwitchTimer: ReturnType<typeof setTimeout> | null = null;
  private openedByHoverAt = 0;
  private openedViaKeyboard = false;
  private openedByHover = false;
  private previousFocus: HTMLElement | null = null;
  private customAnchor: HTMLElement | { x: number; y: number } | null = null;

  constructor() {
    effect(() => {
      const open = this.isOpen();
      this.host.nativeElement
        .querySelector('[popup-trigger]')
        ?.setAttribute('aria-expanded', String(open));
      if (!open) {
        this.cancelPendingHoverOpen();
        const hg = this.hoverGroup();
        if (hg) this.hoverGroups.notifyClosed(hg, this.popupId());
      }
      open ? this.attach() : this.detach();
    });
    inject(DestroyRef).onDestroy(() => this.dispose());
  }

  wasJustOpenedByHover(): boolean {
    return performance.now() - this.openedByHoverAt < HOVER_CLICK_GUARD_MS;
  }

  /** Re-syncs overlay coordinates immediately (useful after FLIP or sibling layout transitions). */
  reposition(): void {
    if (!this.overlayRef?.hasAttached() || this.leaving()) return;
    if (this.repositionFrame !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.repositionFrame = requestAnimationFrame(() => {
        this.repositionFrame = null;
        if (this.overlayRef?.hasAttached() && !this.leaving()) {
          this.overlayRef.updatePosition();
        }
      });
    });
  }

  onTriggerPointerEnter(event: PointerEvent): void {
    const hg = this.hoverGroup();
    if (!hg || event.pointerType === 'touch' || !this.hoverGroups.isArmed(hg)) return;
    const trigger = this.host.nativeElement.querySelector<HTMLElement>('[popup-trigger]');
    if (!trigger || trigger.matches(':disabled') || trigger.getAttribute('aria-disabled') === 'true') {
      return;
    }
    if (this.isOpen() && !this.leaving()) return;

    this.cancelPendingHoverOpen();
    this.hoverSwitchTimer = setTimeout(() => {
      this.hoverSwitchTimer = null;
      if (!this.hoverGroups.isArmed(hg)) return;
      this.customAnchor = null;
      this.openedViaKeyboard = false;
      this.openedByHover = true;
      this.openedByHoverAt = performance.now();
      this.armHoverGroup();
      this.popupState.open(this.group(), this.popupId());
    }, HOVER_SWITCH_DELAY_MS);
  }

  onTriggerPointerLeave(): void {
    this.cancelPendingHoverOpen();
  }

  scheduleHoverOpenAnchoredTo(anchor: HTMLElement): void {
    const hg = this.hoverGroup();
    if (!hg || !this.hoverGroups.isArmed(hg)) return;
    if (this.isOpen() && !this.leaving()) return;

    this.cancelPendingHoverOpen();
    this.hoverSwitchTimer = setTimeout(() => {
      this.hoverSwitchTimer = null;
      if (!this.hoverGroups.isArmed(hg) || !anchor.isConnected) return;
      this.openedViaKeyboard = false;
      this.openedByHover = true;
      this.openedByHoverAt = performance.now();
      this.openAnchoredTo(anchor, { armHoverGroup: true });
    }, HOVER_SWITCH_DELAY_MS);
  }

  cancelPendingHoverOpen(): void {
    if (this.hoverSwitchTimer) {
      clearTimeout(this.hoverSwitchTimer);
      this.hoverSwitchTimer = null;
    }
  }

  onPanelPointerDown(): void {
    if (this.hoverGroup()) {
      this.hoverGroups.beginPanelDrag();
    }
  }

  onPanelFocusOut(event: FocusEvent): void {
    if (!this.hoverGroup()) return;
    const next = event.relatedTarget as Node | null;
    if (next && this.overlayRef?.overlayElement.contains(next)) return;
    this.hoverGroups.checkAfterFocusOut();
  }

  onPanelKeydown(event: KeyboardEvent): void {
    if (!this.isOpen() || this.leaving()) return;

    if (event.key === 'Escape') {
      if (this.hasNestedSubmenuOrDropdown()) return;
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
      return;
    }

    if (event.key === 'Tab') {
      const focusables = this.getFocusableElements();
      if (!focusables.length) return;
      event.preventDefault();
      event.stopPropagation();

      const active = document.activeElement as HTMLElement | null;
      const idx = active ? focusables.indexOf(active) : -1;
      const nextIdx =
        idx === -1
          ? event.shiftKey
            ? focusables.length - 1
            : 0
          : (idx + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
      const target = focusables[nextIdx];
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
      return;
    }

    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      const active = document.activeElement as HTMLElement | null;
      if (active?.closest('input, textarea, select')) return;

      const menuItems = this.getMenuItems();
      if (!menuItems.length) return;
      event.preventDefault();
      event.stopPropagation();

      const idx = active ? menuItems.indexOf(active) : -1;
      let target: HTMLElement;
      if (event.key === 'Home') {
        target = menuItems[0];
      } else if (event.key === 'End') {
        target = menuItems[menuItems.length - 1];
      } else if (event.key === 'ArrowDown') {
        target = menuItems[idx === -1 ? 0 : (idx + 1) % menuItems.length];
      } else {
        target =
          menuItems[
            idx === -1 ? menuItems.length - 1 : (idx - 1 + menuItems.length) % menuItems.length
          ];
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  @HostListener('keydown', ['$event'])
  onHostKeydown(event: KeyboardEvent): void {
    if (!this.isOpen() || this.leaving()) return;
    if (event.key === 'Tab' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const focusables = this.getFocusableElements();
      if (!focusables.length) return;
      event.preventDefault();
      event.stopPropagation();
      const target =
        event.shiftKey || event.key === 'ArrowUp'
          ? focusables[focusables.length - 1]
          : focusables[0];
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  @HostListener('click', ['$event'])
  onHostClick(event: MouseEvent): void {
    event.stopPropagation();
    const target = event.target;
    if (target instanceof Element && target.closest('[popup-trigger]')) {
      this.cancelPendingHoverOpen();
      this.customAnchor = null;
      this.openedViaKeyboard = event.detail === 0;
      this.openedByHover = false;
      const hg = this.hoverGroup();

      if (this.isOpen()) {
        if (hg && this.wasJustOpenedByHover()) return;
        this.popupState.close(this.group(), this.popupId());
        if (hg) this.hoverGroups.disarm(hg);
        return;
      }

      if (hg) this.armHoverGroup();
      this.popupState.open(this.group(), this.popupId());
    }
  }

  /** Opens anchored predictably to an explicit trigger element (e.g. header pill or button). */
  openAnchoredTo(element: HTMLElement, options?: { armHoverGroup?: boolean }): void {
    this.cancelPendingHoverOpen();
    this.customAnchor = element;
    this.openedViaKeyboard = false;
    this.openedByHover = Boolean(options?.armHoverGroup);
    const alreadyOpen = this.isOpen();
    const hg = this.hoverGroup();
    if (hg && options?.armHoverGroup) {
      this.armHoverGroup();
    } else if (hg) {
      this.hoverGroups.disarm(hg);
    }
    this.popupState.closeAll();
    this.popupState.open(this.group(), this.popupId());
    if (alreadyOpen) this.attach();
  }

  /** Opens at cursor for right-click context menus, or anchored to the clicked button for clicks. */
  openAt(event: MouseEvent): void {
    event.preventDefault();
    this.cancelPendingHoverOpen();
    this.openedViaKeyboard = event.detail === 0 && event.type !== 'contextmenu';
    this.openedByHover = false;
    const buttonTarget =
      event.type !== 'contextmenu' && event.target instanceof Element
        ? event.target.closest<HTMLElement>('button, [role="button"]')
        : null;

    this.customAnchor = buttonTarget?.isConnected
      ? buttonTarget
      : { x: event.clientX, y: event.clientY };

    const alreadyOpen = this.isOpen();
    this.popupState.closeAll();
    this.popupState.open(this.group(), this.popupId());
    if (alreadyOpen) this.attach();
  }

  close(restoreFocus = false): void {
    this.cancelPendingHoverOpen();
    const wasInsideOverlay = Boolean(
      this.overlayRef?.overlayElement.contains(document.activeElement),
    );
    const hg = this.hoverGroup();
    if (hg) this.hoverGroups.notifyClosed(hg, this.popupId());
    this.popupState.close(this.group(), this.popupId());

    if (restoreFocus && wasInsideOverlay) {
      const returnTarget =
        this.host.nativeElement.querySelector<HTMLElement>('[popup-trigger]') ??
        (this.customAnchor instanceof HTMLElement && this.customAnchor.isConnected
          ? this.customAnchor
          : null) ??
        (this.previousFocus?.isConnected ? this.previousFocus : null);
      if (returnTarget) {
        requestAnimationFrame(() => returnTarget.focus({ preventScroll: true }));
      }
    }
  }

  onContentClick(event: MouseEvent): void {
    event.stopPropagation();
    const target = event.target;
    if (!(target instanceof Element)) return;

    if (target.closest('[popup-close]')) {
      this.close(event.detail === 0);
      return;
    }

    if (
      this.closeOnContentClick() &&
      target.closest('button,[role="menuitem"]') &&
      !target.closest('[data-keep-open]')
    ) {
      this.close(event.detail === 0);
    }
  }

  @HostListener('document:click', ['$event'])
  onOutsideClick(event: MouseEvent): void {
    if (!this.isOpen()) return;
    const target = event.target as Node;
    const inSubmenu = target instanceof Element && !!target.closest('.kanta-submenu-pane');
    const inCustomAnchor =
      this.customAnchor instanceof HTMLElement && this.customAnchor.contains(target);
    if (
      !this.host.nativeElement.contains(target) &&
      !this.overlayRef?.overlayElement.contains(target) &&
      !inSubmenu &&
      !inCustomAnchor
    ) {
      this.close(false);
    }
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(event: Event): void {
    if (!this.isOpen() || this.leaving()) return;
    if (this.hasNestedSubmenuOrDropdown()) return;
    event.preventDefault();
    event.stopPropagation();
    this.close(true);
  }

  private hasNestedSubmenuOrDropdown(): boolean {
    return Boolean(
      document.querySelector(
        '.kanta-submenu-pane .submenu-flyout:not(.is-leaving), .kanta-dropdown-overlay',
      ),
    );
  }

  private getPanelContentEl(): HTMLElement | null {
    return this.overlayRef?.overlayElement.querySelector<HTMLElement>('.popup-content') ?? null;
  }

  private getFocusableElements(): HTMLElement[] {
    const content = this.getPanelContentEl();
    if (!content || !content.isConnected) return [];
    return Array.from(content.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (el) => el.getClientRects().length > 0 && !el.closest('[inert]'),
    );
  }

  private getMenuItems(): HTMLElement[] {
    const content = this.getPanelContentEl();
    if (!content || !content.isConnected) return [];
    return Array.from(
      content.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled), button.back:not(:disabled)',
      ),
    ).filter((el) => el.getClientRects().length > 0 && !el.closest('[inert]'));
  }

  private focusOnOpen(): void {
    if (!this.isOpen() || this.leaving() || this.openedByHover) return;
    const content = this.getPanelContentEl();
    if (!content || !content.isConnected) return;

    if (this.openedViaKeyboard) {
      const first = this.getFocusableElements()[0];
      if (first) {
        first.focus({ preventScroll: true });
        return;
      }
    }
    content.focus({ preventScroll: true });
  }

  private armHoverGroup(): void {
    const hg = this.hoverGroup();
    if (!hg) return;
    this.hoverGroups.arm(
      hg,
      this.popupId(),
      () => this.getPanelContentEl(),
      () => this.popupState.close(this.group(), this.popupId()),
    );
  }

  private buildTriggerPositions(anchor: HTMLElement): ConnectedPosition[] {
    const preferredPlacement = this.placement();
    const above = preferredPlacement === 'above';
    const rect = anchor.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const centerRatio = vw > 0 ? (rect.left + rect.width / 2) / vw : 0.5;

    let preferredAlign = this.align();
    if (preferredAlign === 'auto') {
      if (centerRatio < 0.34) preferredAlign = 'start';
      else if (centerRatio > 0.66) preferredAlign = 'end';
      else preferredAlign = 'center';
    }

    const alignOrder: ('start' | 'center' | 'end')[] =
      preferredAlign === 'start'
        ? ['start', 'center', 'end']
        : preferredAlign === 'end'
          ? ['end', 'center', 'start']
          : ['center', 'end', 'start'];

    const primaryVertical = above
      ? { originY: 'top' as const, overlayY: 'bottom' as const, offsetY: -12 }
      : { originY: 'bottom' as const, overlayY: 'top' as const, offsetY: 10 };
    const fallbackVertical = above
      ? { originY: 'bottom' as const, overlayY: 'top' as const, offsetY: 10 }
      : { originY: 'top' as const, overlayY: 'bottom' as const, offsetY: -12 };

    const positions: ConnectedPosition[] = [];
    for (const a of alignOrder) {
      positions.push({ originX: a, overlayX: a, ...primaryVertical });
    }
    for (const a of alignOrder) {
      positions.push({ originX: a, overlayX: a, ...fallbackVertical });
    }
    return positions;
  }

  private buildCursorPositions(): ConnectedPosition[] {
    return [
      { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetX: 4, offsetY: 6 },
      { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetX: -4, offsetY: 6 },
      { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetX: 4, offsetY: -6 },
      { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetX: -4, offsetY: -6 },
    ];
  }

  private attach(): void {
    const panel = this.panel();
    if (!panel) return;
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
    this.leaving.set(false);

    if (
      document.activeElement instanceof HTMLElement &&
      !this.overlayRef?.overlayElement.contains(document.activeElement)
    ) {
      this.previousFocus = document.activeElement;
    }

    const isPoint = this.customAnchor !== null && !(this.customAnchor instanceof HTMLElement);
    const defaultAnchor =
      this.host.nativeElement.querySelector<HTMLElement>('.popup-anchor') ?? this.host.nativeElement;
    const anchorTarget =
      this.customAnchor instanceof HTMLElement && this.customAnchor.isConnected
        ? this.customAnchor
        : isPoint
          ? this.customAnchor!
          : defaultAnchor;
    const positions = isPoint
      ? this.buildCursorPositions()
      : this.buildTriggerPositions(anchorTarget as HTMLElement);

    this.resolvedPlacement.set(positions[0].overlayY === 'bottom' ? 'above' : 'below');
    this.resolvedAlign.set(positions[0].overlayX as 'start' | 'center' | 'end');

    const strategy = this.overlay
      .position()
      .flexibleConnectedTo(anchorTarget)
      .withFlexibleDimensions(false)
      .withPush(true)
      .withViewportMargin(14)
      .withPositions(positions);

    this.positionSub?.unsubscribe();
    this.positionSub = strategy.positionChanges.subscribe((change) => {
      const pair = change.connectionPair;
      this.resolvedPlacement.set(pair.overlayY === 'bottom' ? 'above' : 'below');
      this.resolvedAlign.set(pair.overlayX as 'start' | 'center' | 'end');
    });

    this.overlayRef ??= this.overlay.create({
      positionStrategy: strategy,
      scrollStrategy: this.overlay.scrollStrategies.reposition(),
      panelClass: 'kanta-popup-pane',
    });
    this.overlayRef.updatePositionStrategy(strategy);
    if (!this.overlayRef.hasAttached()) {
      this.overlayRef.attach(new TemplatePortal(panel, this.viewContainer));
    } else {
      this.overlayRef.updatePosition();
    }
    this.observeGeometry(anchorTarget instanceof HTMLElement ? anchorTarget : null);
    requestAnimationFrame(() => this.focusOnOpen());
  }

  /** Tracks overlay, anchor, and anchor parent sizes so shifting/resizing triggers never cause drift. */
  private observeGeometry(anchorEl: HTMLElement | null): void {
    this.stopObservingGeometry();
    const overlayEl = this.overlayRef?.overlayElement;
    if (!overlayEl || typeof ResizeObserver === 'undefined') return;

    this.ngZone.runOutsideAngular(() => {
      this.resizeObserver = new ResizeObserver(() => this.reposition());
      this.resizeObserver.observe(overlayEl);
      if (anchorEl?.isConnected) {
        this.resizeObserver.observe(anchorEl);
        if (anchorEl.parentElement?.isConnected) {
          this.resizeObserver.observe(anchorEl.parentElement);
        }
      }
    });
  }

  private stopObservingGeometry(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.repositionFrame !== null) {
      cancelAnimationFrame(this.repositionFrame);
      this.repositionFrame = null;
    }
  }

  private detach(): void {
    this.stopObservingGeometry();
    if (!this.overlayRef?.hasAttached() || this.leaveTimer) {
      return;
    }
    this.leaving.set(true);
    this.leaveTimer = setTimeout(() => {
      this.leaveTimer = null;
      this.overlayRef?.detach();
      this.leaving.set(false);
    }, LEAVE_MS);
  }

  private dispose(): void {
    this.cancelPendingHoverOpen();
    const hg = this.hoverGroup();
    if (hg) this.hoverGroups.notifyClosed(hg, this.popupId());
    this.stopObservingGeometry();
    this.positionSub?.unsubscribe();
    this.positionSub = null;
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
    }
    this.overlayRef?.dispose();
    this.overlayRef = null;
  }
}