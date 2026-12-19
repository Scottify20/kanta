import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  LucideListPlus,
  LucideMaximize2,
  LucideMinimize2,
  LucideMusic,
  LucidePause,
  LucidePlay,
  LucideSkipBack,
  LucideSkipForward,
  LucideX,
} from '@lucide/angular';

import { PlaylistPicker } from '../../../../shared/ui/playlist-picker/playlist-picker';
import { StemSplitHintPill } from '../../../../shared/ui/stem-split-hint-pill/stem-split-hint-pill';
import {
  PopupHoverGroupService,
  PopupPanel,
} from '../../../../shared/ui/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { AudioPlayerService } from '../../../../core/audio/audio-player.service';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import { PlaylistsService } from '../../../../core/api/playlists.service';
import { songAlbum, songArtist, songTitle } from '../../../../core/api/songs.service';
import { SongEditorTasksService } from '../../../../core/catalog/song-editor-tasks.service';
import { PracticeLoopService } from '../../../../core/playback/practice-loop.service';
import { NavigationGuideService } from '../../../../core/shell/navigation-guide.service';
import { PlayerControllerService } from '../../data-access/player-controller.service';
import { KeyAdjustmentControl } from '../key-adjustment-control/key-adjustment-control';
import { LyricsSizeControl } from '../lyrics-size-control/lyrics-size-control';
import { LyricsTimingControl } from '../lyrics-timing-control/lyrics-timing-control';
import { MicVoiceFxControl } from '../mic-voice-fx-control/mic-voice-fx-control';
import { PitchGuideControl } from '../pitch-guide-control/pitch-guide-control';
import { StemVolumeControl } from '../stem-volume-control/stem-volume-control';
import { TempoAdjustmentControl } from '../tempo-adjustment-control/tempo-adjustment-control';

@Component({
  selector: 'app-player-dock',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    PlaylistPicker,
    StemSplitHintPill,
    Tooltip,
    LyricsSizeControl,
    LyricsTimingControl,
    MicVoiceFxControl,
    PitchGuideControl,
    StemVolumeControl,
    TempoAdjustmentControl,
    KeyAdjustmentControl,
    LucideSkipBack,
    LucideSkipForward,
    LucideListPlus,
    LucideMaximize2,
    LucideMinimize2,
    LucideMusic,
    LucidePause,
    LucidePlay,
    LucideX,
  ],
  templateUrl: './player-dock.html',
  styleUrl: './player-dock.scss',
})
export class PlayerDock {
  readonly controller = inject(PlayerControllerService);
  readonly audioPlayer = inject(AudioPlayerService);
  readonly pitchGuide = inject(PitchGuideService);
  readonly practiceLoop = inject(PracticeLoopService);
  readonly playlistsService = inject(PlaylistsService);
  readonly navGuide = inject(NavigationGuideService);
  private readonly songTasks = inject(SongEditorTasksService);
  protected readonly hoverGroups = inject(PopupHoverGroupService);

  private readonly dockPopupGroup = viewChild<ElementRef<HTMLElement>>('dockPopupGroup');

  readonly fullscreen = input(false);
  readonly collapsed = input(false);
  readonly announcing = input(false);
  readonly seeking = model(false);

  readonly dockEnter = output<void>();
  readonly dockLeave = output<void>();
  readonly revealRequested = output<void>();
  readonly toggleFullscreen = output<void>();

  readonly showRemainingTime = signal(false);
  readonly hoverRatio = signal<number | null>(null);

  readonly isMidiMode = computed(() => this.controller.playbackMode() === 'midi');
  readonly isMidiOnly = computed(() => this.controller.currentSong()?.is_midi_only === true);
  readonly canSwitchPlaybackMode = this.controller.canSwitchPlaybackMode;
  readonly switchingMode = computed(
    () => this.controller.switchingMode() || this.audioPlayer.midiLoading(),
  );
  readonly lyricsTimingDisabled = computed(
    () =>
      !(this.controller.selectedManifest() && this.controller.lyricsService.lyrics()?.length) ||
      (this.isMidiMode() && !!this.controller.selectedManifest()?.midi_lyrics_url),
  );
  readonly showFullscreenHint = computed(
    () =>
      !this.fullscreen() &&
      !this.collapsed() &&
      !this.announcing() &&
      !this.navGuide.fullscreenHintDismissed(),
  );

