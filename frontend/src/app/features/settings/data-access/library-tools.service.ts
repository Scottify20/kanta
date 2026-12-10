import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { exhaustMap, firstValueFrom, Subscription, timer } from 'rxjs';
import { LibraryService } from '../../../shared/services/library.service';
import {
  AnalysisTaskStatus,
  BatchLyricsScope,
  BatchMetadataConflictPolicy,
  BatchMetadataSelection,
  BatchMidiArchiveMode,
  BatchMidiArchiveOptions,
  BatchSongAnalysisOptions,
  LibraryCleanupResult,
  LibraryStats,
  MetadataProposal,
  MidiArchiveProposal,
  SongTarget,
  SongsService,
} from '../../../shared/services/songs.service';
import { ToastService } from '../../../shared/services/toast.service';

export type BatchJobKind = 'analysis' | 'lyrics' | 'metadata' | 'midi_archive';
export type BatchToolTab = 'analysis' | 'lyrics' | 'metadata' | 'midi_archive';

export interface BatchStartFeedback {
  /** Show toast notifications on start, completion, and failure (useful when launched outside Settings). */
  toast?: boolean;
  /** Human-readable target description, e.g. `"“Girlfriend”"` or `"5 songs"`. */
  label?: string;
}

export type AnalysisStartFeedback = BatchStartFeedback;

interface ToastFeedbackMeta {
  label: string;
  stemUpgrade?: boolean;
  coverOnly?: boolean;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const ALL_BATCH_KINDS: readonly BatchJobKind[] = ['analysis', 'lyrics', 'metadata', 'midi_archive'];

export function proposalKey(p: Pick<MetadataProposal, 'artist' | 'album' | 'title'>): string {
  return `${p.artist}\u0000${p.album}\u0000${p.title}`;
}

@Injectable({ providedIn: 'root' })
export class LibraryToolsService {
  private readonly songs = inject(SongsService);
  private readonly library = inject(LibraryService);
  private readonly toast = inject(ToastService);

  // Persisted UI selection state (survives Settings tab & route switches).
  readonly activeTab = signal<BatchToolTab>('analysis');
  readonly analysisOptions = signal<BatchSongAnalysisOptions>({
    vocal_range: true,
    musical_key: false,
    bpm: false,
    replaygain: false,
    missing_only: true,
    save_karaoke_stems: false,
  });
  readonly lyricsScope = signal<BatchLyricsScope>('upgrade');
  readonly lyricsIncludeLocked = signal(false);
  readonly metadataFields = signal<string[]>(['cover', 'genre', 'year']);
  readonly metadataConflictPolicy = signal<BatchMetadataConflictPolicy>('missing_only');
  readonly metadataDryRun = signal(true);

  // Batch MIDI/KAR Archive Importer state
  readonly midiArchivePath = signal('');
  readonly midiArchiveMode = signal<BatchMidiArchiveMode>('attach_only');
  readonly midiOverwriteExisting = signal(false);
  readonly midiIncludePossible = signal(false);
  readonly midiVerifyTitleOnly = signal(true);
  readonly midiMaxStandalone = signal(500);
  readonly midiArchiveDryRun = signal(true);

  readonly stats = signal<LibraryStats | null>(null);
  readonly loadingStats = signal(false);
  readonly rescanning = signal(false);
  readonly cleaning = signal(false);
  readonly applyingProposals = signal(false);

  readonly analysisTask = signal<AnalysisTaskStatus | null>(null);
  readonly lyricsTask = signal<AnalysisTaskStatus | null>(null);
  readonly metadataTask = signal<AnalysisTaskStatus | null>(null);
  readonly midiArchiveTask = signal<AnalysisTaskStatus | null>(null);

  readonly errorByKind = signal<Partial<Record<BatchJobKind, string>>>({});
  readonly proposals = signal<MetadataProposal[]>([]);
  readonly selectedProposalKeys = signal<Set<string>>(new Set());
  readonly midiArchiveProposals = signal<MidiArchiveProposal[]>([]);

  readonly analysisRunning = computed(() => this.isRunning(this.analysisTask()));
  readonly lyricsRunning = computed(() => this.isRunning(this.lyricsTask()));
  readonly metadataRunning = computed(() => this.isRunning(this.metadataTask()));
  readonly midiArchiveRunning = computed(() => this.isRunning(this.midiArchiveTask()));
  readonly anyRunning = computed(
    () =>
      this.analysisRunning() ||
      this.lyricsRunning() ||
      this.metadataRunning() ||
      this.midiArchiveRunning(),
  );

