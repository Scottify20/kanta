import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { EMPTY, catchError, finalize, from, mergeMap, tap } from 'rxjs';

import { LibraryService } from '../../../shared/services/library.service';
import { isPlayable } from '../../../shared/services/playback-actions.service';
import { songAlbum, songArtist, songTitle } from '../../../shared/services/songs.service';
import { ToastAction, ToastService } from '../../../shared/services/toast.service';
import { QueueItem, QueueSnapshot } from '../interfaces/queue.models';
import { QueueService } from './queue.service';
import {
  deduplicateImportMatches,
  filterImportFiles,
  isMidiFile,
  matchImportFiles,
} from './import-files';

export const UPLOAD_TASK_PREFIX = 'upload:';

interface DuplicatePromptItem {
  file: File;
  lyrics?: File;
  priority: 1 | 2;
  displayTitle: string;
  displayArtist: string;
}

const normalizeIdentity = (artist: string, album: string, title: string): string =>
  `${artist.trim().toLocaleLowerCase()}\0${album.trim().toLocaleLowerCase()}\0${title.trim().toLocaleLowerCase()}`;

@Injectable({ providedIn: 'root' })
export class QueueImportService {
  private readonly queueService = inject(QueueService);
  private readonly library = inject(LibraryService);
  private readonly toast = inject(ToastService);

  readonly uploads = signal<QueueItem[]>([]);
  private tempCounter = 0;
  private readonly confirmedAt = new Map<string, number>();

  private readonly duplicateQueue: DuplicatePromptItem[] = [];
  private duplicateToastId: number | null = null;
  private duplicateReprocessed = 0;
  private duplicateSkipped = 0;

  reconcile(snapshot: QueueSnapshot): void {
    const processingIds = new Set(snapshot.processing_queue.map((item) => item.task_id));
    const karaokeIds = new Set(snapshot.karaoke_queue.map((item) => item.task_id));
    const now = Date.now();
    this.uploads.update((list) =>
      list.filter((item) => {
        if (item.task_id.startsWith(UPLOAD_TASK_PREFIX)) return true;
        if (processingIds.has(item.task_id) || karaokeIds.has(item.task_id)) {
          this.confirmedAt.delete(item.task_id);
          return false;
        }
        const confirmed = this.confirmedAt.get(item.task_id);
        if (confirmed !== undefined && now - confirmed < 4000) {
          return true;
        }
        this.confirmedAt.delete(item.task_id);
        return false;
      }),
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
      this.toast.show(`Skipped ${filtered.skipped.length} unsupported file${filtered.skipped.length === 1 ? '' : 's'}.`);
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
          : 'No audio or MIDI/KAR files found in the selected folder.';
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
      if (!isPlayable(song) || song.is_midi_only) continue;
      completeLibraryKeys.add(normalizeIdentity(song.artist, song.album, song.title));
      completeLibraryKeys.add(normalizeIdentity(songArtist(song), songAlbum(song), songTitle(song)));
    }

    const existingPromptBatch: DuplicatePromptItem[] = [];
    const pending: { file: File; lyrics?: File; temp: QueueItem }[] = [];

    for (const { audio: file, lyrics, ambiguous, isMidi } of unique) {
      if (ambiguous) {
        this.toast.error(`Cannot match lyrics for “${file.name}”: multiple files have the same name.`);
        continue;
      }
      if (!isMidi) {
        const meta = filtered.metadata.get(file);
        if (meta && !lyrics) {
          const key = normalizeIdentity(meta.artist, meta.album, meta.title);
          if (completeLibraryKeys.has(key)) {
            existingPromptBatch.push({
              file,
              lyrics,
              priority,
              displayTitle: meta.title,
              displayArtist: meta.artist,
            });
            continue;
          }
        }
      }
      pending.push({ file, lyrics, temp: this.uploadPlaceholder(file, priority) });
    }

    if (existingPromptBatch.length) {
      this.enqueueDuplicatePrompts(existingPromptBatch);
    }

    if (!pending.length) {
      if (scanToastId !== null) {
        this.toast.dismiss(scanToastId, false);
      } else if (!existingPromptBatch.length && batchDuplicates > 0) {
        this.toast.show(`Skipped ${batchDuplicates} duplicate file${batchDuplicates === 1 ? '' : 's'}.`);
      }
      return;
    }

    if (scanToastId !== null) {
      this.toast.update(scanToastId, {
        message: 'Importing files…',
        detail: `0/${pending.length} processed`,
      });
    }

    this.uploadEntries(pending, priority, {
      scanToastId,
      isBatch,
      batchDuplicates,
      nonAudioSkipped: filtered.skipped.length,
      forceReprocess: false,
    });

    if (!folder) {
      for (const lyrics of unmatchedLyrics) {
        this.toast.error(`No matching audio selected for “${lyrics.name}”.`);
      }
    }
  }

