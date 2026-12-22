import { Injectable, computed, inject, signal } from '@angular/core';
import { Subject, catchError, debounceTime, EMPTY, switchMap } from 'rxjs';
import { SongRef } from '../catalog/catalog.service';
import { SettingsService, UiDefaults } from '../api/settings.service';
import { activeDragSongs } from '../../shared/util/drag-payload';

export const KANTA_DRAG_TYPE = 'application/x-kanta-processed';
export type DragKind = 'songs' | 'files';

export const UI_SCALE_MIN = 0.8;
export const UI_SCALE_MAX = 2.0;
export const UI_SCALE_STEP = 0.05;
export const UI_SCALE_DEFAULT = 1.0;

const UI_SCALE_STORAGE_KEY = 'kanta.uiScale';
const REDUCED_GLASS_STORAGE_KEY = 'kanta.reducedGlass';

type ExtendedUiDefaults = UiDefaults & {
  ui_scale?: number;
  reduced_glass?: boolean;
};

function clampUiScale(value: number): number {
  if (!Number.isFinite(value)) return UI_SCALE_DEFAULT;
  const clamped = Math.max(UI_SCALE_MIN, Math.min(UI_SCALE_MAX, value));
  return Math.round(clamped * 20) / 20;
}

function readStoredUiScale(): number {
  try {
    const raw = globalThis.localStorage?.getItem(UI_SCALE_STORAGE_KEY);
    return raw ? clampUiScale(Number(raw)) : UI_SCALE_DEFAULT;
  } catch {
    return UI_SCALE_DEFAULT;
  }
}

