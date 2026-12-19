import { Injectable, computed, inject, signal } from '@angular/core';
import { EMPTY, catchError } from 'rxjs';

import { SettingsService, UiDefaults } from '../api/settings.service';

export type ShortcutCategory = 'playback' | 'vocals' | 'navigation';

export type ShortcutActionId =
  | 'play-pause'
  | 'prev-track'
  | 'next-track'
  | 'seek-back'
  | 'seek-forward'
  | 'toggle-playback-mode'
  | 'mic-mute'
  | 'toggle-mic-monitor'
  | 'toggle-voice-fx'
  | 'cycle-guide-melody'
  | 'cycle-pitch-guide'
  | 'toggle-auto-key'
  | 'toggle-lyrics-script'
  | 'lyrics-offset-back'
  | 'lyrics-offset-forward'
  | 'open-search'
  | 'webview-find'
  | 'toggle-fullscreen'
  | 'toggle-queue'
  | 'toggle-sidebar'
  | 'nav-player'
  | 'nav-library'
  | 'nav-settings';

export interface ShortcutDefinition {
  id: ShortcutActionId;
  category: ShortcutCategory;
  label: string;
  description: string;
  defaultCombo: string;
  /** True when the shortcut uses Ctrl/Alt and may fire even while focused inside an input. */
  allowInInput?: boolean;
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  // Playback
  {
    id: 'play-pause',
    category: 'playback',
    label: 'Play / Pause',
    description: 'Toggle playback of the active track',
    defaultCombo: 'Space',
  },
  {
    id: 'prev-track',
    category: 'playback',
    label: 'Previous track / Restart',
    description: 'Restart current track or jump to previous queued track',
    defaultCombo: 'Shift+P',
  },
  {
    id: 'next-track',
    category: 'playback',
    label: 'Next track',
    description: 'Skip to the next queued song',
    defaultCombo: 'N',
  },
  {
    id: 'seek-back',
    category: 'playback',
    label: 'Seek backward (5s)',
    description: 'Jump backward 5 seconds on the Now Playing stage',
    defaultCombo: 'ArrowLeft',
  },
  {
    id: 'seek-forward',
    category: 'playback',
    label: 'Seek forward (5s)',
    description: 'Jump forward 5 seconds on the Now Playing stage',
    defaultCombo: 'ArrowRight',
  },
  {
    id: 'toggle-playback-mode',
    category: 'playback',
    label: 'Switch Original / Karaoke MIDI',
    description: 'Toggle audio source on hybrid songs',
    defaultCombo: 'S',
  },

  // Vocals, Mic & Lyrics
  {
    id: 'mic-mute',
    category: 'vocals',
    label: 'Mute / Unmute microphone',
    description: 'Instantly mute or unmute microphone input & live monitor',
    defaultCombo: 'M',
  },
  {
    id: 'toggle-mic-monitor',
    category: 'vocals',
    label: 'Toggle live mic monitor',
    description: 'Turn live vocal monitoring on or off',
    defaultCombo: 'Shift+M',
  },
  {
    id: 'toggle-voice-fx',
    category: 'vocals',
    label: 'Toggle Voice FX bypass',
    description: 'Enable or bypass the live vocal effects rack',
    defaultCombo: 'X',
  },
  {
    id: 'cycle-guide-melody',
    category: 'vocals',
    label: 'Cycle guide melody',
    description: 'Cycle guide melody between Off, Manual, and Auto',
    defaultCombo: 'G',
  },
  {
    id: 'cycle-pitch-guide',
    category: 'vocals',
    label: 'Cycle pitch guide mode',
    description: 'Cycle pitch guide between Ribbon, Dot, Practice, and Off',
    defaultCombo: 'P',
  },
  {
    id: 'toggle-auto-key',
    category: 'vocals',
    label: 'Toggle auto key match',
    description: 'Enable or disable automatic singer key matching',
    defaultCombo: 'K',
  },
  {
    id: 'toggle-lyrics-script',
    category: 'vocals',
    label: 'Toggle Original / Romanized lyrics',
    description: 'Switch between original script and romanized readings',
    defaultCombo: 'R',
  },
  {
    id: 'lyrics-offset-back',
    category: 'vocals',
    label: 'Lyrics timing −0.1s',
    description: 'Nudge lyrics 100 ms earlier on the active song',
    defaultCombo: ',',
  },
  {
    id: 'lyrics-offset-forward',
    category: 'vocals',
    label: 'Lyrics timing +0.1s',
    description: 'Nudge lyrics 100 ms later on the active song',
    defaultCombo: '.',
  },