  private uploadEntries(
    entries: { file: File; lyrics?: File; temp: QueueItem }[],
    priority: 1 | 2,
    opts: {
      scanToastId: number | null;
      isBatch: boolean;
      batchDuplicates: number;
      nonAudioSkipped: number;
      forceReprocess: boolean;
    },
  ): void {
    let skippedLibrary = 0;
    let skippedQueued = 0;
    let queuedCount = 0;
    let midiImported = 0;
    let midiAttached = 0;
    let upgradedLyrics = 0;

    this.uploads.update((list) => [...list, ...entries.map((e) => e.temp)]);

    from(entries)
      .pipe(
        mergeMap(
          ({ file, lyrics, temp }) =>
            this.queueService.addTrack(file, priority, lyrics, opts.forceReprocess).pipe(
              tap(({ item, skipped, message, existing, midi_import }) => {
                if (midi_import) {
                  if (midi_import.is_standalone) midiImported++;
                  else midiAttached++;

                  if (item) {
                    this.confirmedAt.set(item.task_id, Date.now());
                    this.uploads.update((list) => list.map((entry) => (entry === temp ? item : entry)));
                  } else {
                    this.uploads.update((list) => list.filter((entry) => entry !== temp));
                  }

                  if (!opts.isBatch) {
                    const label = `${midi_import.display_artist} – ${midi_import.display_title}`;
                    this.toast.success(
                      midi_import.is_standalone
                        ? `Imported MIDI Karaoke: ${label}`
                        : `Attached MIDI Karaoke to ${label}`,
                    );
                  }
                } else if (skipped || !item) {
                  this.uploads.update((list) => list.filter((entry) => entry !== temp));
                  if (skipped === 'already_queued') {
                    skippedQueued++;
                    if (!opts.isBatch) {
                      this.toast.show(`Skipped “${file.name}”; it is already queued.`);
                    }
                  } else if (skipped === 'already_in_library') {
                    skippedLibrary++;
                    if (existing?.upgraded_lyrics || message?.toLowerCase().includes('upgraded lyrics')) {
                      upgradedLyrics++;
                    }
                    this.enqueueDuplicatePrompts([
                      {
                        file,
                        lyrics,
                        priority,
                        displayTitle: existing?.display_title || file.name.replace(/\.[^/.]+$/, ''),
                        displayArtist: existing?.display_artist || 'Existing library track',
                      },
                    ]);
                  }
                } else {
                  queuedCount++;
                  this.confirmedAt.set(item.task_id, Date.now());
                  this.uploads.update((list) => list.map((entry) => (entry === temp ? item : entry)));
                }

                if (opts.scanToastId !== null) {
                  const done = queuedCount + midiImported + midiAttached + skippedLibrary + skippedQueued;
                  const summary: string[] = [`${done}/${entries.length} checked`];
                  if (queuedCount > 0) summary.push(`${queuedCount} queued`);
                  if (midiImported > 0) summary.push(`${midiImported} MIDI imported`);
                  if (midiAttached > 0) summary.push(`${midiAttached} MIDI attached`);
                  this.toast.update(opts.scanToastId, { detail: summary.join(' · ') });
                }
              }),
              catchError((error: unknown) => {
                const detail =
                  error instanceof HttpErrorResponse && typeof error.error?.detail === 'string'
                    ? ` ${error.error.detail}`
                    : '';
                this.toast.error(`Could not add “${file.name}”.${detail}`);
                this.uploads.update((list) => list.filter((entry) => entry !== temp));
                return EMPTY;
              }),
            ),
          3,
        ),
        finalize(() => {
          if (midiImported > 0 || midiAttached > 0) {
            void this.library.load(true);
          }
          if (opts.scanToastId === null) return;
          const parts: string[] = [];
          if (queuedCount > 0) parts.push(`${queuedCount} queued`);
          if (midiImported > 0) parts.push(`${midiImported} MIDI imported`);
          if (midiAttached > 0) parts.push(`${midiAttached} MIDI attached`);
          const dupes = skippedQueued + opts.batchDuplicates;
          if (dupes > 0) parts.push(`${dupes} already queued`);
          if (upgradedLyrics > 0) parts.push(`${upgradedLyrics} lyrics upgraded`);
          if (opts.nonAudioSkipped > 0) parts.push(`${opts.nonAudioSkipped} unsupported ignored`);
          const totalAdded = queuedCount + midiImported + midiAttached;
          this.toast.update(
            opts.scanToastId,
            {
              kind: totalAdded > 0 || upgradedLyrics > 0 ? 'success' : 'info',
              message:
                totalAdded > 0
                  ? `Imported ${totalAdded} ${totalAdded === 1 ? 'track' : 'tracks'}`
                  : 'Import scan complete',
              detail: parts.join(' · ') || undefined,
              loading: false,
            },
            5000,
          );
        }),
      )
      .subscribe();
  }