  private readonly pollers = new Map<BatchJobKind, Subscription>();
  private readonly toastFeedback = new Map<BatchJobKind, ToastFeedbackMeta>();

  setAnalysisOption(field: keyof BatchSongAnalysisOptions, value: boolean): void {
    this.analysisOptions.update((opts) => ({ ...opts, [field]: value }));
  }

  toggleMetadataField(fieldId: string): void {
    this.metadataFields.update((current) => {
      if (current.includes(fieldId)) {
        return current.length > 1 ? current.filter((f) => f !== fieldId) : current;
      }
      return [...current, fieldId];
    });
  }

  refreshStats(): void {
    this.loadingStats.set(true);
    this.songs.getLibraryStats().subscribe({
      next: (data) => {
        this.stats.set(data);
        this.loadingStats.set(false);
      },
      error: () => {
        this.loadingStats.set(false);
      },
    });
  }

  /** Reconnects to any in-flight or recently finished backend batch tasks when Settings opens. */
  syncActiveTasks(): void {
    this.songs.getActiveBatchTasks().subscribe({
      next: (active) => {
        for (const kind of ALL_BATCH_KINDS) {
          const task = active[kind];
          if (!task) continue;
          this.setTask(kind, task);
          if (!TERMINAL_STATUSES.has(task.status)) {
            this.startPolling(kind, task.task_id);
          } else if (kind === 'metadata' && task.proposals?.length) {
            this.hydrateProposals(task.proposals);
          } else if (kind === 'midi_archive' && task.proposals?.length) {
            this.midiArchiveProposals.set(task.proposals as unknown as MidiArchiveProposal[]);
          }
        }
      },
      error: () => undefined,
    });
  }

  async rescanLibrary(): Promise<void> {
    if (this.rescanning()) return;
    this.rescanning.set(true);
    try {
      const { total_songs } = await firstValueFrom(this.songs.rescanLibrary());
      await this.library.load(true);
      this.refreshStats();
      this.toast.success(`Library rescanned (${total_songs} songs).`);
    } catch (error) {
      this.toast.error(this.errorMessage(error, 'Could not rescan library.'));
    } finally {
      this.rescanning.set(false);
    }
  }

  async cleanupCaches(options: {
    clear_work_dirs?: boolean;
    clear_image_cache?: boolean;
  }): Promise<LibraryCleanupResult | null> {
    if (this.cleaning()) return null;
    this.cleaning.set(true);
    try {
      const result = await firstValueFrom(this.songs.cleanupLibrary(options));
      const mb = (result.freed_bytes / (1024 * 1024)).toFixed(1);
      this.toast.success(`Cleaned ${result.removed_files} cached files (${mb} MB freed).`);
      this.refreshStats();
      return result;
    } catch (error) {
      this.toast.error(this.errorMessage(error, 'Could not clean library caches.'));
      return null;
    } finally {
      this.cleaning.set(false);
    }
  }

