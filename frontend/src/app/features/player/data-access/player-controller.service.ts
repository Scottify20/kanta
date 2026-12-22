import {
  DestroyRef,
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import {
  AudioPlayerService,
  PlaybackSourceMode,
} from '../../../core/audio/audio-player.service';
import { EntryActionsService } from '../../../core/catalog/entry-actions.service';
import { CatalogService, songCover, songKey } from '../../../core/catalog/catalog.service';
import { LyricsColorService } from '../../../core/playback/lyrics-color.service';
import { LyricsService } from '../../../core/api/lyrics.service';
import { MelodyGuideSynthService } from '../../../core/audio/melody-guide-synth.service';
import { PitchGuideService } from '../../../core/audio/pitch-guide.service';
import { PitchScoringService } from '../../../core/audio/pitch-scoring.service';
import {
  MidiKaraokePlayerService,
  MidiPlaybackSource,
} from '../../../core/audio/midi-karaoke-player.service';
import { PartySessionService } from '../../../core/party/party-session.service';
import { findPlaybackStems } from '../../../core/playback/playback-actions.service';
import { PlaybackSettingsService } from '../../../core/playback/playback-settings.service';
import { PlaybackTransportService } from '../../../core/playback/playback-transport.service';
import { PracticeLoopService } from '../../../core/playback/practice-loop.service';
import { SearchHistoryService } from '../../../core/catalog/search-history.service';
import {
  SongManifest,
  SongsService,
  resolveMidiBandKeyCompensation,
  resolveSongMidiMelodyChannels,
  resolveSongMidiMutedChannels,
  songAlbum,
  songArtist,
  songTitle,
} from '../../../core/api/songs.service';
import { ToastService } from '../../../core/shell/toast.service';
import { preloadImage } from '../../../shared/util/image-preload';
import { sizedImageUrl } from '../../../shared/util/image-url';
import { isAlbumPlaceholder } from '../../../shared/util/metadata-delimiters';
import { QueueService } from '../../../core/catalog/queue.service';
import { QueueItem, QueueSnapshot } from '../../../core/catalog/queue.models';
import { AnnouncementGate } from './announcement-gate';
import { PlayerTrackLoader } from './player-track-loader';
import {
  ANNOUNCEMENT_HOLD_MS,
  AnnouncementSinger,
  PrePlayClock,
  SongAnnouncement,
  buildAnnouncementSingers,
  firstVocalStartSeconds,
  formatPlaybackTime,
  playableQueueItems,
  sameSongIdentity,
} from './player.util';

export { ANNOUNCEMENT_HOLD_MS };
export type { AnnouncementSinger, PrePlayClock, SongAnnouncement };

const INITIAL_LYRICS_WAIT_CAP_MS = 3000;

function lyricsSignature(song: SongManifest | null): string {
  if (!song) return '';
  const urls = (song.lyrics ?? []).map((f) => f.url).join('|');
  return `${song.lyrics_level ?? 'none'}|${song.is_duet ? 1 : 0}|${song.midi_lyrics_url ?? ''}|${urls}`;
}

@Injectable()
export class PlayerControllerService {
  readonly lyricsService = inject(LyricsService);
  readonly audioPlayer = inject(AudioPlayerService);
  readonly melodyGuide = inject(MelodyGuideSynthService);
  readonly pitchGuide = inject(PitchGuideService);
  readonly pitchScoring = inject(PitchScoringService);
  readonly practiceLoop = inject(PracticeLoopService);
  readonly lyricsColors = inject(LyricsColorService);
  readonly playbackSettings = inject(PlaybackSettingsService);

  private readonly midiPlayer = inject(MidiKaraokePlayerService);
  private readonly party = inject(PartySessionService);
  private readonly queueService = inject(QueueService);
  private readonly songsService = inject(SongsService);
  private readonly entryActions = inject(EntryActionsService);
  private readonly library = inject(CatalogService);
  private readonly searchHistory = inject(SearchHistoryService);
  private readonly transport = inject(PlaybackTransportService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly gate = new AnnouncementGate();
  private readonly loader = new PlayerTrackLoader();

  readonly announcement = this.gate.announcement;
  readonly prePlayClock = this.gate.prePlayClock;
  readonly leadInActive = this.gate.leadInActive;
  readonly leadInPaused = this.gate.leadInPaused;
  readonly leadInTotalSec = this.gate.leadInTotalSec;
  readonly leadInElapsedSec = this.gate.leadInElapsedSec;

  readonly lyricsOffsetMs = this.lyricsService.offsetMs;
  readonly selectedTrack = signal<QueueItem | null>(null);
  readonly selectedManifest = signal<SongManifest | null>(null);
  readonly playbackMode = signal<PlaybackSourceMode>('audio');
  readonly switchingMode = signal(false);
  readonly switchingToMode = signal<PlaybackSourceMode | null>(null);
  readonly coverUrl = signal<string | null>(null);
  readonly playbackError = signal('');
  readonly preparingTrack = signal(false);
  readonly autoSyncingLyrics = signal(false);
  readonly queueEndedAtStart = signal(false);

  private readonly initialLyricsDeferred = signal(false);
  private readonly backgroundLyricsSyncing = signal(false);
  readonly syncingLyrics = computed(
    () => this.initialLyricsDeferred() || this.backgroundLyricsSyncing(),
  );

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

  readonly canPlayAudio = computed(() => {
    const song = this.currentSong();
    return !!song && !!findPlaybackStems(song.stems);
  });

  readonly canPlayMidi = computed(() => {
    const song = this.currentSong();
    return !!song && !!(song.has_midi_karaoke && song.midi_url);
  });

  readonly canSwitchPlaybackMode = computed(() => this.canPlayAudio() && this.canPlayMidi());

  readonly canControlGuideMelody = computed(() => {
    const mode = this.playbackMode();
    if (mode === 'midi') {
      return resolveSongMidiMelodyChannels(this.currentSong()).length > 0;
    }
    return this.melodyGuide.hasGuide();
  });

  readonly currentPlaybackKey = computed(() => {
    const taskId = this.selectedTrack()?.task_id;
    const mode = this.playbackMode();
    if (taskId) return `${taskId}:${mode}`;
    const song = this.currentSong();
    return song ? `${songKey(song)}:${mode}` : null;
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

  /** Unified Play/Pause button state covering active media playback and unpaused timed announcement lead-in (never staged autoloads). */
  readonly isTransportPlaying = computed(
    () =>
      this.audioPlayer.isPlaying() ||
      (this.leadInActive() && !this.leadInPaused()) ||
      (this.announcement() !== null && !this.gate.isStaged() && !this.leadInPaused()),
  );

  readonly isAnnouncementStaged = this.gate.isStaged;

  /** MIDI-extracted or inverse-warped MIDI TTML is already locked to the MIDI timeline with zero offset. */
  readonly activeLyricsOffsetMs = computed(() =>
    this.playbackMode() === 'midi' && !!this.selectedManifest()?.midi_lyrics_url
      ? 0
      : this.lyricsOffsetMs(),
  );

  readonly lyricsTimeSeconds = computed(() =>
    Math.max(0, this.audioPlayer.currentTime() - this.activeLyricsOffsetMs() / 1000),
  );

  /** Pure media duration (seconds) with manifest/queue fallback so the bar never collapses to 0 during prepare. */
  readonly mediaDurationSeconds = computed(() => {
    const live = this.audioPlayer.duration();
    if (Number.isFinite(live) && live > 0) return live;
    const manifest = this.selectedManifest();
    if (manifest) {
      const dur =
        this.playbackMode() === 'midi'
          ? (manifest.midi_duration_seconds ?? manifest.duration_seconds)
          : manifest.duration_seconds;
      if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0) return dur;
    }
    const trackDur = this.selectedTrack()?.duration_seconds;
    return typeof trackDur === 'number' && Number.isFinite(trackDur) && trackDur > 0 ? trackDur : 0;
  });

  /** Progress bar timeline duration including any announcement/lead-in padding. */
  readonly displayDurationSeconds = computed(
    () => this.mediaDurationSeconds() + this.leadInTotalSec(),
  );

  /** Progress bar current position advancing smoothly through lead-in padding and into media playback. */
  readonly displayCurrentSeconds = computed(() =>
    this.leadInActive()
      ? this.leadInElapsedSec()
      : this.leadInTotalSec() + this.audioPlayer.currentTime(),
  );

  readonly currentSecondsWhole = computed(() => Math.floor(this.displayCurrentSeconds()));
  readonly durationSecondsWhole = computed(() => Math.floor(this.displayDurationSeconds()));
  readonly formattedCurrentTime = computed(() => formatPlaybackTime(this.currentSecondsWhole()));
  readonly formattedDuration = computed(() => formatPlaybackTime(this.durationSecondsWhole()));
  readonly formattedRemainingTime = computed(() => {
    const remaining = Math.max(0, this.durationSecondsWhole() - this.currentSecondsWhole());
    return `-${formatPlaybackTime(remaining)}`;
  });

  readonly timelineProgressRatio = computed(() => {
    const total = this.displayDurationSeconds();
    return total > 0 ? Math.max(0, Math.min(1, this.displayCurrentSeconds() / total)) : 0;
  });

  /** Relative marker position (0..1) where announcement lead-in padding hands off to actual track audio. */
  readonly leadInDividerRatio = computed(() => {
    const total = this.displayDurationSeconds();
    const pad = this.leadInTotalSec();
    return total > 0 && pad > 0.15 ? Math.max(0, Math.min(1, pad / total)) : 0;
  });

  readonly upNextWindowActive = computed(() => {
    if (!this.audioPlayer.isPlaying() || this.announcement()) return false;
    const duration = this.audioPlayer.duration();
    if (duration <= 0) return false;
    const lead = this.playbackSettings.upNextLeadSeconds();
    if (lead <= 0) return false;
    const remaining = duration - this.audioPlayer.currentTime();
    return remaining >= 0 && remaining <= lead;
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
    const items = playableQueueItems(this.queueSnapshot().karaoke_queue);
    const taskId = this.selectedTrack()?.task_id ?? this.songsService.currentQueueTaskId();
    const song = this.selectedManifest();
    return items.findIndex((item) =>
      taskId ? item.task_id === taskId : !!song && sameSongIdentity(song, item),
    );
  });

  readonly willRestartOnPrevious = computed(
    () => this.audioPlayer.currentTime() > 3 || this.currentQueueIndex() <= 0,
  );

  readonly hasPrevious = computed(
    () => this.currentQueueIndex() > 0 || this.currentSecondsWhole() > 3,
  );

  readonly hasNext = computed(() => {
    const items = playableQueueItems(this.queueSnapshot().karaoke_queue);
    const index = this.currentQueueIndex();
    const upcoming = items[index < 0 ? 0 : index + 1];
    return !!upcoming && upcoming.status === 'completed';
  });

  readonly maxOffsetMs = computed(() => {
    const duration = this.audioPlayer.duration();
    return duration > 0 ? Math.round(duration * 500) : 10_000;
  });

  private queuedAutoplayTaskId: string | null = null;
  private stagedTrackPendingPlay = false;
  private manifestRequest = 0;
  private lastPrewarmedTaskId: string | null = null;
  private lastRecordedPlayKey: string | null = null;
  private readonly midiReflowAttempted = new Set<string>();
  private readonly enrichAttempted = new Set<string>();

  constructor() {
    // Mirror exact dock transport & progress state to root PlaybackTransportService (Mini Lyrics).
    const unbindTransport = this.transport.bind({
      togglePlayback: () => this.togglePlayback(),
      playNext: () => this.playNext(),
      playPrevious: () => this.playPrevious(),
      setPlaybackMode: (mode) => this.setPlaybackMode(mode),
      playFirstQueued: () => this.playFirstQueuedTrack(),
    });
    const unbindRecap = this.pitchScoring.bindRecapHandlers({
      onAdvanceNext: () => {
        void this.playNext().catch((error: unknown) => {
          console.error('Auto-advance failed:', error);
          this.playbackError.set('Could not advance to the next track.');
        });
      },
      onSingAgain: () => {
        this.audioPlayer.seek(0);
        void this.audioPlayer.play();
      },
      onLoopHardestPhrase: (phrase) => {
        this.pitchGuide.setMode('practice');
        const dur = this.mediaDurationSeconds() || Math.max(phrase.endMs / 1000 + 2, 10);
        this.practiceLoop.setRange(phrase.startMs / 1000, phrase.endMs / 1000, dur);
        this.practiceLoop.enabled.set(true);
        this.practiceLoop.jumpToLoopStart();
        void this.audioPlayer.play();
      },
    });
    this.destroyRef.onDestroy(() => {
      unbindTransport();
      unbindRecap();
    });

    effect(() => {
      this.transport.sync({
        isPlaying: this.isTransportPlaying(),
        transitioning:
          this.audioPlayer.transitioning() || this.preparingTrack() || this.switchingMode(),
        leadInActive: this.leadInActive(),
        announcementActive: this.announcement() !== null && !this.gate.isStaged(),
        progressRatio: this.timelineProgressRatio(),
        currentSeconds: this.displayCurrentSeconds(),
        durationSeconds: this.displayDurationSeconds(),
        hasNext: this.hasNext(),
        hasPrevious: this.hasPrevious(),
        processing: this.selectedTrackProcessing(),
        processingPaused: this.selectedTrackPaused(),
        willRestartOnPrevious: this.willRestartOnPrevious(),
      });
    });

    // Silently record real song plays to refine search ranking (never shown as a visible history list).
    effect(() => {
      const playing = this.audioPlayer.isPlaying();
      const song = this.selectedManifest();
      const playKey = this.currentPlaybackKey();
      if (!playing || !song || !playKey) return;
      untracked(() => {
        if (this.lastRecordedPlayKey === playKey) return;
        this.lastRecordedPlayKey = playKey;
        this.searchHistory.recordPlayback(song);
      });
    });

    // Keep singer chips on an auto-staged announcement in sync if host or remote reassigns singers before Play.
    effect(() => {
      if (!this.gate.isStaged()) return;
      const track = this.selectedTrack();
      const manifest = this.selectedManifest();
      this.party.queueAssignments();
      this.party.roster();
      const showSingers = this.playbackSettings.announcementShowSingers();
      if (!track) return;

      untracked(() => {
        const intro = this.announcement();
        if (!intro || intro.exiting) return;

        const isDuet = track.is_duet === true || manifest?.is_duet === true;
        const singers = showSingers ? buildAnnouncementSingers(this.party, track.task_id, isDuet) : [];
        const nextIsDuet = isDuet || singers.length > 1;
        this.gate.update(intro.id, (cur) => {
          const sameSingers =
            cur.singers.length === singers.length &&
            cur.singers.every(
              (s, i) =>
                s.id === singers[i].id &&
                s.name === singers[i].name &&
                s.accentColor === singers[i].accentColor &&
                s.avatar === singers[i].avatar &&
                s.initials === singers[i].initials,
            );
          if (cur.isDuet === nextIsDuet && sameSingers) return cur;
          return { ...cur, singers, isDuet: nextIsDuet };
        });
      });
    });

    // Load symbolic MIDI/KAR melody guide & 4-tier pitch guide whenever song or mode updates.
    effect(() => {
      const manifest = this.selectedManifest();
      const mode = this.playbackMode();
      const switching = this.switchingMode();
      if (switching) return;
      untracked(() => {
        void this.melodyGuide.loadForSong(manifest, mode);
        void this.pitchGuide.loadForSong(manifest, false, mode);
        if (manifest && manifest.has_midi_karaoke && !manifest.is_midi_only) {
          this.loader.prewarmLyricsUrl(manifest, mode === 'audio' ? 'midi' : 'audio');
        }
      });
    });

    // Pre-warm the next queued track's manifest, cover, lyrics, and MIDI binary during the Up Next window.
    effect(() => {
      const active = this.upNextWindowActive();
      const next = this.queuePreview()[0] ?? null;
      if (!active || !next || next.status !== 'completed') return;
      if (next.task_id === this.lastPrewarmedTaskId) return;
      this.lastPrewarmedTaskId = next.task_id;
      untracked(() => this.loader.prewarmNextTrack(next));
    });

    // Reflect live manifest updates (including renames, cover edits, MIDI layers/mutes, and lyrics updates).
    effect(() => {
      const updated = this.songsService.currentSong();
      if (!updated) return;
      untracked(() => {
        const current = this.selectedManifest();
        if (!current || current === updated) return;

        const prevLyricsSig = lyricsSignature(current);
        const nextLyricsSig = lyricsSignature(updated);
        const nextCover = sizedImageUrl(songCover(updated), 768);
        const sameSong = songKey(current) === songKey(updated);

        const rgChanged =
          sameSong &&
          (current.replaygain_track_gain !== updated.replaygain_track_gain ||
            current.replaygain_track_peak !== updated.replaygain_track_peak ||
            current.replaygain_album_gain !== updated.replaygain_album_gain ||
            current.replaygain_album_peak !== updated.replaygain_album_peak);

        const prevStems = sameSong ? findPlaybackStems(current.stems) : null;
        const nextStems = sameSong ? findPlaybackStems(updated.stems) : null;
        const stemsChanged =
          sameSong &&
          this.playbackMode() === 'audio' &&
          !!nextStems &&
          (prevStems?.vocals.url !== nextStems.vocals.url ||
            (prevStems?.backing?.url ?? null) !== (nextStems.backing?.url ?? null) ||
            prevStems?.instrumental.url !== nextStems.instrumental.url);

        this.selectedManifest.set(updated);
        this.setCoverUrlIfChanged(nextCover, false);
        this.lyricsOffsetMs.set(updated.lyrics_offset_ms ?? 0);
        this.audioPlayer.setMediaMetadata({
          title: songTitle(updated),
          artist: songArtist(updated),
          album: songAlbum(updated),
          artworkUrl: nextCover,
        });

        if (rgChanged) {
          this.audioPlayer.updateReplayGainInfo({
            trackGain: updated.replaygain_track_gain,
            trackPeak: updated.replaygain_track_peak,
            albumGain: updated.replaygain_album_gain,
            albumPeak: updated.replaygain_album_peak,
          });
        }

        if (stemsChanged && nextStems) {
          const stemSources = this.loader.buildStemSources(updated);
          const midiSource = this.loader.buildMidiSource(updated);
          if (stemSources) {
            this.audioPlayer.registerHybridSources(stemSources, midiSource);
            this.loader.resetLoadedKey();
            const preserveMidi = !!midiSource && this.audioPlayer.hasLoadedMidi(midiSource.midiUrl);
            const hasNewBacking = !!stemSources.backing && !prevStems?.backing;
            if (!this.audioPlayer.isPlaying()) {
              const seekPos = this.audioPlayer.currentTime();
              void this.audioPlayer
                .loadStems(stemSources, preserveMidi, seekPos)
                .then(() => this.loader.markModeLoaded(updated, 'audio'))
                .catch(() => undefined);
            } else {
              this.toast.notify({
                slotKey: 'stem-reload',
                kind: 'info',
                eyebrow: hasNewBacking ? '3-stem ready' : 'Stems updated',
                message: songTitle(updated),
                detail: hasNewBacking
                  ? 'Lead & Backing vocals are ready to load.'
                  : 'Updated audio stems are ready.',
                icon: 'sparkles',
                durationMs: 7500,
                actions: [
                  {
                    label: 'Reload audio',
                    variant: 'primary',
                    dismissOnClick: true,
                    onClick: () => {
                      const wasPlaying = this.audioPlayer.isPlaying();
                      const seekPos = this.audioPlayer.currentTime();
                      void this.audioPlayer
                        .loadStems(stemSources, preserveMidi, seekPos)
                        .then(() => {
                          this.loader.markModeLoaded(updated, 'audio');
                          if (wasPlaying) void this.audioPlayer.play();
                        })
                        .catch(() => undefined);
                    },
                  },
                ],
              });
            }
          }
        }

        this.selectedTrack.update((track) =>
          track
            ? {
                ...track,
                artist: updated.artist,
                album: updated.album,
                title: updated.title,
                raw_artist: songArtist(updated),
                raw_album: songAlbum(updated),
                raw_title: songTitle(updated),
                cover_url: songCover(updated),
                lyrics_level: updated.lyrics_level,
                is_duet: updated.is_duet,
              }
            : null,
        );

        if (
          this.midiPlayer.isLoaded() &&
          updated.midi_url &&
          this.midiPlayer.activeMidiUrl() === updated.midi_url
        ) {
          this.midiPlayer.setMelodyChannels(resolveSongMidiMelodyChannels(updated));
          this.midiPlayer.setMutedChannels(resolveSongMidiMutedChannels(updated));
        }

        if (prevLyricsSig !== nextLyricsSig) {
          const hasAnyLyrics =
            (updated.lyrics?.length ?? 0) > 0 || Boolean(updated.midi_lyrics_url);
          if (hasAnyLyrics) {
            void this.loadLyricsFor(updated, this.playbackMode(), true);
          } else {
            this.lyricsService.clearLyrics();
          }
        }
      });
    });

    // Clear pre-play countdown if audio playback starts or user seeks past the grace window.
    effect(() => {
      const playing = this.audioPlayer.isPlaying();
      const ct = this.audioPlayer.currentTime();
      if (playing) {
        this.queueEndedAtStart.set(false);
        this.gate.cancelPrePlay(false);
        return;
      }
      if (ct > 0) {
        this.queueEndedAtStart.set(false);
        const clock = this.gate.prePlayClock();
        if (clock && performance.now() - clock.startPerfMs > 120) {
          this.gate.cancelPrePlay(false);
        }
      }
    });

    // Preload adjacent queue artwork for instant announcement morphs.
    effect(() => {
      const preview = this.queuePreview();
      const index = this.currentQueueIndex();
      const items = playableQueueItems(this.queueSnapshot().karaoke_queue);
      const previous = index > 0 ? items[index - 1] : null;
      untracked(() => {
        const byKey = this.library.songByKey();
        const targets = previous ? [...preview, previous] : preview;
        for (const item of targets) {
          const cached = byKey.get(songKey(item)) ?? null;
          const raw = (cached ? songCover(cached) : null) ?? item.cover_url ?? null;
          void preloadImage(sizedImageUrl(raw, 768));
        }
      });
    });

    this.audioPlayer.playbackIssues.pipe(takeUntilDestroyed()).subscribe((issue) => {
      if (issue.kind === 'error') this.toast.error(issue.message);
      else this.toast.show(issue.message, 'info', 4200, { category: 'playback' });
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
      this.handleQueueSnapshot(snapshot);
    });

    this.queueService.karaokeRemoved$.pipe(takeUntilDestroyed()).subscribe((taskId) => {
      if (taskId !== null && taskId !== this.selectedTrack()?.task_id) return;
      this.stopPlayback();
    });

    this.audioPlayer.trackEnded.pipe(takeUntilDestroyed()).subscribe(() => {
      const recap = this.pitchScoring.finalizeTrackForRecap(
        this.selectedManifest(),
        this.hasNext(),
      );
      if (recap) {
        return;
      }
      void this.playNext().catch((error: unknown) => {
        console.error('Auto-advance failed:', error);
        this.playbackError.set('Could not advance to the next track.');
      });
    });

    this.audioPlayer.trackNavigation.pipe(takeUntilDestroyed()).subscribe((direction) => {
      this.handleImmediateNavigation(direction);
    });

    this.audioPlayer.playbackCommand.pipe(takeUntilDestroyed()).subscribe((command) => {
      if (command === 'pause') {
        if (this.audioPlayer.isPlaying()) {
          this.audioPlayer.pause();
        }
        if (this.gate.isInGatePhase()) {
          this.gate.pauseLeadIn();
        }
        return;
      }
      if (this.gate.leadInPaused()) {
        this.gate.resumeLeadIn();
        if (this.audioPlayer.hasMedia && !this.leadInActive() && !this.audioPlayer.isPlaying()) {
          void this.audioPlayer.play();
        }
        return;
      }
      if (!this.isTransportPlaying()) {
        void this.togglePlayback();
      }
    });
  }

  /** Maps a seek target on the padded display timeline directly to pure media time. */
  seekDisplaySeconds(displaySec: number): void {
    const pad = this.leadInTotalSec();
    const mediaSec = Math.max(0, displaySec - pad);
    this.audioPlayer.seek(mediaSec);
  }

  /** Keyboard shortcut helper (← / →): jumps backward or forward on the display timeline. */
  seekRelativeSeconds(deltaSec: number): void {
    const total = this.displayDurationSeconds();
    if (!total || !this.audioPlayer.duration() || !Number.isFinite(deltaSec)) return;
    if (this.announcement() || this.leadInActive()) {
      this.dismissAnnouncement(true);
    }
    const target = Math.max(0, Math.min(total, this.displayCurrentSeconds() + deltaSec));
    this.seekDisplaySeconds(target);
  }

  /**
   * Race-free, glitch-free hybrid switch between Original studio audio stems and Karaoke MIDI.
   * Cleanly cancels any active announcement/countdown gate, preserves playing/paused intent,
   * prepares target media even if called mid-load, and maps timestamps via `time_map`.
   */
  async setPlaybackMode(nextMode: PlaybackSourceMode): Promise<void> {
    const initialManifest = this.selectedManifest();
    const prevMode = this.playbackMode();
    if (!initialManifest || nextMode === prevMode || this.switchingMode()) return;
    if (nextMode === 'midi' && !this.canPlayMidi()) return;
    if (nextMode === 'audio' && !this.canPlayAudio()) return;

    const shouldResume = this.isTransportPlaying();
    const wasInGate = this.gate.isInGatePhase();
    if (wasInGate) {
      this.gate.cancel();
    }

    const request = ++this.manifestRequest;
    this.preparingTrack.set(false);
    this.initialLyricsDeferred.set(false);
    this.backgroundLyricsSyncing.set(false);
    this.switchingMode.set(true);
    this.switchingToMode.set(nextMode);
    this.playbackError.set('');

    this.melodyGuide.suspend();
    this.loader.prewarmLyricsUrl(initialManifest, nextMode);

    try {
      const manifest = await this.loader.ensureFullManifest(initialManifest);
      if (this.manifestRequest !== request) return;
      if (manifest !== initialManifest) {
        this.selectedManifest.set(manifest);
      }

      const guidePromise = this.melodyGuide.loadForSong(manifest, nextMode).catch(() => undefined);
      const pitchPromise = this.pitchGuide.loadForSong(manifest, false, nextMode).catch(() => undefined);

      if (!this.audioPlayer.hasMedia) {
        this.loader.resetLoadedKey();
        this.playbackMode.set(nextMode);
        const [, prepared] = await Promise.all([
          this.loadLyricsFor(manifest, nextMode, true),
          this.preparePlayback(manifest, nextMode, request),
        ]);
        if (this.manifestRequest !== request) return;
        await Promise.all([guidePromise, pitchPromise]);
        if (this.manifestRequest !== request) return;
        if (prepared && shouldResume) {
          await this.audioPlayer.play();
        }
        return;
      }

      const fromTime = this.audioPlayer.getLiveCurrentTime();
      const fromDurS =
        this.audioPlayer.duration() ||
        (prevMode === 'audio'
          ? manifest.duration_seconds || 0
          : manifest.midi_duration_seconds || manifest.duration_seconds || 0);
      const targetDurS =
        nextMode === 'midi'
          ? manifest.midi_duration_seconds || manifest.duration_seconds || 0
          : manifest.duration_seconds || 0;

      const targetTimeS =
        fromTime <= 0.05
          ? 0
          : this.mapPlaybackTime(fromTime, prevMode, nextMode, manifest, fromDurS, targetDurS);

      const midiOverride = nextMode === 'midi' ? this.buildMidiSource(manifest) : null;
      await this.audioPlayer.switchPlaybackMode(nextMode, targetTimeS, shouldResume, midiOverride);
      if (this.manifestRequest !== request) return;

      this.loader.markModeLoaded(manifest, nextMode);
      this.playbackMode.set(nextMode);
      await this.loadLyricsFor(manifest, nextMode, true);
      if (this.manifestRequest !== request) return;

      await Promise.all([guidePromise, pitchPromise]);
    } catch (error) {
      if (this.manifestRequest === request) {
        this.playbackMode.set(prevMode);
        void this.melodyGuide.loadForSong(initialManifest, prevMode);
        void this.pitchGuide.loadForSong(initialManifest, false, prevMode);
        void this.loadLyricsFor(initialManifest, prevMode, true);
        const message =
          error instanceof Error ? error.message : 'Could not switch playback source.';
        this.playbackError.set(message);
      }
    } finally {
      if (this.manifestRequest === request) {
        this.switchingMode.set(false);
        this.switchingToMode.set(null);
        this.preparingTrack.set(false);
        this.audioPlayer.transitioning.set(false);
        this.melodyGuide.resume();
      }
    }
  }

  /** Keyboard shortcut helper (default 'S'): toggles Original <-> Karaoke MIDI on hybrid songs. */
  togglePlaybackModeShortcut(): void {
    if (!this.canSwitchPlaybackMode() || this.switchingMode()) return;
    const next: PlaybackSourceMode = this.playbackMode() === 'midi' ? 'audio' : 'midi';
    void this.setPlaybackMode(next);
    this.toast.toggle(
      'playback-mode',
      next === 'midi' ? 'Audio: Karaoke MIDI' : 'Audio: Original stems',
      {
        icon: next === 'midi' ? 'music' : 'disc',
        accentColor: next === 'midi' ? '#f5c26b' : '#6fd3e3',
      },
    );
  }

  /** Keyboard shortcut helper (default 'G'): cycles Guide Melody Off -> Manual -> Auto -> Off. */
  cycleGuideMelodyModeShortcut(): void {
    if (!this.canControlGuideMelody()) return;
    const next = this.melodyGuide.cycleMode();
    const label = next === 'off' ? 'Off' : next === 'manual' ? 'Manual' : 'Auto-duck';
    this.toast.toggle('guide-melody', `Guide melody: ${label}`, {
      icon: 'music',
      accentColor: next === 'off' ? '#94a3b8' : next === 'auto' ? '#71cfa9' : '#6fd3e3',
    });
  }

  /** Keyboard shortcut helper (default 'P'): cycles Pitch Guide Ribbon -> Dot -> Practice -> Off. */
  cyclePitchGuideModeShortcut(): void {
    const next = this.pitchGuide.cycleMode();
    const label =
      next === 'ribbon'
        ? 'Ribbon'
        : next === 'dot'
          ? 'Pitch Dot'
          : next === 'practice'
            ? 'Practice Studio'
            : 'Off';
    this.toast.toggle('pitch-guide', `Pitch guide: ${label}`, {
      icon: next === 'off' ? 'info' : 'sparkles',
      accentColor:
        next === 'off'
          ? '#94a3b8'
          : next === 'practice'
            ? '#6fd3e3'
            : '#71cfa9',
    });
  }

  /** Keyboard shortcut helper (default ',' / '.'): nudges lyrics offset by ±0.1s and saves. */
  nudgeLyricsOffsetShortcut(deltaSec: number): void {
    const song = this.selectedManifest();
    if (
      !song ||
      !this.lyricsService.lyrics()?.length ||
      (this.playbackMode() === 'midi' && !!song.midi_lyrics_url)
    ) {
      return;
    }
    this.adjustLyricsOffset(deltaSec);
    const ms = this.lyricsOffsetMs();
    const sec = (ms / 1000).toFixed(1);
    const sign = ms > 0 ? '+' : '';
    this.toast.toggle('lyrics-offset', `Lyrics timing: ${sign}${sec}s`, {
      icon: 'sliders',
      accentColor: ms === 0 ? '#94a3b8' : '#b6a8e6',
    });
  }

  private buildMidiSource(manifest: SongManifest): MidiPlaybackSource | null {
    if (!manifest.has_midi_karaoke || !manifest.midi_url) return null;
    const melodyChannels = resolveSongMidiMelodyChannels(manifest);
    const mutedChannels = resolveSongMidiMutedChannels(manifest);
    return {
      midiUrl: manifest.midi_url,
      melodyChannel: manifest.midi_melody_channel ?? melodyChannels[0] ?? null,
      melodyChannels,
      mutedChannels,
      fallbackDuration: manifest.midi_duration_seconds ?? manifest.duration_seconds ?? null,
      keyCompensationSemitones: resolveMidiBandKeyCompensation(manifest.midi_alignment),
    };
  }

  private setCoverUrlIfChanged(nextUrl: string | null, keepExistingIfNull = false): void {
    if (keepExistingIfNull && !nextUrl) return;
    if (this.coverUrl() !== nextUrl) {
      this.coverUrl.set(nextUrl);
    }
  }

  private mapPlaybackTime(
    fromTimeS: number,
    fromMode: PlaybackSourceMode,
    toMode: PlaybackSourceMode,
    manifest: SongManifest,
    fromDurationS: number,
    targetDurationS: number,
  ): number {
    const clampTarget = (seconds: number): number => {
      if (!Number.isFinite(seconds) || seconds <= 0) return 0;
      if (targetDurationS > 0.25) {
        return Math.max(0, Math.min(targetDurationS - 0.15, seconds));
      }
      return Math.max(0, seconds);
    };

    const align = manifest.midi_alignment;
    const timeMap = align?.time_map;
    const fromMs = Math.max(0, fromTimeS) * 1000;
    const safeRatio =
      align?.tempo_ratio && align.tempo_ratio >= 0.5 && align.tempo_ratio <= 2.0
        ? align.tempo_ratio
        : 1;

    if (timeMap && timeMap.length >= 2) {
      if (fromMode === 'audio' && toMode === 'midi') {
        const ys = timeMap.map((p) => p[1]);
        const xs = timeMap.map((p) => p[0]);
        if (fromMs <= ys[0]) {
          return clampTarget((xs[0] + (fromMs - ys[0]) / safeRatio) / 1000);
        }
        if (fromMs >= ys[ys.length - 1]) {
          return clampTarget((xs[xs.length - 1] + (fromMs - ys[ys.length - 1]) / safeRatio) / 1000);
        }
        return clampTarget(this.interpolateAnchors(fromMs, ys, xs) / 1000);
      }

      if (fromMode === 'midi' && toMode === 'audio') {
        const xs = timeMap.map((p) => p[0]);
        const ys = timeMap.map((p) => p[1]);
        if (fromMs <= xs[0]) {
          return clampTarget((ys[0] + (fromMs - xs[0]) * safeRatio) / 1000);
        }
        if (fromMs >= xs[xs.length - 1]) {
          return clampTarget((ys[ys.length - 1] + (fromMs - xs[xs.length - 1]) * safeRatio) / 1000);
        }
        return clampTarget(this.interpolateAnchors(fromMs, xs, ys) / 1000);
      }
    }

    if (align && (align.reliable || (align.confidence ?? 0) >= 0.45)) {
      const offsetMs = align.offset_ms || 0;
      if (fromMode === 'audio' && toMode === 'midi') {
        return clampTarget((fromMs - offsetMs) / safeRatio / 1000);
      }
      if (fromMode === 'midi' && toMode === 'audio') {
        return clampTarget((fromMs * safeRatio + offsetMs) / 1000);
      }
    }

    if (fromDurationS > 0 && targetDurationS > 0) {
      return clampTarget((fromTimeS / fromDurationS) * targetDurationS);
    }
    return clampTarget(fromTimeS);
  }

  private interpolateAnchors(val: number, inArr: number[], outArr: number[]): number {
    const idx = inArr.findIndex((v) => v >= val);
    if (idx <= 0) return outArr[0];
    const t0 = inArr[idx - 1];
    const t1 = inArr[idx];
    const span = t1 - t0;
    if (span <= 0) return outArr[idx - 1];
    const frac = (val - t0) / span;
    return outArr[idx - 1] + frac * (outArr[idx] - outArr[idx - 1]);
  }

  recordAnnouncementOrigin(rect: DOMRect): void {
    this.gate.recordOrigin(rect);
  }

  setExitMorphHandler(handler: (() => Promise<void>) | null): void {
    this.gate.setExitMorphHandler(handler);
  }

  skipAnnouncement(): void {
    this.stagedTrackPendingPlay = false;
    this.gate.skip();
  }

  dismissAnnouncement(autoPlay = true): void {
    this.stagedTrackPendingPlay = false;
    this.gate.dismiss(autoPlay);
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

  formatTime(seconds: number): string {
    return formatPlaybackTime(seconds);
  }

  async seekToLyric(rawTime: number): Promise<void> {
    if (this.announcement() || !Number.isFinite(rawTime)) return;
    const manifest = this.selectedManifest();
    if (!manifest || this.selectedTrackProcessing()) return;

    if (this.gate.hasActivePrePlay() || this.leadInActive()) {
      this.gate.completeLeadInNow();
      this.gate.cancelPrePlay(false);
    }
    this.queueEndedAtStart.set(false);
    this.playbackError.set('');

    const request = this.manifestRequest;
    if (!this.audioPlayer.hasMedia) {
      try {
        const prepared = await this.preparePlayback(manifest, this.playbackMode(), request);
        if (!prepared || this.manifestRequest !== request) return;
      } catch (error) {
        this.playbackError.set(error instanceof Error ? error.message : 'Could not load this song.');
        return;
      }
    }

    this.audioPlayer.seek(Math.max(0, rawTime + this.activeLyricsOffsetMs() / 1000));
    if (!this.audioPlayer.isPlaying()) {
      await this.audioPlayer.play().catch(() => {
        this.playbackError.set('Could not resume playback from that line.');
      });
    }
  }

  async playPrevious(): Promise<void> {
    if (this.pitchScoring.activeRecap()) {
      this.pitchScoring.dismissRecap(false);
    }
    if (this.audioPlayer.currentTime() > 3 || this.currentQueueIndex() <= 0) {
      if (this.selectedManifest()) {
        if (this.gate.isInGatePhase()) {
          this.gate.dismiss(true);
        }
        this.gate.resetLeadInPadding();
        this.audioPlayer.seek(0);
      }
      return;
    }
    await this.playRelative(-1);
  }

  async playNext(): Promise<void> {
    if (this.pitchScoring.activeRecap()) {
      this.pitchScoring.dismissRecap(false);
    }
    if (!this.hasNext()) {
      const items = playableQueueItems(this.queueSnapshot().karaoke_queue);
      if (this.currentQueueIndex() >= items.length - 1) {
        this.gate.cancel();
        this.audioPlayer.transitioning.set(false);
        this.audioPlayer.pause();
        this.audioPlayer.seek(0);
        this.queueEndedAtStart.set(true);
      }
      return;
    }
    await this.playRelative(1);
  }

  selectTrack(track: QueueItem, originRect?: DOMRect | null): void {
    if (track.priority !== 1 || ['failed', 'cancelled', 'cancelling'].includes(track.status)) {
      return;
    }
    if (this.pitchScoring.activeRecap()) {
      this.pitchScoring.dismissRecap(false);
    }
    this.gate.setOrigin(originRect);
    this.playbackError.set('');
    void this.playQueueItem(track);
  }

  async togglePlayback(): Promise<void> {
    if (this.audioPlayer.isPlaying()) {
      this.audioPlayer.pause();
      if (this.gate.isInGatePhase()) {
        this.gate.pauseLeadIn();
      }
      return;
    }

    if (this.gate.isStaged()) {
      this.stagedTrackPendingPlay = false;
      this.gate.dismiss(true);
    } else if (this.gate.isInGatePhase()) {
      if (this.leadInPaused()) {
        this.gate.resumeLeadIn();
        if (!this.leadInActive() && this.audioPlayer.hasMedia) {
          await this.audioPlayer.play().catch(() => undefined);
        }
      } else {
        this.gate.pauseLeadIn();
      }
      return;
    }

    this.stagedTrackPendingPlay = false;
    const manifest = this.selectedManifest();
    if (this.selectedTrackProcessing()) {
      this.audioPlayer.pause();
      return;
    }
    if (!manifest) {
      const started = await this.playFirstQueuedTrack();
      if (!started) {
        this.playbackError.set('Choose a song from your catalog or queue to start singing.');
      }
      return;
    }

    this.playbackError.set('');
    try {
      const prepared = await this.preparePlayback(manifest, this.playbackMode(), this.manifestRequest);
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
    this.lyricsOffsetMs.set(this.clampOffset(this.lyricsOffsetMs() + seconds * 1000));
    this.saveLyricsOffset();
  }

  saveLyricsOffset(): void {
    const song = this.selectedManifest();
    if (!song) return;
    const requestedOffset = this.lyricsOffsetMs();
    this.songsService.saveLyricsTiming(song, requestedOffset).subscribe({
      next: ({ offset_ms }) => {
        this.library.patchSong(song, { lyrics_offset_ms: offset_ms });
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

  autoSyncLyrics(): void {
    const song = this.selectedManifest();
    if (!song || this.autoSyncingLyrics()) return;
    if (song.is_midi_only || (this.playbackMode() === 'midi' && !!song.midi_lyrics_url)) {
      this.toast.toggle('lyrics-offset', 'MIDI lyrics are already locked to track', {
        icon: 'music',
        accentColor: '#f5c26b',
      });
      return;
    }
    this.autoSyncingLyrics.set(true);
    this.songsService.autoSyncLyrics(song, { apply: true, force: true }).subscribe({
      next: (res) => {
        this.autoSyncingLyrics.set(false);
        const current = this.songsService.currentSong();
        if (res.applied) {
          this.lyricsOffsetMs.set(res.offset_ms);
          this.library.patchSong(song, { lyrics_offset_ms: res.offset_ms });
          if (current && songKey(current) === songKey(song)) {
            this.songsService.setNowPlaying(
              { ...current, lyrics_offset_ms: res.offset_ms },
              this.songsService.currentQueueTaskId(),
            );
          }
          this.selectedManifest.update((manifest) =>
            manifest && songKey(manifest) === songKey(song)
              ? { ...manifest, lyrics_offset_ms: res.offset_ms }
              : manifest,
          );
          const sec = (res.offset_ms / 1000).toFixed(2);
          const sign = res.offset_ms > 0 ? '+' : '';
          const conf = Math.round((res.confidence ?? 0) * 100);
          this.toast.notify({
            slotKey: 'lyrics-offset',
            category: 'playback',
            kind: 'success',
            icon: 'sparkles',
            message: `Lyrics synced (${sign}${sec}s)`,
            detail: `${conf}% vocal match confidence`,
          });
        } else {
          this.toast.toggle('lyrics-offset', res.reason || 'Could not improve lyrics sync', {
            icon: 'info',
          });
        }
      },
      error: (err: { error?: { detail?: string } }) => {
        this.autoSyncingLyrics.set(false);
        this.toast.error(err?.error?.detail ?? 'Could not auto-sync lyrics.');
      },
    });
  }

  private clampOffset(ms: number): number {
    const max = this.maxOffsetMs();
    return Math.max(-max, Math.min(max, ms));
  }

  async playFirstQueuedTrack(): Promise<boolean> {
    const first = playableQueueItems(this.queueSnapshot().karaoke_queue)[0] ?? null;
    if (!first) return false;
    await this.playQueueItem(first);
    return true;
  }

  private stageTrackWithoutPlay(track: QueueItem): void {
    if (this.audioPlayer.isPlaying()) {
      this.audioPlayer.pause();
    }
    this.audioPlayer.seek(0);
    this.practiceLoop.clearLoop();
    this.selectedTrack.set(track);
    this.queuedAutoplayTaskId = null;
    this.stagedTrackPendingPlay = true;
    if (track.status === 'completed') {
      const song = this.library.songByKey().get(songKey(track)) ?? null;
      const rawCover = (song ? songCover(song) : null) ?? track.cover_url ?? null;
      const cover = sizedImageUrl(rawCover, 768);
      const previewCover = sizedImageUrl(rawCover, 128);
      const isDuet = track.is_duet === true || song?.is_duet === true;
      const singers = this.playbackSettings.announcementShowSingers()
        ? buildAnnouncementSingers(this.party, track.task_id, isDuet)
        : [];
      if (song) {
        this.selectedManifest.set(song);
        this.playbackMode.set(this.loader.resolvePlaybackMode(song));
        this.songsService.setNowPlaying(song, track.task_id);
        this.setCoverUrlIfChanged(cover, true);
        this.lyricsOffsetMs.set(song.lyrics_offset_ms ?? 0);
        void this.loadLyricsFor(song, this.playbackMode(), true);
      } else {
        this.songsService.setNowPlaying(null, track.task_id);
        this.setCoverUrlIfChanged(cover, true);
        void this.loadManifestAndLyrics(track);
      }
      if (this.playbackSettings.announcementEnabled()) {
        this.gate.showStaged({
          title: song ? songTitle(song) : (track.raw_title || track.title),
          artist: song ? songArtist(song) : (track.raw_artist || track.artist),
          album: song ? songAlbum(song) : (track.raw_album || track.album),
          coverUrl: cover,
          previewCoverUrl: previewCover,
          singers,
          isDuet: isDuet || singers.length > 1,
        });
      }
    } else {
      this.audioPlayer.pause();
      this.gate.cancel();
      this.selectedManifest.set(null);
      this.songsService.setNowPlaying(null, track.task_id);
      this.setCoverUrlIfChanged(sizedImageUrl(track.cover_url, 768), true);
      this.lyricsService.clearLyrics();
    }
  }

  private handleQueueSnapshot(snapshot: QueueSnapshot): void {
    this.queueSnapshot.set(snapshot);
    const current = this.selectedTrack();
    if (!current) {
      const savedTaskId = this.songsService.currentQueueTaskId();
      const savedTrack = savedTaskId
        ? snapshot.karaoke_queue.find((item) => item.task_id === savedTaskId)
        : null;
      if (savedTrack) {
        this.stageTrackWithoutPlay(savedTrack);
        this.queuedAutoplayTaskId = savedTrack.status === 'completed' ? null : savedTrack.task_id;
        return;
      }
      if (!this.selectedManifest()) {
        const first =
          playableQueueItems(snapshot.karaoke_queue)[0] ??
          snapshot.karaoke_queue.find(
            (i) => !['failed', 'cancelled', 'cancelling'].includes(i.status),
          ) ??
          null;
        if (first) {
          this.stageTrackWithoutPlay(first);
        }
      }
      return;
    }

    const updated = snapshot.karaoke_queue.find((item) => item.task_id === current.task_id);
    if (!updated) {
      this.stopPlayback();
      const nextFirst =
        playableQueueItems(snapshot.karaoke_queue)[0] ??
        snapshot.karaoke_queue.find(
          (i) => !['failed', 'cancelled', 'cancelling'].includes(i.status),
        ) ??
        null;
      if (nextFirst) {
        this.stageTrackWithoutPlay(nextFirst);
      }
      return;
    }

    this.selectedTrack.set(updated);
    if (updated.status !== 'completed') {
      this.manifestRequest++;
      this.gate.cancel();
      this.initialLyricsDeferred.set(false);
      this.backgroundLyricsSyncing.set(false);
      this.audioPlayer.transitioning.set(false);
      this.audioPlayer.pause();
      if (this.selectedManifest()) this.lyricsService.clearLyrics();
      this.selectedManifest.set(null);
      this.coverUrl.set(null);
      this.loader.resetLoadedKey();
      if (['failed', 'cancelled', 'cancelling'].includes(updated.status)) {
        this.queuedAutoplayTaskId = null;
      }
      return;
    }

    if (this.queuedAutoplayTaskId === updated.task_id) {
      void this.playQueueItem(updated);
    }
  }

  private handleImmediateNavigation(direction: 'next' | 'previous'): void {
    this.gate.clearOrigin();
    this.gate.cancel();
    const task = direction === 'next' ? this.playNext() : this.playPrevious();
    void task.catch((error: unknown) => {
      console.error('Media track navigation failed:', error);
      this.playbackError.set('Could not switch tracks.');
    });
  }

  private stopPlayback(): void {
    this.manifestRequest++;
    this.lastPrewarmedTaskId = null;
    this.lastRecordedPlayKey = null;
    this.stagedTrackPendingPlay = false;
    this.queueEndedAtStart.set(false);
    this.gate.cancel();
    this.preparingTrack.set(false);
    this.initialLyricsDeferred.set(false);
    this.backgroundLyricsSyncing.set(false);
    this.switchingMode.set(false);
    this.switchingToMode.set(null);
    this.melodyGuide.resume();
    this.audioPlayer.transitioning.set(false);
    this.audioPlayer.release();
    this.melodyGuide.clear();
    this.pitchGuide.clear();
    this.pitchScoring.dismissRecap(false);
    this.practiceLoop.clearLoop();
    this.audioPlayer.setMediaMetadata(null);
    this.lyricsService.clearLyrics();
    this.selectedTrack.set(null);
    this.selectedManifest.set(null);
    this.playbackMode.set('audio');
    this.coverUrl.set(null);
    this.loader.resetLoadedKey();
    this.queuedAutoplayTaskId = null;
    this.lyricsOffsetMs.set(0);
    this.playbackError.set('');
    this.songsService.setNowPlaying(null);
  }

  private async playRelative(direction: -1 | 1): Promise<void> {
    const items = playableQueueItems(this.queueSnapshot().karaoke_queue);
    const index = this.currentQueueIndex();
    const target = items[index < 0 ? (direction > 0 ? 0 : items.length - 1) : index + direction];
    if (target) await this.playQueueItem(target);
  }

  private async playQueueItem(track: QueueItem): Promise<void> {
    const request = ++this.manifestRequest;
    this.stagedTrackPendingPlay = false;
    const isCompleted = track.status === 'completed';

    this.lastPrewarmedTaskId = null;
    this.queueEndedAtStart.set(false);
    this.initialLyricsDeferred.set(false);
    this.backgroundLyricsSyncing.set(false);
    this.switchingMode.set(false);
    this.switchingToMode.set(null);
    this.melodyGuide.resume();
    this.practiceLoop.clearLoop();
    this.audioPlayer.transitioning.set(isCompleted);
    this.audioPlayer.release(true);
    this.lyricsService.clearLyrics();
    this.selectedTrack.set(track);
    this.loader.resetLoadedKey();
    this.playbackError.set('');

    if (!isCompleted) {
      this.gate.cancel();
      this.preparingTrack.set(false);
      this.songsService.setNowPlaying(null, track.task_id);
      this.selectedManifest.set(null);
      this.setCoverUrlIfChanged(sizedImageUrl(track.cover_url, 768));
      this.queuedAutoplayTaskId = track.task_id;
      return;
    }

    this.queuedAutoplayTaskId = null;
    const cachedSong = this.library.songByKey().get(songKey(track)) ?? null;
    this.selectedManifest.set(cachedSong);
    if (cachedSong) {
      this.playbackMode.set(this.loader.resolvePlaybackMode(cachedSong));
    }
    this.songsService.setNowPlaying(cachedSong, track.task_id);

    const rawCover = (cachedSong ? songCover(cachedSong) : null) ?? track.cover_url ?? null;
    const immediateCover = sizedImageUrl(rawCover, 768);
    const previewCover = sizedImageUrl(rawCover, 128);
    void preloadImage(immediateCover);
    this.setCoverUrlIfChanged(immediateCover);

    const initialTitle = cachedSong ? songTitle(cachedSong) : (track.raw_title || track.title);
    const initialArtist = cachedSong ? songArtist(cachedSong) : (track.raw_artist || track.artist);
    const initialAlbum = cachedSong ? songAlbum(cachedSong) : (track.raw_album || track.album);

    this.audioPlayer.setMediaMetadata({
      title: initialTitle,
      artist: initialArtist,
      album: initialAlbum,
      artworkUrl: immediateCover,
    });

    const announcementEnabled = this.playbackSettings.announcementEnabled();
    const initialIsDuet = track.is_duet === true || cachedSong?.is_duet === true;
    const singers = this.playbackSettings.announcementShowSingers()
      ? buildAnnouncementSingers(this.party, track.task_id, initialIsDuet)
      : [];

    let announceId: number | null = null;
    let holdDone: Promise<void> = Promise.resolve();

    if (announcementEnabled) {
      const started = this.gate.start({
        title: initialTitle,
        artist: initialArtist,
        album: initialAlbum,
        coverUrl: immediateCover,
        previewCoverUrl: previewCover,
        singers,
        isDuet: initialIsDuet || singers.length > 1,
      });
      announceId = started.id;
      holdDone = started.holdDone;
    } else {
      this.gate.cancel();
    }

    const isCurrent = (): boolean => this.manifestRequest === request;
    this.preparingTrack.set(true);
    try {
      const prepare = announcementEnabled
        ? this.gate
            .waitForPrepareStagger(isCurrent)
            .then((active) =>
              active ? this.loadManifestAndPreparePlayback(track, request, announceId) : false,
            )
        : this.loadManifestAndPreparePlayback(track, request, null);

      await this.gate.runGatedSequence({
        announceId,
        preparePromise: prepare,
        holdDone,
        isCurrent,
        getFirstVocalSec: () =>
          firstVocalStartSeconds(this.lyricsService.lyrics(), this.activeLyricsOffsetMs()),
        getBaseLyricSec: () =>
          this.audioPlayer.currentTime() - this.activeLyricsOffsetMs() / 1000,
      });
    } catch (error) {
      if (isCurrent()) {
        this.gate.cancel();
        this.audioPlayer.transitioning.set(false);
        const message = error instanceof Error ? error.message : 'Could not start playback.';
        console.error('Could not start playback:', error);
        this.playbackError.set(message);
      }
    } finally {
      if (isCurrent()) this.preparingTrack.set(false);
    }
  }

  private async playLibrarySongWithAnnouncement(
    song: SongManifest,
    queueTaskId: string | null = null,
  ): Promise<void> {
    const request = ++this.manifestRequest;
    this.stagedTrackPendingPlay = false;
    this.lastPrewarmedTaskId = null;
    this.queueEndedAtStart.set(false);
    this.initialLyricsDeferred.set(false);
    this.backgroundLyricsSyncing.set(false);
    this.switchingMode.set(false);
    this.switchingToMode.set(null);
    this.melodyGuide.resume();
    this.practiceLoop.clearLoop();
    this.audioPlayer.transitioning.set(true);
    this.audioPlayer.release(true);
    this.lyricsService.clearLyrics();

    const queueItem = queueTaskId
      ? (this.queueSnapshot().karaoke_queue.find((item) => item.task_id === queueTaskId) ?? null)
      : null;

    const mode = this.loader.resolvePlaybackMode(song);
    this.selectedTrack.set(queueItem);
    this.selectedManifest.set(song);
    this.playbackMode.set(mode);
    this.songsService.setNowPlaying(song, queueTaskId);
    this.lyricsOffsetMs.set(song.lyrics_offset_ms ?? 0);
    const rawCover = songCover(song);
    const cover = sizedImageUrl(rawCover, 768);
    const previewCover = sizedImageUrl(rawCover, 256);
    void preloadImage(cover);
    this.setCoverUrlIfChanged(cover);
    this.loader.resetLoadedKey();
    this.queuedAutoplayTaskId = null;
    this.playbackError.set('');

    this.audioPlayer.setMediaMetadata({
      title: songTitle(song),
      artist: songArtist(song),
      album: songAlbum(song),
      artworkUrl: cover,
    });

    const announcementEnabled = this.playbackSettings.announcementEnabled();
    const isDuet = song.is_duet === true || queueItem?.is_duet === true;
    const singers = this.playbackSettings.announcementShowSingers()
      ? buildAnnouncementSingers(this.party, queueTaskId, isDuet)
      : [];

    let announceId: number | null = null;
    let holdDone: Promise<void> = Promise.resolve();

    if (announcementEnabled) {
      const started = this.gate.start({
        title: songTitle(song),
        artist: songArtist(song),
        album: songAlbum(song),
        coverUrl: cover,
        previewCoverUrl: previewCover,
        singers,
        isDuet: isDuet || singers.length > 1,
      });
      announceId = started.id;
      holdDone = started.holdDone;
    } else {
      this.gate.cancel();
    }

    const isCurrent = (): boolean => this.manifestRequest === request;
    this.preparingTrack.set(true);
    try {
      const runLoad = async (): Promise<boolean> => {
        const fullSong = await this.loader.ensureFullManifest(song);
        if (!isCurrent()) return false;
        if (fullSong !== song) {
          this.selectedManifest.set(fullSong);
          this.songsService.setNowPlaying(fullSong, queueTaskId);
        }
        const [, mediaReady] = await Promise.all([
          this.loadLyricsBounded(fullSong, mode, request),
          this.preparePlayback(fullSong, mode, request),
        ]);
        if (isCurrent()) {
          this.triggerBackgroundEnrichment(fullSong, request);
        }
        return mediaReady;
      };

      const prepare = announcementEnabled
        ? this.gate.waitForPrepareStagger(isCurrent).then((active) => (active ? runLoad() : false))
        : runLoad();

      await this.gate.runGatedSequence({
        announceId,
        preparePromise: prepare,
        holdDone,
        isCurrent,
        getFirstVocalSec: () =>
          firstVocalStartSeconds(this.lyricsService.lyrics(), this.activeLyricsOffsetMs()),
        getBaseLyricSec: () =>
          this.audioPlayer.currentTime() - this.activeLyricsOffsetMs() / 1000,
      });
    } catch (error) {
      if (isCurrent()) {
        this.gate.cancel();
        this.audioPlayer.transitioning.set(false);
        const message = error instanceof Error ? error.message : 'Could not load this song.';
        console.error('Could not start playback:', error);
        this.playbackError.set(message);
      }
    } finally {
      if (isCurrent()) this.preparingTrack.set(false);
    }
  }

  private async loadManifestAndPreparePlayback(
    track: QueueItem,
    request: number,
    announceId: number | null,
  ): Promise<boolean> {
    const manifest = await this.fetchAndApplyManifest(track, request);
    if (!manifest || this.manifestRequest !== request) return false;

    const mode = this.loader.resolvePlaybackMode(manifest);
    this.playbackMode.set(mode);

    const resolvedRaw = songCover(manifest);
    const resolvedCover = sizedImageUrl(resolvedRaw, 768);
    void preloadImage(resolvedCover);
    const isDuet = manifest.is_duet === true || track.is_duet === true;
    const singers = this.playbackSettings.announcementShowSingers()
      ? buildAnnouncementSingers(this.party, track.task_id, isDuet)
      : [];

    this.audioPlayer.setMediaMetadata({
      title: songTitle(manifest),
      artist: songArtist(manifest),
      album: songAlbum(manifest),
      artworkUrl: resolvedCover,
    });

    if (announceId !== null) {
      this.gate.update(announceId, (cur) => ({
        ...cur,
        title: songTitle(manifest),
        artist: songArtist(manifest),
        album: songAlbum(manifest),
        coverUrl: resolvedCover ?? cur.coverUrl,
        previewCoverUrl: cur.previewCoverUrl ?? sizedImageUrl(resolvedRaw, 128),
        singers: singers.length ? singers : cur.singers,
        isDuet: isDuet || singers.length > 1,
      }));
    }

    const [, ready] = await Promise.all([
      this.loadLyricsBounded(manifest, mode, request),
      this.preparePlayback(manifest, mode, request),
    ]);
    if (this.manifestRequest === request) {
      this.triggerBackgroundEnrichment(manifest, request);
    }
    return ready && this.manifestRequest === request;
  }

  private loadLyricsBounded(
    song: SongManifest,
    mode: PlaybackSourceMode,
    request: number,
  ): Promise<void> {
    let settled = false;
    const lyricsTask = this.loadLyricsFor(song, mode, false).finally(() => {
      settled = true;
      if (this.manifestRequest === request) {
        this.initialLyricsDeferred.set(false);
      }
    });

    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!settled && this.manifestRequest === request) {
          this.initialLyricsDeferred.set(true);
        }
        resolve();
      }, INITIAL_LYRICS_WAIT_CAP_MS);

      void lyricsTask.finally(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private applyLiveEnrichedManifest(
    previous: SongManifest,
    enriched: SongManifest,
    request: number,
  ): void {
    this.library.replaceSong(previous, enriched);
    if (this.manifestRequest !== request) return;

    const current = this.selectedManifest() ?? previous;
    const prevLyricsSig = lyricsSignature(current);
    const nextLyricsSig = lyricsSignature(enriched);
    const prevCover = songCover(current);
    const nextRawCover = songCover(enriched);

    this.selectedManifest.set(enriched);
    this.songsService.setNowPlaying(enriched, this.selectedTrack()?.task_id ?? null);

    if (nextRawCover && nextRawCover !== prevCover) {
      const cover = sizedImageUrl(nextRawCover, 768);
      const previewCover = sizedImageUrl(nextRawCover, 128);
      void preloadImage(cover);
      this.setCoverUrlIfChanged(cover, true);

      const activeIntro = this.announcement();
      if (activeIntro && !activeIntro.exiting) {
        this.gate.update(activeIntro.id, (cur) => ({
          ...cur,
          title: songTitle(enriched),
          artist: songArtist(enriched),
          album: songAlbum(enriched),
          coverUrl: cover ?? cur.coverUrl,
          previewCoverUrl: previewCover ?? cur.previewCoverUrl,
        }));
      }

      this.audioPlayer.setMediaMetadata({
        title: songTitle(enriched),
        artist: songArtist(enriched),
        album: songAlbum(enriched),
        artworkUrl: cover ?? this.coverUrl(),
      });
    }

    this.selectedTrack.update((track) =>
      track
        ? {
            ...track,
            raw_title: songTitle(enriched),
            raw_artist: songArtist(enriched),
            raw_album: songAlbum(enriched),
            cover_url: nextRawCover ?? track.cover_url,
            lyrics_level: enriched.lyrics_level,
            is_duet: enriched.is_duet,
          }
        : null,
    );

    if (prevLyricsSig !== nextLyricsSig) {
      void this.loadLyricsFor(enriched, this.playbackMode(), true);
    }

    this.queueService.refresh(true);
  }

  private triggerBackgroundEnrichment(song: SongManifest, request: number): void {
    const key = songKey(song);

    if (
      song.is_midi_only &&
      this.playbackSettings.autoReflowMidiLyrics() &&
      !this.midiReflowAttempted.has(key)
    ) {
      this.midiReflowAttempted.add(key);
      this.backgroundLyricsSyncing.set(true);
      void firstValueFrom(this.songsService.autoFetchLyrics(song, { reflow_midi: true }))
        .then((res) => {
          if (res.song) {
            this.applyLiveEnrichedManifest(song, res.song, request);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.manifestRequest === request) {
            this.backgroundLyricsSyncing.set(false);
          }
        });
    }

    const needsCover = !songCover(song);
    const needsMeta =
      song.is_midi_only === true &&
      (isAlbumPlaceholder(songAlbum(song)) || !song.genre || !song.year);

    if (
      this.playbackSettings.autoFetchMissingMetadata() &&
      (needsCover || needsMeta) &&
      !this.enrichAttempted.has(key)
    ) {
      this.enrichAttempted.add(key);
      void firstValueFrom(
        this.songsService.enrichSongMetadata(song, {
          fetch_cover: needsCover,
          fetch_metadata: needsMeta,
        }),
      )
        .then((res) => {
          if (res.song) {
            this.applyLiveEnrichedManifest(song, res.song, request);
          }
        })
        .catch(() => undefined);
    }
  }

  private async loadManifestAndLyrics(track: QueueItem): Promise<void> {
    const request = ++this.manifestRequest;
    const manifest = await this.fetchAndApplyManifest(track, request);
    if (manifest && this.manifestRequest === request) {
      const mode = this.loader.resolvePlaybackMode(manifest);
      this.playbackMode.set(mode);
      if (this.gate.isStaged()) {
        const activeIntro = this.announcement();
        const rawCover = songCover(manifest);
        const hiCover = sizedImageUrl(rawCover, 768);
        const isDuet = manifest.is_duet === true || track.is_duet === true;
        if (activeIntro && !activeIntro.exiting) {
          this.gate.update(activeIntro.id, (cur) => ({
            ...cur,
            title: songTitle(manifest),
            artist: songArtist(manifest),
            album: songAlbum(manifest),
            coverUrl: hiCover ?? cur.coverUrl,
            previewCoverUrl: cur.previewCoverUrl ?? sizedImageUrl(rawCover, 128),
            isDuet: isDuet || cur.singers.length > 1,
          }));
        }
      }
      await this.loadLyricsFor(manifest, mode);
    }
  }

  private async fetchAndApplyManifest(
    track: QueueItem,
    request: number,
  ): Promise<SongManifest | null> {
    const isCurrent = (): boolean =>
      this.manifestRequest === request && this.selectedTrack()?.task_id === track.task_id;
    const manifest = await this.loader.fetchManifest(track, isCurrent, (msg) =>
      this.playbackError.set(msg),
    );
    if (!manifest) return null;
    this.selectedManifest.set(manifest);
    this.songsService.setNowPlaying(manifest, track.task_id);
    this.setCoverUrlIfChanged(sizedImageUrl(songCover(manifest), 768), true);
    this.lyricsOffsetMs.set(manifest.lyrics_offset_ms ?? 0);
    return manifest;
  }

  private preparePlayback(
    manifest: SongManifest,
    mode: PlaybackSourceMode,
    request: number,
    applyAutoKey = true,
  ): Promise<boolean> {
    const taskId = this.selectedTrack()?.task_id ?? null;
    return this.loader.preparePlayback(
      manifest,
      mode,
      taskId,
      () => this.manifestRequest === request,
      (msg) => this.playbackError.set(msg),
      (updated) => {
        if (this.selectedTrack()?.task_id === taskId) {
          this.selectedManifest.set(updated);
          this.songsService.setNowPlaying(updated, taskId);
        }
      },
      applyAutoKey,
    );
  }

  private loadLyricsFor(
    song: SongManifest,
    mode: PlaybackSourceMode,
    preserveExisting = false,
  ): Promise<void> {
    return this.loader.loadLyrics(
      song,
      mode,
      () => this.selectedManifest(),
      (manifest) => this.selectedManifest.set(manifest),
      !preserveExisting,
      preserveExisting,
    );
  }

  private restoreCurrentSong(song: SongManifest): void {
    this.selectedTrack.set(null);
    this.selectedManifest.set(song);
    this.playbackMode.set(this.loader.resolvePlaybackMode(song, this.audioPlayer.playbackMode()));
    const cover = sizedImageUrl(songCover(song), 768);
    void preloadImage(cover);
    this.setCoverUrlIfChanged(cover);
    this.lyricsOffsetMs.set(song.lyrics_offset_ms ?? 0);
    this.audioPlayer.setMediaMetadata({
      title: songTitle(song),
      artist: songArtist(song),
      album: songAlbum(song),
      artworkUrl: cover,
    });
  }
}