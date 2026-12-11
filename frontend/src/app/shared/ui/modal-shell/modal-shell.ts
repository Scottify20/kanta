import { A11yModule } from '@angular/cdk/a11y';
import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  TemplateRef,
  ViewContainerRef,
  ViewEncapsulation,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Subscription } from 'rxjs';

const CLOSE_ANIMATION_MS = 145;

/**
 * Body-portaled liquid-glass modal wrapper using CDK Overlay.
 * Escapes backdrop-filter/transform containing blocks, traps focus, and handles Escape/backdrop dismissal.
 */
@Component({
  selector: 'app-modal-shell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  imports: [A11yModule],
  template: `
    <ng-template #portalTpl>
      <div
        class="kanta-modal-backdrop"
        [class.is-leaving]="leaving()"
        role="presentation"
        (click)="onBackdropClick()"
      >
        <section
          class="kanta-modal-surface"
          [class.is-leaving]="leaving()"
          [class.is-queue-glass]="surfaceVariant() === 'queue-glass'"
          [style.--modal-max-width]="maxWidth()"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="ariaLabel()"
          [attr.aria-labelledby]="ariaLabelledBy()"
          cdkTrapFocus
          [cdkTrapFocusAutoCapture]="true"
          (click)="$event.stopPropagation()"
        >
          <ng-content />
        </section>
      </div>
    </ng-template>
  `,
  styles: `
    .kanta-modal-pane {
      position: fixed !important;
      inset: 0 !important;
      width: 100vw !important;
      height: 100dvh !important;
      pointer-events: auto !important;
    }

    .kanta-modal-backdrop {
      display: grid;
      place-items: center;
      width: 100%;
      height: 100%;
      padding: 1.25rem;
      box-sizing: border-box;
      background: rgba(4, 6, 9, 0.72);
      animation: kanta-modal-fade-in 180ms cubic-bezier(0.16, 1, 0.3, 1) both;

      &.is-leaving {
        animation: kanta-modal-fade-out 140ms ease forwards;
        pointer-events: none;
      }
    }

    .kanta-modal-surface {
      display: flex;
      flex-direction: column;
      width: min(var(--modal-max-width, 36rem), calc(100vw - 2rem));
      max-height: min(86dvh, 48rem);
      box-sizing: border-box;
      overflow: hidden;
      border: 0;
      border-radius: 1.5rem;
      color: #fff;
      background: var(--liquid-glass-menu, rgba(26, 31, 39, 0.78));
      backdrop-filter: var(--glass-blur-override, var(--glass-blur, blur(32px) saturate(180%)));
      -webkit-backdrop-filter: var(--glass-blur-override, var(--glass-blur, blur(32px) saturate(180%)));
      box-shadow:
        var(--liquid-glass-sheen, inset 0 1px 0 rgba(255, 255, 255, 0.26), inset 0 -1px 0 rgba(255, 255, 255, 0.06)),
        var(--liquid-glass-shadow, 0 24px 60px rgba(0, 0, 0, 0.52));
      animation: kanta-modal-pop-in 220ms cubic-bezier(0.22, 1, 0.36, 1) both;

      &.is-leaving {
        animation: kanta-modal-pop-out 140ms cubic-bezier(0.4, 0, 1, 1) forwards;
      }

      &.is-queue-glass {
        border-radius: 1.65rem;
        background: rgba(20, 24, 31, 0.72);
        backdrop-filter: var(--glass-blur-override, blur(20px) saturate(165%));
        -webkit-backdrop-filter: var(--glass-blur-override, blur(20px) saturate(165%));
        box-shadow:
          var(--liquid-glass-sheen, inset 0 1px 0 rgba(255, 255, 255, 0.26), inset 0 -1px 0 rgba(255, 255, 255, 0.06)),
          var(--liquid-glass-shadow, 0 22px 54px rgba(0, 0, 0, 0.46));
      }
    }

    [data-reduced-glass='true'] .kanta-modal-surface,
    [data-reduced-glass='true'] .kanta-modal-surface.is-queue-glass {
      background: rgba(20, 25, 34, 0.96);
    }

    @keyframes kanta-modal-fade-in {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    @keyframes kanta-modal-fade-out {
      from { opacity: 1; }
      to { opacity: 0; }
    }

    @keyframes kanta-modal-pop-in {
      from {
        opacity: 0;
        transform: translate3d(0, 10px, 0) scale(0.955);
      }
      to {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
      }
    }

    @keyframes kanta-modal-pop-out {
      from {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
      }
      to {
        opacity: 0;
        transform: translate3d(0, 8px, 0) scale(0.965);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .kanta-modal-backdrop,
      .kanta-modal-surface {
        animation: none !important;
      }
    }
  `,
})
export class ModalShell implements OnDestroy {
  readonly open = input.required<boolean>();
  readonly maxWidth = input('36rem');
  readonly ariaLabel = input<string | null>(null);
  readonly ariaLabelledBy = input<string | null>(null);
  readonly closeOnBackdrop = input(true);
  readonly closeOnEscape = input(true);
  readonly surfaceVariant = input<'default' | 'queue-glass'>('default');
  readonly closed = output<void>();

  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly portalTpl = viewChild.required<TemplateRef<unknown>>('portalTpl');

  readonly leaving = signal(false);
  private overlayRef: OverlayRef | null = null;
  private keySub: Subscription | null = null;
  private disposeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      if (this.open()) {
        this.cancelPendingDispose();
        this.leaving.set(false);
        this.attach();
      } else if (this.overlayRef) {
        this.detachAnimated();
      }
    });
  }

  onBackdropClick(): void {
    if (this.closeOnBackdrop()) {
      this.closed.emit();
    }
  }

  private attach(): void {
    if (this.overlayRef) return;
    const ref = this.overlay.create({
      panelClass: 'kanta-modal-pane',
      positionStrategy: this.overlay.position().global(),
      scrollStrategy: this.overlay.scrollStrategies.block(),
    });
    this.overlayRef = ref;
    this.keySub = ref.keydownEvents().subscribe((event) => {
      if (event.key === 'Escape' && this.closeOnEscape()) {
        event.preventDefault();
        event.stopPropagation();
        this.closed.emit();
      }
    });
    ref.attach(new TemplatePortal(this.portalTpl(), this.viewContainer));
  }

  private detachAnimated(): void {
    if (this.disposeTimer) return;
    this.leaving.set(true);
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      this.disposeNow();
      return;
    }
    this.disposeTimer = setTimeout(() => {
      this.disposeTimer = null;
      this.disposeNow();
    }, CLOSE_ANIMATION_MS);
  }

  private cancelPendingDispose(): void {
    if (this.disposeTimer) {
      clearTimeout(this.disposeTimer);
      this.disposeTimer = null;
    }
  }

  private disposeNow(): void {
    this.cancelPendingDispose();
    this.keySub?.unsubscribe();
    this.keySub = null;
    this.overlayRef?.dispose();
    this.overlayRef = null;
    this.leaving.set(false);
  }

  ngOnDestroy(): void {
    this.disposeNow();
  }
}