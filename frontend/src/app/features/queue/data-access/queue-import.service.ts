import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Subscription } from 'rxjs';

import { LibraryService } from '../../../shared/services/library.service';
import { isPlayable } from '../../../shared/services/playback-actions.service';
import { songAlbum, songArtist, songTitle } from '../../../shared/services/songs.service';
import { ToastAction, ToastService } from '../../../shared/services/toast.service';
import { QueueItem, QueueSnapshot } from '../interfaces/queue.models';
import { QueueService } from './queue.service';
import {
  deduplicateImportMatches,
  filterImportFiles,
  isArchiveFile,
  isMidiFile,
  matchImportFiles,
} from './import-files';

export const UPLOAD_TASK_PREFIX = 'upload:';
const MAX_CONCURRENT_UPLOADS = 3;

interface DuplicatePromptItem {
  file: File;
  lyrics?: File;
  priority: 1 | 2;
  displayTitle: string;
  displayArtist: string;
}

interface ImportBatch {
  priority: 1 | 2;
  scanToastId: number | null;
  isBatch: boolean;
  total: number;
  settled: number;
  checked: number;
  queued: number;
  midiImported: number;
  midiAttached: number;
  upgradedLyrics: number;
  skippedLibrary: number;
  skippedQueued: number;
  batchDuplicates: number;
  nonAudioSkipped: number;
  cancelled: number;
  finished: boolean;
}

interface UploadJob {
  id: string;
  file: File;
  lyrics?: File;
  priority: 1 | 2;
  forceReprocess: boolean;
  temp: QueueItem;
  batch: ImportBatch;
  sub: Subscription | null;
  cancelled: boolean;
  settled: boolean;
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
  private scanEpoch = 0;
  private readonly activeScanToasts = new Map<number, 1 | 2>();
  private readonly confirmedAt = new Map<string, number>();

  private readonly pendingJobs: UploadJob[] = [];
  private readonly activeJobs = new Map<string, UploadJob>();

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
        if (item.task_id.startsWith(UPLOAD_TASK_PREFIX)) {
          return (
            this.activeJobs.has(item.task_id) ||
            this.pendingJobs.some((job) => job.id === item.task_id)
          );
        }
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

  /** Stops a single queued or in-flight upload immediately and removes its placeholder row. */
  cancelUpload(taskId: string): boolean {
    const active = this.activeJobs.get(taskId);
    if (active) {
      active.cancelled = true;
      this.activeJobs.delete(taskId);
      active.sub?.unsubscribe();
      active.sub = null;
      this.removePlaceholder(taskId);
      this.settleJob(active, true);
      this.drainQueue();
      return true;
    }

    const pendingIdx = this.pendingJobs.findIndex((job) => job.id === taskId);
    if (pendingIdx >= 0) {
      const [job] = this.pendingJobs.splice(pendingIdx, 1);
      job.cancelled = true;
      this.removePlaceholder(taskId);
      this.settleJob(job, true);
      return true;
    }

    const exists = this.uploads().some((item) => item.task_id === taskId);
    if (exists) {
      this.removePlaceholder(taskId);
      return true;
    }
    return false;
  }

