import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { LucideCheck } from '@lucide/angular';
import { InfoTip } from '../../../../shared/components/info-tip/info-tip';

export interface SettingsOption {
  value: string;
  label: string;
  description?: string;
  note?: string;
  badge?: string;
  recommended?: boolean;
  tip?: string;
  disabled?: boolean;
}

@Component({
  selector: 'app-settings-option-group',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [InfoTip, LucideCheck],
  template: `
    <div
      class="option-grid"
      [class.cols-3]="columns() === 3"
      [class.cols-4]="columns() === 4"
      role="radiogroup"
      [attr.aria-label]="label()"
    >
      @for (option of options(); track option.value) {
        <div
          class="option-card"
          role="radio"
          [attr.tabindex]="option.disabled ? -1 : 0"
          [class.selected]="selected() === option.value"
          [class.is-recommended]="option.recommended && !option.disabled"
          [class.is-disabled]="option.disabled"
          [attr.aria-checked]="selected() === option.value"
          [attr.aria-disabled]="option.disabled || null"
          (click)="choose(option)"
          (keydown.enter)="onKeySelect($event, option)"
          (keydown.space)="onKeySelect($event, option)"
        >
          <span class="selected-mark" [class.is-visible]="selected() === option.value" aria-hidden="true">
            <svg lucideCheck [size]="11"></svg>
          </span>

          <span class="card-title-row">
            <strong>{{ option.label }}</strong>
            @if (option.tip) {
              <app-info-tip [text]="option.tip" [ariaLabel]="'About ' + option.label" />
            }
          </span>

          @if (option.badge || option.recommended) {
            <span class="card-badge-row">
              <span class="card-badge" [class.is-recommended]="option.recommended">
                {{ option.badge || 'Recommended' }}
              </span>
            </span>
          }

          @if (option.description) {
            <span class="card-meta">{{ option.description }}</span>
          }
          @if (option.note) {
            <span class="card-note">{{ option.note }}</span>
          }
        </div>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
    }

    .option-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.55rem;

      &.cols-3 {
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }

      &.cols-4 {
        grid-template-columns: repeat(4, minmax(0, 1fr));
      }
    }

    .option-card {
      position: relative;
      display: grid;
      align-content: start;
      gap: 0.28rem;
      min-height: 4rem;
      padding: 0.78rem 0.9rem;
      border: 0;
      border-radius: 0.92rem;
      color: rgba(255, 255, 255, 0.72);
      background: rgba(255, 255, 255, 0.042);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
      user-select: none;
      cursor: pointer;
      transition:
        background-color 170ms var(--ease-out),
        box-shadow 170ms var(--ease-out),
        color 150ms ease,
        transform 140ms var(--ease-spring-soft);

      &:hover:not(.is-disabled):not(.selected) {
        color: #fff;
        background: rgba(255, 255, 255, 0.085);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
      }

      &:active:not(.is-disabled) {
        transform: scale(0.985);
      }

      &:focus-visible {
        outline: 2px solid color-mix(in srgb, var(--cat-accent, #ffffff) 65%, #ffffff);
        outline-offset: 2px;
      }

      &.selected {
        color: #fff;
        background: color-mix(in srgb, var(--cat-accent, #ffffff) 16%, rgba(255, 255, 255, 0.095));
        box-shadow:
          inset 0 1px 0 color-mix(in srgb, var(--cat-accent, #ffffff) 48%, rgba(255, 255, 255, 0.24)),
          inset 0 0 0 1.5px color-mix(in srgb, var(--cat-accent, #ffffff) 46%, transparent);

        &:hover:not(.is-disabled) {
          background: color-mix(in srgb, var(--cat-accent, #ffffff) 20%, rgba(255, 255, 255, 0.11));
        }

        .card-meta {
          color: rgba(255, 255, 255, 0.84);
        }

        .card-note {
          color: rgba(255, 255, 255, 0.62);
        }
      }

      &.is-disabled {
        cursor: not-allowed;
        opacity: 0.36;
      }
    }

    .selected-mark {
      position: absolute;
      top: 0.68rem;
      right: 0.68rem;
      display: grid;
      place-items: center;
      width: 1.12rem;
      height: 1.12rem;
      border-radius: 50%;
      background: color-mix(in srgb, var(--cat-accent, rgba(255, 255, 255, 0.92)) 90%, #ffffff);
      color: #0f1318;
      opacity: 0;
      transform: scale(0.45);
      pointer-events: none;
      transition:
        opacity 160ms ease,
        transform 220ms var(--ease-spring-soft);

      &.is-visible {
        opacity: 1;
        transform: scale(1);
      }
    }

    .card-title-row {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      min-width: 0;
      padding-right: 1.45rem;

      strong {
        color: rgba(255, 255, 255, 0.95);
        font-size: 0.85rem;
        font-weight: 620;
        line-height: 1.25;
      }
    }

    .card-badge-row {
      display: flex;
      align-items: center;
    }

    .card-badge {
      padding: 0.08rem 0.44rem;
      border-radius: 99rem;
      background: color-mix(in srgb, var(--cat-accent, #96ecd7) 18%, rgba(255, 255, 255, 0.05));
      box-shadow: inset 0 1px 0 color-mix(in srgb, var(--cat-accent, #96ecd7) 34%, transparent);
      color: color-mix(in srgb, var(--cat-accent, #b4f5e4) 92%, #ffffff);
      font-size: 0.6rem;
      font-weight: 680;
      letter-spacing: 0.03em;
      text-transform: uppercase;
    }

    .card-meta {
      font-size: 0.75rem;
      color: rgba(255, 255, 255, 0.58);
      line-height: 1.35;
    }

    .card-note {
      font-size: 0.71rem;
      color: rgba(255, 255, 255, 0.44);
      line-height: 1.3;
    }

    @media (max-width: 820px) {
      .option-grid.cols-4 {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }

    @media (max-width: 620px) {
      .option-grid,
      .option-grid.cols-3,
      .option-grid.cols-4 {
        grid-template-columns: 1fr;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .option-card,
      .selected-mark {
        transition: none;
      }
    }
  `,
})
export class SettingsOptionGroup {
  readonly label = input.required<string>();
  readonly options = input.required<SettingsOption[]>();
  readonly selected = input.required<string>();
  readonly columns = input<2 | 3 | 4>(2);
  readonly selectedChange = output<string>();

  choose(option: SettingsOption): void {
    if (option.disabled) return;
    this.selectedChange.emit(option.value);
  }

  onKeySelect(event: Event, option: SettingsOption): void {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    this.choose(option);
  }
}