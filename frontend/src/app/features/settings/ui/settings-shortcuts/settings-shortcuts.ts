import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  HostListener,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  LucideCircleAlert,
  LucideKeyboard,
  LucideRotateCcw,
  LucideSearch,
  LucideX,
} from '@lucide/angular';

import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import {
  ShortcutActionId,
  ShortcutCategory,
  ShortcutDefinition,
  ShortcutsService,
  comboFromKeyboardEvent,
  formatShortcutCaps,
} from '../../../../core/shell/shortcuts.service';

interface ShortcutGroup {
  id: ShortcutCategory;
  title: string;
  items: ShortcutDefinition[];
}

interface PendingConflict {
  targetId: ShortcutActionId;
  combo: string;
  conflictWith: ShortcutDefinition;
}

interface BuiltInShortcutRef {
  label: string;
  description: string;
  caps: string[];
}

const CATEGORY_ORDER: readonly { id: ShortcutCategory; title: string }[] = [
  { id: 'playback', title: 'Playback' },
  { id: 'vocals', title: 'Vocals, Mic & Lyrics' },
  { id: 'navigation', title: 'Navigation & Views' },
];

const BUILT_IN_SHORTCUTS: readonly BuiltInShortcutRef[] = [
  {
    label: 'Close overlay / Clear selection',
    description: 'Dismiss open popovers, modals, song announcement, or catalog selection',
    caps: ['Esc'],
  },
  {
    label: 'Native fullscreen',
    description: 'Always toggles fullscreen alongside your custom fullscreen shortcut',
    caps: ['F11'],
  },
  {
    label: 'Add search result to queue',
    description: 'Queue the highlighted result directly from the search bar',
    caps: ['Shift', '↵'],
  },
  {
    label: 'Play search result next',
    description: 'Insert the highlighted search result right after the current song',
    caps: ['Alt', '↵'],
  },
  {
    label: 'Select all items in Catalog',
    description: 'Select every visible song or collection card in the current Catalog tab',
    caps: ['Ctrl', 'A'],
  },
  {
    label: 'Save in Metadata Editor',
    description: 'Save pending tag edits while the song metadata editor is open',
    caps: ['Ctrl', 'S'],
  },
  {
    label: 'Reorder party turn order',
    description: 'Move a focused singer up or down inside the Party & Turns popover',
    caps: ['Alt', '↑ / ↓'],
  },
];

