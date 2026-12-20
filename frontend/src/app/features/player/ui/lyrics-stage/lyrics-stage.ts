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
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { LucideChevronUp, LucideMusic } from '@lucide/angular';
import type { BraccatoLyricsElement } from '@braccato/core/element';
import type { Lyric } from '@braccato/parsers';

import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import { extractTimedWordsFromLyrics } from '../../../../core/audio/pitch-guide.util';
import { PartySessionService } from '../../../../core/party/party-session.service';
import { LyricsColorService } from '../../../../core/playback/lyrics-color.service';
import { LyricsDisplayService } from '../../../../core/playback/lyrics-display.service';
import { LyricsSizeService } from '../../../../core/playback/lyrics-size.service';
import { lyricsForDisplay } from '../../../../shared/util/lyrics-display';
import type { PrePlayClock } from '../../data-access/player-controller.service';
import { PitchGuideDot } from '../pitch-guide-dot/pitch-guide-dot';
import { PitchGuideRibbon } from '../pitch-guide-ribbon/pitch-guide-ribbon';
import { LyricsCountdownCue } from './lyrics-countdown-cue';
import { computeCueTargets, shortenInstrumentalsForCues } from './lyrics-cue.util';
import { stabilizeLyricsLayout } from './lyrics-layout';
import { scheduleAlbumPaletteExtraction } from './lyrics-palette.util';

@Component({
  selector: 'app-lyrics-stage',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideChevronUp, LucideMusic, LyricsCountdownCue, PitchGuideRibbon, PitchGuideDot],
  templateUrl: './lyrics-stage.html',
  styleUrl: './lyrics-stage.scss',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class LyricsStage {
  protected readonly size = inject(LyricsSizeService);
  protected readonly colors = inject(LyricsColorService);
  protected readonly lyricDisplay = inject(LyricsDisplayService);
  protected readonly pitchGuide = inject(PitchGuideService);
  private readonly party = inject(PartySessionService);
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
  readonly showRibbon = computed(() => !this.compact() && this.pitchGuide.isRibbonOpen());
  readonly isPitchFocus = computed(
    () => this.showRibbon() && this.pitchGuide.focusMode() && this.hasLyrics(),
  );
  readonly showDot = computed(
    () => !this.compact() && this.pitchGuide.isDotMode() && this.hasLyrics(),
  );
  readonly ribbonMode = computed<'ribbon' | 'practice'>(() =>
    this.pitchGuide.isPracticeMode() ? 'practice' : 'ribbon',
  );
  readonly ribbonMounted = signal(false);
  readonly timedWordsCount = computed(() =>
    this.showRibbon()
      ? extractTimedWordsFromLyrics(this.displayLyrics(), this.offsetMs() ?? 0).length
      : 0,
  );
  readonly ribbonWordsActive = computed(
    () => this.showRibbon() && this.pitchGuide.showRibbonWords() && this.timedWordsCount() > 0,
  );
  readonly peekingLyricLine = computed(() => {
    if (!this.isPitchFocus()) return '';
    const lines = this.displayLyrics();
    if (!lines?.length) return '';
    const nowMs = Math.max(0, this.currentTime() * 1000);
    let lo = 0;
    let hi = lines.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const start = lines[mid].startTimeMs;
      if (start <= nowMs) {
        hit = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (hit < 0) return '';
    const line = lines[hit];
    if (line.isInstrumental) return '';
    const dur = line.durationMs > 0 ? line.durationMs : 4500;
    if (nowMs > line.startTimeMs + dur + 600) return '';
    return line.words?.trim() ?? '';
  });
  readonly pitchAccentColor = computed(() => {
    const singer = this.party.currentSinger();
    if (singer?.accentColor) return singer.accentColor;
    const palette = this.colors.colors();
    if (palette[0] && palette[0].toLowerCase() !== '#f8f8f8') return palette[0];
    return '#4ade80';
  });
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

    // Keep ribbon canvas mounted during the 240ms CSS Grid collapse, then tear down completely when off/dot.
    effect((onCleanup) => {
      const open = this.showRibbon();
      if (open) {
        untracked(() => this.ribbonMounted.set(true));
        return;
      }
      const reducedMotion =
        typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
      if (reducedMotion) {
        untracked(() => this.ribbonMounted.set(false));
        return;
      }
      const timer = setTimeout(() => {
        if (!this.showRibbon()) this.ribbonMounted.set(false);
      }, 260);
      onCleanup(() => clearTimeout(timer));
    });

    // Invalidate Braccato CSS value caches (`--blyrics-target-scroll-pos-ratio`, glow tokens) when ribbon mode toggles.
    let lastLayoutSig = '';
    effect((onCleanup) => {
      const sig = `${this.showRibbon() ? 1 : 0}|${this.pitchGuide.isPracticeMode() ? 1 : 0}|${this.ribbonWordsActive() ? 1 : 0}|${this.isPitchFocus() ? 1 : 0}`;
      if (sig === lastLayoutSig) return;
      const isInitial = lastLayoutSig === '';
      lastLayoutSig = sig;
      if (isInitial) return;

      const refresh = (): void => {
        const el = this.lyricsEl();
        if (!el?.isConnected) return;
        el.renderer?.setTheme('');
        el.currentTime = this.effectiveBraccatoTime();
      };
      const frame = requestAnimationFrame(refresh);
      const settle = setTimeout(refresh, 260);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        clearTimeout(settle);
      });
    });

    effect((onCleanup) => {
      if (this.compact()) return;
      const isDuet =
        this.lyrics()?.some(
          (line) => line.agent === 'v2' || line.agent === 'v3' || line.agent === 'v1000',
        ) ?? false;
      onCleanup(scheduleAlbumPaletteExtraction(this.coverUrl(), isDuet, this.colors));
    });
  }

  togglePitchFocus(): void {
    this.pitchGuide.toggleFocusMode();
  }

  expandLyrics(): void {
    this.pitchGuide.setFocusMode(false);
  }
}