  /**
   * Aborts all in-flight and pending uploads (optionally restricted to priority 1 or 2),
   * cancels any active folder scans, and clears matching duplicate prompts.
   */
  cancelAllUploads(priority?: 1 | 2): number {
    this.scanEpoch += 1;
    let cancelledCount = 0;

    // Dismiss any active scan toasts for the cancelled priority.
    for (const [toastId, toastPriority] of [...this.activeScanToasts.entries()]) {
      if (priority !== undefined && toastPriority !== priority) continue;
      this.activeScanToasts.delete(toastId);
      this.toast.dismiss(toastId, false);
    }

    // Cancel pending (not yet started) upload jobs.
    for (let i = this.pendingJobs.length - 1; i >= 0; i--) {
      const job = this.pendingJobs[i];
      if (priority !== undefined && job.priority !== priority) continue;
      this.pendingJobs.splice(i, 1);
      job.cancelled = true;
      cancelledCount++;
      this.settleJob(job, true);
    }

    // Abort in-flight HTTP uploads immediately via unsubscribe().
    for (const [id, job] of [...this.activeJobs.entries()]) {
      if (priority !== undefined && job.priority !== priority) continue;
      job.cancelled = true;
      this.activeJobs.delete(id);
      job.sub?.unsubscribe();
      job.sub = null;
      cancelledCount++;
      this.settleJob(job, true);
    }

    // Remove matching placeholders (and unconfirmed placeholders) from the queue UI immediately.
    this.uploads.update((list) =>
      list.filter((item) => {
        if (priority !== undefined && item.priority !== priority) return true;
        this.confirmedAt.delete(item.task_id);
        return false;
      }),
    );

    // Drop matching pending duplicate reprocess prompts.
    const beforeDupes = this.duplicateQueue.length;
    if (priority === undefined) {
      this.duplicateQueue.length = 0;
    } else {
      for (let i = this.duplicateQueue.length - 1; i >= 0; i--) {
        if (this.duplicateQueue[i].priority === priority) {
          this.duplicateQueue.splice(i, 1);
        }
      }
    }
    if (beforeDupes > 0 && this.duplicateQueue.length !== beforeDupes) {
      if (this.duplicateQueue.length === 0 && this.duplicateToastId !== null) {
        this.toast.dismiss(this.duplicateToastId, false);
        this.duplicateToastId = null;
      } else {
        this.renderDuplicatePrompt();
      }
    }

    this.drainQueue();
    return cancelledCount;
  }