@Component({
  selector: 'app-settings-shortcuts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Tooltip,
    LucideCircleAlert,
    LucideRotateCcw,
    LucideSearch,
    LucideX,
  ],
  template: `
    <div class="shortcuts-shell">
      <!-- Filter & Reset Bar -->
      <div class="shortcuts-toolbar">
        <label class="filter-field">
          <svg lucideSearch [size]="15" aria-hidden="true"></svg>
          <input
            type="search"
            placeholder="Filter shortcuts…"
            autocomplete="off"
            spellcheck="false"
            [value]="filterQuery()"
            (input)="filterQuery.set($any($event.target).value)"
            (keydown.escape)="filterQuery.set('')"
          />
          @if (filterQuery()) {
            <button
              type="button"
              class="clear-btn"
              aria-label="Clear filter"
              (click)="filterQuery.set('')"
            >
              <svg lucideX [size]="13" aria-hidden="true"></svg>
            </button>
          }
        </label>

        @if (shortcuts.hasCustomBindings()) {
          <button
            type="button"
            class="pill-btn"
            appTooltip="Restore every keyboard shortcut back to defaults"
            (click)="resetAll()"
          >
            <svg lucideRotateCcw [size]="13" aria-hidden="true"></svg>
            <span>Reset all</span>
          </button>
        }
      </div>

      <p class="shortcuts-hint">
        Click any shortcut badge to record a new key combination. Press <kbd>Esc</kbd> to cancel or
        <kbd>Backspace</kbd> to unassign.
      </p>

      @for (group of filteredGroups(); track group.id) {
        <div class="shortcut-group">
          <h3 class="group-title">{{ group.title }}</h3>
          <div class="group-list">
            @for (def of group.items; track def.id) {
              @let isRec = recordingId() === def.id;
              @let caps = shortcuts.capsFor(def.id);
              @let modified = shortcuts.isModified(def.id);
              @let conflict = pendingConflict()?.targetId === def.id ? pendingConflict() : null;
              <div class="shortcut-row" [class.is-recording]="isRec">
                <div class="shortcut-copy">
                  <strong>{{ def.label }}</strong>
                  <small>{{ def.description }}</small>
                </div>

                <div class="shortcut-controls">
                  @if (modified && !isRec) {
                    <button
                      type="button"
                      class="icon-reset-btn"
                      [appTooltip]="'Reset to ' + formatDefault(def.defaultCombo)"
                      [attr.aria-label]="'Reset ' + def.label + ' to default'"
                      (click)="resetOne(def.id)"
                    >
                      <svg lucideRotateCcw [size]="13" aria-hidden="true"></svg>
                    </button>
                  }

                  <button
                    type="button"
                    class="keybind-btn"
                    [class.is-recording]="isRec"
                    [class.is-unassigned]="!isRec && caps.length === 0"
                    [class.is-modified]="!isRec && modified"
                    [attr.aria-label]="
                      isRec
                        ? 'Listening for new shortcut for ' + def.label
                        : 'Change shortcut for ' + def.label
                    "
                    (click)="toggleRecording(def.id, $event)"
                  >
                    @if (isRec) {
                      <span class="recording-pulse" aria-hidden="true"></span>
                      <span class="recording-text">Press keys…</span>
                    } @else if (caps.length > 0) {
                      <span class="caps-row">
                        @for (cap of caps; track $index) {
                          <kbd>{{ cap }}</kbd>
                        }
                      </span>
                    } @else {
                      <span class="unassigned-text">Unassigned</span>
                    }
                  </button>
                </div>

                @if (conflict) {
                  <div class="conflict-bar" role="alert">
                    <span class="conflict-copy">
                      <svg lucideCircleAlert [size]="14" aria-hidden="true"></svg>
                      <span>
                        <strong>{{ formatCapsString(conflict.combo) }}</strong> is already used by
                        <em>{{ conflict.conflictWith.label }}</em>.
                      </span>
                    </span>
                    <div class="conflict-actions">
                      <button
                        type="button"
                        class="mini-btn is-primary"
                        (click)="confirmReplaceConflict()"
                      >
                        Replace
                      </button>
                      <button
                        type="button"
                        class="mini-btn"
                        (click)="cancelConflict()"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                }
              </div>
            }
          </div>
        </div>
      } @empty {
        <p class="empty-msg">No shortcuts match “{{ filterQuery() }}”.</p>
      }

      @if (filteredBuiltIns().length > 0) {
        <div class="shortcut-group is-builtin">
          <h3 class="group-title">Built-in &amp; Contextual</h3>
          <div class="group-list">
            @for (item of filteredBuiltIns(); track item.label) {
              <div class="shortcut-row is-readonly">
                <div class="shortcut-copy">
                  <strong>{{ item.label }}</strong>
                  <small>{{ item.description }}</small>
                </div>
                <div class="shortcut-controls">
                  <span class="caps-row is-static">
                    @for (cap of item.caps; track $index) {
                      <kbd>{{ cap }}</kbd>
                    }
                  </span>
                </div>
              </div>
            }
          </div>
        </div>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
    }

    .shortcuts-shell {
      display: grid;
      gap: 1.15rem;
    }

    .shortcuts-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      flex-wrap: wrap;
    }

    .filter-field {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      flex: 1 1 14rem;
      max-width: 22rem;
      height: 2.35rem;
      padding: 0 0.75rem;
      box-sizing: border-box;
      border-radius: 99rem;
      background: rgba(0, 0, 0, 0.24);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.56);
      transition: background-color 150ms ease, box-shadow 150ms ease;

      &:focus-within {
        color: #fff;
        background: rgba(0, 0, 0, 0.32);
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.22),
          inset 0 0 0 1px color-mix(in srgb, var(--cat-accent, #ffffff) 38%, transparent);
      }

      input {
        flex: 1;
        min-width: 0;
        border: 0;
        outline: 0;
        background: transparent;
        color: #fff;
        font: inherit;
        font-size: 0.84rem;

        &::placeholder {
          color: rgba(255, 255, 255, 0.42);
        }

        &::-webkit-search-cancel-button {
          display: none;
        }
      }

      .clear-btn {
        display: grid;
        place-items: center;
        width: 1.45rem;
        height: 1.45rem;
        padding: 0;
        border: 0;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.12);
        color: rgba(255, 255, 255, 0.85);
        cursor: pointer;

        &:hover {
          background: rgba(255, 255, 255, 0.22);
          color: #fff;
        }
      }
    }

    .pill-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      height: 2.25rem;
      padding: 0 0.9rem;
      border: 0;
      border-radius: 99rem;
      color: rgba(255, 255, 255, 0.88);
      background: rgba(255, 255, 255, 0.085);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
      font: inherit;
      font-size: 0.8rem;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 150ms ease, transform 140ms ease;

      &:hover {
        color: #fff;
        background: rgba(255, 255, 255, 0.16);
      }

      &:active {
        transform: scale(0.96);
      }
    }

    .shortcuts-hint {
      margin: -0.25rem 0 0;
      color: rgba(255, 255, 255, 0.54);
      font-size: 0.78rem;
      line-height: 1.45;

      kbd {
        display: inline-block;
        padding: 0.06rem 0.36rem;
        border-radius: 0.34rem;
        background: rgba(255, 255, 255, 0.11);
        color: rgba(255, 255, 255, 0.88);
        font: 600 0.72rem Inter, sans-serif;
      }
    }

    .shortcut-group {
      display: grid;
      gap: 0.45rem;
    }

    .group-title {
      margin: 0.2rem 0 0;
      color: rgba(255, 255, 255, 0.52);
      font-size: 0.71rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    .group-list {
      display: grid;
      border-radius: 0.95rem;
      background: rgba(255, 255, 255, 0.045);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
      overflow: hidden;
    }

    .shortcut-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem 1rem;
      padding: 0.72rem 0.95rem;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      transition: background-color 150ms ease;

      &:last-child {
        border-bottom: 0;
      }

      &:hover:not(.is-readonly) {
        background: rgba(255, 255, 255, 0.032);
      }

      &.is-recording {
        background: color-mix(in srgb, var(--cat-accent, #ffffff) 11%, rgba(255, 255, 255, 0.04));
      }
    }

    .shortcut-copy {
      display: grid;
      gap: 0.12rem;
      flex: 1 1 13rem;
      min-width: 0;

      strong {
        color: rgba(255, 255, 255, 0.94);
        font-size: 0.86rem;
        font-weight: 600;
      }

      small {
        color: rgba(255, 255, 255, 0.52);
        font-size: 0.75rem;
        line-height: 1.35;
      }
    }

    .shortcut-controls {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      flex: none;
    }

    .icon-reset-btn {
      display: grid;
      place-items: center;
      width: 1.85rem;
      height: 1.85rem;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: rgba(255, 255, 255, 0.56);
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;

      &:hover,
      &:focus-visible {
        background: rgba(255, 255, 255, 0.14);
        color: #fff;
      }
    }

    .keybind-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.42rem;
      min-width: 6.4rem;
      height: 2.15rem;
      padding: 0 0.72rem;
      border: 0;
      border-radius: 0.72rem;
      background: rgba(255, 255, 255, 0.08);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.15);
      color: #fff;
      font: inherit;
      cursor: pointer;
      transition:
        background-color 150ms ease,
        box-shadow 150ms ease,
        transform 130ms ease;

      &:hover,
      &:focus-visible {
        background: rgba(255, 255, 255, 0.15);
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.28),
          inset 0 0 0 1px rgba(255, 255, 255, 0.22);
      }

      &:active {
        transform: scale(0.97);
      }

      &.is-modified {
        background: color-mix(in srgb, var(--cat-accent, #ffffff) 18%, rgba(255, 255, 255, 0.08));
        box-shadow:
          inset 0 1px 0 color-mix(in srgb, var(--cat-accent, #ffffff) 44%, rgba(255, 255, 255, 0.2)),
          inset 0 0 0 1px color-mix(in srgb, var(--cat-accent, #ffffff) 34%, transparent);
      }

      &.is-recording {
        background: color-mix(in srgb, var(--cat-accent, #7dd3fc) 26%, rgba(255, 255, 255, 0.12));
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.36),
          0 0 0 2px color-mix(in srgb, var(--cat-accent, #7dd3fc) 55%, transparent);
      }

      &.is-unassigned {
        background: rgba(255, 255, 255, 0.045);
        color: rgba(255, 255, 255, 0.44);
      }
    }

    .caps-row {
      display: inline-flex;
      align-items: center;
      gap: 0.26rem;

      kbd {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 1.45rem;
        height: 1.45rem;
        padding: 0 0.38rem;
        box-sizing: border-box;
        border-radius: 0.38rem;
        background: rgba(0, 0, 0, 0.32);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
        color: rgba(255, 255, 255, 0.94);
        font: 650 0.74rem Inter, sans-serif;
        letter-spacing: 0.01em;
        white-space: nowrap;
      }

      &.is-static kbd {
        background: rgba(255, 255, 255, 0.09);
        color: rgba(255, 255, 255, 0.76);
      }
    }

    .recording-pulse {
      width: 0.45rem;
      height: 0.45rem;
      border-radius: 50%;
      background: color-mix(in srgb, var(--cat-accent, #7dd3fc) 90%, #fff);
      animation: shortcut-rec-pulse 1s ease-in-out infinite;
    }

    .recording-text {
      font-size: 0.78rem;
      font-weight: 650;
      color: #fff;
    }

    .unassigned-text {
      font-size: 0.76rem;
      font-weight: 550;
    }

    .conflict-bar {
      flex: 1 0 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.55rem;
      padding: 0.55rem 0.75rem;
      border-radius: 0.72rem;
      background: rgba(245, 158, 11, 0.14);
      box-shadow: inset 0 1px 0 rgba(253, 230, 138, 0.24);
      font-size: 0.77rem;
      color: #fde68a;

      .conflict-copy {
        display: inline-flex;
        align-items: center;
        gap: 0.45rem;

        em {
          font-style: normal;
          color: #fff;
          font-weight: 600;
        }
      }

      .conflict-actions {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
      }
    }

    .mini-btn {
      height: 1.85rem;
      padding: 0 0.72rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.12);
      color: rgba(255, 255, 255, 0.9);
      font: inherit;
      font-size: 0.75rem;
      font-weight: 650;
      cursor: pointer;

      &:hover {
        background: rgba(255, 255, 255, 0.22);
        color: #fff;
      }

      &.is-primary {
        background: rgba(245, 158, 11, 0.32);
        color: #fff;

        &:hover {
          background: rgba(245, 158, 11, 0.46);
        }
      }
    }

    .empty-msg {
      margin: 0.5rem 0;
      color: rgba(255, 255, 255, 0.56);
      font-size: 0.84rem;
    }

    @keyframes shortcut-rec-pulse {
      0%,
      100% {
        opacity: 0.45;
        transform: scale(0.85);
      }
      50% {
        opacity: 1;
        transform: scale(1.15);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .recording-pulse {
        animation: none;
      }
    }
  `,
})
export class SettingsShortcuts {
  protected readonly shortcuts = inject(ShortcutsService);
  private readonly destroyRef = inject(DestroyRef);