  readonly showStemSplitHint = computed(
    () =>
      this.pitchGuide.showStemSplitHint() &&
      !this.collapsed() &&
      !this.announcing() &&
      !this.isMidiMode() &&
      this.audioPlayer.hasBackingVocals() &&
      Boolean(this.controller.currentSong()),
  );

  readonly swappingVocalStems = computed(() =>
    this.songTasks.isTaskRunning(this.controller.currentSong(), 'swap-vocals'),
  );

  readonly showLoopOverlay = computed(
    () =>
      this.pitchGuide.isPracticeMode() &&
      this.practiceLoop.hasRange() &&
      this.controller.displayDurationSeconds() > 0,
  );

  readonly loopStartRatio = computed(() => {
    const a = this.practiceLoop.startSec();
    const total = this.controller.displayDurationSeconds();
    if (a === null || total <= 0) return 0;
    const pad = this.controller.leadInTotalSec();
    return Math.max(0, Math.min(1, (pad + a) / total));
  });

  readonly loopEndRatio = computed(() => {
    const b = this.practiceLoop.endSec();
    const total = this.controller.displayDurationSeconds();
    if (b === null || total <= 0) return 0;
    const pad = this.controller.leadInTotalSec();
    return Math.max(0, Math.min(1, (pad + b) / total));
  });

  readonly loopCountInStartRatio = computed(() => {
    const a = this.practiceLoop.startSec();
    const pre = this.practiceLoop.countInSec();
    const total = this.controller.displayDurationSeconds();
    if (a === null || pre <= 0 || total <= 0) return this.loopStartRatio();
    const pad = this.controller.leadInTotalSec();
    return Math.max(0, Math.min(1, (pad + Math.max(0, a - pre)) / total));
  });

  readonly loopWidthPct = computed(
    () => Math.max(0, (this.loopEndRatio() - this.loopStartRatio()) * 100),
  );

  readonly loopCountInWidthPct = computed(
    () => Math.max(0, (this.loopStartRatio() - this.loopCountInStartRatio()) * 100),
  );

  private resumeAfterSeek = false;
  private seekPointerId: number | null = null;
  private draggingLoopHandle: 'a' | 'b' | null = null;
  private loopPointerId: number | null = null;

  constructor() {
    effect((onCleanup) => {
      const el = this.dockPopupGroup()?.nativeElement;
      if (!el) return;
      onCleanup(this.hoverGroups.registerContainer('dock-actions', el));
    });

    effect(() => {
      if (this.fullscreen()) this.navGuide.dismissFullscreenHint();
    });
  }

  enterFullscreenFromHint(): void {
    this.navGuide.dismissFullscreenHint();
    this.toggleFullscreen.emit();
  }

  dismissFullscreenHint(event: Event): void {
    event.stopPropagation();
    this.navGuide.dismissFullscreenHint();
  }

  swapCurrentSongStems(): void {
    const song = this.controller.currentSong();
    if (!song || this.swappingVocalStems()) return;
    void this.songTasks.swapVocalStems(song);
  }

  keepCurrentBackingUnmuted(): void {
    const song = this.controller.currentSong();
    if (!song) return;
    this.pitchGuide.keepBackingUnmutedForSong(song);
  }

  dismissStemSplitHint(): void {
    const song = this.controller.currentSong();
    if (!song) return;
    this.pitchGuide.dismissStemSplitHint(song);
  }

  togglePlaybackMode(): void {
    if (!this.canSwitchPlaybackMode() || this.switchingMode()) return;
    void this.controller.setPlaybackMode(this.isMidiMode() ? 'audio' : 'midi');
  }