  async importFiles(files: File[], targetQueue: 'karaoke' | 'processing', folder = false): Promise<void> {
    const priority: 1 | 2 = targetQueue === 'karaoke' ? 1 : 2;
    const myEpoch = this.scanEpoch;
    const isBatch = folder || files.length > 3;
    const scanToastId = isBatch
      ? this.toast.show('Scanning selected files…', 'info', null, {
          detail: `Inspecting ${files.length} files across folders…`,
          loading: true,
        })
      : null;

    if (scanToastId !== null) {
      this.activeScanToasts.set(scanToastId, priority);
    }

    const filtered = await filterImportFiles(files);
    if (myEpoch !== this.scanEpoch) {
      if (scanToastId !== null) {
        this.activeScanToasts.delete(scanToastId);
        this.toast.dismiss(scanToastId, false);
      }
      return;
    }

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
    if (myEpoch !== this.scanEpoch) {
      if (scanToastId !== null) {
        this.activeScanToasts.delete(scanToastId);
        this.toast.dismiss(scanToastId, false);
      }
      return;
    }

    if (!unique.length) {
      const noAudioMessage =
        !folder && unmatchedLyrics.length > 0
          ? 'Select the matching audio file alongside your .lrc or .ttml lyrics.'
          : 'No audio, MIDI/KAR, or archive files found in the selection.';
      if (scanToastId !== null) {
        this.activeScanToasts.delete(scanToastId);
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

    for (const { audio: file, lyrics, ambiguous, isMidi, isArchive } of unique) {
      if (ambiguous) {
        this.toast.error(`Cannot match lyrics for “${file.name}”: multiple files have the same name.`);
        continue;
      }
      if (!isMidi && !isArchive) {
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
        this.activeScanToasts.delete(scanToastId);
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
    const batch: ImportBatch = {
      priority,
      scanToastId: opts.scanToastId,
      isBatch: opts.isBatch,
      total: entries.length,
      settled: 0,
      checked: 0,
      queued: 0,
      midiImported: 0,
      midiAttached: 0,
      upgradedLyrics: 0,
      skippedLibrary: 0,
      skippedQueued: 0,
      batchDuplicates: opts.batchDuplicates,
      nonAudioSkipped: opts.nonAudioSkipped,
      cancelled: 0,
      finished: false,
    };

    const jobs: UploadJob[] = entries.map(({ file, lyrics, temp }) => ({
      id: temp.task_id,
      file,
      lyrics,
      priority,
      forceReprocess: opts.forceReprocess,
      temp,
      batch,
      sub: null,
      cancelled: false,
      settled: false,
    }));

    this.uploads.update((list) => [...list, ...entries.map((e) => e.temp)]);
    this.pendingJobs.push(...jobs);
    this.drainQueue();
  }

  private drainQueue(): void {
    while (this.activeJobs.size < MAX_CONCURRENT_UPLOADS && this.pendingJobs.length > 0) {
      const job = this.pendingJobs.shift()!;
      if (job.cancelled) continue;
      this.startJob(job);
    }
  }

  private startJob(job: UploadJob): void {
    this.activeJobs.set(job.id, job);
    const { file, lyrics, priority, forceReprocess, temp, batch } = job;

    job.sub = this.queueService.addTrack(file, priority, lyrics, forceReprocess).subscribe({
      next: ({ item, skipped, message, existing, midi_import, archive_import }) => {
        this.activeJobs.delete(job.id);
        job.sub = null;

        // If user cancelled right as the response returned, roll back the newly created backend task.
        if (job.cancelled) {
          this.removePlaceholder(job.id);
          if (item?.task_id) {
            if (priority === 1 && item.status === 'completed') {
              this.queueService.removeKaraokeTrack(item.task_id).subscribe({ error: () => undefined });
            } else {
              this.queueService.removeTrack(item.task_id).subscribe({ error: () => undefined });
            }
          }
          this.settleJob(job, true);
          this.drainQueue();
          return;
        }

        batch.checked++;
        if (archive_import) {
          batch.queued += archive_import.queued_audio;
          batch.midiImported += archive_import.midi_imported;
          batch.midiAttached += archive_import.midi_attached;
          batch.upgradedLyrics += archive_import.upgraded_lyrics;
          batch.skippedLibrary += archive_import.skipped_library;
          batch.skippedQueued += archive_import.skipped_queued;

          if (item) {
            this.confirmedAt.set(item.task_id, Date.now());
            this.uploads.update((list) => list.map((entry) => (entry === temp ? item : entry)));
          } else {
            this.removePlaceholder(job.id);
          }

          if (!batch.isBatch) {
            const addedFromArchive =
              archive_import.queued_audio +
              archive_import.midi_imported +
              archive_import.midi_attached;
            const text = message || `Extracted “${archive_import.archive_name}”`;
            if (addedFromArchive > 0 || archive_import.upgraded_lyrics > 0) {
              this.toast.success(text);
            } else {
              this.toast.show(text, 'info');
            }
          }
        } else if (midi_import) {
          if (midi_import.is_standalone) batch.midiImported++;
          else batch.midiAttached++;

          if (item) {
            this.confirmedAt.set(item.task_id, Date.now());
            this.uploads.update((list) => list.map((entry) => (entry === temp ? item : entry)));
          } else {
            this.removePlaceholder(job.id);
          }

          if (!batch.isBatch) {
            const label = `${midi_import.display_artist} – ${midi_import.display_title}`;
            this.toast.success(
              midi_import.is_standalone
                ? `Imported MIDI Karaoke: ${label}`
                : `Attached MIDI Karaoke to ${label}`,
            );
          }
        } else if (skipped || !item) {
          this.removePlaceholder(job.id);
          if (skipped === 'already_queued') {
            batch.skippedQueued++;
            if (!batch.isBatch) {
              this.toast.show(`Skipped “${file.name}”; it is already queued.`);
            }
          } else if (skipped === 'already_in_library') {
            batch.skippedLibrary++;
            if (existing?.upgraded_lyrics || message?.toLowerCase().includes('upgraded lyrics')) {
              batch.upgradedLyrics++;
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
          batch.queued++;
          this.confirmedAt.set(item.task_id, Date.now());
          this.uploads.update((list) => list.map((entry) => (entry === temp ? item : entry)));
        }

        if (batch.scanToastId !== null && this.activeScanToasts.has(batch.scanToastId)) {
          const summary: string[] = [`${batch.checked}/${batch.total} checked`];
          if (batch.queued > 0) summary.push(`${batch.queued} queued`);
          if (batch.midiImported > 0) summary.push(`${batch.midiImported} MIDI imported`);
          if (batch.midiAttached > 0) summary.push(`${batch.midiAttached} MIDI attached`);
          if (batch.cancelled > 0) summary.push(`${batch.cancelled} cancelled`);
          this.toast.update(batch.scanToastId, { detail: summary.join(' · ') });
        }

        this.settleJob(job, false);
        this.drainQueue();
      },
      error: (error: unknown) => {
        this.activeJobs.delete(job.id);
        job.sub = null;
        this.removePlaceholder(job.id);

        if (!job.cancelled) {
          batch.checked++;
          const detail =
            error instanceof HttpErrorResponse && typeof error.error?.detail === 'string'
              ? ` ${error.error.detail}`
              : '';
          this.toast.error(`Could not add “${file.name}”.${detail}`);
        }

        this.settleJob(job, job.cancelled);
        this.drainQueue();
      },
    });
  }

  private settleJob(job: UploadJob, wasCancelled: boolean): void {
    if (job.settled) return;
    job.settled = true;
    const batch = job.batch;
    batch.settled += 1;
    if (wasCancelled) batch.cancelled += 1;
    if (batch.settled < batch.total || batch.finished) return;

    batch.finished = true;
    if (batch.midiImported > 0 || batch.midiAttached > 0 || batch.upgradedLyrics > 0) {
      void this.library.load(true);
    }

    if (batch.scanToastId === null) return;
    const toastStillActive = this.activeScanToasts.delete(batch.scanToastId);
    if (!toastStillActive) return;

    const parts: string[] = [];
    if (batch.queued > 0) parts.push(`${batch.queued} queued`);
    if (batch.midiImported > 0) parts.push(`${batch.midiImported} MIDI imported`);
    if (batch.midiAttached > 0) parts.push(`${batch.midiAttached} MIDI attached`);
    if (batch.cancelled > 0) parts.push(`${batch.cancelled} cancelled`);
    const dupes = batch.skippedQueued + batch.batchDuplicates;
    if (dupes > 0) parts.push(`${dupes} already queued`);
    if (batch.skippedLibrary > 0) parts.push(`${batch.skippedLibrary} already in library`);
    if (batch.upgradedLyrics > 0) parts.push(`${batch.upgradedLyrics} lyrics upgraded`);
    if (batch.nonAudioSkipped > 0) parts.push(`${batch.nonAudioSkipped} unsupported ignored`);

    const totalAdded = batch.queued + batch.midiImported + batch.midiAttached;
    const allCancelled = batch.cancelled === batch.total;
    this.toast.update(
      batch.scanToastId,
      {
        kind: allCancelled ? 'info' : totalAdded > 0 || batch.upgradedLyrics > 0 ? 'success' : 'info',
        message: allCancelled
          ? 'Uploads cancelled'
          : totalAdded > 0
            ? `Imported ${totalAdded} ${totalAdded === 1 ? 'track' : 'tracks'}`
            : 'Import scan complete',
        detail: parts.join(' · ') || undefined,
        loading: false,
      },
      allCancelled ? 2500 : 5000,
    );
  }

  private removePlaceholder(taskId: string): void {
    this.confirmedAt.delete(taskId);
    this.uploads.update((list) => list.filter((entry) => entry.task_id !== taskId));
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
    const archive = isArchiveFile(file);
    const midi = isMidiFile(file);
    const label = archive ? 'Extracting archive…' : midi ? 'Importing MIDI…' : 'Uploading…';
    return {
      task_id: `${UPLOAD_TASK_PREFIX}${++this.tempCounter}`,
      file_path: '',
      raw_title: name,
      raw_artist: label,
      raw_album: '',
      title: name,
      artist: label,
      album: '',
      priority,
      status: 'pending',
      progress: 0,
      step: archive ? 'Extracting archive…' : midi ? 'Importing MIDI / KAR…' : 'Uploading…',
      position: 0,
      cover_url: null,
    };
  }
}