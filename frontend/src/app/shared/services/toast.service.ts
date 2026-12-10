import { Injectable, signal } from '@angular/core';

export type ToastKind = 'success' | 'error' | 'info' | 'warning';
export type ToastSource = 'local' | 'remote';

export type ToastIconName =
  | 'check'
  | 'alert'
  | 'info'
  | 'mic'
  | 'mic-off'
  | 'headphones'
  | 'sparkles'
  | 'music'
  | 'sliders'
  | 'languages'
  | 'queue'
  | 'playlist'
  | 'user-plus'
  | 'user-minus'
  | 'users'
  | 'volume-x'
  | 'trash'
  | 'refresh'
  | 'disc';

export interface ToastAvatar {
  name: string;
  initials: string;
  imageUrl?: string | null;
  accentColor: string;
  badge?: 'added' | 'removed' | 'saved';
}

export interface ToastAction {
  label: string;
  variant?: 'primary' | 'default' | 'danger';
  /** Automatically dismisses the island after running `onClick`. */
  dismissOnClick?: boolean;
  onClick: () => void;
}

export interface ToastOptions {
  /** Reuses and morphs an active island with the same key instead of stacking duplicates. */
  slotKey?: string;
  eyebrow?: string;
  detail?: string;
  icon?: ToastIconName;
  accentColor?: string;
  /** Up to 3 song cover URLs (1 = single art tile, 2–3 = fanned stacked cover deck). */
  covers?: string[];
  /** Total count badge shown on multi-song cover stacks. */
  coverCount?: number;
  /** Singer avatar (standalone on singer updates, or corner badge when queueing for a singer). */
  avatar?: ToastAvatar;
  loading?: boolean;
  /** Sleeker compact capsule for rapid shortcut state toggles. */
  compact?: boolean;
  /** Distinguishes local actions from future Phone Remote triggers. */
  source?: ToastSource;
  actions?: ToastAction[];
  onDismiss?: () => void;
}

export interface ToastNotificationInput extends ToastOptions {
  message: string;
  kind?: ToastKind;
  durationMs?: number | null;
}

export interface Toast extends ToastOptions {
  id: number;
  revision: number;
  kind: ToastKind;
  message: string;
  durationMs: number | null;
}

interface TimerState {
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAtMs: number;
  paused: boolean;
}

const MAX_VISIBLE_TOASTS = 3;
const DEFAULT_TOAST_MS = 4200;
const DEFAULT_TOGGLE_MS = 2200;

function sanitizeCovers(covers?: string[]): string[] | undefined {
  if (!covers?.length) return undefined;
  const unique: string[] = [];
  for (const url of covers) {
    const trimmed = url?.trim();
    if (!trimmed || unique.includes(trimmed)) continue;
    unique.push(trimmed);
    if (unique.length >= 3) break;
  }
  return unique.length ? unique : undefined;
}

@Injectable({ providedIn: 'root' })
export class ToastService {
  private nextId = 1;
  private readonly timers = new Map<number, TimerState>();
  readonly toasts = signal<Toast[]>([]);

  /** Full Dynamic Island notification entry point with slot-morphing, covers, avatars, and actions. */
  notify(input: ToastNotificationInput): number {
    const {
      message,
      kind = 'info',
      durationMs = input.compact ? DEFAULT_TOGGLE_MS : DEFAULT_TOAST_MS,
      covers,
      ...rest
    } = input;

    const cleanCovers = sanitizeCovers(covers);

    if (rest.slotKey) {
      const existing = this.toasts().find((t) => t.slotKey === rest.slotKey);
      if (existing) {
        const updated: Toast = {
          ...existing,
          ...rest,
          covers: cleanCovers,
          kind,
          message,
          durationMs,
          revision: existing.revision + 1,
        };
        this.toasts.update((list) => list.map((t) => (t.id === existing.id ? updated : t)));
        this.clearTimer(existing.id);
        if (durationMs !== null) this.scheduleDismiss(existing.id, durationMs);
        return existing.id;
      }
    }

    const toast: Toast = {
      id: this.nextId++,
      revision: 1,
      kind,
      message,
      durationMs,
      ...rest,
      covers: cleanCovers,
    };

    const current = this.toasts();
    const evicted = current.length >= MAX_VISIBLE_TOASTS ? current.slice(0, current.length - (MAX_VISIBLE_TOASTS - 1)) : [];
    for (const old of evicted) {
      this.clearTimer(old.id);
    }

    this.toasts.update((list) => [...list.slice(-(MAX_VISIBLE_TOASTS - 1)), toast]);
    if (durationMs !== null) this.scheduleDismiss(toast.id, durationMs);
    return toast.id;
  }

