import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { LucideCheck, LucideX } from '@lucide/angular';

import { RemoteSelectOverlayService } from './remote-select.service';

/** Root-level modal host for all RemoteSelect bottom sheets (always above headers/tabs). */
@Component({
  selector: 'app-remote-select-host',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideCheck, LucideX],
  template: `
    @if (overlay.active(); as req) {
      <div
        class="sel-backdrop"
        animate.enter="rsheet-enter"
        animate.leave="rsheet-leave"
        role="presentation"
        (click)="overlay.close()"
      >
        <section
          class="sel-sheet"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="req.title"
          (click)="$event.stopPropagation()"
        >
          <div class="sel-handle" aria-hidden="true"></div>

          <header class="sel-head">
            <h3>{{ req.title }}</h3>
            <button
              type="button"
              class="sel-close"
              aria-label="Close options"
              (click)="overlay.close()"
            >
              <svg lucideX [size]="17" aria-hidden="true"></svg>
            </button>
          </header>

          <div class="sel-list" role="listbox">
            @for (opt of req.options; track opt.value) {
              @let isSel = opt.value === req.value;
              <button
                type="button"
                role="option"
                class="sel-option"
                [class.is-selected]="isSel"
                [attr.aria-selected]="isSel"
                [disabled]="opt.disabled === true"
                (click)="overlay.choose(opt)"
              >
                <span class="opt-label">{{ opt.label }}</span>
                <span class="opt-right">
                  @if (opt.badge !== undefined && opt.badge !== null && opt.badge !== '') {
                    <span class="opt-badge tabular">{{ opt.badge }}</span>
                  }
                  @if (isSel) {
                    <span class="opt-check" aria-hidden="true">
                      <svg lucideCheck [size]="15"></svg>
                    </span>
                  }
                </span>
              </button>
            }
          </div>
        </section>
      </div>
    }
  `,
  styles: `
    .sel-backdrop {
      position: fixed;
      inset: 0;
      z-index: 120;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding: 0.75rem 0.75rem calc(0.75rem + var(--remote-safe-bottom));
      box-sizing: border-box;
      background: rgba(5, 8, 12, 0.74);
    }

    @media (min-width: 560px) {
      .sel-backdrop {
        align-items: center;
      }
    }

    .sel-sheet {
      width: min(26rem, 100%);
      max-height: min(76dvh, 34rem);
      display: flex;
      flex-direction: column;
      border-radius: 1.4rem;
      overflow: hidden;
      background: rgba(20, 24, 31, 0.9);
      backdrop-filter: blur(20px) saturate(165%);
      -webkit-backdrop-filter: blur(20px) saturate(165%);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.24),
        0 24px 58px rgba(0, 0, 0, 0.56);
    }

    .sel-handle {
      width: 2.5rem;
      height: 0.24rem;
      margin: 0.58rem auto 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.24);
      flex-shrink: 0;
    }

    .sel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.75rem 1.05rem 0.6rem;
      flex-shrink: 0;

      h3 {
        margin: 0;
        font-size: 0.98rem;
        font-weight: 700;
        color: #fff;
      }
    }

    .sel-close {
      display: grid;
      place-items: center;
      width: 2.65rem;
      height: 2.65rem;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.09);
      color: #fff;
      cursor: pointer;
    }

    .sel-list {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.15rem 0.9rem 1rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      touch-action: pan-y;
      min-height: 0;

      > * {
        flex: 0 0 auto;
      }
    }

    .sel-option {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      width: 100%;
      min-height: 2.95rem;
      padding: 0.45rem 0.85rem;
      border: 0;
      border-radius: 0.88rem;
      background: rgba(255, 255, 255, 0.055);
      color: rgba(255, 255, 255, 0.86);
      font: inherit;
      font-size: 0.88rem;
      font-weight: 580;
      text-align: left;
      cursor: pointer;

      &:active:not(:disabled) {
        transform: scale(0.98);
      }

      &:disabled {
        opacity: 0.4;
      }

      &.is-selected {
        background: rgba(111, 211, 227, 0.18);
        box-shadow: inset 0 0 0 1px rgba(111, 211, 227, 0.4);
        color: #fff;
        font-weight: 660;
      }
    }

    .opt-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }

    .opt-right {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      flex-shrink: 0;
    }

    .opt-badge {
      padding: 0.12rem 0.46rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.72);
      font-size: 0.72rem;
      font-weight: 640;
    }

    .opt-check {
      display: grid;
      place-items: center;
      color: #6fd3e3;
    }
  `,
})
export class RemoteSelectHost {
  readonly overlay = inject(RemoteSelectOverlayService);
}