  startAnalysis(options: BatchSongAnalysisOptions, feedback?: BatchStartFeedback): boolean {
    const stemUpgrade = Boolean(options.save_karaoke_stems);
    const wasRunning = this.analysisRunning();

    let effectiveOptions = options;
    if (wasRunning) {
      if (!stemUpgrade) {
        if (feedback?.toast) {
          this.toast.show('An analysis task is already running.', 'info');
        }
        return false;
      }
      // An analysis task is already running, so queue only the 3-stem split into Processing Queue.
      effectiveOptions = {
        ...options,
        vocal_range: false,
        musical_key: false,
        bpm: false,
        replaygain: false,
        save_karaoke_stems: true,
      };
    }

    this.clearError('analysis');
    const label =
      feedback?.label ||
      (effectiveOptions.songs?.length
        ? `${effectiveOptions.songs.length} ${effectiveOptions.songs.length === 1 ? 'song' : 'songs'}`
        : 'library');

    const queueOnly =
      stemUpgrade &&
      !effectiveOptions.vocal_range &&
      !effectiveOptions.musical_key &&
      !effectiveOptions.bpm &&
      !effectiveOptions.replaygain;

    if (feedback?.toast && !queueOnly) {
      this.toastFeedback.set('analysis', { label, stemUpgrade });
    } else if (!queueOnly) {
      this.toastFeedback.delete('analysis');
    }

    const initialStep = effectiveOptions.songs?.length
      ? stemUpgrade
        ? `Queued Lead & Backing split for ${label}…`
        : `Analyzing ${label}…`
      : 'Preparing library analysis…';

    this.songs.startLibraryReanalysis(effectiveOptions).subscribe({
      next: ({ task_id, status, step, queued_upgrades }) => {
        // Backend handed all eligible work to the Processing Queue (no background batch job running).
        if (TERMINAL_STATUSES.has(status)) {
          this.toastFeedback.delete('analysis');
          const summary =
            step ||
            (stemUpgrade
              ? `Queued Lead & Backing split for ${label}.`
              : `Completed analysis for ${label}.`);
          if (!wasRunning) {
            this.setTask('analysis', {
              task_id,
              kind: 'analysis',
              status,
              progress: 100,
              step: summary,
              total: queued_upgrades ?? 0,
              processed: queued_upgrades ?? 0,
              analyzed: queued_upgrades ?? 0,
            });
          }
          if (feedback?.toast) {
            this.toast.show(summary, 'info');
          }
          return;
        }

        this.setTask('analysis', {
          task_id,
          kind: 'analysis',
          status,
          progress: 0,
          step: initialStep,
        });
        if (feedback?.toast) {
          this.toast.show(initialStep, 'info');
        }
        this.startPolling('analysis', task_id);
      },
      error: (err) => {
        if (!queueOnly) this.toastFeedback.delete('analysis');
        const msg = this.errorMessage(err, 'Could not start analysis.');
        this.setError('analysis', msg);
        if (feedback?.toast) {
          this.toast.error(msg);
        }
      },
    });
    return true;
  }

  startBatchLyrics(
    scope: BatchLyricsScope,
    includeLocked = false,
    options?: { songs?: SongTarget[]; feedback?: BatchStartFeedback },
  ): boolean {
    if (this.lyricsRunning()) {
      if (options?.feedback?.toast) {
        this.toast.show('A batch lyrics fetch is already running.', 'info');
      }
      return false;
    }
    this.clearError('lyrics');
    const targetSongs = options?.songs;
    const label =
      options?.feedback?.label ||
      (targetSongs?.length
        ? `${targetSongs.length} ${targetSongs.length === 1 ? 'song' : 'songs'}`
        : 'library');

    if (options?.feedback?.toast) {
      this.toastFeedback.set('lyrics', { label });
    } else {
      this.toastFeedback.delete('lyrics');
    }

    const initialStep = targetSongs?.length
      ? `Fetching lyrics for ${label}…`
      : 'Scanning library for lyrics…';

    this.songs
      .startBatchLyrics({
        scope,
        include_locked: includeLocked,
        songs: targetSongs,
      })
      .subscribe({
        next: ({ task_id, status }) => {
          this.setTask('lyrics', {
            task_id,
            kind: 'lyrics',
            status,
            progress: 0,
            step: initialStep,
          });
          if (options?.feedback?.toast) {
            this.toast.show(initialStep, 'info');
          }
          this.startPolling('lyrics', task_id);
        },
        error: (err) => {
          this.toastFeedback.delete('lyrics');
          const msg = this.errorMessage(err, 'Could not start batch lyrics fetch.');
          this.setError('lyrics', msg);
          if (options?.feedback?.toast) {
            this.toast.error(msg);
          }
        },
      });
    return true;
  }

