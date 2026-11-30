import {
  DestroyRef,
  Injectable,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import type { Lyric } from '@braccato/parsers';

import { AudioPlayerService } from '../../../shared/services/audio-player.service';
import { EntryActionsService } from '../../../shared/services/entry-actions.service';
import { LibraryService, songCover, songKey } from '../../../shared/services/library.service';
import { LyricsColorService } from '../../../shared/services/lyrics-color.service';
import { LyricsService } from '../../../shared/services/lyrics';
import { PartySessionService, UserProfile } from '../../../shared/services/party-session.service';
import { findPlaybackStems } from '../../../shared/services/playback-actions.service';
import {
  SongManifest,
  SongsService,
  hasVocalRange,
  hasVocalStem,
  songAlbum,
  songArtist,
  songTitle,
} from '../../../shared/services/songs.service';
import { ToastService } from '../../../shared/services/toast.service';
import { sizedImageUrl } from '../../../shared/util/image-url';
import { QueueService } from '../../queue/data-access/queue.service';
import { QueueItem, QueueSnapshot } from '../../queue/interfaces/queue.models';

/** Tune these constants to adjust Song Announcement pacing. */
export const ANNOUNCEMENT_HOLD_MS = 5000;
const LONG_INTRO_THRESHOLD_SEC = 10;
const ANNOUNCEMENT_EXIT_FALLBACK_MS = 460;
const PREPARE_STAGGER_MS = 130;

export interface AnnouncementSinger {
  id: string;
  name: string;
  initials: string;
  accentColor: string;
  avatar: string | null;
}

export interface SongAnnouncement {
  id: number;
  title: string;
  artist: string;
  album: string;
  coverUrl: string | null;
  singers: AnnouncementSinger[];
  isDuet: boolean;
  originRect: DOMRect | null;
  durationMs: number;
  exiting: boolean;
}

function firstVocalStartSeconds(lyrics: Lyric[] | null, offsetMs: number): number | null {
  if (!lyrics?.length) return null;
  for (const line of lyrics) {
    const rec = line as unknown as {
      startTimeMs?: number;
      startTime?: number;
      words?: string;
      isInstrumental?: boolean;
      parts?: Array<{ startTimeMs?: number; words?: string }>;
    };
    if (rec.isInstrumental) continue;
    const hasText =
      (typeof rec.words === 'string' && rec.words.trim().length > 0) ||
      (rec.parts?.some((p) => typeof p.words === 'string' && p.words.trim().length > 0) ?? false);
    if (!hasText) continue;

    let rawSec: number | null = null;
    if (typeof rec.startTimeMs === 'number' && Number.isFinite(rec.startTimeMs)) {
      rawSec = rec.startTimeMs / 1000;
    } else if (
      typeof rec.parts?.[0]?.startTimeMs === 'number' &&
      Number.isFinite(rec.parts[0].startTimeMs)
    ) {
      rawSec = rec.parts[0].startTimeMs / 1000;
    } else if (typeof rec.startTime === 'number' && Number.isFinite(rec.startTime)) {
      rawSec = rec.startTime;
    }

    if (rawSec !== null) {
      return Math.max(0, rawSec + offsetMs / 1000);
    }
  }
  return null;
}

@Injectable()
export class NowPlayingControllerService {
  readonly lyricsService = inject(LyricsService);
  readonly audioPlayer = inject(AudioPlayerService);
  readonly lyricsColors = inject(LyricsColorService);

  private readonly party = inject(PartySessionService);
  private readonly queueService = inject(QueueService);
  private readonly songsService = inject(SongsService);
  private readonly entryActions = inject(EntryActionsService);
  private readonly library = inject(LibraryService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly lyricsOffsetMs = this.lyricsService.offsetMs;
  readonly selectedTrack = signal<QueueItem | null>(null);
  readonly selectedManifest = signal<SongManifest | null>(null);
  readonly coverUrl = signal<string | null>(null);
  readonly playbackError = signal('');
  readonly announcement = signal<SongAnnouncement | null>(null);
  readonly preparingTrack = signal(false);

  readonly queueSnapshot = signal<QueueSnapshot>({
    karaoke_queue: [],
    processing_queue: [],
    current_task: null,
  });

  readonly accentColor = computed(() => this.lyricsColors.automatic()[0]);

  readonly hasTrack = computed(() => !!(this.selectedTrack() || this.selectedManifest()));

  readonly currentSong = computed<SongManifest | null>(() => {
    const manifest = this.selectedManifest();
    if (manifest) return manifest;
    const track = this.selectedTrack();
    if (!track || track.status !== 'completed') return null;
    return this.library.songByKey().get(songKey(track)) ?? null;
  });

  readonly currentPlaybackKey = computed(() => {
    const taskId = this.selectedTrack()?.task_id;
    if (taskId) return taskId;
    const song = this.currentSong();
    return song ? songKey(song) : null;
  });

  readonly selectedTrackProcessing = computed(() => {
    const status = this.selectedTrack()?.status;
    return (
      status === 'pending' ||
      status === 'processing' ||
      status === 'paused' ||
      status === 'cancelling'
    );
  });

  readonly selectedTrackPaused = computed(
    () =>
      this.selectedTrack()?.status === 'paused' ||
      (this.selectedTrackProcessing() && this.queueSnapshot().processing_paused === true),
  );

  readonly lyricsTimeSeconds = computed(() =>
    Math.max(0, this.audioPlayer.currentTime() - this.lyricsOffsetMs() / 1000),
  );

  readonly currentSecondsWhole = computed(() => Math.floor(this.audioPlayer.currentTime()));
  readonly durationSecondsWhole = computed(() => Math.floor(this.audioPlayer.duration()));
  readonly formattedCurrentTime = computed(() => this.formatTime(this.currentSecondsWhole()));
  readonly formattedDuration = computed(() => this.formatTime(this.durationSecondsWhole()));
  readonly formattedRemainingTime = computed(() => {
    const remaining = Math.max(0, this.durationSecondsWhole() - this.currentSecondsWhole());
    return `-${this.formatTime(remaining)}`;
  });

  readonly timelineProgressRatio = computed(() => {
    const duration = this.audioPlayer.duration();
    return duration > 0 ? Math.max(0, Math.min(1, this.audioPlayer.currentTime() / duration)) : 0;
  });

  readonly upNextWindowActive = computed(() => {
    if (!this.audioPlayer.isPlaying() || this.announcement()) return false;
    const duration = this.audioPlayer.duration();
    if (duration <= 0) return false;
    const remaining = duration - this.audioPlayer.currentTime();
    return remaining >= 0 && remaining <= 18;
  });

  readonly queuePreview = computed(() => {
    const items = this.queueSnapshot().karaoke_queue;
    const selectedTaskId = this.selectedTrack()?.task_id;
    const selectedIndex = selectedTaskId
      ? items.findIndex((item) => item.task_id === selectedTaskId)
      : -1;
    return items
      .slice(selectedIndex + 1)
      .filter((item) => !['failed', 'cancelled', 'cancelling'].includes(item.status))
      .slice(0, 3);
  });

  readonly currentQueueIndex = computed(() => {
    const items = this.queueItems();
    const taskId = this.selectedTrack()?.task_id ?? this.songsService.currentQueueTaskId();
    const song = this.selectedManifest();
    return items.findIndex((item) =>
      taskId ? item.task_id === taskId : !!song && this.sameSong(song, item),
    );
  });

  readonly hasPrevious = computed(() => this.currentQueueIndex() > 0 || this.currentSecondsWhole() > 3);

  readonly hasNext = computed(() => {
    const items = this.queueItems();
    const index = this.currentQueueIndex();
    const upcoming = items[index < 0 ? 0 : index + 1];
    return !!upcoming && upcoming.status === 'completed';
  });

  readonly maxOffsetMs = computed(() => {
    const duration = this.audioPlayer.duration();
    return duration > 0 ? Math.round(duration * 500) : 10_000;
  });

  private loadedSongKey: string | null = null;
  private queuedAutoplayTaskId: string | null = null;
  private manifestRequest = 0;
  private announcementSeq = 0;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private exitTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveHold: (() => void) | null = null;
  private prepareStaggerTimer: ReturnType<typeof setTimeout> | null = null;
  private resolvePrepareStagger: (() => void) | null = null;
  private recentOriginRect: { rect: DOMRect; capturedAt: number } | null = null;
  private exitMorphHandler: (() => Promise<void>) | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => this.cancelAnnouncement());

    this.audioPlayer.playbackIssues.pipe(takeUntilDestroyed()).subscribe((issue) => {
      if (issue.kind === 'error') this.toast.error(issue.message);
      else this.toast.show(issue.message, 'info');
    });

    const savedSong = this.songsService.currentSong();
    if (savedSong) {
      this.restoreCurrentSong(savedSong);
    }

    effect(() => {
      const request = this.songsService.queueTrackRequest();
      if (request) {
        this.songsService.consumeQueueTrackRequest();
        this.selectTrack(request);
      }
    });

    effect(() => {
      const librarySong = this.songsService.selectedSong();
      if (librarySong && this.songsService.playRequested()) {
        const taskId = this.songsService.selectedSongQueueTaskId();
        this.songsService.consumePlayRequest();
        void this.playLibrarySongWithAnnouncement(librarySong, taskId);
      }
    });

    this.queueService.queue$.pipe(takeUntilDestroyed()).subscribe((snapshot) => {
      this.queueSnapshot.set(snapshot);
      const current = this.selectedTrack();
      if (!current) {
        const savedTaskId = this.songsService.currentQueueTaskId();
        const savedTrack = savedTaskId
          ? snapshot.karaoke_queue.find((item) => item.task_id === savedTaskId)
          : null;
        if (savedTrack) {
          this.selectedTrack.set(savedTrack);
          this.queuedAutoplayTaskId = savedTrack.status === 'completed' ? null : savedTrack.task_id;
          if (savedTrack.status === 'completed') {
            const song = this.songsService.currentSong();
            if (song && this.sameSong(song, savedTrack)) {
              this.selectedManifest.set(song);
              this.coverUrl.set(sizedImageUrl(songCover(song), 768));
              this.lyricsOffsetMs.set(song.lyrics_offset_ms ?? 0);
            } else {
              void this.loadManifest(savedTrack);
            }
          } else {
            this.audioPlayer.pause();
            this.selectedManifest.set(null);
            this.coverUrl.set(null);
            this.lyricsService.clearLyrics();
          }
        }
        return;
      }

      const updated = snapshot.karaoke_queue.find((item) => item.task_id === current.task_id);
      if (!updated) {
        this.stopPlayback();
        return;
      }

      this.selectedTrack.set(updated);
      if (updated.status !== 'completed') {
        this.manifestRequest++;
        this.cancelAnnouncement();
        this.audioPlayer.transitioning.set(false);
        this.audioPlayer.pause();
        if (this.selectedManifest()) {
          this.lyricsService.clearLyrics();
        }
        this.selectedManifest.set(null);
        this.coverUrl.set(null);
        this.loadedSongKey = null;
        if (['failed', 'cancelled', 'cancelling'].includes(updated.status)) {
          this.queuedAutoplayTaskId = null;
        }
        return;
      }

      if (this.queuedAutoplayTaskId === updated.task_id) {
        void this.playQueueItem(updated);
      }
    });

    this.queueService.karaokeRemoved$.pipe(takeUntilDestroyed()).subscribe((taskId) => {
      if (taskId !== null && taskId !== this.selectedTrack()?.task_id) return;
      this.stopPlayback();
    });

    // Natural track end preserves recentOriginRect so Up Next morphs into the announcement.
    this.audioPlayer.trackEnded.pipe(takeUntilDestroyed()).subscribe(() => {
      void this.playNext().catch((error: unknown) => {
        console.error('Auto-advance failed:', error);
        this.playbackError.set('Could not advance to the next track.');
      });
    });

    // Manual skip (Mini Lyrics, Bluetooth/wired headphones, OS media controls) preempts announcements immediately.
    this.audioPlayer.trackNavigation.pipe(takeUntilDestroyed()).subscribe((direction) => {
      this.handleImmediateNavigation(direction);
    });

    // Hardware & Mini Lyrics play/pause commands route through announcement-aware playback control.
    this.audioPlayer.playbackCommand.pipe(takeUntilDestroyed()).subscribe((command) => {
      if (command === 'pause') {
        this.audioPlayer.pause();
        return;
      }
      if (this.announcement()) {
        if (!this.announcement()?.exiting) this.skipAnnouncement();
        return;
      }
      if (!this.audioPlayer.isPlaying()) {
        void this.togglePlayback();
      }
    });
  }

  /** Called by PartyHeaderStrip when the Up Next chip splits into active singer + announcement. */
  recordAnnouncementOrigin(rect: DOMRect): void {
    this.recentOriginRect = { rect, capturedAt: performance.now() };
    const current = this.announcement();
    if (current && !current.originRect && !current.exiting) {
      this.announcement.set({ ...current, originRect: rect });
    }
  }

  /** Registers the view-layer exit morph (Announcement -> Album Art + Dock Title/Artist). */
  setExitMorphHandler(handler: (() => Promise<void>) | null): void {
    this.exitMorphHandler = handler;
  }

  /** Lets the user dismiss the Song Announcement early (click, Spacebar, or Play). */
  skipAnnouncement(): void {
    this.flushPrepareStagger();
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    const resolve = this.resolveHold;
    this.resolveHold = null;
    resolve?.();
  }

  openInLibrary(action: 'go-artist' | 'go-album'): void {
    const song = this.currentSong();
    if (!song) return;
    void this.entryActions.perform({ kind: 'song', title: song.title, songs: [song] }, action);
  }

  addToPlaylist(id: string): void {
    const song = this.currentSong();
    if (song) void this.entryActions.addToPlaylist(id, [song]);
  }

  addToNewPlaylist(name: string): void {
    const song = this.currentSong();
    if (song) void this.entryActions.addToNewPlaylist(name, [song]);
  }

  dismissError(): void {
    this.playbackError.set('');
  }

  seekToLyric(rawTime: number): void {
    if (this.announcement() || !Number.isFinite(rawTime)) return;
    this.audioPlayer.seek(rawTime + this.lyricsOffsetMs() / 1000);
    this.audioPlayer.play().catch(() => {
      this.playbackError.set('Could not resume playback from that line.');
    });
  }

  async playPrevious(): Promise<void> {
    if (this.audioPlayer.currentTime() > 3 || this.currentQueueIndex() <= 0) {
      if (this.selectedManifest()) this.audioPlayer.seek(0);
      return;
    }
    await this.playRelative(-1);
  }

  async playNext(): Promise<void> {
    if (!this.hasNext()) {
      const items = this.queueItems();
      if (this.currentQueueIndex() >= items.length - 1) {
        this.audioPlayer.transitioning.set(false);
        this.audioPlayer.pause();
        this.audioPlayer.seek(0);
      }
      return;
    }
    await this.playRelative(1);
  }

  selectTrack(track: QueueItem, originRect?: DOMRect | null): void {
    if (track.priority !== 1 || ['failed', 'cancelled', 'cancelling'].includes(track.status)) {
      return;
    }
    this.recentOriginRect = originRect ? { rect: originRect, capturedAt: performance.now() } : null;
    this.playbackError.set('');
    void this.playQueueItem(track);
  }

  async togglePlayback(): Promise<void> {
    const activeIntro = this.announcement();
    if (activeIntro) {
      if (!activeIntro.exiting) this.skipAnnouncement();
      return;
    }
    if (this.audioPlayer.isPlaying()) {
      this.audioPlayer.pause();
      return;
    }

    const manifest = this.selectedManifest();
    if (this.selectedTrackProcessing()) {
      this.audioPlayer.pause();
      return;
    }
    if (!manifest) {
      this.playbackError.set('Choose a song from your catalog or queue to start singing.');
      return;
    }

    this.playbackError.set('');
    try {
      const prepared = await this.prepareStemsForManifest(manifest, this.manifestRequest);
      if (prepared) {
        await this.audioPlayer.play();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not load this song.';
      console.error('Could not start playback:', error);
      this.playbackError.set(message);
    }
  }

  updateLyricsOffset(seconds: number): void {
    if (Number.isFinite(seconds)) {
      this.lyricsOffsetMs.set(this.clampOffset(Math.round(seconds * 1000)));
    }
  }

  adjustLyricsOffset(seconds: number): void {
    const nextOffset = this.lyricsOffsetMs() + seconds * 1000;
    this.lyricsOffsetMs.set(this.clampOffset(nextOffset));
    this.saveLyricsOffset();
  }

  saveLyricsOffset(): void {
    const song = this.selectedManifest();
    if (!song) return;
    const requestedOffset = this.lyricsOffsetMs();
    this.songsService.saveLyricsTiming(song, requestedOffset).subscribe({
      next: ({ offset_ms }) => {
        const current = this.songsService.currentSong();
        if (!current || songKey(current) !== songKey(song)) return;
        if (this.lyricsOffsetMs() === requestedOffset) this.lyricsOffsetMs.set(offset_ms);
        this.songsService.setNowPlaying(
          { ...current, lyrics_offset_ms: offset_ms },
          this.songsService.currentQueueTaskId(),
        );
        this.selectedManifest.update((manifest) =>
          manifest && songKey(manifest) === songKey(song)
            ? { ...manifest, lyrics_offset_ms: offset_ms }
            : manifest,
        );
      },
      error: () => this.playbackError.set('Could not save lyrics timing.'),
    });
  }

  resetLyricsOffset(): void {
    this.lyricsOffsetMs.set(0);
    this.saveLyricsOffset();
  }

  formatTime(seconds: number): string {
    const clamped = Math.max(0, Math.floor(seconds));
    const minutes = Math.floor(clamped / 60)
      .toString()
      .padStart(2, '0');
    const remainingSeconds = (clamped % 60).toString().padStart(2, '0');
    return `${minutes}:${remainingSeconds}`;
  }

  private clampOffset(ms: number): number {
    const max = this.maxOffsetMs();
    return Math.max(-max, Math.min(max, ms));
  }

  private handleImmediateNavigation(direction: 'next' | 'previous'): void {
    this.recentOriginRect = null;
    this.cancelAnnouncement();
    const task = direction === 'next' ? this.playNext() : this.playPrevious();
    void task.catch((error: unknown) => {
      console.error('Media track navigation failed:', error);
      this.playbackError.set('Could not switch tracks.');
    });
  }

  private stopPlayback(): void {
    this.manifestRequest++;
    this.cancelAnnouncement();
    this.preparingTrack.set(false);
    this.audioPlayer.transitioning.set(false);
    this.audioPlayer.release();
    this.audioPlayer.setMediaMetadata(null);
    this.lyricsService.clearLyrics();
    this.selectedTrack.set(null);
    this.selectedManifest.set(null);
    this.coverUrl.set(null);
    this.loadedSongKey = null;
    this.queuedAutoplayTaskId = null;
    this.lyricsOffsetMs.set(0);
    this.playbackError.set('');
    this.songsService.setNowPlaying(null);
  }

  private async playRelative(direction: -1 | 1): Promise<void> {
    const items = this.queueItems();
    const index = this.currentQueueIndex();
    const target = items[index < 0 ? (direction > 0 ? 0 : items.length - 1) : index + direction];
    if (target) await this.playQueueItem(target);
  }

  private queueItems(): QueueItem[] {
    const items = this.queueSnapshot().karaoke_queue.filter(
      (item) => !['failed', 'cancelled', 'cancelling'].includes(item.status),
    );
    return items.filter(
      (item, index, all) =>
        all.findIndex((candidate) => candidate.task_id === item.task_id) === index,
    );
  }

  private consumeRecentOriginRect(): DOMRect | null {
    const recent = this.recentOriginRect;
    this.recentOriginRect = null;
    if (recent && performance.now() - recent.capturedAt < 450) {
      return recent.rect;
    }
    return null;
  }

  private buildSingersForAnnouncement(
    taskId: string | null,
    isDuet: boolean,
  ): AnnouncementSinger[] {
    const toSinger = (profile: UserProfile): AnnouncementSinger => ({
      id: profile.id,
      name: profile.name,
      initials: profile.initials || profile.name.slice(0, 1).toUpperCase() || '?',
      accentColor: profile.accentColor,
      avatar: profile.avatar,
    });

    const primary =
      (taskId ? this.party.queueSinger(taskId, 'primary') : null) ??
      this.party.currentSinger() ??
      this.party.activeSinger();
    const secondary =
      (taskId ? this.party.queueSinger(taskId, 'secondary') : null) ??
      (isDuet ? this.party.currentDuetSinger() : null);

    const list: AnnouncementSinger[] = [];
    if (primary) list.push(toSinger(primary));
    if (secondary && secondary.id !== primary?.id) list.push(toSinger(secondary));
    return list;
  }

  private startAnnouncement(
    payload: Omit<SongAnnouncement, 'id' | 'exiting' | 'durationMs' | 'originRect'>,
  ): { id: number; holdDone: Promise<void> } {
    this.cancelAnnouncement();
    const id = ++this.announcementSeq;
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const durationMs = reducedMotion ? 600 : ANNOUNCEMENT_HOLD_MS;

    this.announcement.set({
      ...payload,
      id,
      originRect: this.consumeRecentOriginRect(),
      durationMs,
      exiting: false,
    });

    const holdDone = new Promise<void>((resolve) => {
      this.resolveHold = resolve;
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this.resolveHold = null;
        resolve();
      }, durationMs);
    });

    return { id, holdDone };
  }

  private async finishAnnouncement(id: number): Promise<void> {
    const current = this.announcement();
    if (!current || current.id !== id) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (reducedMotion) {
      this.announcement.set(null);
      return;
    }

    this.announcement.set({ ...current, exiting: true });
    if (this.exitMorphHandler) {
      await this.exitMorphHandler();
      if (this.announcement()?.id === id) {
        this.announcement.set(null);
      }
      return;
    }

    await new Promise<void>((resolve) => {
      this.exitTimer = setTimeout(() => {
        this.exitTimer = null;
        if (this.announcement()?.id === id) {
          this.announcement.set(null);
        }
        resolve();
      }, ANNOUNCEMENT_EXIT_FALLBACK_MS);
    });
  }

  private waitForPrepareStagger(request: number): Promise<boolean> {
    this.flushPrepareStagger();
    return new Promise<boolean>((resolve) => {
      const done = (): void => {
        if (this.prepareStaggerTimer) {
          clearTimeout(this.prepareStaggerTimer);
          this.prepareStaggerTimer = null;
        }
        this.resolvePrepareStagger = null;
        resolve(this.manifestRequest === request);
      };
      this.resolvePrepareStagger = done;
      this.prepareStaggerTimer = setTimeout(done, PREPARE_STAGGER_MS);
    });
  }

  private flushPrepareStagger(): void {
    if (this.prepareStaggerTimer) {
      clearTimeout(this.prepareStaggerTimer);
      this.prepareStaggerTimer = null;
    }
    const resolve = this.resolvePrepareStagger;
    this.resolvePrepareStagger = null;
    resolve?.();
  }

  private cancelAnnouncement(): void {
    this.flushPrepareStagger();
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    if (this.exitTimer) {
      clearTimeout(this.exitTimer);
      this.exitTimer = null;
    }
    const resolve = this.resolveHold;
    this.resolveHold = null;
    resolve?.();
    this.announcement.set(null);
  }

  private hasLongInstrumentalIntro(): boolean {
    const firstVocalSec = firstVocalStartSeconds(
      this.lyricsService.lyrics(),
      this.lyricsOffsetMs(),
    );
    return firstVocalSec === null || firstVocalSec > LONG_INTRO_THRESHOLD_SEC;
  }

  private async runGatedPlaybackSequence(
    request: number,
    announceId: number,
    preparePromise: Promise<boolean>,
    holdDone: Promise<void>,
  ): Promise<void> {
    const ready = await preparePromise;
    if (this.manifestRequest !== request || !ready) {
      if (this.announcement()?.id === announceId) this.cancelAnnouncement();
      if (this.manifestRequest === request) this.audioPlayer.transitioning.set(false);
      return;
    }

    if (this.hasLongInstrumentalIntro()) {
      await this.audioPlayer.play();
      await holdDone;
      if (this.manifestRequest !== request) return;
      await this.finishAnnouncement(announceId);
      return;
    }

    await holdDone;
    if (this.manifestRequest !== request) return;
    await this.finishAnnouncement(announceId);
    if (this.manifestRequest !== request) return;
    await this.audioPlayer.play();
  }

  private async playQueueItem(track: QueueItem): Promise<void> {
    const request = ++this.manifestRequest;
    const isCompleted = track.status === 'completed';

    this.audioPlayer.transitioning.set(isCompleted);
    this.audioPlayer.release(true);
    this.lyricsService.clearLyrics();
    this.selectedTrack.set(track);
    this.loadedSongKey = null;
    this.playbackError.set('');

    if (!isCompleted) {
      this.cancelAnnouncement();
      this.preparingTrack.set(false);
      this.songsService.setNowPlaying(null, track.task_id);
      this.selectedManifest.set(null);
      this.coverUrl.set(sizedImageUrl(track.cover_url, 768));
      this.queuedAutoplayTaskId = track.task_id;
      return;
    }

    this.queuedAutoplayTaskId = null;
    const cachedSong = this.library.songByKey().get(songKey(track)) ?? null;
    this.selectedManifest.set(cachedSong);
    this.songsService.setNowPlaying(cachedSong, track.task_id);

    const immediateCover = sizedImageUrl(
      (cachedSong ? songCover(cachedSong) : null) ?? track.cover_url,
      768,
    );
    this.coverUrl.set(immediateCover);

    const initialTitle = cachedSong ? songTitle(cachedSong) : (track.raw_title || track.title);
    const initialArtist = cachedSong ? songArtist(cachedSong) : (track.raw_artist || track.artist);
    const initialAlbum = cachedSong ? songAlbum(cachedSong) : (track.raw_album || track.album);

    this.audioPlayer.setMediaMetadata({
      title: initialTitle,
      artist: initialArtist,
      album: initialAlbum,
      artworkUrl: immediateCover,
    });

    const initialIsDuet = track.is_duet === true || cachedSong?.is_duet === true;
    const singers = this.buildSingersForAnnouncement(track.task_id, initialIsDuet);
    const { id: announceId, holdDone } = this.startAnnouncement({
      title: initialTitle,
      artist: initialArtist,
      album: initialAlbum,
      coverUrl: immediateCover,
      singers,
      isDuet: initialIsDuet || singers.length > 1,
    });

    this.preparingTrack.set(true);
    try {
      await this.runGatedPlaybackSequence(
        request,
        announceId,
        this.waitForPrepareStagger(request).then((active) =>
          active ? this.loadManifestAndPrepareStems(track, request, announceId).then(Boolean) : false,
        ),
        holdDone,
      );
    } catch (error) {
      if (this.manifestRequest === request) {
        this.cancelAnnouncement();
        this.audioPlayer.transitioning.set(false);
        const message = error instanceof Error ? error.message : 'Could not start playback.';
        console.error('Could not start playback:', error);
        this.playbackError.set(message);
      }
    } finally {
      if (this.manifestRequest === request) {
        this.preparingTrack.set(false);
      }
    }
  }

  private async playLibrarySongWithAnnouncement(
    song: SongManifest,
    queueTaskId: string | null = null,
  ): Promise<void> {
    const request = ++this.manifestRequest;
    this.audioPlayer.transitioning.set(true);
    this.audioPlayer.release(true);
    this.lyricsService.clearLyrics();

    const queueItem = queueTaskId
      ? (this.queueSnapshot().karaoke_queue.find((item) => item.task_id === queueTaskId) ?? null)
      : null;

    this.selectedTrack.set(queueItem);
    this.selectedManifest.set(song);
    this.songsService.setNowPlaying(song, queueTaskId);
    this.lyricsOffsetMs.set(song.lyrics_offset_ms ?? 0);
    const cover = sizedImageUrl(songCover(song), 768);
    this.coverUrl.set(cover);
    this.loadedSongKey = null;
    this.queuedAutoplayTaskId = null;
    this.playbackError.set('');

    this.audioPlayer.setMediaMetadata({
      title: songTitle(song),
      artist: songArtist(song),
      album: songAlbum(song),
      artworkUrl: cover,
    });

    const isDuet = song.is_duet === true || queueItem?.is_duet === true;
    const singers = this.buildSingersForAnnouncement(queueTaskId, isDuet);
    const { id: announceId, holdDone } = this.startAnnouncement({
      title: songTitle(song),
      artist: songArtist(song),
      album: songAlbum(song),
      coverUrl: cover,
      singers,
      isDuet: isDuet || singers.length > 1,
    });

    this.preparingTrack.set(true);
    try {
      await this.runGatedPlaybackSequence(
        request,
        announceId,
        this.waitForPrepareStagger(request).then((active) =>
          active
            ? Promise.all([
                this.loadLyrics(song),
                this.prepareStemsForManifest(song, request),
              ]).then(([, stemsReady]) => stemsReady)
            : false,
        ),
        holdDone,
      );
    } catch (error) {
      if (this.manifestRequest === request) {
        this.cancelAnnouncement();
        this.audioPlayer.transitioning.set(false);
        const message = error instanceof Error ? error.message : 'Could not load this song.';
        console.error('Could not start playback:', error);
        this.playbackError.set(message);
      }
    } finally {
      if (this.manifestRequest === request) {
        this.preparingTrack.set(false);
      }
    }
  }

  private async loadManifestAndPrepareStems(
    track: QueueItem,
    request: number,
    announceId: number,
  ): Promise<SongManifest | null> {
    const manifest = await this.fetchManifestOnly(track, request);
    if (!manifest || this.manifestRequest !== request) return null;

    const resolvedCover = sizedImageUrl(songCover(manifest), 768);
    const isDuet = manifest.is_duet === true || track.is_duet === true;
    const singers = this.buildSingersForAnnouncement(track.task_id, isDuet);

    this.audioPlayer.setMediaMetadata({
      title: songTitle(manifest),
      artist: songArtist(manifest),
      album: songAlbum(manifest),
      artworkUrl: resolvedCover,
    });

    this.announcement.update((cur) =>
      cur && cur.id === announceId
        ? {
            ...cur,
            title: songTitle(manifest),
            artist: songArtist(manifest),
            album: songAlbum(manifest),
            coverUrl: resolvedCover ?? cur.coverUrl,
            singers: singers.length ? singers : cur.singers,
            isDuet: isDuet || singers.length > 1,
          }
        : cur,
    );

    // Load lyrics and stems concurrently so manual queue clicks start faster.
    const [, ready] = await Promise.all([
      this.loadLyrics(manifest),
      this.prepareStemsForManifest(manifest, request),
    ]);
    return ready && this.manifestRequest === request ? manifest : null;
  }

  private async prepareStemsForManifest(
    manifest: SongManifest,
    request: number,
  ): Promise<boolean> {
    const resumeContext = this.audioPlayer.resumeAudioContext();
    const currentKey = `${manifest.artist}/${manifest.album}/${manifest.title}`;

    if (this.loadedSongKey !== currentKey) {
      const stems = findPlaybackStems(manifest.stems);
      if (!stems) {
        const message = 'This song is missing playback stems. Reprocess it before playing.';
        this.playbackError.set(message);
        this.toast.error(message);
        return false;
      }
      await resumeContext;
      if (this.manifestRequest !== request) return false;

      await this.audioPlayer.loadStems({
        vocals: stems.vocals.url,
        instrumental: stems.instrumental.url,
        master: manifest.master,
        replayGain: {
          trackGain: manifest.replaygain_track_gain,
          trackPeak: manifest.replaygain_track_peak,
          albumGain: manifest.replaygain_album_gain,
          albumPeak: manifest.replaygain_album_peak,
        },
      });
      if (this.manifestRequest !== request) return false;

      this.loadedSongKey = currentKey;
      await this.applyAutomaticSongKey();
      return this.manifestRequest === request;
    }

    await resumeContext;
    return this.manifestRequest === request;
  }

  private async applyAutomaticSongKey(): Promise<void> {
    const song = this.selectedManifest();
    const taskId = this.selectedTrack()?.task_id ?? null;
    if (song && !hasVocalRange(song) && hasVocalStem(song)) {
      void this.library
        .requestVocalRangeAnalysis(song)
        .then(async (updated) => {
          if (updated && this.selectedTrack()?.task_id === taskId) {
            this.selectedManifest.set(updated);
            this.songsService.setNowPlaying(updated, taskId);
            if (this.party.autoAdjustKey()) {
              if (taskId) await this.party.applyQueueItemKey(updated, taskId);
              else await this.party.applyActiveKeyToPlayback();
            }
          }
        })
        .catch((error: unknown) => {
          console.error('Could not update the current song vocal range:', error);
        });
    }
    try {
      if (this.party.autoAdjustKey()) {
        if (song && taskId) await this.party.applyQueueItemKey(song, taskId);
        else await this.party.applyActiveKeyToPlayback();
      }
    } catch (error) {
      console.error('Could not apply the singer key for this song:', error);
      this.playbackError.set('Could not automatically match the key.');
    }
  }

  private async fetchManifestOnly(
    track: QueueItem,
    existingRequest?: number,
  ): Promise<SongManifest | null> {
    const request = existingRequest ?? ++this.manifestRequest;
    try {
      const manifest = await firstValueFrom(
        this.songsService.getManifest(track.artist, track.album, track.title),
      );
      if (this.manifestRequest !== request || this.selectedTrack()?.task_id !== track.task_id) {
        return null;
      }
      this.selectedManifest.set(manifest);
      this.songsService.setNowPlaying(manifest, track.task_id);
      this.coverUrl.set(sizedImageUrl(songCover(manifest), 768));
      this.lyricsOffsetMs.set(manifest.lyrics_offset_ms ?? 0);
      this.loadedSongKey = null;
      return manifest;
    } catch (error) {
      if (this.manifestRequest === request && this.selectedTrack()?.task_id === track.task_id) {
        this.playbackError.set(error instanceof Error ? error.message : 'Could not load this song.');
      }
      return null;
    }
  }

  private async loadManifest(track: QueueItem, existingRequest?: number): Promise<SongManifest | null> {
    const request = existingRequest ?? ++this.manifestRequest;
    const manifest = await this.fetchManifestOnly(track, request);
    if (!manifest) return null;
    await this.loadLyrics(manifest);
    return this.manifestRequest === request && this.selectedTrack()?.task_id === track.task_id
      ? manifest
      : null;
  }

  private async loadLyrics(song: SongManifest, upgrade = true): Promise<void> {
    this.lyricsService.lyrics.set(null);
    this.lyricsService.lyricsLevel.set('none');
    const wordLyrics = song.lyrics.find(
      (file) => file.level === 'word' || (!file.level && file.name.toLowerCase().endsWith('.ttml')),
    );
    if (wordLyrics) {
      await this.lyricsService.loadStoredLyrics(wordLyrics.url, 'word');
      return;
    }

    const lineLyrics = song.lyrics.find(
      (file) => file.level === 'line' || file.name.toLowerCase().endsWith('.lrc'),
    );
    if (lineLyrics) await this.lyricsService.loadStoredLyrics(lineLyrics.url, 'line');
    if (upgrade) void this.upgradeLyrics(song);
  }

  private async upgradeLyrics(song: SongManifest): Promise<void> {
    try {
      const result = await firstValueFrom(this.songsService.autoFetchLyrics(song));
      if (!result.changed && result.lyrics_level === this.lyricsService.lyricsLevel()) return;
      const manifest = await firstValueFrom(
        this.songsService.getManifest(song.artist, song.album, song.title),
      );
      const current = this.selectedManifest();
      if (
        !current ||
        current.artist !== song.artist ||
        current.album !== song.album ||
        current.title !== song.title
      ) {
        return;
      }
      this.selectedManifest.set(manifest);
      await this.loadLyrics(manifest, false);
    } catch {
      // Lyrics upgrades are best-effort.
    }
  }

  private restoreCurrentSong(song: SongManifest): void {
    this.selectedTrack.set(null);
    this.selectedManifest.set(song);
    const cover = sizedImageUrl(songCover(song), 768);
    this.coverUrl.set(cover);
    this.lyricsOffsetMs.set(song.lyrics_offset_ms ?? 0);
    this.audioPlayer.setMediaMetadata({
      title: songTitle(song),
      artist: songArtist(song),
      album: songAlbum(song),
      artworkUrl: cover,
    });
  }

  private sameSong(song: SongManifest, track: QueueItem): boolean {
    return song.artist === track.artist && song.album === track.album && song.title === track.title;
  }
}