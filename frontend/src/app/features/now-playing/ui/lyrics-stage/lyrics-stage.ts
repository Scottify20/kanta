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
} from '@angular/core';
import { LucideMusic } from '@lucide/angular';
import type { BraccatoLyricsElement } from '@braccato/core/element';
import type { Lyric } from '@braccato/parsers';

import { LyricsSizeService } from '../../../../shared/services/lyrics-size.service';
import { LyricsColorService, paletteFromCanvas } from '../../../../shared/services/lyrics-color.service';
import { LyricsDisplayService } from '../../../../shared/services/lyrics-display.service';
import { lyricsForDisplay } from '../../../../shared/util/lyrics-display';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import { stabilizeLyricsLayout } from './lyrics-layout';

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

function extractTimestampFromEvent(event: unknown): number | null {
  if (typeof event === 'number') return Number.isFinite(event) ? event : null;

  if (event instanceof Event) {
    if (event instanceof CustomEvent && event.detail !== undefined) {
      if (typeof event.detail === 'number') return event.detail;
      if (event.detail?.time !== undefined) {
        const parsed = parseFloat(String(event.detail.time));
        if (Number.isFinite(parsed)) return parsed;
      }
    }

    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    for (const node of path) {
      if (!(node instanceof HTMLElement)) continue;
      const attr =
        node.getAttribute('time') ??
        node.getAttribute('data-time') ??
        node.getAttribute('data-timestamp') ??
        node.getAttribute('data-start');
      if (attr !== null) {
        const parsed = parseFloat(attr);
        if (Number.isFinite(parsed)) return parsed;
      }
    }

    if (event.target instanceof HTMLElement) {
      const lineEl = event.target.closest('[time], [data-time], [data-timestamp], [data-start]');
      const attr =
        lineEl?.getAttribute('time') ??
        lineEl?.getAttribute('data-time') ??
        lineEl?.getAttribute('data-timestamp') ??
        lineEl?.getAttribute('data-start') ??
        null;
      if (attr !== null) {
        const parsed = parseFloat(attr);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  } else if (event && typeof event === 'object' && 'time' in event) {
    const raw = (event as { time: unknown }).time;
    const parsed = typeof raw === 'number' ? raw : parseFloat(String(raw));
    if (Number.isFinite(parsed)) return parsed;
  }

  return null;
}

@Component({
  selector: 'app-lyrics-stage',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideMusic],
  templateUrl: './lyrics-stage.html',
  styleUrl: './lyrics-stage.scss',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class LyricsStage {
  protected readonly size = inject(LyricsSizeService);
  protected readonly colors = inject(LyricsColorService);
  protected readonly lyricDisplay = inject(LyricsDisplayService);

  readonly coverUrl = input<string | null>(null);
  readonly coverAlt = input('Current album cover');
  readonly lyrics = input<Lyric[] | null>(null);
  readonly lyricsLoading = input(false);
  readonly processing = input(false);
  readonly processingProgress = input(0);
  readonly hideArt = input(false);
  readonly currentTime = input(0);
  readonly playing = input(false);
  readonly fullscreen = input(false);
  readonly collapsed = input(false);
  readonly effectiveSemitones = input(0);
  readonly compact = input(false);
  readonly songKey = input('');

  readonly lyricSeek = output<number>();

  readonly hasLyrics = computed(() => (this.lyrics()?.length ?? 0) > 0);
  readonly displayLyrics = computed(() =>
    lyricsForDisplay(
      this.lyrics(),
      this.lyricDisplay.mode(),
      this.lyricDisplay.transliteratedLines(),
    ),
  );

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    let observed: BraccatoLyricsElement | null = null;
    let stopObserving: (() => void) | null = null;

    const onLyricsLoaded = (event: Event): void => {
      if (!(event.target instanceof HTMLElement) || event.target.tagName !== 'BRACCATO-LYRICS') return;
      const element = event.target as BraccatoLyricsElement;
      const now = this.currentTime();
      const options = element.tickOptions;
      element.tickOptions = { ...options, smoothScroll: false };
      if (now <= 0.05) element.scrollTop = 0;
      element.currentTime = now;
      element.tickOptions = options;
      element.renderer?.scheduleLyricPositionUpdate(
        () => element.isConnected,
        () => {
          if (element.isConnected) element.currentTime = this.currentTime();
        },
      );
      if (element !== observed) {
        stopObserving?.();
        observed = element;
        stopObserving = stabilizeLyricsLayout(element);
      }
    };

    host.addEventListener('braccato:lyrics-loaded', onLyricsLoaded);
    inject(DestroyRef).onDestroy(() => {
      host.removeEventListener('braccato:lyrics-loaded', onLyricsLoaded);
      stopObserving?.();
    });

    effect(() => this.lyricDisplay.prepareLyrics(this.lyrics(), this.lyricDisplay.mode()));

    // Extract album palette only on the main stage; compact MiniLyrics reuses the shared service state.
    effect((onCleanup) => {
      if (this.compact()) return;
      const cover = this.coverUrl();
      const isDuet =
        this.lyrics()?.some(
          (line) => line.agent === 'v2' || line.agent === 'v3' || line.agent === 'v1000',
        ) ?? false;
      this.colors.automatic.set(['#f8f8f8', '#f8f8f8']);
      this.colors.automaticUsesCustom.set(isDuet);
      this.colors.automaticInactiveColors.set(['#f8f8f8', '#f8f8f8']);
      this.colors.automaticInactiveOpacities.set([0.4, 0.4, 0.4]);
      if (!cover) return;

      let cancelled = false;
      let idleHandle: number | null = null;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const idleWin = typeof window !== 'undefined' ? (window as IdleWindow) : null;

      const image = new Image();
      image.crossOrigin = 'anonymous';
      image.decoding = 'async';
      image.onload = () => {
        if (cancelled) return;
        const extract = (): void => {
          idleHandle = null;
          fallbackTimer = null;
          if (cancelled) return;
          try {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 64;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (!context) throw new Error('Canvas is unavailable');
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            const palette = paletteFromCanvas(canvas, isDuet);
            this.colors.automatic.set(palette.colors);
            this.colors.automaticInactiveColors.set(palette.inactiveColors);
            this.colors.automaticInactiveOpacities.set(palette.inactiveOpacities);
            this.colors.automaticUsesCustom.set(palette.useCustomColors);
          } catch (error) {
            console.warn('Could not extract album lyric colors:', error);
          }
        };

        if (idleWin?.requestIdleCallback) {
          idleHandle = idleWin.requestIdleCallback(extract, { timeout: 350 });
        } else {
          fallbackTimer = setTimeout(extract, 120);
        }
      };
      image.onerror = () => {
        if (!cancelled) console.warn('Could not load album cover for lyric colors:', cover);
      };
      const sampleUrl = new URL(sizedImageUrl(cover, 128) ?? cover, document.baseURI);
      if (sampleUrl.protocol === 'http:' || sampleUrl.protocol === 'https:') {
        if (
          sampleUrl.pathname.includes('/media/') ||
          sampleUrl.pathname.includes('/media-roots/') ||
          sampleUrl.pathname.includes('/api/artists/photo/')
        ) {
          sampleUrl.searchParams.set('w', '128');
        }
        sampleUrl.searchParams.set('kanta-palette', '1');
      }
      image.src = sampleUrl.href;
      onCleanup(() => {
        cancelled = true;
        image.onload = null;
        image.onerror = null;
        if (idleHandle !== null && idleWin?.cancelIdleCallback) {
          idleWin.cancelIdleCallback(idleHandle);
        }
        if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      });
    });
  }

  onStageClick(event: Event): void {
    if (this.compact()) return;
    const timestamp = extractTimestampFromEvent(event);
    if (timestamp !== null) {
      this.lyricSeek.emit(timestamp);
    }
  }
}