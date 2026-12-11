import { Injectable, inject, signal } from '@angular/core';
import { Subject, catchError, debounceTime, EMPTY, switchMap } from 'rxjs';
import {
  SettingsService,
  ToastDurationPreset,
  ToastPosition,
  UiDefaults,
} from '../api/settings.service';

export type ToastKind = 'success' | 'error' | 'info' | 'warning';
export type ToastSource = 'local' | 'remote';
export type ToastCategory =
  | 'playback'
  | 'queue'
  | 'party'
  | 'remote'
  | 'remote-playback'
  | 'remote-queue'
  | 'remote-mix'
  | 'remote-party'
  | 'error';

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
  /** Semantic category used by host notification preferences. */
  category?: ToastCategory;
  actions?: ToastAction[];
  onDismiss?: () => void;
}

export interface ToastNotificationInput extends ToastOptions {
  message: string;
  kind?: ToastKind;
  durationMs?: number | null;
  bypassFilter?: boolean;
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
const TOAST_PREFS_STORAGE_KEY = 'kanta.toastSettings.v1';

interface StoredToastPrefs {
  enabled: boolean;
  playbackToggles: boolean;
  queueCatalog: boolean;
  hostParty: boolean;
  partyRemote: boolean;
  remotePlayback: boolean;
  remoteQueue: boolean;
  remoteMix: boolean;
  remoteParty: boolean;
  errors: boolean;
  duration: ToastDurationPreset;
  position: ToastPosition;
}

const DEFAULT_TOAST_PREFS: StoredToastPrefs = {
  enabled: true,
  playbackToggles: true,
  queueCatalog: true,
  hostParty: true,
  partyRemote: true,
  remotePlayback: true,
  remoteQueue: true,
  remoteMix: true,
  remoteParty: true,
  errors: true,
  duration: 'normal',
  position: 'top',
};

const DURATION_MULTIPLIER: Record<ToastDurationPreset, number> = {
  short: 0.65,
  normal: 1,
  long: 1.55,
};

function readToastPrefs(): StoredToastPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(TOAST_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_TOAST_PREFS };
    const parsed = JSON.parse(raw) as Partial<StoredToastPrefs>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      playbackToggles:
        typeof parsed.playbackToggles === 'boolean' ? parsed.playbackToggles : true,
      queueCatalog: typeof parsed.queueCatalog === 'boolean' ? parsed.queueCatalog : true,
      hostParty: typeof parsed.hostParty === 'boolean' ? parsed.hostParty : true,
      partyRemote: typeof parsed.partyRemote === 'boolean' ? parsed.partyRemote : true,
      remotePlayback: typeof parsed.remotePlayback === 'boolean' ? parsed.remotePlayback : true,
      remoteQueue: typeof parsed.remoteQueue === 'boolean' ? parsed.remoteQueue : true,
      remoteMix: typeof parsed.remoteMix === 'boolean' ? parsed.remoteMix : true,
      remoteParty: typeof parsed.remoteParty === 'boolean' ? parsed.remoteParty : true,
      errors: typeof parsed.errors === 'boolean' ? parsed.errors : true,
      duration:
        parsed.duration === 'short' || parsed.duration === 'long' ? parsed.duration : 'normal',
      position: parsed.position === 'bottom' ? 'bottom' : 'top',
    };
  } catch {
    return { ...DEFAULT_TOAST_PREFS };
  }
}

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
  private readonly settingsService = inject(SettingsService, { optional: true });
  private readonly initialPrefs = readToastPrefs();

  private nextId = 1;
  private readonly timers = new Map<number, TimerState>();
  readonly toasts = signal<Toast[]>([]);

  readonly enabled = signal(this.initialPrefs.enabled);
  readonly showPlaybackToggles = signal(this.initialPrefs.playbackToggles);
  readonly showQueueCatalog = signal(this.initialPrefs.queueCatalog);
  readonly showHostParty = signal(this.initialPrefs.hostParty);
  readonly showPartyRemote = signal(this.initialPrefs.partyRemote);
  readonly showRemotePlayback = signal(this.initialPrefs.remotePlayback);
  readonly showRemoteQueue = signal(this.initialPrefs.remoteQueue);
  readonly showRemoteMix = signal(this.initialPrefs.remoteMix);
  readonly showRemoteParty = signal(this.initialPrefs.remoteParty);
  readonly showErrors = signal(this.initialPrefs.errors);
  readonly duration = signal<ToastDurationPreset>(this.initialPrefs.duration);
  readonly position = signal<ToastPosition>(this.initialPrefs.position);

  private pendingPatch: UiDefaults = {};
  private readonly syncRequests = new Subject<void>();

  constructor() {
    this.syncRequests
      .pipe(
        debounceTime(350),
        switchMap(() => {
          const payload = { ...this.pendingPatch };
          this.pendingPatch = {};
          if (!this.settingsService || !Object.keys(payload).length) return EMPTY;
          return this.settingsService.patchUiSettings(payload).pipe(catchError(() => EMPTY));
        }),
      )
      .subscribe();
  }

  hydrateFromBackend(ui?: UiDefaults | null): void {
    if (!ui) return;
    if (typeof ui.toast_enabled === 'boolean') this.enabled.set(ui.toast_enabled);
    if (typeof ui.toast_playback_toggles === 'boolean') {
      this.showPlaybackToggles.set(ui.toast_playback_toggles);
    }
    if (typeof ui.toast_queue_catalog === 'boolean') {
      this.showQueueCatalog.set(ui.toast_queue_catalog);
    }
    if (typeof ui.toast_host_party === 'boolean') {
      this.showHostParty.set(ui.toast_host_party);
    }
    if (typeof ui.toast_party_remote === 'boolean') {
      this.showPartyRemote.set(ui.toast_party_remote);
    }
    if (typeof ui.toast_remote_playback === 'boolean') {
      this.showRemotePlayback.set(ui.toast_remote_playback);
    }
    if (typeof ui.toast_remote_queue === 'boolean') {
      this.showRemoteQueue.set(ui.toast_remote_queue);
    }
    if (typeof ui.toast_remote_mix === 'boolean') {
      this.showRemoteMix.set(ui.toast_remote_mix);
    }
    if (typeof ui.toast_remote_party === 'boolean') {
      this.showRemoteParty.set(ui.toast_remote_party);
    }
    if (typeof ui.toast_errors === 'boolean') this.showErrors.set(ui.toast_errors);
    if (
      ui.toast_duration === 'short' ||
      ui.toast_duration === 'normal' ||
      ui.toast_duration === 'long'
    ) {
      this.duration.set(ui.toast_duration);
    }
    if (ui.toast_position === 'top' || ui.toast_position === 'bottom') {
      this.position.set(ui.toast_position);
    }
    this.persistPrefs();
  }

  setEnabled(enabled: boolean): void {
    this.enabled.set(enabled);
    if (!enabled) this.clearAll();
    this.persistPrefs();
    this.queueSync({ toast_enabled: enabled });
  }

  setShowPlaybackToggles(enabled: boolean): void {
    this.showPlaybackToggles.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_playback_toggles: enabled });
  }

  setShowQueueCatalog(enabled: boolean): void {
    this.showQueueCatalog.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_queue_catalog: enabled });
  }

  setShowHostParty(enabled: boolean): void {
    this.showHostParty.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_host_party: enabled });
  }

  setShowPartyRemote(enabled: boolean): void {
    this.showPartyRemote.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_party_remote: enabled });
  }

  setShowRemotePlayback(enabled: boolean): void {
    this.showRemotePlayback.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_remote_playback: enabled });
  }

  setShowRemoteQueue(enabled: boolean): void {
    this.showRemoteQueue.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_remote_queue: enabled });
  }

  setShowRemoteMix(enabled: boolean): void {
    this.showRemoteMix.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_remote_mix: enabled });
  }

  setShowRemoteParty(enabled: boolean): void {
    this.showRemoteParty.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_remote_party: enabled });
  }

  setShowErrors(enabled: boolean): void {
    this.showErrors.set(enabled);
    this.persistPrefs();
    this.queueSync({ toast_errors: enabled });
  }

  setDuration(preset: ToastDurationPreset): void {
    this.duration.set(preset);
    this.persistPrefs();
    this.queueSync({ toast_duration: preset });
  }

  setPosition(position: ToastPosition): void {
    this.position.set(position);
    this.persistPrefs();
    this.queueSync({ toast_position: position });
  }

  sendTest(): number {
    const pos = this.position() === 'top' ? 'Top' : 'Bottom';
    const dur =
      this.duration() === 'short' ? 'Short' : this.duration() === 'long' ? 'Long' : 'Normal';
    return this.notify({
      slotKey: 'toast-test-preview',
      kind: 'success',
      icon: 'sparkles',
      accentColor: '#71cfa9',
      eyebrow: 'Notification Preview',
      message: 'This is how notifications appear',
      detail: `${pos} anchor · ${dur} duration`,
      bypassFilter: true,
    });
  }

  private clearAll(): void {
    for (const id of [...this.timers.keys()]) {
      this.clearTimer(id);
    }
    this.toasts.set([]);
  }

  private queueSync(patch: UiDefaults): void {
    this.pendingPatch = { ...this.pendingPatch, ...patch };
    this.syncRequests.next();
  }

  private persistPrefs(): void {
    try {
      const snapshot: StoredToastPrefs = {
        enabled: this.enabled(),
        playbackToggles: this.showPlaybackToggles(),
        queueCatalog: this.showQueueCatalog(),
        hostParty: this.showHostParty(),
        partyRemote: this.showPartyRemote(),
        remotePlayback: this.showRemotePlayback(),
        remoteQueue: this.showRemoteQueue(),
        remoteMix: this.showRemoteMix(),
        remoteParty: this.showRemoteParty(),
        errors: this.showErrors(),
        duration: this.duration(),
        position: this.position(),
      };
      globalThis.localStorage?.setItem(TOAST_PREFS_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // Ignore unavailable storage.
    }
  }

  private shouldDisplayCategory(category: ToastCategory): boolean {
    if (!this.enabled()) return false;
    switch (category) {
      case 'playback':
        return this.showPlaybackToggles();
      case 'queue':
        return this.showQueueCatalog();
      case 'party':
        return this.showHostParty();
      case 'remote':
        return this.showPartyRemote();
      case 'remote-playback':
        return this.showPartyRemote() && this.showRemotePlayback();
      case 'remote-queue':
        return this.showPartyRemote() && this.showRemoteQueue();
      case 'remote-mix':
        return this.showPartyRemote() && this.showRemoteMix();
      case 'remote-party':
        return this.showPartyRemote() && this.showRemoteParty();
      case 'error':
        return this.showErrors();
    }
  }

  /** Full Dynamic Island notification entry point with slot-morphing, covers, avatars, and actions. */
  notify(input: ToastNotificationInput): number {
    const {
      message,
      kind = 'info',
      durationMs: rawDuration = input.compact ? DEFAULT_TOGGLE_MS : DEFAULT_TOAST_MS,
      covers,
      category,
      bypassFilter = false,
      ...rest
    } = input;

    const resolvedCategory: ToastCategory =
      category ??
      (kind === 'error' || kind === 'warning'
        ? 'error'
        : rest.source === 'remote'
          ? 'remote'
          : rest.compact
            ? 'playback'
            : 'queue');

    if (!bypassFilter && !this.shouldDisplayCategory(resolvedCategory)) {
      return 0;
    }

    const mult = DURATION_MULTIPLIER[this.duration()] ?? 1;
    const durationMs =
      rawDuration === null ? null : Math.max(1200, Math.round(rawDuration * mult));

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