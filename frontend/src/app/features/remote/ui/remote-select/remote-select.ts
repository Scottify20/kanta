import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { LucideChevronDown } from '@lucide/angular';

import { RemoteSelectOverlayService } from './remote-select.service';

export interface RemoteSelectOption<T = string> {
  value: T;
  label: string;
  badge?: string | number | null;
  disabled?: boolean;
}

/**
 * Touch-first mobile liquid-glass select button matching Kanta's theme.
 * Renders only the trigger and delegates the option bottom sheet to RemoteSelectOverlayService
 * at root level so sticky toolbars, backdrop-filter, and overflow clipping never affect it.
 */
@Component({
  selector: 'app-remote-select',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideChevronDown],
  template: `
    <button
      type="button"
      class="select-trigger"
      [class.is-compact]="compact()"
      [class.is-full]="fullWidth()"
      [disabled]="disabled()"
      [attr.aria-label]="ariaLabel() || label() || placeholder()"
      [attr.aria-expanded]="open()"
      (click)="openSheet($event)"
    >
      <ng-content select="[select-icon]" />
      <span class="trigger-text">{{ selectedLabel() }}</span>
      <svg
        lucideChevronDown
        [size]="compact() ? 14 : 16"
        class="trigger-chev"
        [class.is-open]="open()"
        aria-hidden="true"
      ></svg>
    </button>
  `,
  styles: `
    :host {
      display: inline-block;
      max-width: 100%;
    }

    .select-trigger {
      display: inline-flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      min-height: 2.75rem;
      max-width: 100%;
      padding: 0 0.78rem 0 0.88rem;
      border: 0;
      border-radius: 99rem;
      background: var(--remote-card-elevated, rgba(255, 255, 255, 0.095));
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
      color: rgba(255, 255, 255, 0.92);
      font: inherit;
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
      transition: transform 140ms var(--ease-out), background-color 150ms ease;

      &.is-compact {
        padding: 0 0.68rem 0 0.82rem;
      }

      &.is-full {
        width: 100%;
        border-radius: 0.9rem;
        min-height: 2.95rem;
        padding: 0 0.9rem;
        background: rgba(10, 14, 20, 0.54);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
      }

      &:active:not(:disabled) {
        transform: scale(0.97);
      }

      &:disabled {
        opacity: 0.5;
        cursor: default;
      }
    }

    .trigger-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }

    .trigger-chev {
      flex-shrink: 0;
      color: rgba(255, 255, 255, 0.62);
      transition: transform 180ms var(--ease-spring-soft);

      &.is-open {
        transform: rotate(180deg);
      }
    }
  `,
})
export class RemoteSelect<T = string> {
  private readonly overlay = inject(RemoteSelectOverlayService);
  private readonly destroyRef = inject(DestroyRef);

  readonly options = input.required<readonly RemoteSelectOption<T>[]>();
  readonly value = input<T | null>(null);
  readonly label = input('');
  readonly ariaLabel = input('');
  readonly placeholder = input('Select…');
  readonly compact = input(false);
  readonly fullWidth = input(false);
  readonly disabled = input(false);

  readonly valueChange = output<T>();
  readonly openChange = output<boolean>();

  readonly open = signal(false);

  readonly selectedLabel = computed(() => {
    const val = this.value();
    const match = this.options().find((o) => o.value === val);
    return match ? match.label : this.placeholder();
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.open()) {
        this.overlay.close(false);
      }
    });
  }

  openSheet(event: Event): void {
    event.stopPropagation();
    if (this.disabled()) return;
    this.open.set(true);
    this.openChange.emit(true);
    this.overlay.open<T>({
      title: this.label() || this.ariaLabel() || this.placeholder(),
      options: this.options(),
      value: this.value(),
      onSelect: (val) => this.valueChange.emit(val),
      onClose: () => {
        this.open.set(false);
        this.openChange.emit(false);
      },
    });
  }
}