  readonly filterQuery = signal('');
  readonly recordingId = signal<ShortcutActionId | null>(null);
  readonly pendingConflict = signal<PendingConflict | null>(null);

  readonly filteredGroups = computed<ShortcutGroup[]>(() => {
    const q = this.filterQuery().trim().toLowerCase();
    const groups: ShortcutGroup[] = [];

    for (const cat of CATEGORY_ORDER) {
      const items = this.shortcuts.definitions.filter((def) => {
        if (def.category !== cat.id) return false;
        if (!q) return true;
        const binding = this.shortcuts.labelFor(def.id).toLowerCase();
        return (
          def.label.toLowerCase().includes(q) ||
          def.description.toLowerCase().includes(q) ||
          binding.includes(q) ||
          cat.title.toLowerCase().includes(q)
        );
      });
      if (items.length) {
        groups.push({ id: cat.id, title: cat.title, items });
      }
    }
    return groups;
  });

  readonly filteredBuiltIns = computed<readonly BuiltInShortcutRef[]>(() => {
    const q = this.filterQuery().trim().toLowerCase();
    if (!q) return BUILT_IN_SHORTCUTS;
    return BUILT_IN_SHORTCUTS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.caps.join(' ').toLowerCase().includes(q),
    );
  });

  constructor() {
    this.destroyRef.onDestroy(() => this.stopRecording());
  }

  toggleRecording(id: ShortcutActionId, event: MouseEvent): void {
    event.stopPropagation();
    if (this.recordingId() === id) {
      this.stopRecording();
      return;
    }
    this.pendingConflict.set(null);
    this.recordingId.set(id);
    this.shortcuts.isRecording.set(true);
  }

  resetOne(id: ShortcutActionId): void {
    this.stopRecording();
    this.pendingConflict.set(null);
    this.shortcuts.resetBinding(id);
  }

  resetAll(): void {
    this.stopRecording();
    this.pendingConflict.set(null);
    this.shortcuts.resetAll();
  }

  confirmReplaceConflict(): void {
    const conflict = this.pendingConflict();
    if (!conflict) return;
    this.shortcuts.setBinding(conflict.conflictWith.id, '');
    this.shortcuts.setBinding(conflict.targetId, conflict.combo);
    this.pendingConflict.set(null);
  }

  cancelConflict(): void {
    this.pendingConflict.set(null);
  }

  formatDefault(combo: string): string {
    return formatShortcutCaps(combo).join(' ');
  }

  formatCapsString(combo: string): string {
    return formatShortcutCaps(combo).join(' + ');
  }

  @HostListener('document:keydown', ['$event'])
  onCaptureKeydown(event: KeyboardEvent): void {
    const activeId = this.recordingId();
    if (!activeId) return;

    event.preventDefault();
    event.stopImmediatePropagation();

    if (event.key === 'Escape') {
      this.stopRecording();
      return;
    }

    if (
      (event.key === 'Backspace' || event.key === 'Delete') &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      this.shortcuts.setBinding(activeId, '');
      this.stopRecording();
      return;
    }

    const combo = comboFromKeyboardEvent(event);
    if (!combo) return;

    const conflict = this.shortcuts.findConflict(activeId, combo);
    this.stopRecording();

    if (conflict) {
      this.pendingConflict.set({ targetId: activeId, combo, conflictWith: conflict });
      return;
    }

    this.shortcuts.setBinding(activeId, combo);
  }

  @HostListener('document:click')
  onOutsideClick(): void {
    if (this.recordingId()) {
      this.stopRecording();
    }
  }

  private stopRecording(): void {
    this.recordingId.set(null);
    this.shortcuts.isRecording.set(false);
  }
}