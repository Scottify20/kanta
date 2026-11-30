import { DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import {
  LucideALargeSmall,
  LucideChevronDown,
  LucideChevronUp,
  LucideExternalLink,
  LucideMinus,
  LucideMusic,
  LucidePause,
  LucidePlay,
  LucidePlus,
  LucideRotateCcw,
  LucideSkipForward,
} from '@lucide/angular';

import { QueueService } from '../../../queue/data-access/queue.service';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import { LayoutService } from '../../../../shared/services/layout.service';
import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { songCover, songKey } from '../../../../shared/services/library.service';
import { LyricsService } from '../../../../shared/services/lyrics';
import { LyricsSizeService } from '../../../../shared/services/lyrics-size.service';
import { PopupStateService } from '../../../../shared/services/popup-state.service';
import { findPlaybackStems } from '../../../../shared/services/playback-actions.service';
import { SongsService, songArtist, songTitle } from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import { LyricsStage } from '../lyrics-stage/lyrics-stage';
import {
  GestureKind,
  MiniLyricsWindowService,
  WINDOW_PRESETS,
  WindowPreset,
} from './mini-lyrics-window.service';

@Component({
  selector: 'app-mini-lyrics',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [MiniLyricsWindowService],
  imports: [
    DecimalPipe,
    LyricsStage,
    RouterLink,
    PopupPanel,
    Tooltip,
    LucideALargeSmall,
    LucideChevronDown,
    LucideChevronUp,
    LucideExternalLink,
    LucideMinus,
    LucideMusic,
    LucidePause,
    LucidePlay,
    LucidePlus,
    LucideRotateCcw,
    LucideSkipForward,
  ],
  templateUrl: './mini-lyrics.html',
  styleUrl: './mini-lyrics.scss',
})
export class MiniLyrics {
  readonly playerVisible = input(false);

  readonly audio = inject(AudioPlayerService);
  readonly lyrics = inject(LyricsService);
  readonly size = inject(LyricsSizeService);
  readonly window = inject(MiniLyricsWindowService);
  private readonly layout = inject(LayoutService);
  private readonly popups = inject(PopupStateService);
  private readonly songs = inject(SongsService);
  private readonly toast = inject(ToastService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  private readonly queue = toSignal(inject(QueueService).queue$, { initialValue: null });

  private readonly cardEl = viewChild<ElementRef<HTMLElement>>('cardEl');
  private morphAnim: Animation | null = null;
  private morphFrame: number | null = null;
  private morphFrame2: number | null = null;

  readonly minimized = signal(false);
  readonly instantPosition = signal(false);

  readonly presets: readonly { id: WindowPreset; label: string }[] = [
    { id: 'compact', label: WINDOW_PRESETS.compact.label },
    { id: 'standard', label: WINDOW_PRESETS.standard.label },
    { id: 'wide', label: WINDOW_PRESETS.wide.label },
  ];

  readonly song = this.songs.currentSong;

  private readonly playableQueue = computed(() =>
    (this.queue()?.karaoke_queue ?? []).filter(
      (item) => !['failed', 'cancelled', 'cancelling'].includes(item.status),
    ),
  );

  readonly selectedTrack = computed(() => {
    const items = this.queue()?.karaoke_queue ?? [];
    const taskId = this.songs.currentQueueTaskId();
    return taskId ? (items.find((item) => item.task_id === taskId) ?? null) : (items[0] ?? null);
  });

  readonly cover = computed(() => {
    const song = this.song();
    const raw = (song ? songCover(song) : null) ?? this.selectedTrack()?.cover_url ?? null;
    return raw ? sizedImageUrl(raw, 128) : null;
  });

  readonly title = computed(() => {
    const song = this.song();
    if (song) return songTitle(song);
    const track = this.selectedTrack();
    return track?.raw_title || track?.title || 'Now playing';
  });

  readonly artist = computed(() => {
    const song = this.song();
    if (song) return songArtist(song);
    const track = this.selectedTrack();
    return track?.raw_artist || track?.artist || '';
  });

  readonly key = computed(() => {
    const song = this.song();
    if (song) return songKey(song);
    const track = this.selectedTrack();
    return track ? songKey(track) : '';
  });

  readonly keyShiftLabel = computed(() => {
    const st = this.audio.effectiveSemitones();
    if (!st) return null;
    return `${st > 0 ? '+' : ''}${st} st`;
  });

  readonly time = computed(() =>
    Math.max(0, this.audio.currentTime() - this.lyrics.offsetMs() / 1000),
  );

  readonly progressRatio = computed(() => {
    const duration = this.audio.duration();
    if (!duration || duration <= 0) return 0;
    const raw = Math.max(0, Math.min(1, this.audio.currentTime() / duration));
    return Math.round(raw * 200) / 200;
  });

  readonly displayFrame = computed(() =>
    this.window.resolveDisplayFrame(this.minimized(), this.layout.queueOpen()),
  );

  readonly transformStyle = computed(() => {
    const frame = this.displayFrame();
    return `translate3d(${Math.round(frame.x)}px, ${Math.round(frame.y)}px, 0)`;
  });

  readonly visible = computed(() => {
    if (this.playerVisible()) return false;
    const taskId = this.songs.currentQueueTaskId();
    if (!taskId) return false;
    const track = this.selectedTrack();
    if (!track || track.task_id !== taskId || track.status !== 'completed') return false;
    if (this.audio.transitioning()) return true;

    const song = this.song();
    const stems = song ? findPlaybackStems(song.stems) : null;
    return (
      !!stems &&
      this.audio.playbackStarted() &&
      this.audio.hasLoadedSources({
        vocals: stems.vocals.url,
        instrumental: stems.instrumental.url,
        master: song?.master,
      })
    );
  });

  readonly canResume = computed(() => this.selectedTrack()?.status === 'completed');

  readonly hasNext = computed(() => {
    const items = this.playableQueue();
    const taskId = this.songs.currentQueueTaskId();
    if (!taskId) return false;
    const index = items.findIndex((item) => item.task_id === taskId);
    const upcoming = index >= 0 ? items[index + 1] : null;
    return !!upcoming && upcoming.status === 'completed';
  });

  constructor() {
    effect(() => {
      if (!this.visible()) untracked(() => this.closeDisplayPopup());
    });

    // Keep right-edge anchor synced with the collapsed pill's intrinsic content width.
    effect((onCleanup) => {
      if (!this.visible() || !this.minimized()) return;
      const el = this.cardEl()?.nativeElement;
      if (!el || typeof ResizeObserver === 'undefined') return;

      const syncWidth = (): void => {
        if (!el.isConnected || !this.minimized()) return;
        const w = Math.ceil(el.getBoundingClientRect().width);
        if (w > 0) this.ngZone.run(() => this.window.setMeasuredPillWidth(w));
      };

      const observer = new ResizeObserver(syncWidth);
      this.ngZone.runOutsideAngular(() => observer.observe(el));
      syncWidth();

      onCleanup(() => observer.disconnect());
    });

    this.destroyRef.onDestroy(() => {
      if (this.morphFrame !== null) cancelAnimationFrame(this.morphFrame);
      if (this.morphFrame2 !== null) cancelAnimationFrame(this.morphFrame2);
      this.morphAnim?.cancel();
    });
  }

  updateSize(event: Event): void {
    this.size.setMini(Number((event.target as HTMLInputElement).value));
  }

  nudgeTextScale(delta: number): void {
    const next = Math.round((this.size.miniScale() + delta) * 100) / 100;
    this.size.setMini(Math.max(this.size.miniMin, Math.min(this.size.miniMax, next)));
  }

  applyPreset(preset: WindowPreset): void {
    this.size.setMini(WINDOW_PRESETS[preset].lyricsScale);
    this.runCardMorph(() => this.window.applyPreset(preset));
  }

  resetPosition(): void {
    this.size.setMini(WINDOW_PRESETS.standard.lyricsScale);
    this.runCardMorph(() => this.window.resetPosition());
  }

  toggleMinimized(): void {
    this.closeDisplayPopup();
    this.runCardMorph(() => this.minimized.update((current) => !current));
  }

  playNext(): void {
    if (!this.hasNext()) return;
    this.audio.trackNavigation.next('next');
  }

  async resume(): Promise<void> {
    if (this.audio.isPlaying()) return;
    if (this.audio.transitioning()) {
      this.audio.playbackCommand.next('play');
      return;
    }
    const track = this.selectedTrack();
    if (!track || track.status !== 'completed') return;
    try {
      const song = this.song();
      const stems = song ? findPlaybackStems(song.stems) : null;
      if (
        this.songs.currentQueueTaskId() === track.task_id &&
        stems &&
        this.audio.hasLoadedSources({
          vocals: stems.vocals.url,
          instrumental: stems.instrumental.url,
          master: song?.master,
        })
      ) {
        await this.audio.play();
      } else {
        this.songs.requestQueueTrack(track);
      }
    } catch (error) {
      console.error('Could not resume playback:', error);
      this.toast.error('Could not resume playback.');
    }
  }

  startGesture(event: PointerEvent, kind: GestureKind): void {
    if (this.window.startGesture(event, kind, this.minimized(), this.layout.queueOpen())) {
      this.closeDisplayPopup();
    }
  }

  onKeyboard(event: KeyboardEvent, kind: GestureKind): void {
    if (this.window.nudgeByKeyboard(event, kind, this.minimized())) {
      this.closeDisplayPopup();
    }
  }

  private runCardMorph(mutate: () => void): void {
    const prevRect = this.cardEl()?.nativeElement.getBoundingClientRect() ?? null;
    const anchor = this.window.anchored();

    this.instantPosition.set(true);
    mutate();

    if (this.morphFrame !== null) cancelAnimationFrame(this.morphFrame);
    if (this.morphFrame2 !== null) cancelAnimationFrame(this.morphFrame2);
    this.morphAnim?.cancel();

    this.morphFrame = requestAnimationFrame(() => {
      this.morphFrame = null;
      const el = this.cardEl()?.nativeElement;
      if (el && el.isConnected && this.minimized()) {
        this.window.setMeasuredPillWidth(Math.ceil(el.getBoundingClientRect().width));
      }

      this.morphFrame2 = requestAnimationFrame(() => {
        this.morphFrame2 = null;
        const target = this.cardEl()?.nativeElement;

        requestAnimationFrame(() => this.instantPosition.set(false));

        if (
          !target ||
          !target.isConnected ||
          !prevRect ||
          (typeof window !== 'undefined' &&
            window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
        ) {
          return;
        }

        const nextRect = target.getBoundingClientRect();
        const originX = anchor.anchorX === 'right' ? '100%' : '0%';
        const originY = anchor.anchorY === 'bottom' ? '100%' : '0%';
        target.style.transformOrigin = `${originX} ${originY}`;

        const prevRefX = anchor.anchorX === 'right' ? prevRect.right : prevRect.left;
        const nextRefX = anchor.anchorX === 'right' ? nextRect.right : nextRect.left;
        const prevRefY = anchor.anchorY === 'bottom' ? prevRect.bottom : prevRect.top;
        const nextRefY = anchor.anchorY === 'bottom' ? nextRect.bottom : nextRect.top;

        const dx = Math.max(-48, Math.min(48, prevRefX - nextRefX));
        const dy = Math.max(-48, Math.min(48, prevRefY - nextRefY));
        const shrinking = nextRect.width * nextRect.height < prevRect.width * prevRect.height;

        this.morphAnim = target.animate(
          [
            {
              opacity: 0.55,
              transform: `translate3d(${Math.round(dx)}px, ${Math.round(dy)}px, 0) scale(${shrinking ? 1.04 : 0.94})`,
            },
            {
              opacity: 1,
              transform: 'translate3d(0, 0, 0) scale(1)',
            },
          ],
          {
            duration: 210,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          },
        );
        this.morphAnim.finished
          .catch(() => undefined)
          .finally(() => {
            this.morphAnim = null;
          });
      });
    });
  }

  private closeDisplayPopup(): void {
    this.popups.close('mini-lyrics', 'mini-lyrics-display');
  }
}