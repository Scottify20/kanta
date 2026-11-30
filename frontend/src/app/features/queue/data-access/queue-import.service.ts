import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { EMPTY, catchError, finalize, from, mergeMap, tap } from 'rxjs';

import { LibraryService } from '../../../shared/services/library.service';
import { isPlayable } from '../../../shared/services/playback-actions.service';
import { songAlbum, songArtist, songTitle } from '../../../shared/services/songs.service';
import { ToastService } from '../../../shared/services/toast.service';
import { QueueItem, QueueSnapshot } from '../interfaces/queue.models';
import { QueueService } from './queue.service';
import {
  deduplicateImportMatches,
  filterImportFiles,
  matchImportFiles,
} from './import-files';

export const UPLOAD_TASK_PREFIX = 'upload:';

const normalizeIdentity = (artist: string, album: string, title: string): string =>
  `${artist.trim().toLocaleLowerCase()}\0${album.trim().toLocaleLowerCase()}\0${title.trim().toLocaleLowerCase()}`;

@Injectable({ providedIn: 'root' })
export class QueueImportService {
  private readonly queueService = inject(QueueService);
  private readonly library = inject(LibraryService);
  private readonly toast = inject(ToastService);

  readonly uploads = signal<QueueItem[]>([]);
  private tempCounter = 0;

  reconcile(snapshot: QueueSnapshot): void {
    const processingIds = new Set(snapshot.processing_queue.map((item) => item.task_id));
    const karaokeIds = new Set(snapshot.karaoke_queue.map((item) => item.task_id));
    this.uploads.update((list) =>
      list.filter(
        (item) =>
          item.task_id.startsWith(UPLOAD_TASK_PREFIX) ||
          (!processingIds.has(item.task_id) && !karaokeIds.has(item.task_id)),
      ),
    );
  }

