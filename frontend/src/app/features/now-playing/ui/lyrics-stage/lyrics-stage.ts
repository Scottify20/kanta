import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { LucideMusic } from '@lucide/angular';
import type { BraccatoLyricsElement } from '@braccato/core/element';
import type { Lyric } from '@braccato/parsers';

import { LyricsColorService } from '../../../../shared/services/lyrics-color.service';
import { LyricsDisplayService } from '../../../../shared/services/lyrics-display.service';
import { LyricsSizeService } from '../../../../shared/services/lyrics-size.service';
import { lyricsForDisplay } from '../../../../shared/util/lyrics-display';
import type { PrePlayClock } from '../../data-access/now-playing-controller.service';
import { LyricsCountdownCue } from './lyrics-countdown-cue';
import { computeCueTargets, shortenInstrumentalsForCues } from './lyrics-cue.util';
import { stabilizeLyricsLayout } from './lyrics-layout';
import { scheduleAlbumPaletteExtraction } from './lyrics-palette.util';

@Component({
  selector: 'app-lyrics-stage',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideMusic, LyricsCountdownCue],
  templateUrl: './lyrics-stage.html',
  styleUrl: './lyrics-stage.scss',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class LyricsStage {
  protected readonly size = inject(LyricsSizeService);
  protected readonly colors = inject(LyricsColorService);
  protected readonly lyricDisplay = inject(LyricsDisplayService);
  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly containerRef = viewChild<ElementRef<HTMLElement>>('containerEl');
  protected readonly stageRef = viewChild<ElementRef<HTMLElement>>('stageEl');
  private readonly lyricsHostRef = viewChild<ElementRef<BraccatoLyricsElement>>('lyricsHost');
  private readonly cueComponent = viewChild(LyricsCountdownCue);

  readonly coverUrl = input<string | null>(null);
  readonly coverAlt = input('Current album cover');
  readonly lyrics = input<Lyric[] | null>(null);
  readonly lyricsLoading = input(false);
  readonly syncingLyrics = input(false);
  readonly processing = input(false);
  readonly processingProgress = input(0);
  readonly hideArt = input(false);
  readonly announcing = input(false);
  readonly prePlayClock = input<PrePlayClock | null>(null);
  readonly tempo = input(1);
  readonly offsetMs = input<number | null>(null);
  readonly idleReset = input(false);
  readonly currentTime = input(0);
  readonly playing = input(false);
  readonly fullscreen = input(false);
  readonly collapsed = input(false);
  readonly effectiveSemitones = input(0);
  readonly compact = input(false);
  readonly songKey = input('');

  readonly lyricSeek = output<number>();

  protected readonly lyricsEl = computed(() => this.lyricsHostRef()?.nativeElement ?? null);
  protected readonly layoutVersion = computed(
    () => (this.fullscreen() ? 1 : 0) + (this.collapsed() ? 2 : 0),
  );
  protected readonly lyricsOptions = computed(() => {
    const key = this.songKey();
    return key ? { songKey: key } : {};
  });

  readonly hasLyrics = computed(() => (this.lyrics()?.length ?? 0) > 0);
  protected readonly cueTargets = computed(() =>
    this.compact() ? [] : computeCueTargets(this.lyrics()),
  );

  readonly displayLyrics = computed(() => {
    const base = lyricsForDisplay(
      this.lyrics(),
      this.lyricDisplay.mode(),
      this.lyricDisplay.transliteratedLines(),
    );
    return this.compact() ? base : shortenInstrumentalsForCues(base, this.cueTargets());
  });

  protected readonly effectiveBraccatoTime = computed(() =>
    this.idleReset() || this.prePlayClock() ? -1 : this.currentTime(),
  );

  protected readonly effectiveBraccatoPlaying = computed(() =>
    this.idleReset() || this.prePlayClock() ? false : this.playing(),
  );

  constructor() {
    const host = this.hostRef.nativeElement;
    let observed: BraccatoLyricsElement | null = null;
    let stopObserving: (() => void) | null = null;

    const onBraccatoLineClick = (event: Event): void => {
      if (this.compact() || !(event instanceof CustomEvent)) return;
      const timeS = Number(event.detail?.timeS);
      if (!Number.isFinite(timeS)) return;

      this.cueComponent()?.notifySeek();
      this.lyricsEl()?.renderer?.resumeAutoscroll();
      this.lyricSeek.emit(timeS);
    };

    const onLyricsLoaded = (event: Event): void => {
      if (!(event.target instanceof HTMLElement) || event.target.tagName !== 'BRACCATO-LYRICS') return;
      const element = event.target as BraccatoLyricsElement;
      const now = this.effectiveBraccatoTime();
      const options = {
        ...element.tickOptions,
        playbackRate: this.tempo() || 1,
        followPausedSeeks: true,
      };
      element.tickOptions = { ...options, smoothScroll: false };
      if (now <= 0.05) element.scrollTop = 0;
      element.currentTime = now;
      element.tickOptions = options;
      element.renderer?.scheduleLyricPositionUpdate(
        () => element.isConnected,
        () => {
          if (element.isConnected) element.currentTime = this.effectiveBraccatoTime();
        },
      );
      if (element !== observed) {
        stopObserving?.();
        observed = element;
        stopObserving = stabilizeLyricsLayout(element);
      }
    };

    host.addEventListener('braccato:line-click', onBraccatoLineClick);
    host.addEventListener('braccato:lyrics-loaded', onLyricsLoaded);

    inject(DestroyRef).onDestroy(() => {
      host.removeEventListener('braccato:line-click', onBraccatoLineClick);
      host.removeEventListener('braccato:lyrics-loaded', onLyricsLoaded);
      stopObserving?.();
    });

    // Keep Braccato tick options synced with tempo changes and paused seeks.
    effect(() => {
      const rate = this.tempo() || 1;
      const el = this.lyricsEl();
      if (!el?.isConnected) return;
      el.tickOptions = { ...el.tickOptions, playbackRate: rate, followPausedSeeks: true };
    });

    effect((onCleanup) => {
      const shouldResetScroll = this.idleReset() || !!this.prePlayClock();
      if (!shouldResetScroll) return;
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const frame = requestAnimationFrame(() => {
        const el = this.lyricsEl() ?? host.querySelector<HTMLElement>('braccato-lyrics');
        if (el && el.scrollTop > 2) {
          el.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
        }
      });
      onCleanup(() => cancelAnimationFrame(frame));
    });

    effect(() => this.lyricDisplay.prepareLyrics(this.lyrics(), this.lyricDisplay.mode()));

    effect((onCleanup) => {
      if (this.compact()) return;
      const isDuet =
        this.lyrics()?.some(
          (line) => line.agent === 'v2' || line.agent === 'v3' || line.agent === 'v1000',
        ) ?? false;
      onCleanup(scheduleAlbumPaletteExtraction(this.coverUrl(), isDuet, this.colors));
    });
  }
}