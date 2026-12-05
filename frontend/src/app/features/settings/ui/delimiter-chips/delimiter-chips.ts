import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { LucidePlus, LucideRotateCcw, LucideX } from '@lucide/angular';

const MAX_DELIMITERS = 32;

@Component({
  selector: 'app-delimiter-chips',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucidePlus, LucideRotateCcw, LucideX],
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
        }
      </div>

      <div class="chips-wrap" (click)="chipInput.focus()">
        @for (item of values(); track item) {
          <span class="chip">
            <code>{{ item }}</code>
            <button
              type="button"
              class="chip-remove"
              [attr.aria-label]="'Remove separator ' + item"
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
          maxlength="32"
          [attr.aria-label]="'Add ' + label()"
          [placeholder]="values().length ? 'Add separator…' : placeholder()"
          [value]="draft()"
          (input)="draft.set($any($event.target).value)"
          (keydown.enter)="commitDraft($event)"
          (keydown.backspace)="onBackspace()"
        />
        @if (draft().trim()) {
          <button
            type="button"
            class="chip-add-btn"
            aria-label="Add separator"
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
      padding: 1rem 1.15rem;
      border-radius: 1rem;
      background: rgba(255, 255, 255, 0.045);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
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
        font-size: 0.9rem;
        font-weight: 600;
      }

      small {
        color: rgba(255, 255, 255, 0.54);
        font-size: 0.78rem;
        line-height: 1.4;
      }
    }

    .reset-link {
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
      height: 1.85rem;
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
      gap: 0.42rem;
      min-height: 2.85rem;
      padding: 0.45rem 0.65rem;
      border-radius: 0.85rem;
      background: rgba(0, 0, 0, 0.24);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
      cursor: text;
      transition: box-shadow 160ms ease;

      &:focus-within {
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.26),
          inset 0 0 0 1px rgba(255, 255, 255, 0.24);
      }
    }

    .chip {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      height: 1.85rem;
      padding: 0 0.32rem 0 0.65rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.14);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
      color: #fff;

      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.8rem;
        font-weight: 600;
      }
    }

    .chip-remove {
      display: grid;
      place-items: center;
      width: 1.35rem;
      height: 1.35rem;
      padding: 0;
      border: 0;
      border-radius: 50%;
      color: rgba(255, 255, 255, 0.72);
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
      height: 1.85rem;
      padding: 0 0.3rem;
      border: 0;
      background: transparent;
      color: #fff;
      font: inherit;
      font-size: 0.85rem;
      outline: none;

      &::placeholder {
        color: rgba(255, 255, 255, 0.42);
      }
    }

    .chip-add-btn {
      display: grid;
      place-items: center;
      width: 1.75rem;
      height: 1.75rem;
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
    if (!current.includes(token) && current.length < MAX_DELIMITERS) {
      this.valuesChange.emit([...current, token]);
    }
    this.draft.set('');
  }

  remove(token: string): void {
    this.valuesChange.emit(this.values().filter((item) => item !== token));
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