function readStoredReducedGlass(): boolean {
  try {
    return globalThis.localStorage?.getItem(REDUCED_GLASS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

@Injectable({ providedIn: 'root' })
export class LayoutService {
  private readonly settingsService = inject(SettingsService);

  readonly sidebarOpen = signal(false);
  readonly dragActive = signal(false);
  readonly dragKind = signal<DragKind | null>(null);

  /** True when the user manually toggled/pinned the queue (stays open when pointer leaves). */
  readonly queuePinned = signal(false);
  /** True while the pointer or keyboard focus is inside the right-edge sensor or queue drawer. */
  readonly queueHovered = signal(false);
  /** True while an active song/file drag auto-revealed the queue drawer. */
  readonly queueDragReveal = signal(false);

  readonly queueOpen = computed(
    () => this.queuePinned() || this.queueHovered() || this.dragActive() || this.queueDragReveal(),
  );

  /** Global UI zoom scale (0.80 – 2.00) applied to root html font-size (rem-based scaling). */
  readonly uiScale = signal<number>(readStoredUiScale());
  /** Reduce blur mode: disables backdrop-filter blurs and raises surface opacity for lower-end GPUs. */
  readonly reducedGlass = signal<boolean>(readStoredReducedGlass());

  readonly dropCompleted$ = new Subject<void>();
  readonly clearQueueSelection$ = new Subject<void>();
  readonly clearLibrarySelection$ = new Subject<void>();
  readonly clearProcessingSelection$ = new Subject<void>();
  readonly queueTabRequest$ = new Subject<'karaoke' | 'processing'>();

  private readonly scaleSync$ = new Subject<number>();

  constructor() {
    this.applyUiScaleToDom(this.uiScale());
    this.applyReducedGlassToDom(this.reducedGlass());
    this.scaleSync$
      .pipe(
        debounceTime(300),
        switchMap((scale) =>
          this.settingsService
            .patchUiSettings({ ui_scale: scale } as UiDefaults)
            .pipe(catchError(() => EMPTY)),
        ),
      )
      .subscribe();
  }

  hydrateUiScaleFromBackend(ui?: ExtendedUiDefaults | null): void {
    if (!ui) return;
    if (typeof ui.ui_scale === 'number') {
      const clamped = clampUiScale(ui.ui_scale);
      this.uiScale.set(clamped);
      this.persistUiScaleLocal(clamped);
      this.applyUiScaleToDom(clamped);
    }
    if (typeof ui.reduced_glass === 'boolean') {
      this.reducedGlass.set(ui.reduced_glass);
      this.persistReducedGlassLocal(ui.reduced_glass);
      this.applyReducedGlassToDom(ui.reduced_glass);
    }
  }

  setUiScale(value: number): void {
    const clamped = clampUiScale(value);
    this.uiScale.set(clamped);
    this.persistUiScaleLocal(clamped);
    this.applyUiScaleToDom(clamped);
    this.scaleSync$.next(clamped);
  }

  resetUiScale(): void {
    this.setUiScale(UI_SCALE_DEFAULT);
  }

  setReducedGlass(enabled: boolean): void {
    this.reducedGlass.set(enabled);
    this.persistReducedGlassLocal(enabled);
    this.applyReducedGlassToDom(enabled);
    this.settingsService
      .patchUiSettings({ reduced_glass: enabled } as UiDefaults)
      .pipe(catchError(() => EMPTY))
      .subscribe();
  }

  notifyDropped(): void {
    this.dropCompleted$.next();
  }

  toggleSidebar(): void {
    const next = !this.sidebarOpen();
    if (next) this.closeQueue();
    this.sidebarOpen.set(next);
  }

  /** Manual toggle (context menu / keyboard shortcut / pin button): pins open or fully closes. */
  toggleQueue(): void {
    if (this.queuePinned()) {
      this.closeQueue();
    } else {
      this.sidebarOpen.set(false);
      this.queuePinned.set(true);
    }
  }

  toggleQueuePin(): void {
    const next = !this.queuePinned();
    if (next) this.sidebarOpen.set(false);
    this.queuePinned.set(next);
  }

  setQueueHovered(hovered: boolean): void {
    if (hovered) this.sidebarOpen.set(false);
    this.queueHovered.set(hovered);
  }

  openQueue(pin = false, tab?: 'karaoke' | 'processing'): void {
    this.sidebarOpen.set(false);
    if (pin) this.queuePinned.set(true);
    else this.queueHovered.set(true);
    if (tab) this.queueTabRequest$.next(tab);
  }

  closeQueue(): void {
    this.queuePinned.set(false);
    this.queueHovered.set(false);
    this.queueDragReveal.set(false);
  }

  closeSidebar(): void {
    this.sidebarOpen.set(false);
  }

  beginDrag(songs: SongRef[] = [], kind: DragKind = 'songs'): void {
    if (songs.length) activeDragSongs.set(songs);
    this.sidebarOpen.set(false);
    this.dragKind.set(kind);
    this.dragActive.set(true);
    this.queueDragReveal.set(true);
  }

  endDrag(): void {
    this.dragActive.set(false);
    this.dragKind.set(null);
    this.queueDragReveal.set(false);
    activeDragSongs.set([]);
  }

  private persistUiScaleLocal(scale: number): void {
    try {
      globalThis.localStorage?.setItem(UI_SCALE_STORAGE_KEY, String(scale));
    } catch {
      // Ignore unavailable storage.
    }
  }

  private persistReducedGlassLocal(enabled: boolean): void {
    try {
      globalThis.localStorage?.setItem(REDUCED_GLASS_STORAGE_KEY, String(enabled));
    } catch {
      // Ignore unavailable storage.
    }
  }

  private applyUiScaleToDom(scale: number): void {
    if (typeof document === 'undefined') return;
    if (typeof location !== 'undefined' && location.pathname.startsWith('/logs')) return;
    document.documentElement.style.fontSize = `${Math.round(scale * 100)}%`;
  }

  private applyReducedGlassToDom(enabled: boolean): void {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (enabled) {
      root.style.setProperty('--glass-blur-override', 'none');
      root.setAttribute('data-reduced-glass', 'true');
    } else {
      root.style.removeProperty('--glass-blur-override');
      root.removeAttribute('data-reduced-glass');
    }
  }
}