  /** Compact slot-morphing Dynamic Island pill tailored for quick shortcut & state toggles. */
  toggle(
    slotKey: string,
    message: string,
    options?: Omit<ToastNotificationInput, 'message' | 'slotKey'>,
  ): number {
    return this.notify({
      compact: true,
      durationMs: DEFAULT_TOGGLE_MS,
      kind: 'info',
      ...options,
      slotKey,
      message,
    });
  }

  show(
    message: string,
    kind: ToastKind = 'info',
    durationMs: number | null = DEFAULT_TOAST_MS,
    extra?: ToastOptions,
  ): number {
    return this.notify({
      ...(extra ?? {}),
      message,
      kind,
      durationMs,
    });
  }

  update(
    id: number,
    patch: Partial<Omit<Toast, 'id' | 'revision'>>,
    durationMs?: number | null,
  ): void {
    const cleanPatch =
      'covers' in patch ? { ...patch, covers: sanitizeCovers(patch.covers) } : patch;
    this.toasts.update((list) =>
      list.map((t) =>
        t.id === id
          ? {
              ...t,
              ...cleanPatch,
              ...(durationMs !== undefined ? { durationMs } : {}),
              revision: t.revision + 1,
            }
          : t,
      ),
    );
    if (durationMs !== undefined) {
      this.clearTimer(id);
      if (durationMs !== null) this.scheduleDismiss(id, durationMs);
    }
  }

  success(message: string, detail?: string, extra?: ToastOptions): number {
    return this.notify({
      ...(extra ?? {}),
      message,
      kind: 'success',
      durationMs: extra?.compact ? DEFAULT_TOGGLE_MS : DEFAULT_TOAST_MS,
      ...(detail ? { detail } : {}),
    });
  }

  error(message: string, detail?: string, extra?: ToastOptions): number {
    return this.notify({
      ...(extra ?? {}),
      message,
      kind: 'error',
      durationMs: 7500,
      ...(detail ? { detail } : {}),
    });
  }

  dismissSlot(slotKey: string, notifyCallback = false): void {
    const match = this.toasts().find((t) => t.slotKey === slotKey);
    if (match) this.dismiss(match.id, notifyCallback);
  }

  dismiss(id: number, notifyCallback = true): void {
    this.clearTimer(id);
    const existing = this.toasts().find((t) => t.id === id);
    if (!existing) return;
    this.toasts.update((list) => list.filter((toast) => toast.id !== id));
    if (notifyCallback) existing.onDismiss?.();
  }

  pauseTimer(id: number): void {
    const state = this.timers.get(id);
    if (!state || state.paused || state.timer === null) return;
    clearTimeout(state.timer);
    state.timer = null;
    const elapsed = performance.now() - state.startedAtMs;
    state.remainingMs = Math.max(900, state.remainingMs - elapsed);
    state.paused = true;
  }

  resumeTimer(id: number): void {
    const state = this.timers.get(id);
    if (!state || !state.paused) return;
    state.paused = false;
    state.startedAtMs = performance.now();
    state.timer = setTimeout(() => {
      this.timers.delete(id);
      this.dismiss(id);
    }, state.remainingMs);
  }

  private scheduleDismiss(id: number, durationMs: number): void {
    this.clearTimer(id);
    const state: TimerState = {
      remainingMs: durationMs,
      startedAtMs: performance.now(),
      paused: false,
      timer: setTimeout(() => {
        this.timers.delete(id);
        this.dismiss(id);
      }, durationMs),
    };
    this.timers.set(id, state);
  }

  private clearTimer(id: number): void {
    const existing = this.timers.get(id);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    this.timers.delete(id);
  }
}