  private enqueueDuplicatePrompts(items: DuplicatePromptItem[]): void {
    this.duplicateQueue.push(...items);
    if (this.duplicateToastId === null) {
      this.duplicateReprocessed = 0;
      this.duplicateSkipped = 0;
    }
    this.renderDuplicatePrompt();
  }

  private renderDuplicatePrompt(): void {
    const current = this.duplicateQueue[0];
    if (!current) {
      if (this.duplicateToastId !== null) {
        const id = this.duplicateToastId;
        this.duplicateToastId = null;
        const summaryParts: string[] = [];
        if (this.duplicateReprocessed > 0) summaryParts.push(`${this.duplicateReprocessed} queued to reprocess`);
        if (this.duplicateSkipped > 0) summaryParts.push(`${this.duplicateSkipped} skipped`);
        if (summaryParts.length) {
          this.toast.update(
            id,
            {
              kind: this.duplicateReprocessed > 0 ? 'success' : 'info',
              message: summaryParts.join(' · '),
              detail: undefined,
              actions: undefined,
              onDismiss: undefined,
            },
            3500,
          );
        } else {
          this.toast.dismiss(id, false);
        }
      }
      return;
    }

    const remaining = this.duplicateQueue.length;
    const message =
      remaining > 1
        ? `“${current.displayTitle}” is already processed (${remaining} remaining)`
        : `“${current.displayTitle}” already has processed stems`;
    const detail = `${current.displayArtist} · Reprocess stems or skip this song?`;

    const actions: ToastAction[] = [
      {
        label: 'Reprocess',
        variant: 'primary',
        onClick: () => this.resolveCurrentDuplicate(true),
      },
      {
        label: 'Skip',
        onClick: () => this.resolveCurrentDuplicate(false),
      },
    ];

    if (remaining > 1) {
      actions.push(
        {
          label: `Reprocess all (${remaining})`,
          variant: 'primary',
          onClick: () => this.resolveAllDuplicates(true),
        },
        {
          label: 'Skip all',
          onClick: () => this.resolveAllDuplicates(false),
        },
      );
    }

    const onDismiss = (): void => {
      this.duplicateSkipped += this.duplicateQueue.length;
      this.duplicateQueue.length = 0;
      this.duplicateToastId = null;
    };

    if (this.duplicateToastId === null) {
      this.duplicateToastId = this.toast.show(message, 'info', null, {
        detail,
        actions,
        onDismiss,
      });
    } else {
      this.toast.update(
        this.duplicateToastId,
        { kind: 'info', message, detail, actions, onDismiss },
        null,
      );
    }
  }

  private resolveCurrentDuplicate(reprocess: boolean): void {
    const item = this.duplicateQueue.shift();
    if (!item) return;
    if (reprocess) {
      this.duplicateReprocessed++;
      this.uploadEntries(
        [{ file: item.file, lyrics: item.lyrics, temp: this.uploadPlaceholder(item.file, item.priority) }],
        item.priority,
        { scanToastId: null, isBatch: false, batchDuplicates: 0, nonAudioSkipped: 0, forceReprocess: true },
      );
    } else {
      this.duplicateSkipped++;
    }
    this.renderDuplicatePrompt();
  }

  private resolveAllDuplicates(reprocess: boolean): void {
    const batch = this.duplicateQueue.splice(0, this.duplicateQueue.length);
    if (reprocess && batch.length) {
      this.duplicateReprocessed += batch.length;
      const byPriority = new Map<1 | 2, DuplicatePromptItem[]>();
      for (const entry of batch) {
        const list = byPriority.get(entry.priority) ?? [];
        list.push(entry);
        byPriority.set(entry.priority, list);
      }
      for (const [priority, items] of byPriority.entries()) {
        this.uploadEntries(
          items.map((i) => ({ file: i.file, lyrics: i.lyrics, temp: this.uploadPlaceholder(i.file, priority) })),
          priority,
          { scanToastId: null, isBatch: items.length > 1, batchDuplicates: 0, nonAudioSkipped: 0, forceReprocess: true },
        );
      }
    } else {
      this.duplicateSkipped += batch.length;
    }
    this.renderDuplicatePrompt();
  }

  private uploadPlaceholder(file: File, priority: 1 | 2): QueueItem {
    const name = file.name.replace(/\.[^/.]+$/, '');
    const midi = isMidiFile(file);
    return {
      task_id: `${UPLOAD_TASK_PREFIX}${++this.tempCounter}`,
      file_path: '',
      raw_title: name,
      raw_artist: midi ? 'Importing MIDI…' : 'Uploading…',
      raw_album: '',
      title: name,
      artist: midi ? 'Importing MIDI…' : 'Uploading…',
      album: '',
      priority,
      status: 'pending',
      progress: 0,
      step: midi ? 'Importing MIDI / KAR…' : 'Uploading…',
      position: 0,
      cover_url: null,
    };
  }
}