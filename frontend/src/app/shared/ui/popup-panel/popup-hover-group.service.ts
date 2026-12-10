import { Injectable, NgZone, inject, signal } from '@angular/core';

const HOVER_CLOSE_DELAY_MS = 190;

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
