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

import { QueueService } from '../../../../core/catalog/queue.service';
import { AudioPlayerService } from '../../../../core/audio/audio-player.service';
import { LayoutService } from '../../../../core/shell/layout.service';
import { PopupPanel } from '../../../../shared/ui/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { songCover, songKey } from '../../../../core/catalog/catalog.service';
import { LyricsService } from '../../../../core/api/lyrics.service';
import { LyricsSizeService } from '../../../../core/playback/lyrics-size.service';
import { PlaybackTransportService } from '../../../../core/playback/playback-transport.service';
import { PopupStateService } from '../../../../core/shell/popup-state.service';
import { findPlaybackStems } from '../../../../core/playback/playback-actions.service';
import { SongsService, songArtist, songTitle } from '../../../../core/api/songs.service';
import { ToastService } from '../../../../core/shell/toast.service';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import { LyricsStage } from '../lyrics-stage/lyrics-stage';
import {
  GestureKind,
  MiniLyricsWindowService,
  WINDOW_PRESETS,
  WindowPreset,
} from '../../data-access/mini-lyrics-window.service';

const MORPH_DURATION_MS = 280;
const MORPH_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** Preserves pill/card preference across route switches when MiniLyrics unmounts on the Player view. */
let persistedMinimized = false;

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
  readonly transport = inject(PlaybackTransportService);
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

  readonly minimized = signal(persistedMinimized);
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

  readonly activeLyricsOffsetMs = computed(() =>
    this.audio.playbackMode() === 'midi' && !!this.song()?.midi_lyrics_url
      ? 0
      : this.lyrics.offsetMs(),
  );

  readonly time = computed(() =>
    Math.max(0, this.audio.currentTime() - this.activeLyricsOffsetMs() / 1000),
  );

  /** Mirrors PlayerDock's exact transport playing & progress state (including lead-in & announcements). */
  readonly isPlaying = this.transport.isPlaying;
  readonly isTransitioning = computed(
    () => this.transport.transitioning() || this.audio.midiLoading(),
  );
  readonly progressRatio = this.transport.progressRatio;

  readonly displayFrame = computed(() =>
    this.window.resolveDisplayFrame(this.minimized(), this.layout.queueOpen()),
  );

  readonly transformStyle = computed(() => {
    const frame = this.displayFrame();
    return `translate3d(${Math.round(frame.x)}px, ${Math.round(frame.y)}px, 0)`;
  });

  private readonly isCurrentMediaLoaded = computed(() => {
    const song = this.song();
    if (!song) return false;
    if (this.audio.playbackMode() === 'midi') {
      return !!song.midi_url && this.audio.hasLoadedMidi(song.midi_url);
    }
    const stems = findPlaybackStems(song.stems);
    return (
      !!stems &&
      this.audio.hasLoadedSources({
        vocals: stems.vocals.url,
        instrumental: stems.instrumental.url,
        master: song.master,
      })
    );
  });

  readonly visible = computed(() => {
    if (this.playerVisible()) return false;

    const taskId = this.songs.currentQueueTaskId();
    const track = this.selectedTrack();
    const song = this.song();

    if (taskId) {
      if (!track || track.task_id !== taskId || track.status !== 'completed') return false;
    } else if (!song) {
      return false;
    }

    if (
      this.isTransitioning() ||
      this.transport.leadInActive() ||
      this.transport.announcementActive()
    ) {
      return true;
    }
    return (
      this.isCurrentMediaLoaded() &&
      (this.audio.playbackStarted() || this.isPlaying() || this.transport.currentSeconds() > 0)
    );
  });

  readonly canTogglePlayback = computed(
    () =>
      !this.transport.processing() &&
      (this.selectedTrack()?.status === 'completed' ||
        this.isCurrentMediaLoaded() ||
        this.transport.leadInActive() ||
        this.transport.announcementActive()),
  );

  readonly hasNext = computed(() => {
    if (this.transport.isBound()) return this.transport.hasNext();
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

    // Keep right-edge anchor synced with the collapsed pill's real intrinsic width whenever content, UI scale, or morph settles.
    effect((onCleanup) => {
      if (!this.visible() || !this.minimized() || this.morphing()) return;
      this.title();
      this.artist();
      this.keyShiftLabel();
      this.window.pillHeight();
      const el = this.cardEl()?.nativeElement;
      if (!el || typeof ResizeObserver === 'undefined') return;

      const syncWidth = (): void => {
        if (!el.isConnected || !this.minimized() || this.morphing()) return;
        const w = Math.ceil(el.getBoundingClientRect().width);
        if (w > 0 && w !== this.window.measuredPillWidth()) {
          this.ngZone.run(() => this.window.setMeasuredPillWidth(w));
        }
      };

      let roFrame: number | null = null;
      const scheduleSync = (): void => {
        if (roFrame !== null) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = null;
          syncWidth();
        });
      };

      const observer = new ResizeObserver(scheduleSync);
      this.ngZone.runOutsideAngular(() => observer.observe(el));
      afterNextRender(() => syncWidth(), { injector: this.injector });

      onCleanup(() => {
        if (roFrame !== null) cancelAnimationFrame(roFrame);
        observer.disconnect();
      });
    });

    this.destroyRef.onDestroy(() => {
      this.closeDisplayPopup();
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
    this.runCardMorph(() => {
      this.minimized.update((current) => {
        persistedMinimized = !current;
        return persistedMinimized;
      });
    });
  }

  playNext(): void {
    if (!this.hasNext()) return;
    void this.transport.playNext().catch((error: unknown) => {
      console.error('Could not skip to next track:', error);
      this.toast.error('Could not advance to the next track.');
    });
  }

  async togglePlayback(): Promise<void> {
    if (!this.canTogglePlayback()) return;
    try {
      if (this.transport.isBound()) {
        await this.transport.togglePlayback();
        return;
      }
      if (this.audio.isPlaying()) {
        this.audio.pause();
        return;
      }
      const track = this.selectedTrack();
      if (this.isCurrentMediaLoaded()) {
        await this.audio.play();
      } else if (track && track.status === 'completed') {
        this.songs.requestQueueTrack(track);
      }
    } catch (error) {
      console.error('Could not toggle playback:', error);
      this.toast.error('Could not update playback.');
    }
  }

  startGesture(event: PointerEvent, kind: GestureKind): void {
    this.cancelMorph();
    const card = this.cardEl()?.nativeElement;
    const liveWidth = card ? Math.ceil(card.getBoundingClientRect().width) : undefined;
    if (
      this.window.startGesture(
        event,
        kind,
        this.minimized(),
        this.layout.queueOpen(),
        liveWidth,
      )
    ) {
      this.closeDisplayPopup();
    }
  }

  onKeyboard(event: KeyboardEvent, kind: GestureKind): void {
    this.cancelMorph();
    if (this.window.nudgeByKeyboard(event, kind, this.minimized())) {
      this.closeDisplayPopup();
    }
  }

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
        height: Math.max(120, Math.round(nextFrame.height - this.window.pillHeight())),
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
    if (this.minimized()) {
      const cardEl = this.cardEl()?.nativeElement;
      if (cardEl?.isConnected) {
        const w = Math.ceil(cardEl.getBoundingClientRect().width);
        if (w > 0) this.window.setMeasuredPillWidth(w);
      }
    }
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