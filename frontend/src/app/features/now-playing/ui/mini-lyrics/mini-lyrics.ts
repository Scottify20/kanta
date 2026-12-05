import { DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  NgZone,
  afterNextRender,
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
  PILL_HEIGHT,
  WINDOW_PRESETS,
  WindowPreset,
} from './mini-lyrics-window.service';

const MORPH_DURATION_MS = 280;
const MORPH_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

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
  private readonly injector = inject(Injector);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  private readonly queue = toSignal(inject(QueueService).queue$, { initialValue: null });

  private readonly positionerEl = viewChild<ElementRef<HTMLElement>>('positionerEl');
  private readonly cardEl = viewChild<ElementRef<HTMLElement>>('cardEl');
  private readonly contentEl = viewChild<ElementRef<HTMLElement>>('contentEl');

  private morphSeq = 0;
  private morphAnimations: Animation[] = [];

  readonly minimized = signal(false);
  readonly morphing = signal(false);
  private readonly morphStageSize = signal<{ width: number; height: number } | null>(null);

  readonly stageSize = computed(() => this.window.frozenStageSize() ?? this.morphStageSize());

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
      if (!this.visible()) {
        untracked(() => {
          this.closeDisplayPopup();
          this.cancelMorph();
        });
      }
    });

    // Keep right-edge anchor synced with the collapsed pill's intrinsic width outside morphs.
    effect((onCleanup) => {
      if (!this.visible() || !this.minimized()) return;
      const el = this.cardEl()?.nativeElement;
      if (!el || typeof ResizeObserver === 'undefined') return;

      const syncWidth = (): void => {
        if (!el.isConnected || !this.minimized() || this.morphing()) return;
        const w = Math.ceil(el.getBoundingClientRect().width);
        if (w > 0) this.ngZone.run(() => this.window.setMeasuredPillWidth(w));
      };

      const observer = new ResizeObserver(syncWidth);
      this.ngZone.runOutsideAngular(() => observer.observe(el));
      if (!this.morphing()) syncWidth();

      onCleanup(() => observer.disconnect());
    });

    this.destroyRef.onDestroy(() => {
      this.cancelMorph();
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
    this.cancelMorph();
    if (this.window.startGesture(event, kind, this.minimized(), this.layout.queueOpen())) {
      this.closeDisplayPopup();
    }
  }

  onKeyboard(event: KeyboardEvent, kind: GestureKind): void {
    this.cancelMorph();
    if (this.window.nudgeByKeyboard(event, kind, this.minimized())) {
      this.closeDisplayPopup();
    }
  }

  /**
   * Captures exact current geometry (including mid-flight interrupts), flushes state,
   * and launches a pre-paint WAAPI morph via afterNextRender so there is zero frame snap.
   */
  private runCardMorph(mutate: () => void): void {
    const posBefore = this.positionerEl()?.nativeElement ?? null;
    const cardBefore = this.cardEl()?.nativeElement ?? null;
    const prevRect = posBefore?.getBoundingClientRect() ?? null;
    const prevRadius =
      cardBefore && prevRect ? this.readBorderRadiusPx(cardBefore, prevRect.height) : 23;
    const wasMinimized = this.minimized();

    const seq = ++this.morphSeq;
    this.cancelAnimationsOnly();
    this.morphing.set(true);

    mutate();

    const isMinimized = this.minimized();
    if (!isMinimized) {
      const nextFrame = this.displayFrame();
      this.morphStageSize.set({
        width: Math.round(nextFrame.width),
        height: Math.max(120, Math.round(nextFrame.height - PILL_HEIGHT)),
      });
    } else {
      this.morphStageSize.set(null);
    }

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    afterNextRender(
      () => {
        if (seq !== this.morphSeq) return;

        const posEl = this.positionerEl()?.nativeElement ?? null;
        const cardEl = this.cardEl()?.nativeElement ?? null;
        if (!posEl || !cardEl || !posEl.isConnected) {
          this.finishMorph(seq);
          return;
        }

        if (isMinimized) {
          const measuredWidth = Math.ceil(cardEl.getBoundingClientRect().width);
          if (measuredWidth > 0) {
            this.window.setMeasuredPillWidth(measuredWidth);
          }
        }

        if (reducedMotion || !prevRect || prevRect.width <= 0 || prevRect.height <= 0) {
          this.finishMorph(seq);
          return;
        }

        const targetFrame = this.displayFrame();
        const nextRadius = this.readBorderRadiusPx(cardEl, targetFrame.height);
        const startX = Math.round(prevRect.left);
        const startY = Math.round(prevRect.top);
        const endX = Math.round(targetFrame.x);
        const endY = Math.round(targetFrame.y);

        const posAnim = posEl.animate(
          [
            {
              transform: `translate3d(${startX}px, ${startY}px, 0)`,
              width: `${Math.round(prevRect.width)}px`,
              height: `${Math.round(prevRect.height)}px`,
            },
            {
              transform: `translate3d(${endX}px, ${endY}px, 0)`,
              width: `${Math.round(targetFrame.width)}px`,
              height: `${Math.round(targetFrame.height)}px`,
            },
          ],
          {
            duration: MORPH_DURATION_MS,
            easing: MORPH_EASING,
          },
        );
        this.morphAnimations.push(posAnim);

        if (Math.abs(prevRadius - nextRadius) > 0.5) {
          const radiusAnim = cardEl.animate(
            [
              { borderRadius: `${prevRadius.toFixed(1)}px` },
              { borderRadius: `${nextRadius.toFixed(1)}px` },
            ],
            {
              duration: MORPH_DURATION_MS,
              easing: MORPH_EASING,
            },
          );
          this.morphAnimations.push(radiusAnim);
        }

        const contentEl = this.contentEl()?.nativeElement ?? null;
        if (wasMinimized && !isMinimized && contentEl) {
          const fadeAnim = contentEl.animate(
            [{ opacity: 0 }, { opacity: 1 }],
            {
              duration: 200,
              delay: 55,
              easing: MORPH_EASING,
              fill: 'backwards',
            },
          );
          this.morphAnimations.push(fadeAnim);
        }

        posAnim.finished
          .catch(() => undefined)
          .finally(() => this.finishMorph(seq));
      },
      { injector: this.injector },
    );
  }

  private readBorderRadiusPx(el: HTMLElement, height: number): number {
    const raw = parseFloat(getComputedStyle(el).borderRadius);
    if (!Number.isFinite(raw)) return 23;
    return Math.min(raw, height / 2);
  }

  private finishMorph(seq: number): void {
    if (seq !== this.morphSeq) return;
    this.morphAnimations = [];
    this.morphStageSize.set(null);
    this.morphing.set(false);
  }

  private cancelAnimationsOnly(): void {
    for (const anim of this.morphAnimations) {
      anim.cancel();
    }
    this.morphAnimations = [];
  }

  private cancelMorph(): void {
    this.morphSeq++;
    this.cancelAnimationsOnly();
    this.morphStageSize.set(null);
    this.morphing.set(false);
  }

  private closeDisplayPopup(): void {
    this.popups.close('mini-lyrics', 'mini-lyrics-display');
  }
}