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
  LucidePause,
  LucidePlay,
  LucideSkipBack,
  LucideSkipForward,
} from '@lucide/angular';

import { PlaylistPicker } from '../../../../shared/components/playlist-picker/playlist-picker';
import { PopupHoverGroupService, PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import { PlaylistsService } from '../../../../shared/services/playlists.service';
import { NowPlayingControllerService } from '../../data-access/now-playing-controller.service';
import { KeyAdjustmentControl } from '../key-adjustment-control/key-adjustment-control';
import { LyricsSizeControl } from '../lyrics-size-control/lyrics-size-control';
import { LyricsTimingControl } from '../lyrics-timing-control/lyrics-timing-control';
import { StemVolumeControl } from '../stem-volume-control/stem-volume-control';

@Component({
  selector: 'app-player-dock',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    PlaylistPicker,
    Tooltip,
    LyricsSizeControl,
    LyricsTimingControl,
    StemVolumeControl,
    KeyAdjustmentControl,
    LucideSkipBack,
    LucideSkipForward,
    LucideListPlus,
    LucideMaximize2,
    LucideMinimize2,
    LucidePause,
    LucidePlay,
  ],
  templateUrl: './player-dock.html',
  styleUrl: './player-dock.scss',
})
export class PlayerDock {
  readonly controller = inject(NowPlayingControllerService);
  readonly audioPlayer = inject(AudioPlayerService);
  readonly playlistsService = inject(PlaylistsService);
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

  private resumeAfterSeek = false;
  private seekPointerId: number | null = null;

  constructor() {
    effect((onCleanup) => {
      const el = this.dockPopupGroup()?.nativeElement;
      if (!el) return;
      onCleanup(this.hoverGroups.registerContainer('dock-actions', el));
    });
  }

  readonly hoverTimeLabel = computed(() => {
    const ratio = this.hoverRatio();
    const duration = this.audioPlayer.duration();
    if (ratio === null || duration <= 0) return null;
    return this.controller.formatTime(ratio * duration);
  });

  readonly trackTitle = computed(() => {
    const track = this.controller.selectedTrack();
    const manifest = this.controller.selectedManifest();
    return track?.raw_title ?? manifest?.display_title ?? manifest?.title ?? '';
  });

  readonly trackArtist = computed(() => {
    const track = this.controller.selectedTrack();
    const manifest = this.controller.selectedManifest();
    return track?.raw_artist ?? manifest?.display_artist ?? manifest?.artist ?? '';
  });

  readonly trackAlbum = computed(() => {
    const track = this.controller.selectedTrack();
    const manifest = this.controller.selectedManifest();
    return track?.raw_album ?? manifest?.display_album ?? manifest?.album ?? '';
  });

  readonly processingLabel = computed(() => {
    const track = this.controller.selectedTrack();
    if (this.controller.selectedTrackPaused()) return 'Processing paused';
    if (track?.status === 'pending') return 'Waiting in queue…';
    if (track?.status === 'cancelling') return 'Cancelling…';
    return track?.step || 'Preparing stems…';
  });

  toggleTimeDisplay(): void {
    this.showRemainingTime.update((v) => !v);
  }

  onTimelineHover(event: PointerEvent): void {
    if (!this.audioPlayer.duration()) return;
    this.hoverRatio.set(this.ratioAtPointer(event));
  }

  onTimelineLeave(): void {
    if (!this.seeking()) {
      this.hoverRatio.set(null);
    }
  }

  startSeek(event: PointerEvent): void {
    if (event.button !== 0 || !this.audioPlayer.duration()) return;
    event.preventDefault();
    this.revealRequested.emit();
    this.resumeAfterSeek = this.audioPlayer.isPlaying();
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
    this.audioPlayer.seek(ratio * this.audioPlayer.duration());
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
    const step = event.shiftKey ? 10 : 5;
    let time: number | null = null;
    if (event.key === 'ArrowLeft') time = this.audioPlayer.currentTime() - step;
    if (event.key === 'ArrowRight') time = this.audioPlayer.currentTime() + step;
    if (event.key === 'Home') time = 0;
    if (event.key === 'End') time = this.audioPlayer.duration();
    if (time === null) return;
    event.preventDefault();
    this.audioPlayer.seek(time);
    this.revealRequested.emit();
  }

  private ratioAtPointer(event: PointerEvent): number {
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  }
}