import { Injectable, computed, signal } from '@angular/core';
import { Subject } from 'rxjs';
import { SongRef } from './library.service';
import { activeDragSongs } from '../util/drag-payload';

export const KANTA_DRAG_TYPE = 'application/x-kanta-processed';
export type DragKind = 'songs' | 'files';

@Injectable({ providedIn: 'root' })
export class LayoutService {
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

  readonly dropCompleted$ = new Subject<void>();
  readonly clearQueueSelection$ = new Subject<void>();
  readonly clearLibrarySelection$ = new Subject<void>();
  readonly clearProcessingSelection$ = new Subject<void>();

  notifyDropped(): void {
    this.dropCompleted$.next();
  }

  toggleSidebar(): void {
    const next = !this.sidebarOpen();
    if (next) this.closeQueue();
    this.sidebarOpen.set(next);
  }

  /** Manual toggle (context menu / pin button): pins open or fully closes. */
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

  openQueue(pin = false): void {
    this.sidebarOpen.set(false);
    if (pin) this.queuePinned.set(true);
    else this.queueHovered.set(true);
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
}