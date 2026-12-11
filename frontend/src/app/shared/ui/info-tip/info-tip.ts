import { ConnectedPosition, Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  TemplateRef,
  ViewContainerRef,
  ViewEncapsulation,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { LucideInfo } from '@lucide/angular';
import { Subscription } from 'rxjs';

const POSITIONS: ConnectedPosition[] = [
  { originX: 'center', originY: 'top', overlayX: 'center', overlayY: 'bottom', offsetY: -8 },
  { originX: 'center', originY: 'bottom', overlayX: 'center', overlayY: 'top', offsetY: 8 },
  { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -8 },
  { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 8 },
];

/**
 * Compact hoverable & tappable (i) info tip rendered in a top-level CDK overlay.
 * Safe to place inside <label> or <button> controls without triggering their click action.
 */
@Component({
  selector: 'app-info-tip',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  imports: [LucideInfo],
  template: `
    <button
      #trigger
      type="button"
      class="kanta-info-trigger"
      [class.is-open]="open()"
      [attr.aria-label]="ariaLabel() || 'More info'"
      [attr.aria-expanded]="open()"
      (mouseenter)="onMouseEnter()"
      (mouseleave)="onMouseLeave()"
      (focus)="onFocus()"
      (blur)="onBlur()"
      (click)="onClick($event)"
    >
      <svg lucideInfo [size]="13" aria-hidden="true"></svg>
    </button>

    <ng-template #tipTpl>
      <div
        class="kanta-info-popover"
        role="tooltip"
        (mouseenter)="cancelClose()"
        (mouseleave)="onMouseLeave()"
        (click)="$event.stopPropagation()"
      >
        {{ text() }}
      </div>
    </ng-template>
  `,
  styles: `
    app-info-tip {
      display: inline-flex;
      align-items: center;
      vertical-align: middle;
    }

    .kanta-info-trigger {
      display: inline-grid;
      place-items: center;
      width: 1.25rem;
      height: 1.25rem;
      padding: 0;
      border: 0;
      border-radius: 50%;
      color: rgba(255, 255, 255, 0.44);
      background: transparent;
      cursor: pointer;
      transition: color 150ms ease, background-color 150ms ease, transform 150ms var(--ease-spring-soft);

      &:hover,
      &:focus-visible,
      &.is-open {
        color: rgba(255, 255, 255, 0.94);
        background: rgba(255, 255, 255, 0.12);
        outline: none;
      }

      &:active {
        transform: scale(0.9);
      }
    }

    .kanta-info-popover {
      max-width: min(17.5rem, calc(100vw - 2rem));
      padding: 0.58rem 0.82rem;
      border: 0;
      border-radius: 0.8rem;
      color: rgba(255, 255, 255, 0.92);
      background: rgba(22, 27, 35, 0.88);
      backdrop-filter: var(--glass-blur-override, blur(26px) saturate(180%));
      -webkit-backdrop-filter: var(--glass-blur-override, blur(26px) saturate(180%));
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.24),
        inset 0 -1px 0 rgba(255, 255, 255, 0.05),
        0 14px 36px rgba(0, 0, 0, 0.48);
      font-family: Inter, sans-serif;
      font-size: 0.77rem;
      font-weight: 450;
      line-height: 1.48;
      letter-spacing: 0;
      text-transform: none;
      animation: kanta-info-in 170ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }

    [data-reduced-glass='true'] .kanta-info-popover {
      background: rgba(20, 25, 34, 0.96);
    }

    @keyframes kanta-info-in {
      from {
        opacity: 0;
        transform: translate3d(0, 4px, 0) scale(0.96);
      }
      to {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .kanta-info-popover {
        animation: none;
      }
    }
  `,
})
export class InfoTip implements OnDestroy {
  readonly text = input.required<string>();
  readonly ariaLabel = input('');

  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly triggerEl = viewChild.required<ElementRef<HTMLElement>>('trigger');
  private readonly tipTpl = viewChild.required<TemplateRef<unknown>>('tipTpl');

  readonly open = signal(false);
  private pinned = false;
  private overlayRef: OverlayRef | null = null;
  private subs: Subscription[] = [];
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;

  onMouseEnter(): void {
    this.cancelClose();
    if (this.open()) return;
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      this.show(false);
    }, 110);
  }

  onMouseLeave(): void {
    this.cancelOpen();
    if (this.pinned) return;
    this.scheduleClose();
  }

  onFocus(): void {
    if (this.triggerEl().nativeElement.matches(':focus-visible')) {
      this.show(false);
    }
  }

  onBlur(): void {
    if (!this.pinned) this.hide();
  }

  onClick(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.open() && this.pinned) {
      this.hide();
    } else {
      this.show(true);
    }
  }

  show(pin: boolean): void {
    this.cancelOpen();
    this.cancelClose();
    this.pinned = pin || this.pinned;
    if (this.overlayRef) return;

    const positionStrategy = this.overlay
      .position()
      .flexibleConnectedTo(this.triggerEl())
      .withPositions(POSITIONS)
      .withPush(true)
      .withViewportMargin(12);

    const ref = this.overlay.create({
      positionStrategy,
      scrollStrategy: this.overlay.scrollStrategies.close(),
      hasBackdrop: false,
    });
    this.overlayRef = ref;
    this.subs.push(
      ref.outsidePointerEvents().subscribe((ev) => {
        if (!this.triggerEl().nativeElement.contains(ev.target as Node)) {
          this.hide();
        }
      }),
      ref.keydownEvents().subscribe((ev) => {
        if (ev.key === 'Escape') this.hide();
      }),
      ref.detachments().subscribe(() => {
        this.open.set(false);
        this.pinned = false;
      }),
    );
    ref.attach(new TemplatePortal(this.tipTpl(), this.viewContainer));
    this.open.set(true);
  }

  cancelClose(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private cancelOpen(): void {
    if (this.openTimer) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
  }

  private scheduleClose(): void {
    this.cancelClose();
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      if (!this.pinned) this.hide();
    }, 130);
  }

  private hide(): void {
    this.cancelOpen();
    this.cancelClose();
    this.pinned = false;
    this.open.set(false);
    this.subs.forEach((s) => s.unsubscribe());
    this.subs = [];
    this.overlayRef?.dispose();
    this.overlayRef = null;
  }

  ngOnDestroy(): void {
    this.hide();
  }
}