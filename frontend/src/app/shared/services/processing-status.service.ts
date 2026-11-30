import { Injectable, computed, effect, inject, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';

import { QueueService } from '../../features/queue/data-access/queue.service';
import type { QueueItem } from '../../features/queue/interfaces/queue.models';
import type { LibraryEntry } from '../../features/library/data/library-entries';
import { LibraryService, songKey } from './library.service';
import { isPlayable } from './playback-actions.service';
import { SongManifest } from './songs.service';
import { ToastService } from './toast.service';

const ACTIVE_STATUSES = new Set(['pending', 'processing', 'paused', 'cancelling']);

@Injectable({ providedIn: 'root' })
export class ProcessingStatusService {
  private readonly queueService = inject(QueueService);
  private readonly library = inject(LibraryService);
  private readonly toast = inject(ToastService);
  private readonly queueSnapshot = toSignal(this.queueService.queue$, { initialValue: null });

  private previousActiveItems = new Map<string, QueueItem>();
  private seenCompletedTaskIds = new Set<string>();

  private readonly activeItems = computed<ReadonlyMap<string, QueueItem>>(() => {
    const snapshot = this.queueSnapshot();
    const active = new Map<string, QueueItem>();
    if (!snapshot) return active;

    for (const item of [...snapshot.processing_queue, ...snapshot.karaoke_queue]) {
      if (!ACTIVE_STATUSES.has(item.status)) continue;
      const key = songKey(item);
      const existing = active.get(key);
      if (!existing || (Number(item.progress) || 0) > (Number(existing.progress) || 0)) {
        active.set(key, item);
      }
    }
    return active;
  });

  readonly processingSongs = computed<ReadonlyMap<string, number>>(() => {
    const active = new Map<string, number>();
    for (const [key, item] of this.activeItems()) {
      active.set(key, item.status === 'pending' ? 0 : Number(item.progress) || 0);
    }
    return active;
  });

  readonly artistProgress = computed<ReadonlyMap<string, number>>(() => {
    const sums = new Map<string, { total: number; count: number }>();
    for (const item of this.activeItems().values()) {
      if (!['pending', 'processing', 'paused'].includes(item.status)) continue;
      const name = (item.raw_artist || item.artist || '').trim().toLowerCase();
      if (!name) continue;
      const slot = sums.get(name) ?? { total: 0, count: 0 };
      slot.total += item.status === 'pending' ? 0 : Number(item.progress) || 0;
      slot.count += 1;
      sums.set(name, slot);
    }
    return new Map([...sums].map(([name, { total, count }]) => [name, Math.round(total / count)]));
  });

  constructor() {
    effect(() => {
      const snapshot = this.queueSnapshot();
      const active = this.activeItems();

      untracked(() => {
        const finishedByKey = new Map<string, QueueItem>();

        // 1. Any previously active track that is no longer active (completed or moved out of processing).
        for (const [key, prevItem] of this.previousActiveItems) {
          if (!active.has(key)) {
            finishedByKey.set(key, prevItem);
          }
        }

        // 2. Any track currently marked completed in either queue that still appears unplayable in the catalog.
        if (snapshot) {
          const catalogByKey = this.library.songByKey();
          for (const item of [...snapshot.processing_queue, ...snapshot.karaoke_queue]) {
            if (item.status !== 'completed') continue;
            if (this.seenCompletedTaskIds.has(item.task_id)) continue;
            this.seenCompletedTaskIds.add(item.task_id);
            const key = songKey(item);
            const existing = catalogByKey.get(key);
            if (!existing || !isPlayable(existing)) {
              finishedByKey.set(key, item);
            }
          }
        }

        this.previousActiveItems = new Map(active);

        if (finishedByKey.size > 0) {
          void this.library.syncProcessedSongs([...finishedByKey.values()]).catch((error: unknown) => {
            console.error('Could not refresh catalog after processing:', error);
            this.toast.error('Could not refresh the catalog after processing.');
          });
        }
      });
    });
  }

  isSongProcessing(song: SongManifest): boolean {
    return this.processingSongs().has(songKey(song));
  }

  isEntryProcessing(entry: LibraryEntry): boolean {
    return entry.kind === 'song' && this.isSongProcessing(entry.songs[0]);
  }

  isSongUnavailable(song: SongManifest): boolean {
    return !isPlayable(song) || this.isSongProcessing(song);
  }

  isEntryUnavailable(entry: LibraryEntry): boolean {
    return entry.kind === 'song' && this.isSongUnavailable(entry.songs[0]);
  }

  progressOf(entry: LibraryEntry): number | null {
    if (entry.kind === 'song') return this.processingSongs().get(songKey(entry.songs[0])) ?? null;
    if (entry.kind !== 'artist') return null;
    return this.artistProgress().get(entry.title.trim().toLowerCase()) ?? null;
  }

  playable(songs: SongManifest[]): SongManifest[] {
    return songs.filter((song) => !this.isSongUnavailable(song));
  }
}