  async importFiles(files: File[], targetQueue: 'karaoke' | 'processing', folder = false): Promise<void> {
    const priority = targetQueue === 'karaoke' ? 1 : 2;
    const isBatch = folder || files.length > 3;
    const scanToastId = isBatch
      ? this.toast.show('Scanning selected files…', 'info', null, {
          detail: `Inspecting ${files.length} files across folders…`,
          loading: true,
        })
      : null;

    const filtered = await filterImportFiles(files);
    if (!isBatch && filtered.skipped.length) {
      this.toast.show(`Skipped ${filtered.skipped.length} non-audio file${filtered.skipped.length === 1 ? '' : 's'}.`);
    }
    for (const { file, message } of filtered.errors) {
      this.toast.error(`Could not inspect “${file.name}”: ${message}`);
    }

    const { matches, unmatchedLyrics } = matchImportFiles(filtered.files);
    const { unique, duplicates: batchDuplicates } = await deduplicateImportMatches(
      matches,
      filtered.metadata,
    );

if (!unique.length) {
      const noAudioMessage =
        !folder && unmatchedLyrics.length > 0
          ? 'Select the matching audio file alongside your .lrc or .ttml lyrics.'
          : 'No audio files found in the selected folder.';
      if (scanToastId !== null) {
        this.toast.update(
          scanToastId,
          { kind: 'error', message: noAudioMessage, detail: undefined, loading: false },
          5000,
        );
      } else if (folder || unmatchedLyrics.length > 0) {
        this.toast.error(noAudioMessage);
      }
      return;
    }

    const completeLibraryKeys = new Set<string>();
    for (const song of this.library.songs()) {
      if (!isPlayable(song)) continue;
      completeLibraryKeys.add(normalizeIdentity(song.artist, song.album, song.title));
      completeLibraryKeys.add(normalizeIdentity(songArtist(song), songAlbum(song), songTitle(song)));
    }

    let skippedLibrary = 0;
    let skippedQueued = 0;
    let queuedCount = 0;
    let upgradedLyrics = 0;

    const pending = unique.flatMap(({ audio: file, lyrics, ambiguous }) => {
      if (ambiguous) {
        this.toast.error(`Cannot match lyrics for “${file.name}”: multiple files have the same name.`);
        return [];
      }
      const meta = filtered.metadata.get(file);
      if (meta && !lyrics) {
        const key = normalizeIdentity(meta.artist, meta.album, meta.title);
        if (completeLibraryKeys.has(key)) {
          skippedLibrary++;
          return [];
        }
      }
      const temp = this.uploadPlaceholder(file, priority);
      return [{ file, lyrics, temp }];
    });

    if (!pending.length) {
      const totalSkipped = skippedLibrary + batchDuplicates;
      const summary = `Skipped ${totalSkipped} duplicate ${totalSkipped === 1 ? 'song' : 'songs'} already in library.`;
      if (scanToastId !== null) {
        this.toast.update(
          scanToastId,
          { kind: 'info', message: 'Nothing new to process', detail: summary, loading: false },
          4500,
        );
      } else {
        this.toast.show(summary);
      }
      return;
    }

    if (scanToastId !== null) {
      this.toast.update(scanToastId, {
        message: 'Uploading to processing queue…',
        detail: `0/${pending.length} queued`,
      });
    }

    const placeholders = pending.map(({ temp }) => temp);
    this.uploads.update((list) => [...list, ...placeholders]);

    from(pending)
      .pipe(
        mergeMap(
          ({ file, lyrics, temp }) =>
            this.queueService.addTrack(file, priority, lyrics).pipe(
              tap(({ item, skipped, message }) => {
                if (skipped || !item) {
                  this.uploads.update((list) => list.filter((entry) => entry !== temp));
                  if (skipped === 'already_queued') skippedQueued++;
                  else skippedLibrary++;
                  if (message?.toLowerCase().includes('upgraded lyrics')) upgradedLyrics++;
                  if (!isBatch) {
                    this.toast.show(
                      skipped === 'already_queued'
                        ? `Skipped “${file.name}”; it is already queued.`
                        : message || `Skipped “${file.name}”; it is already in the library.`,
                    );
                  }
                } else {
                  queuedCount++;
                  this.uploads.update((list) => list.map((entry) => (entry === temp ? item : entry)));
                }
                if (scanToastId !== null) {
                  const done = queuedCount + skippedLibrary + skippedQueued;
                  this.toast.update(scanToastId, {
                    detail: `${done}/${pending.length} checked · ${queuedCount} queued`,
                  });
                }
              }),
              catchError((error: unknown) => {
                const detail =
                  error instanceof HttpErrorResponse && typeof error.error?.detail === 'string'
                    ? ` ${error.error.detail}`
                    : '';
                this.toast.error(`Could not add “${file.name}” to the queue.${detail}`);
                this.uploads.update((list) => list.filter((entry) => entry !== temp));
                return EMPTY;
              }),
            ),
          3,
        ),
        finalize(() => {
          if (scanToastId === null) return;
          const parts: string[] = [];
          if (queuedCount > 0) parts.push(`${queuedCount} queued`);
          const dupes = skippedLibrary + skippedQueued + batchDuplicates;
          if (dupes > 0) parts.push(`${dupes} duplicate${dupes === 1 ? '' : 's'} skipped`);
          if (upgradedLyrics > 0) parts.push(`${upgradedLyrics} lyrics upgraded`);
          if (filtered.skipped.length > 0) parts.push(`${filtered.skipped.length} non-audio ignored`);
          this.toast.update(
            scanToastId,
            {
              kind: queuedCount > 0 || upgradedLyrics > 0 ? 'success' : 'info',
              message: queuedCount > 0
                ? `Added ${queuedCount} ${queuedCount === 1 ? 'song' : 'songs'} to processing queue`
                : 'Folder import complete',
              detail: parts.join(' · ') || undefined,
              loading: false,
            },
            5500,
          );
        }),
      )
      .subscribe();

    if (!folder) {
      for (const lyrics of unmatchedLyrics) {
        this.toast.error(`No matching audio selected for “${lyrics.name}”.`);
      }
    }
  }

  private uploadPlaceholder(file: File, priority: 1 | 2): QueueItem {
    const name = file.name.replace(/\.[^/.]+$/, '');
    return {
      task_id: `${UPLOAD_TASK_PREFIX}${++this.tempCounter}`,
      file_path: '',
      raw_title: name,
      raw_artist: 'Uploading…',
      raw_album: '',
      title: name,
      artist: 'Uploading…',
      album: '',
      priority,
      status: 'pending',
      progress: 0,
      step: 'Uploading…',
      position: 0,
      cover_url: null,
    };
  }
}