  readonly hoverTimeLabel = computed(() => {
    const ratio = this.hoverRatio();
    const duration = this.controller.displayDurationSeconds();
    if (ratio === null || duration <= 0) return null;
    return this.controller.formatTime(ratio * duration);
  });

  readonly trackTitle = computed(() => {
    const manifest = this.controller.currentSong();
    if (manifest) return songTitle(manifest);
    const track = this.controller.selectedTrack();
    return track?.raw_title || track?.title || '';
  });

  readonly trackArtist = computed(() => {
    const manifest = this.controller.currentSong();
    if (manifest) return songArtist(manifest);
    const track = this.controller.selectedTrack();
    return track?.raw_artist || track?.artist || '';
  });

  readonly trackAlbum = computed(() => {
    const manifest = this.controller.currentSong();
    if (manifest) return songAlbum(manifest);
    const track = this.controller.selectedTrack();
    return track?.raw_album || track?.album || '';
  });

  readonly processingProgress = computed(() => {
    const track = this.controller.selectedTrack();
    if (!track) return 0;
    const p = track.pipeline;
    if (
      track.status === 'processing' &&
      p?.stage === 'downloading_model' &&
      p.download_total_mb &&
      p.download_total_mb > 0
    ) {
      return Math.max(
        0,
        Math.min(100, Math.round(((p.download_done_mb ?? 0) / p.download_total_mb) * 100)),
      );
    }
    return Math.max(0, Math.min(100, Math.round(track.progress ?? 0)));
  });

  readonly processingLabel = computed(() => {
    const track = this.controller.selectedTrack();
    if (this.controller.selectedTrackPaused()) return 'Processing paused';
    if (track?.status === 'pending') return 'Waiting in queue…';
    if (track?.status === 'cancelling') return 'Cancelling…';

    const p = track?.pipeline;
    if (p?.stage === 'downloading_model') {
      const mb =
        p.download_total_mb && p.download_total_mb > 0
          ? `${Math.round(p.download_done_mb ?? 0)}/${Math.round(p.download_total_mb)} MB`
          : '';
      const spd = p.download_mb_per_s ? ` · ${p.download_mb_per_s.toFixed(1)} MB/s` : '';
      return mb ? `Downloading model (${mb})${spd}` : 'Downloading model…';
    }
    if (p?.stage === 'loading_model') {
      const dev = p.device ? ` on ${p.device.toUpperCase()}` : '';
      return `Loading separation model${dev}…`;
    }
    if (p?.stage === 'encoding_stems') return 'Encoding stems…';
    if (p?.stage === 'analyzing_vocals' || p?.stage === 'analyzing_lead_split') {
      return 'Analyzing lead vocals & FX…';
    }
    if (p?.stage === 'finalizing') return 'Finalizing track…';
    return track?.step || 'Preparing stems…';
  });

  toggleTimeDisplay(): void {
    this.showRemainingTime.update((v) => !v);
  }

  onTimelineHover(event: PointerEvent): void {
    if (!this.controller.displayDurationSeconds()) return;
    this.hoverRatio.set(this.ratioAtPointer(event));
  }

  onTimelineLeave(): void {
    if (!this.seeking()) {
      this.hoverRatio.set(null);
    }
  }

  startSeek(event: PointerEvent): void {
    if (event.button !== 0) return;
    const inGate = !!this.controller.announcement() || this.controller.leadInActive();

    if (!this.audioPlayer.duration()) {
      if (inGate) {
        event.preventDefault();
        this.controller.dismissAnnouncement(true);
      }
      return;
    }

    event.preventDefault();
    this.revealRequested.emit();
    const wasPlaying = this.controller.isTransportPlaying();
    if (inGate) {
      this.controller.dismissAnnouncement(false);
    }

    this.resumeAfterSeek = wasPlaying;
    this.audioPlayer.pause();
    this.seeking.set(true);
    this.seekPointerId = event.pointerId;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.updateSeek(event);
  }