  // Navigation & Views
  {
    id: 'open-search',
    category: 'navigation',
    label: 'Search catalog',
    description: 'Focus Kanta’s in-app song, artist, and album search bar',
    defaultCombo: 'Ctrl+F',
    allowInInput: true,
  },
  {
    id: 'webview-find',
    category: 'navigation',
    label: 'Find on page (WebView)',
    description: 'Open WebView2’s built-in page find bar',
    defaultCombo: 'Ctrl+Shift+F',
    allowInInput: true,
  },
  {
    id: 'toggle-fullscreen',
    category: 'navigation',
    label: 'Toggle fullscreen',
    description: 'Enter or exit fullscreen stage mode (F11 also works)',
    defaultCombo: 'F',
  },
  {
    id: 'toggle-queue',
    category: 'navigation',
    label: 'Toggle queue drawer',
    description: 'Pin or close the right-hand Queue drawer',
    defaultCombo: 'Q',
  },
  {
    id: 'toggle-sidebar',
    category: 'navigation',
    label: 'Toggle navigation sidebar',
    description: 'Open or close the left-hand navigation rail',
    defaultCombo: 'B',
  },
  {
    id: 'nav-player',
    category: 'navigation',
    label: 'Go to Now Playing',
    description: 'Switch to the main karaoke stage',
    defaultCombo: 'Alt+1',
    allowInInput: true,
  },
  {
    id: 'nav-library',
    category: 'navigation',
    label: 'Go to Catalog',
    description: 'Switch to the song catalog view',
    defaultCombo: 'Alt+2',
    allowInInput: true,
  },
  {
    id: 'nav-settings',
    category: 'navigation',
    label: 'Go to Settings',
    description: 'Switch to Settings',
    defaultCombo: 'Alt+3',
    allowInInput: true,
  },
];

const STORAGE_KEY = 'kanta.shortcuts.v1';
const DEFS_BY_ID = new Map<ShortcutActionId, ShortcutDefinition>(
  SHORTCUT_DEFINITIONS.map((d) => [d.id, d]),
);
const MODIFIER_ONLY_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph']);

const CODE_TO_KEY: Record<string, string> = {
  Space: 'Space',
  Minus: '-',
  NumpadSubtract: '-',
  Equal: '=',
  NumpadAdd: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
};

const SPECIAL_DISPLAY_MAP: Record<string, string> = {
  Space: 'Space',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Escape: 'Esc',
  Backspace: '⌫',
  Delete: 'Del',
  Enter: '↵',
  '=': '+',
  '-': '−',
};

function normalizeKeyToken(event: KeyboardEvent): string | null {
  if (MODIFIER_ONLY_KEYS.has(event.key)) return null;

  if (event.code === 'Space' || event.key === ' ') return 'Space';
  if (/^Key([A-Z])$/.test(event.code)) return event.code.slice(3);
  if (/^Digit([0-9])$/.test(event.code)) return event.code.slice(5);
  if (/^Numpad([0-9])$/.test(event.code)) return event.code.slice(6);
  if (CODE_TO_KEY[event.code]) return CODE_TO_KEY[event.code];

  if (/^F([1-9]|1[0-2])$/.test(event.key)) return event.key;
  if (
    [
      'ArrowLeft',
      'ArrowRight',
      'ArrowUp',
      'ArrowDown',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'Tab',
      'Enter',
      'Backspace',
      'Delete',
      'Insert',
    ].includes(event.key)
  ) {
    return event.key;
  }

  if (event.key.length === 1) {
    return event.key.toUpperCase();
  }
  return null;
}

export function comboFromKeyboardEvent(event: KeyboardEvent): string | null {
  const key = normalizeKeyToken(event);
  if (!key) return null;

  const isAltGr =
    typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');

  const parts: string[] = [];
  if ((event.ctrlKey || event.metaKey) && !isAltGr) parts.push('Ctrl');
  if (event.altKey && !isAltGr) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

export function normalizeStoredCombo(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  const tokens = trimmed
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean);
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = '';

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'ctrl' || low === 'control' || low === 'meta' || low === 'cmd') {
      ctrl = true;
    } else if (low === 'alt' || low === 'option') {
      alt = true;
    } else if (low === 'shift') {
      shift = true;
    } else if (low === 'space' || low === 'spacebar') {
      key = 'Space';
    } else if (tok.length === 1) {
      key = tok.toUpperCase();
    } else {
      key = tok;
    }
  }
  if (!key) return '';

  const parts: string[] = [];
  if (ctrl) parts.push('Ctrl');
  if (alt) parts.push('Alt');
  if (shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

export function formatShortcutCaps(combo: string): string[] {
  if (!combo) return [];
  return combo.split('+').map((part) => SPECIAL_DISPLAY_MAP[part] ?? part);
}

export function formatShortcutLabel(combo: string): string {
  return formatShortcutCaps(combo).join(' ');
}

function readStoredOverrides(): Partial<Record<ShortcutActionId, string>> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<Record<ShortcutActionId, string>> = {};
    for (const [id, val] of Object.entries(parsed)) {
      if (!DEFS_BY_ID.has(id as ShortcutActionId) || typeof val !== 'string') continue;
      out[id as ShortcutActionId] = val === '' ? '' : normalizeStoredCombo(val);
    }
    return out;
  } catch {
    return {};
  }
}