  startBatchMetadata(
    options: {
      fields: string[];
      conflict_policy: BatchMetadataConflictPolicy;
      dry_run: boolean;
      songs?: SongTarget[];
    },
    feedback?: BatchStartFeedback,
  ): boolean {
    if (this.metadataRunning()) {
      if (feedback?.toast) {
        this.toast.show('A batch metadata or cover fetch is already running.', 'info');
      }
      return false;
    }
    this.clearError('metadata');
    this.proposals.set([]);
    this.selectedProposalKeys.set(new Set());

    const coverOnly = options.fields.length === 1 && options.fields[0] === 'cover';
    const label =
      feedback?.label ||
      (options.songs?.length
        ? `${options.songs.length} ${options.songs.length === 1 ? 'song' : 'songs'}`
        : 'library');

    if (feedback?.toast) {
      this.toastFeedback.set('metadata', { label, coverOnly });
    } else {
      this.toastFeedback.delete('metadata');
    }

    const initialStep = options.songs?.length
      ? coverOnly
        ? `Fetching covers for ${label}…`
        : `Fetching metadata & covers for ${label}…`
      : coverOnly
        ? 'Searching album covers…'
        : 'Scanning library for metadata matches…';

    this.songs.startBatchMetadata(options).subscribe({
      next: ({ task_id, status }) => {
        this.setTask('metadata', {
          task_id,
          kind: 'metadata',
          cover_only: coverOnly,
          status,
          dry_run: options.dry_run,
          progress: 0,
          step: initialStep,
        });
        if (feedback?.toast) {
          this.toast.show(initialStep, 'info');
        }
        this.startPolling('metadata', task_id);
      },
      error: (err) => {
        this.toastFeedback.delete('metadata');
        const msg = this.errorMessage(err, 'Could not start batch metadata fetch.');
        this.setError('metadata', msg);
        if (feedback?.toast) {
          this.toast.error(msg);
        }
      },
    });
    return true;
  }

  startBatchCovers(
    overwrite: boolean,
    dryRun: boolean,
    options?: { songs?: SongTarget[]; feedback?: BatchStartFeedback },
  ): boolean {
    if (this.metadataRunning()) {
      if (options?.feedback?.toast) {
        this.toast.show('A batch metadata or cover fetch is already running.', 'info');
      }
      return false;
    }
    this.clearError('metadata');
    this.proposals.set([]);
    this.selectedProposalKeys.set(new Set());

    const targetSongs = options?.songs;
    const label =
      options?.feedback?.label ||
      (targetSongs?.length
        ? `${targetSongs.length} ${targetSongs.length === 1 ? 'song' : 'songs'}`
        : 'library');

    if (options?.feedback?.toast) {
      this.toastFeedback.set('metadata', { label, coverOnly: true });
    } else {
      this.toastFeedback.delete('metadata');
    }

    const initialStep = targetSongs?.length
      ? `Fetching covers for ${label}…`
      : 'Searching album covers…';

    this.songs
      .startBatchCovers({ overwrite, dry_run: dryRun, songs: targetSongs })
      .subscribe({
        next: ({ task_id, status }) => {
          this.setTask('metadata', {
            task_id,
            kind: 'metadata',
            cover_only: true,
            dry_run: dryRun,
            status,
            progress: 0,
            step: initialStep,
          });
          if (options?.feedback?.toast) {
            this.toast.show(initialStep, 'info');
          }
          this.startPolling('metadata', task_id);
        },
        error: (err) => {
          this.toastFeedback.delete('metadata');
          const msg = this.errorMessage(err, 'Could not start batch cover fetch.');
          this.setError('metadata', msg);
          if (options?.feedback?.toast) {
            this.toast.error(msg);
          }
        },
      });
    return true;
  }

  startBatchMidiArchive(overrides?: Partial<BatchMidiArchiveOptions>): void {
    if (this.midiArchiveRunning()) return;
    const archive_path = (overrides?.archive_path ?? this.midiArchivePath()).trim();
    if (!archive_path) {
      this.setError('midi_archive', 'Choose a folder or .zip archive containing .mid / .kar files.');
      return;
    }

    const payload: BatchMidiArchiveOptions = {
      archive_path,
      mode: overrides?.mode ?? this.midiArchiveMode(),
      overwrite_existing_midi:
        overrides?.overwrite_existing_midi ?? this.midiOverwriteExisting(),
      include_possible: overrides?.include_possible ?? this.midiIncludePossible(),
      verify_title_only_with_lyrics:
        overrides?.verify_title_only_with_lyrics ?? this.midiVerifyTitleOnly(),
      max_standalone: overrides?.max_standalone ?? this.midiMaxStandalone(),
      dry_run: overrides?.dry_run ?? this.midiArchiveDryRun(),
    };

    this.clearError('midi_archive');
    this.midiArchiveProposals.set([]);
    this.songs.startBatchMidiArchive(payload).subscribe({
      next: ({ task_id, status }) => {
        this.setTask('midi_archive', {
          task_id,
          kind: 'midi_archive',
          mode: payload.mode,
          dry_run: payload.dry_run,
          status,
          progress: 0,
          step: 'Scanning archive for .mid / .kar files…',
        });
        this.startPolling('midi_archive', task_id);
      },
      error: (err) =>
        this.setError(
          'midi_archive',
          this.errorMessage(err, 'Could not start MIDI/KAR archive scan.'),
        ),
    });
  }

