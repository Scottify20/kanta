import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import {
  Component,
  DestroyRef,
  Directive,
  ElementRef,
  OnDestroy,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationStart, Router } from '@angular/router';
import { filter } from 'rxjs';

import { PopupHoverGroupService } from '../ui/popup-panel/popup-hover-group.service';

@Component({
  selector: 'app-tooltip-bubble',
  template: `<span class="kanta-tooltip" [class.leaving]="leaving()">{{ text() }}</span>`,
})
export class TooltipBubble {
  readonly text = signal('');
  readonly leaving = signal(false);
}

const SHOW_DELAY_MS = 350;
const LEAVE_MS = 120;
const activeTooltips = new Set<Tooltip>();

@Directive({
  selector: '[appTooltip]',
  host: {
    '(mouseenter)': 'schedule()',
    '(focus)': 'onFocus()',
    '(mouseleave)': 'hide()',
    '(blur)': 'hide()',
    '(pointerdown)': 'hideImmediate()',
    '(click)': 'hideImmediate()',
    '(dragstart)': 'hideImmediate()',
  },
})
export class Tooltip implements OnDestroy {
  readonly appTooltip = input.required<string>();
  readonly tooltipPosition = input<'above' | 'below'>('above');

  private readonly overlay = inject(Overlay);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly hoverGroups = inject(PopupHoverGroupService);
  private readonly router = inject(Router, { optional: true });
  private readonly destroyRef = inject(DestroyRef);

  private overlayRef: OverlayRef | null = null;
  private showTimer: ReturnType<typeof setTimeout> | null = null;
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;
  private bubble: TooltipBubble | null = null;

  private readonly onWindowBlur = (): void => this.hideImmediate();

  constructor() {
    effect(() => {
      const nextText = this.appTooltip();
      if (!nextText) {
        this.hideImmediate();
      } else if (this.bubble && this.overlayRef?.hasAttached()) {
        this.bubble.text.set(nextText);
      }
    });

    effect(() => {
      if (this.hoverGroups.armedGroup() && this.isSuppressedByHoverGroup()) {
        this.hideImmediate();
      }
    });

    this.router?.events
      .pipe(
        filter((event): event is NavigationStart => event instanceof NavigationStart),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.hideImmediate());

    if (typeof window !== 'undefined') {
      window.addEventListener('blur', this.onWindowBlur);
    }
  }

  onFocus(): void {
    if (this.host.nativeElement.matches(':focus-visible')) {
      this.schedule();
    }
  }

  schedule(): void {
    this.cancelLeave();
    if (
      this.overlayRef?.hasAttached() ||
      this.showTimer ||
      !this.appTooltip() ||
      this.isSuppressedByHoverGroup()
    ) {
      return;
    }
    this.showTimer = setTimeout(() => {
      this.showTimer = null;
      if (!this.isSuppressedByHoverGroup()) {
        this.show();
      }
    }, SHOW_DELAY_MS);
  }

  hide(): void {
    if (this.showTimer) {
      clearTimeout(this.showTimer);
      this.showTimer = null;
    }
    if (!this.overlayRef?.hasAttached() || this.leaveTimer) return;
    this.bubble?.leaving.set(true);
    this.leaveTimer = setTimeout(() => {
      this.leaveTimer = null;
      this.detachNow();
    }, LEAVE_MS);
  }

  hideImmediate(): void {
    if (this.showTimer) {
      clearTimeout(this.showTimer);
      this.showTimer = null;
    }
    this.cancelLeave();
    this.detachNow();
  }

  ngOnDestroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('blur', this.onWindowBlur);
    }
    this.hideImmediate();
    this.overlayRef?.dispose();
    this.overlayRef = null;
  }

  private detachNow(): void {
    activeTooltips.delete(this);
    if (this.overlayRef?.hasAttached()) {
      this.overlayRef.detach();
    }
    this.bubble = null;
  }

  private isSuppressedByHoverGroup(): boolean {
    const el = this.host.nativeElement;
    if (el.getAttribute('aria-expanded') === 'true') return true;
    const armed = this.hoverGroups.armedGroup();
    if (!armed) return false;
    const container = el.closest<HTMLElement>('[data-popup-hover-group]');
    return container?.dataset['popupHoverGroup'] === armed;
  }

  private cancelLeave(): void {
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
      this.bubble?.leaving.set(false);
    }
  }

  private show(): void {
    const el = this.host.nativeElement;
    if (!el.isConnected || el.getClientRects().length === 0) return;
    const text = this.appTooltip();
    if (!text) return;

    for (const other of activeTooltips) {
      if (other !== this) other.hideImmediate();
    }

    const above = this.tooltipPosition() === 'above';
    const positions = [
      {
        originX: 'center',
        originY: above ? 'top' : 'bottom',
        overlayX: 'center',
        overlayY: above ? 'bottom' : 'top',
        offsetY: above ? -8 : 8,
      },
      {
        originX: 'center',
        originY: above ? 'bottom' : 'top',
        overlayX: 'center',
        overlayY: above ? 'top' : 'bottom',
        offsetY: above ? 8 : -8,
      },
    ] as const;
    const strategy = this.overlay
      .position()
      .flexibleConnectedTo(el)
      .withPositions([...positions])
      .withPush(true)
      .withViewportMargin(8);
    this.overlayRef ??= this.overlay.create({
      positionStrategy: strategy,
      scrollStrategy: this.overlay.scrollStrategies.close(),
      panelClass: 'kanta-tooltip-pane',
    });
    const ref = this.overlayRef.attach(new ComponentPortal(TooltipBubble));
    ref.instance.text.set(text);
    this.bubble = ref.instance;
    activeTooltips.add(this);
  }
}