@Injectable({ providedIn: 'root' })
export class ShortcutsService {
  private readonly settingsService = inject(SettingsService);

  readonly definitions = SHORTCUT_DEFINITIONS;
  private readonly _overrides = signal<Partial<Record<ShortcutActionId, string>>>(
    readStoredOverrides(),
  );
  readonly overrides = this._overrides.asReadonly();

  /** True while the Settings shortcut recorder is waiting for a key press (suppresses global actions). */
  readonly isRecording = signal(false);

  /** Brief bypass window so synthesized Ctrl+F from Rust `open_webview_find` never trips any app shortcut. */
  private nativeFindBypassUntil = 0;

  readonly bindings = computed<Record<ShortcutActionId, string>>(() => {
    const ov = this._overrides();
    const map = {} as Record<ShortcutActionId, string>;
    for (const def of SHORTCUT_DEFINITIONS) {
      map[def.id] = def.id in ov ? (ov[def.id] ?? '') : def.defaultCombo;
    }
    return map;
  });

  readonly hasCustomBindings = computed(() => Object.keys(this._overrides()).length > 0);

  isBypassed(): boolean {
    return performance.now() < this.nativeFindBypassUntil;
  }

  bindingFor(id: ShortcutActionId): string {
    return this.bindings()[id] ?? '';
  }

  labelFor(id: ShortcutActionId): string {
    return formatShortcutLabel(this.bindingFor(id));
  }

  capsFor(id: ShortcutActionId): string[] {
    return formatShortcutCaps(this.bindingFor(id));
  }

  isModified(id: ShortcutActionId): boolean {
    const def = DEFS_BY_ID.get(id);
    if (!def) return false;
    return this.bindingFor(id) !== def.defaultCombo;
  }

  matches(id: ShortcutActionId, event: KeyboardEvent): boolean {
    if (this.isRecording() || this.isBypassed()) return false;
    const expected = this.bindingFor(id);
    if (!expected) return false;

    const actual = comboFromKeyboardEvent(event);
    if (!actual) return false;

    return actual === expected;
  }

  /**
   * Triggers WebView2's built-in Find bar on Windows Tauri builds while suppressing all Kanta
   * shortcut listeners briefly so synthesized Ctrl+F never trips Search, Fullscreen (F), or Shift+F.
   */
  async triggerWebViewFind(): Promise<boolean> {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
      return false;
    }
    this.nativeFindBypassUntil = performance.now() + 650;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_webview_find');
      return true;
    } catch {
      this.nativeFindBypassUntil = 0;
      return false;
    }
  }

  findConflict(id: ShortcutActionId, combo: string): ShortcutDefinition | null {
    const normalized = normalizeStoredCombo(combo);
    if (!normalized) return null;
    const all = this.bindings();
    for (const def of SHORTCUT_DEFINITIONS) {
      if (def.id !== id && all[def.id] === normalized) {
        return def;
      }
    }
    return null;
  }

  setBinding(id: ShortcutActionId, rawCombo: string): void {
    const def = DEFS_BY_ID.get(id);
    if (!def) return;
    const normalized = rawCombo === '' ? '' : normalizeStoredCombo(rawCombo);
    this._overrides.update((cur) => {
      const next = { ...cur };
      if (normalized === def.defaultCombo) {
        delete next[id];
      } else {
        next[id] = normalized;
      }
      return next;
    });
    this.persistAndSync();
  }

  resetBinding(id: ShortcutActionId): void {
    this._overrides.update((cur) => {
      if (!(id in cur)) return cur;
      const next = { ...cur };
      delete next[id];
      return next;
    });
    this.persistAndSync();
  }

  resetAll(): void {
    this._overrides.set({});
    this.persistAndSync();
  }

  hydrateFromBackend(ui?: (UiDefaults & { shortcuts?: Record<string, string> }) | null): void {
    const remote = ui?.shortcuts;
    if (!remote || typeof remote !== 'object') return;
    const next: Partial<Record<ShortcutActionId, string>> = {};
    for (const [id, val] of Object.entries(remote)) {
      const def = DEFS_BY_ID.get(id as ShortcutActionId);
      if (!def || typeof val !== 'string') continue;
      const normalized = val === '' ? '' : normalizeStoredCombo(val);
      if (normalized !== def.defaultCombo) {
        next[id as ShortcutActionId] = normalized;
      }
    }
    this._overrides.set(next);
    this.persistLocal(next);
  }

  private persistAndSync(): void {
    const current = this._overrides();
    this.persistLocal(current);
    this.settingsService
      .patchUiSettings({ shortcuts: current } as UiDefaults)
      .pipe(catchError(() => EMPTY))
      .subscribe();
  }

  private persistLocal(overrides: Partial<Record<ShortcutActionId, string>>): void {
    try {
      if (Object.keys(overrides).length === 0) {
        globalThis.localStorage?.removeItem(STORAGE_KEY);
      } else {
        globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(overrides));
      }
    } catch {
      // Ignore unavailable storage.
    }
  }
}