  startBatchMidiRealign(resetTracks = true): void {
    if (this.midiArchiveRunning()) return;
    this.clearError('midi_archive');
    this.midiArchiveProposals.set([]);
    this.songs.startBatchMidiRealign(resetTracks).subscribe({
      next: ({ task_id, status }) => {
        this.setTask('midi_archive', {
          task_id,
          kind: 'midi_archive',
          mode: 'realign',
          dry_run: false,
          status,
          progress: 0,
          step: 'Finding hybrid audio + MIDI songs to re-align…',
        });
        this.startPolling('midi_archive', task_id);
      },
      error: (err) =>
        this.setError(
          'midi_archive',
          this.errorMessage(err, 'Could not start hybrid MIDI re-alignment.'),
        ),
    });
  }

  dismissMidiProposals(): void {
    this.midiArchiveProposals.set([]);
  }

  cancel(kind: BatchJobKind): void {
    const task = this.taskFor(kind);
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    this.songs.cancelAnalysisTask(task.task_id).subscribe({
      error: (err) => this.setError(kind, this.errorMessage(err, 'Could not cancel task.')),
    });
  }

  toggleProposal(p: MetadataProposal): void {
    const key = proposalKey(p);
    this.selectedProposalKeys.update((set) => {
      const next = new Set(set);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  selectAllProposals(selected: boolean): void {
    if (!selected) {
      this.selectedProposalKeys.set(new Set());
      return;
    }
    this.selectedProposalKeys.set(new Set(this.proposals().map(proposalKey)));
  }

  dismissProposals(): void {
    this.proposals.set([]);
    this.selectedProposalKeys.set(new Set());
  }

  async applySelectedProposals(): Promise<void> {
    if (this.applyingProposals()) return;
    const chosenKeys = this.selectedProposalKeys();
    const selections: BatchMetadataSelection[] = this.proposals()
      .filter((p) => chosenKeys.has(proposalKey(p)))
      .map((p) => ({
        artist: p.artist,
        album: p.album,
        title: p.title,
        changes: p.proposed,
      }));
    if (!selections.length) return;

    this.applyingProposals.set(true);
    try {
      const { updated, failed } = await firstValueFrom(this.songs.applyBatchMetadata(selections));
      this.dismissProposals();
      await this.library.load(true);
      this.refreshStats();
      this.toast.success(
        failed
          ? `Updated ${updated} songs (${failed} failed).`
          : `Updated ${updated} ${updated === 1 ? 'song' : 'songs'}.`,
      );
    } catch (error) {
      this.setError('metadata', this.errorMessage(error, 'Could not apply selected updates.'));
    } finally {
      this.applyingProposals.set(false);
    }
  }

  private startPolling(kind: BatchJobKind, taskId: string): void {
    this.stopPolling(kind);
    const sub = timer(0, 1000)
      .pipe(exhaustMap(() => this.songs.getAnalysisTaskStatus(taskId)))
      .subscribe({
        next: (task) => {
          this.setTask(kind, task);
          if (TERMINAL_STATUSES.has(task.status)) {
            this.stopPolling(kind);
            const notify = this.toastFeedback.get(kind);
            this.toastFeedback.delete(kind);

            if (task.status === 'failed') {
              const msg = task.error || task.step || 'Task failed.';
              this.setError(kind, msg);
              if (notify) this.toast.error(msg);
            } else if (task.status === 'cancelled') {
              if (notify) this.toast.show('Batch task cancelled.', 'info');
            } else if (task.status === 'completed') {
              if (kind === 'metadata' && task.dry_run) {
                if (task.proposals?.length) {
                  this.hydrateProposals(task.proposals);
                } else {
                  this.dismissProposals();
                }
              } else if (kind === 'midi_archive' && task.dry_run) {
                this.midiArchiveProposals.set(
                  (task.proposals ?? []) as unknown as MidiArchiveProposal[],
                );
              } else {
                void this.refreshAfterTask(true);
                if (kind === 'midi_archive') {
                  this.toast.success(task.step || 'MIDI/KAR task completed.');
                }
              }

              if (notify) {
                if (kind === 'analysis') {
                  const count = task.analyzed ?? 0;
                  const failed = task.failed ?? 0;
                  if (failed && !count) {
                    this.toast.error(
                      notify.stemUpgrade
                        ? `Could not split stems for ${notify.label}.`
                        : `Analysis failed for ${notify.label}.`,
                    );
                  } else {
                    const verb = notify.stemUpgrade ? 'Split Lead & Backing for' : 'Analyzed';
                    const suffix = failed ? ` (${failed} failed)` : '';
                    this.toast.success(`${verb} ${notify.label}${suffix}.`);
                  }
                } else if (kind === 'lyrics') {
                  const found = (task.updated ?? 0) + (task.upgraded ?? 0);
                  if (found > 0) {
                    this.toast.success(
                      `Updated lyrics for ${found} ${found === 1 ? 'song' : 'songs'} (${notify.label}).`,
                    );
                  } else {
                    this.toast.show(`No new lyrics found for ${notify.label}.`, 'info');
                  }
                } else if (kind === 'metadata') {
                  const applied = task.applied ?? 0;
                  const kindWord = notify.coverOnly ? 'covers' : 'metadata & covers';
                  if (applied > 0) {
                    this.toast.success(
                      `Updated ${kindWord} for ${applied} ${applied === 1 ? 'song' : 'songs'}.`,
                    );
                  } else {
                    this.toast.show(`No new ${kindWord} found for ${notify.label}.`, 'info');
                  }
                }
              }
            }
          }
        },
        error: (err) => {
          this.stopPolling(kind);
          const notify = this.toastFeedback.get(kind);
          this.toastFeedback.delete(kind);
          const msg = this.errorMessage(err, 'Lost connection to batch task.');
          this.setError(kind, msg);
          if (notify) this.toast.error(msg);
        },
      });
    this.pollers.set(kind, sub);
  }

  private hydrateProposals(list: MetadataProposal[]): void {
    this.proposals.set(list);
    this.selectedProposalKeys.set(new Set(list.map(proposalKey)));
  }

  private async refreshAfterTask(refreshNowPlaying = false): Promise<void> {
    try {
      await this.library.load(true);
    } catch {
      // Best-effort refresh.
    }
    if (refreshNowPlaying) {
      const current = this.songs.currentSong();
      if (current) {
        try {
          const fresh = await firstValueFrom(
            this.songs.getManifest(current.artist, current.album, current.title),
          );
          const activeNow = this.songs.currentSong();
          if (
            activeNow &&
            activeNow.artist === current.artist &&
            activeNow.album === current.album &&
            activeNow.title === current.title
          ) {
            this.songs.setNowPlaying(fresh, this.songs.currentQueueTaskId());
          }
        } catch {
          // Best-effort live manifest sync.
        }
      }
    }
    this.refreshStats();
  }

  private stopPolling(kind: BatchJobKind): void {
    this.pollers.get(kind)?.unsubscribe();
    this.pollers.delete(kind);
  }

  private isRunning(task: AnalysisTaskStatus | null): boolean {
    return !!task && !TERMINAL_STATUSES.has(task.status);
  }

  private taskFor(kind: BatchJobKind): AnalysisTaskStatus | null {
    if (kind === 'analysis') return this.analysisTask();
    if (kind === 'lyrics') return this.lyricsTask();
    if (kind === 'metadata') return this.metadataTask();
    return this.midiArchiveTask();
  }

  private setTask(kind: BatchJobKind, task: AnalysisTaskStatus): void {
    if (kind === 'analysis') this.analysisTask.set(task);
    else if (kind === 'lyrics') this.lyricsTask.set(task);
    else if (kind === 'metadata') this.metadataTask.set(task);
    else this.midiArchiveTask.set(task);
  }

  private setError(kind: BatchJobKind, message: string): void {
    this.errorByKind.update((current) => ({ ...current, [kind]: message }));
  }

  private clearError(kind: BatchJobKind): void {
    this.errorByKind.update((current) => {
      const next = { ...current };
      delete next[kind];
      return next;
    });
  }

  private errorMessage(error: unknown, fallback: string): string {
    if (error instanceof HttpErrorResponse) {
      return error.error?.detail || error.message || fallback;
    }
    return error instanceof Error ? error.message : fallback;
  }
}