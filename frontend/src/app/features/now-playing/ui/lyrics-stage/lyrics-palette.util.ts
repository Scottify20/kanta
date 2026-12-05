import type { LyricsColorService } from '../../../../shared/services/lyrics-color.service';
import { sizedImageUrl } from '../../../../shared/util/image-url';

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

/**
 * Extracts album artwork accents onto `LyricsColorService` during browser idle time.
 * Returns a cleanup callback suitable for Angular `effect(onCleanup)`.
 */
export function scheduleAlbumPaletteExtraction(
  cover: string | null,
  isDuet: boolean,
  colors: LyricsColorService,
): () => void {
  colors.automatic.set(['#f8f8f8', '#f8f8f8']);
  colors.automaticUsesCustom.set(isDuet);
  colors.automaticInactiveColors.set(['#f8f8f8', '#f8f8f8']);
  colors.automaticInactiveOpacities.set([0.4, 0.4, 0.4]);

  if (!cover) return () => undefined;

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
        colors.extractFromCanvas(canvas, isDuet);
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

  return () => {
    cancelled = true;
    image.onload = null;
    image.onerror = null;
    if (idleHandle !== null && idleWin?.cancelIdleCallback) {
      idleWin.cancelIdleCallback(idleHandle);
    }
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
  };
}