  updateSeek(event: PointerEvent): void {
    if (!this.seeking() || this.seekPointerId !== event.pointerId) return;
    const ratio = this.ratioAtPointer(event);
    this.hoverRatio.set(ratio);
    this.controller.seekDisplaySeconds(ratio * this.controller.displayDurationSeconds());
  }

  finishSeek(event: PointerEvent): void {
    if (!this.seeking() || this.seekPointerId !== event.pointerId) return;
    this.updateSeek(event);
    const target = event.currentTarget as HTMLElement;
    if (target.hasPointerCapture(event.pointerId)) {
      target.releasePointerCapture(event.pointerId);
    }
    this.seekPointerId = null;
    this.seeking.set(false);
    this.hoverRatio.set(null);

    if (this.resumeAfterSeek) {
      this.resumeAfterSeek = false;
      void this.audioPlayer.play().catch(() => {
        this.controller.playbackError.set('Could not resume playback after seeking.');
      });
    }
  }

  seekByKeyboard(event: KeyboardEvent): void {
    const total = this.controller.displayDurationSeconds();
    if (!total || !this.audioPlayer.duration()) return;
    const step = event.shiftKey ? 10 : 5;
    const current = this.controller.displayCurrentSeconds();
    let time: number | null = null;
    if (event.key === 'ArrowLeft') time = current - step;
    if (event.key === 'ArrowRight') time = current + step;
    if (event.key === 'Home') time = 0;
    if (event.key === 'End') time = total;
    if (time === null) return;
    event.preventDefault();
    if (this.controller.announcement() || this.controller.leadInActive()) {
      this.controller.dismissAnnouncement(true);
    }
    this.controller.seekDisplaySeconds(time);
    this.revealRequested.emit();
  }

  startLoopDrag(handle: 'a' | 'b', event: PointerEvent): void {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    this.revealRequested.emit();
    this.draggingLoopHandle = handle;
    this.loopPointerId = event.pointerId;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  updateLoopDrag(event: PointerEvent): void {
    if (!this.draggingLoopHandle || this.loopPointerId !== event.pointerId) return;
    event.stopPropagation();
    const track = (event.currentTarget as HTMLElement).closest('.progress-track') as HTMLElement | null;
    if (!track) return;
    const bounds = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    const displaySec = ratio * this.controller.displayDurationSeconds();
    const mediaSec = Math.max(0, displaySec - this.controller.leadInTotalSec());
    const mediaDur = Math.max(1.5, this.controller.mediaDurationSeconds());
    const curA = this.practiceLoop.startSec() ?? 0;
    const curB = this.practiceLoop.endSec() ?? mediaDur;
    if (this.draggingLoopHandle === 'a') {
      this.practiceLoop.setRange(Math.min(mediaSec, curB - 1.5), curB, mediaDur);
    } else {
      this.practiceLoop.setRange(curA, Math.max(mediaSec, curA + 1.5), mediaDur);
    }
  }

  finishLoopDrag(event: PointerEvent): void {
    if (!this.draggingLoopHandle || this.loopPointerId !== event.pointerId) return;
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    if (target.hasPointerCapture(event.pointerId)) {
      target.releasePointerCapture(event.pointerId);
    }
    this.draggingLoopHandle = null;
    this.loopPointerId = null;
  }

  nudgeLoopHandle(handle: 'a' | 'b', event: KeyboardEvent): void {
    const step = event.shiftKey ? 5 : 1;
    let delta = 0;
    if (event.key === 'ArrowLeft') delta = -step;
    else if (event.key === 'ArrowRight') delta = step;
    if (delta === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const mediaDur = Math.max(1.5, this.controller.mediaDurationSeconds());
    const curA = this.practiceLoop.startSec() ?? 0;
    const curB = this.practiceLoop.endSec() ?? mediaDur;
    if (handle === 'a') {
      this.practiceLoop.setRange(curA + delta, curB, mediaDur);
    } else {
      this.practiceLoop.setRange(curA, curB + delta, mediaDur);
    }
  }

  private ratioAtPointer(event: PointerEvent): number {
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  }
}