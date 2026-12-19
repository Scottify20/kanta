import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import {
  LucideArrowLeftRight,
  LucideCircleAlert,
  LucideVolume2,
  LucideX,
} from '@lucide/angular';

@Component({
  selector: 'app-stem-split-hint-pill',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideArrowLeftRight, LucideCircleAlert, LucideVolume2, LucideX],
  template: `
    <div
      class="stem-hint-pill"
      [class.is-compact]="compact()"
      role="status"
      aria-live="polite"
    >
      <div class="hint-head">
        <span class="hint-icon" aria-hidden="true">
          <svg lucideCircleAlert [size]="compact() ? 13 : 14"></svg>
        </span>
        <span class="hint-copy">Lead vocals detected in Backing stem</span>
        <button
          type="button"
          class="hint-dismiss"
          aria-label="Dismiss stem split hint"
          (click)="dismiss.emit()"
        >
          <svg lucideX [size]="12" aria-hidden="true"></svg>
        </button>
      </div>
      <div class="hint-actions">
        <button
          type="button"
          class="hint-btn is-primary"
          [disabled]="swapping()"
          (click)="swapStems.emit()"
        >
          <svg lucideArrowLeftRight [size]="12" aria-hidden="true"></svg>
          <span>{{ swapping() ? 'Swapping…' : 'Swap Lead & Backing' }}</span>
        </button>
        <button
          type="button"
          class="hint-btn"
          [disabled]="swapping()"
          (click)="keepBacking.emit()"
        >
          <svg lucideVolume2 [size]="12" aria-hidden="true"></svg>
          <span>Keep Backing Unmuted</span>
        </button>
      </div>
    </div>
  `,
  styles: `
    :host {
      display: block;
    }

    .stem-hint-pill {
      display: flex;
      flex-direction: column;
      gap: 0.42rem;
      padding: 0.5rem 0.62rem;
      border-radius: 0.9rem;
      background: rgba(24, 30, 40, 0.84);
      backdrop-filter: var(--glass-blur-override, blur(16px) saturate(160%));
      -webkit-backdrop-filter: var(--glass-blur-override, blur(16px) saturate(160%));
      border: 1px solid rgba(251, 191, 36, 0.28);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.16),
        0 10px 24px rgba(0, 0, 0, 0.34);
      color: rgba(255, 255, 255, 0.92);
      font-size: 0.76rem;
      transition: background-color 160ms ease, border-color 160ms ease;

      &.is-compact {
        padding: 0.46rem 0.54rem;
        border-radius: 0.72rem;
        background: rgba(251, 191, 36, 0.08);
        border-color: rgba(251, 191, 36, 0.26);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
      }
    }

    .hint-head {
      display: flex;
      align-items: center;
      gap: 0.38rem;
      min-width: 0;
    }

    .hint-icon {
      display: inline-flex;
      flex: none;
      color: #fbbf24;
    }

    .hint-copy {
      flex: 1;
      min-width: 0;
      font-weight: 600;
      line-height: 1.25;
      color: rgba(255, 250, 235, 0.94);
    }

    .hint-dismiss {
      display: grid;
      place-items: center;
      flex: none;
      width: 1.25rem;
      height: 1.25rem;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.68);
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;

      &:hover {
        background: rgba(255, 255, 255, 0.18);
        color: #fff;
      }
    }

    .hint-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.36rem;
    }

    .hint-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      min-height: 1.65rem;
      padding: 0.2rem 0.56rem;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.9);
      font: inherit;
      font-size: 0.7rem;
      font-weight: 600;
      line-height: 1;
      white-space: nowrap;
      cursor: pointer;
      transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;

      &:hover:not(:disabled) {
        background: rgba(255, 255, 255, 0.16);
        border-color: rgba(255, 255, 255, 0.24);
        color: #fff;
      }

      &:disabled {
        opacity: 0.58;
        cursor: progress;
      }

      &.is-primary {
        background: rgba(251, 191, 36, 0.22);
        border-color: rgba(251, 191, 36, 0.42);
        color: #fef3c7;

        &:hover:not(:disabled) {
          background: rgba(251, 191, 36, 0.32);
          border-color: rgba(251, 191, 36, 0.56);
          color: #fff;
        }
      }
    }

    :host-context([data-reduced-glass='true']) .stem-hint-pill {
      background: rgba(20, 25, 34, 0.96);
      border-color: rgba(251, 191, 36, 0.38);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;

      &.is-compact {
        background: rgba(28, 32, 42, 0.96);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .stem-hint-pill,
      .hint-dismiss,
      .hint-btn {
        transition: none;
      }
    }
  `,
})
export class StemSplitHintPill {
  readonly swapping = input(false);
  readonly compact = input(false);

  readonly swapStems = output<void>();
  readonly keepBacking = output<void>();
  readonly dismiss = output<void>();
}
