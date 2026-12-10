import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { LucidePlus, LucideRotateCcw, LucideTrash2, LucideX } from '@lucide/angular';

@Component({
  selector: 'app-delimiter-chips',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucidePlus, LucideRotateCcw, LucideTrash2, LucideX],
  template: `
    <div class="delimiter-box">
      <div class="delimiter-header">
        <div class="delimiter-copy">
          <strong>{{ label() }}</strong>
          @if (hint()) {
            <small>{{ hint() }}</small>
          }
        </div>
        @if (defaults().length) {
          <button
            class="reset-link"
            type="button"
            [disabled]="isAtDefault()"
            (click)="resetDefaults()"
          >
            <svg lucideRotateCcw [size]="12" aria-hidden="true"></svg>
            <span>Reset</span>
          </button>
        } @else if (allowClear() && values().length) {
          <button
            class="reset-link"
            type="button"
            (click)="clearAll()"
          >
            <svg lucideTrash2 [size]="12" aria-hidden="true"></svg>
            <span>Clear</span>
          </button>
        }
      </div>

      <div class="chips-wrap" (click)="chipInput.focus()">
        @for (item of values(); track item) {
          <span class="chip" [class.is-text]="!mono()">
            @if (mono()) {
              <code>{{ item }}</code>
            } @else {
              <span>{{ item }}</span>
            }
            <button
              type="button"
              class="chip-remove"
              [attr.aria-label]="'Remove ' + itemLabel() + ' ' + item"
              (click)="remove(item); $event.stopPropagation()"
            >
              <svg lucideX [size]="12" aria-hidden="true"></svg>
            </button>
          </span>
        }
        <input
          #chipInput
          type="text"
          class="chip-input"
          autocomplete="off"
          spellcheck="false"
          [attr.maxlength]="maxLength()"
          [attr.aria-label]="'Add ' + label()"
          [placeholder]="values().length ? 'Add ' + itemLabel() + '…' : placeholder()"
          [value]="draft()"
          (input)="draft.set($any($event.target).value)"
          (keydown.enter)="commitDraft($event)"
          (keydown.backspace)="onBackspace()"
        />
        @if (draft().trim()) {
          <button
            type="button"
            class="chip-add-btn"
            [attr.aria-label]="'Add ' + itemLabel()"
            (click)="commitDraft($event)"
          >
            <svg lucidePlus [size]="13" aria-hidden="true"></svg>
          </button>
        }
      </div>
    </div>
  `,
  styles: `
    :host {
      display: block;
    }

    .delimiter-box {
      display: grid;
      gap: 0.65rem;
      padding: 0.95rem 1.1rem;
      border-radius: 0.95rem;
      background: rgba(255, 255, 255, 0.042);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.085);
    }

    .delimiter-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
    }

    .delimiter-copy {
      display: grid;
      gap: 0.16rem;

      strong {
        color: #fff;
        font-size: 0.88rem;
        font-weight: 600;
      }

      small {
        color: rgba(255, 255, 255, 0.54);
        font-size: 0.76rem;
        line-height: 1.4;
      }
    }

    .reset-link {
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
      height: 1.8rem;
      padding: 0 0.65rem;
      border: 0;
      border-radius: 99rem;
      color: rgba(255, 255, 255, 0.72);
      background: rgba(255, 255, 255, 0.07);
      font: inherit;
      font-size: 0.73rem;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 150ms ease, color 150ms ease;

      &:hover:not(:disabled) {
        color: #fff;
        background: rgba(255, 255, 255, 0.14);
      }

      &:disabled {
        opacity: 0.35;
        cursor: default;
      }
    }

    .chips-wrap {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.4rem;
      min-height: 2.75rem;
      padding: 0.42rem 0.62rem;
      border-radius: 0.82rem;
      background: rgba(0, 0, 0, 0.24);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
      cursor: text;
      transition: box-shadow 160ms ease, background-color 160ms ease;

      &:focus-within {
        background: rgba(0, 0, 0, 0.3);
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.22),
          inset 0 0 0 1px color-mix(in srgb, var(--cat-accent, #ffffff) 38%, transparent);
      }
    }

    .chip {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      height: 1.82rem;
      padding: 0 0.3rem 0 0.64rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.12);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2);
      color: #fff;

      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.79rem;
        font-weight: 600;
      }

      &.is-text {
        background: color-mix(in srgb, var(--cat-accent, #ffffff) 16%, rgba(255, 255, 255, 0.09));
        box-shadow: inset 0 1px 0 color-mix(in srgb, var(--cat-accent, #ffffff) 34%, rgba(255, 255, 255, 0.18));

        span {
          font-size: 0.79rem;
          font-weight: 560;
        }
      }
    }

    .chip-remove {
      display: grid;
      place-items: center;
      width: 1.32rem;
      height: 1.32rem;
      padding: 0;
      border: 0;
      border-radius: 50%;
      color: rgba(255, 255, 255, 0.7);
      background: transparent;
      cursor: pointer;

      &:hover {
        color: #fff;
        background: rgba(255, 255, 255, 0.18);
      }
    }

    .chip-input {
      flex: 1 1 7rem;
      min-width: 6rem;
      height: 1.82rem;
      padding: 0 0.3rem;
      border: 0;
      background: transparent;
      color: #fff;
      font: inherit;
      font-size: 0.83rem;
      outline: none;

      &::placeholder {
        color: rgba(255, 255, 255, 0.4);
      }
    }

    .chip-add-btn {
      display: grid;
      place-items: center;
      width: 1.72rem;
      height: 1.72rem;
      padding: 0;
      border: 0;
      border-radius: 50%;
      color: #fff;
      background: var(--liquid-glass-cta);
      cursor: pointer;
    }
  `,
})
export class DelimiterChips {
  readonly label = input.required<string>();
  readonly hint = input('');
  readonly placeholder = input('Type a separator and press Enter');
  readonly itemLabel = input('separator');
  readonly mono = input(true);
  readonly caseInsensitive = input(false);
  readonly allowClear = input(false);
  readonly maxItems = input(32);
  readonly maxLength = input(32);
  readonly values = input.required<string[]>();
  readonly defaults = input<readonly string[]>([]);
  readonly valuesChange = output<string[]>();

  readonly draft = signal('');

  isAtDefault(): boolean {
    const cur = this.values();
    const def = this.defaults();
    return cur.length === def.length && cur.every((item, i) => item === def[i]);
  }

  commitDraft(event: Event): void {
    event.preventDefault();
    const token = this.draft().trim();
    if (!token) return;
    const current = this.values();
    const exists = this.caseInsensitive()
      ? current.some((item) => item.toLowerCase() === token.toLowerCase())
      : current.includes(token);
    if (!exists && current.length < this.maxItems()) {
      this.valuesChange.emit([...current, token]);
    }
    this.draft.set('');
  }

  remove(token: string): void {
    this.valuesChange.emit(this.values().filter((item) => item !== token));
  }

  clearAll(): void {
    if (!this.values().length) return;
    this.valuesChange.emit([]);
    this.draft.set('');
  }

  onBackspace(): void {
    if (this.draft()) return;
    const current = this.values();
    if (current.length) {
      this.valuesChange.emit(current.slice(0, -1));
    }
  }

  resetDefaults(): void {
    if (!this.defaults().length) return;
    this.valuesChange.emit([...this.defaults()]);
    this.draft.set('');
  }
}