import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { distinctUntilChanged, map } from 'rxjs';

import { QueueService } from '../../../core/catalog/queue.service';
import { songCover } from '../../../core/catalog/catalog.service';
import { LyricsColorService } from '../../../core/playback/lyrics-color.service';
import { SongsService } from '../../../core/api/songs.service';
import { sizedImageUrl } from '../../util/image-url';

export interface BackdropNoiseConfig {
  /** Toggle the anti-banding dither grain overlay on or off. */
  enabled: boolean;
  /** Generated noise tile resolution in pixels (128 or 256; 256 hides subtle repeating seams). */
  tileSize: number;
  /** Rendered CSS background-size in px (64 = HiDPI fine, 128 = 1:1, 192–256 = coarser film grain). */
  displaySize: number;
  /** Alpha byte baked into the generated PNG (0–255). Keep ~16–32 and fine-tune with `opacity`. */
  alpha: number;
  /** CSS opacity multiplier (0–1). */
  opacity: number;
  /** CSS mix-blend-mode ('normal' | 'overlay' | 'soft-light'). */
  blendMode: 'normal' | 'overlay' | 'soft-light';
  /** 'triangular' reduces bright/dark speckles for smoother anti-banding; 'uniform' is grittier. */
  distribution: 'triangular' | 'uniform';
  /** Use crisp nearest-neighbor pixels when scaling `displaySize` above `tileSize`. */
  pixelated: boolean;
}

/** Tune the backdrop dither/noise texture from this single config object. */
export const BACKDROP_NOISE_CONFIG: BackdropNoiseConfig = {
  enabled: true,
  tileSize: 256,
  displaySize: 256,
  alpha: 6,
  opacity: 0.24,
  blendMode: 'soft-light',
  distribution: 'triangular',
  pixelated: false,
};

const BACKDROP_SWITCH_STAGGER_MS = 130;

let cachedDitherKey = '';
let cachedDitherTileCss: string | null = null;

function getDitherTileCss(config: BackdropNoiseConfig): string | null {
  if (!config.enabled || typeof document === 'undefined') return null;

  const size = Math.max(16, Math.min(512, Math.round(config.tileSize)));
  const alpha = Math.max(0, Math.min(255, Math.round(config.alpha)));
  if (alpha === 0) return null;

  const key = `${size}|${alpha}|${config.distribution}`;
  if (cachedDitherKey === key) return cachedDitherTileCss;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const img = ctx.createImageData(size, size);
    const data = img.data;
    const triangular = config.distribution === 'triangular';
    let seed = 0x9e3779b9;

    for (let i = 0; i < data.length; i += 4) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const r1 = (seed >>> 24) & 0xff;
      let v = r1;
      if (triangular) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        const r2 = (seed >>> 24) & 0xff;
        v = (r1 + r2) >> 1;
      }
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = alpha;
    }

    ctx.putImageData(img, 0, 0);
    cachedDitherKey = key;
    cachedDitherTileCss = `url(${canvas.toDataURL('image/png')})`;
    return cachedDitherTileCss;
  } catch {
    cachedDitherKey = key;
    cachedDitherTileCss = null;
    return null;
  }
}

function withCorsParam(url: string): string {
  if (/^(?:data:|blob:)/i.test(url)) return url;
  return url.includes('?') ? `${url}&cors=1` : `${url}?cors=1`;
}

@Component({
  selector: 'app-backdrop',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="ambient-layer" [class.is-hidden]="hasImage()" aria-hidden="true"></div>
    @if (slotAUrl(); as urlA) {
      <img
        class="layer"
        [class.active]="activeSlot() === 0 && hasImage()"
        [class.is-css-blur]="slotAFallbackCss()"
        [src]="urlA"
        alt=""
        decoding="async"
        aria-hidden="true"
      />
    }
    @if (slotBUrl(); as urlB) {
      <img
        class="layer"
        [class.active]="activeSlot() === 1 && hasImage()"
        [class.is-css-blur]="slotBFallbackCss()"
        [src]="urlB"
        alt=""
        decoding="async"
        aria-hidden="true"
      />
    }
    <div class="scrim"></div>
    @if (noiseConfig.enabled && ditherTileCss) {
      <div
        class="dither-grain"
        [style.background-image]="ditherTileCss"
        [style.background-size]="noiseConfig.displaySize + 'px ' + noiseConfig.displaySize + 'px'"
        [style.opacity]="noiseConfig.opacity"
        [style.mix-blend-mode]="noiseConfig.blendMode"
        [style.image-rendering]="noiseConfig.pixelated ? 'pixelated' : null"
        aria-hidden="true"
      ></div>
    }
  `,
  styleUrl: './backdrop.scss',
})
export class Backdrop {
  private readonly songs = inject(SongsService);
  private readonly lyricsColors = inject(LyricsColorService);

  readonly noiseConfig = BACKDROP_NOISE_CONFIG;
  readonly ditherTileCss = getDitherTileCss(this.noiseConfig);

  private readonly karaokeQueue = toSignal(
    inject(QueueService).queue$.pipe(
      map((snapshot) => snapshot.karaoke_queue),
      distinctUntilChanged(
        (a, b) =>
          a.length === b.length &&
          a.every((item, i) => item.task_id === b[i].task_id && item.cover_url === b[i].cover_url),
      ),
    ),
    { initialValue: [] },
  );

  readonly activeSlot = signal<0 | 1>(0);
  readonly hasImage = signal(false);
  readonly slotAUrl = signal<string | null>(null);
  readonly slotBUrl = signal<string | null>(null);
  readonly slotAFallbackCss = signal(false);
  readonly slotBFallbackCss = signal(false);

  private lastRenderedUrl: string | null = null;

  readonly coverUrl = computed(() => {
    const queue = this.karaokeQueue();
    if (!queue.length) return null;
    const song = this.songs.currentSong();
    const songRaw = song ? songCover(song) : null;
    if (songRaw) return sizedImageUrl(songRaw, 128);

    const taskId = this.songs.currentQueueTaskId();
    const current = taskId ? queue.find((item) => item.task_id === taskId) : null;
    const raw =
      current?.cover_url ??
      queue.find((item) => item.cover_url)?.cover_url ??
      null;
    return sizedImageUrl(raw, 128);
  });

  constructor() {
    effect((onCleanup) => {
      const url = this.coverUrl();

      if (!url) {
        untracked(() => {
          this.lastRenderedUrl = null;
          this.hasImage.set(false);
          this.lyricsColors.clearAlbumAccents();
        });
        return;
      }

      const alreadyShowing = untracked(() => this.hasImage());
      if (url === this.lastRenderedUrl && alreadyShowing) return;

      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let activeImg: HTMLImageElement | null = null;

      const loadImage = (withCors: boolean): void => {
        if (cancelled) return;
        const img = new Image();
        activeImg = img;
        img.decoding = 'async';
        if (withCors) img.crossOrigin = 'anonymous';

        img.onload = () => {
          if (cancelled) return;
          const targetSlot: 0 | 1 = untracked(() =>
            this.hasImage() ? (this.activeSlot() === 0 ? 1 : 0) : 0,
          );
          const dataUrl = withCors ? this.paintBlurredDataUrl(img) : null;
          if (withCors) this.extractAlbumColors(img);
          const resolvedSrc = dataUrl ?? url;
          const useCssBlur = dataUrl === null;
          if (targetSlot === 0) {
            this.slotAFallbackCss.set(useCssBlur);
            this.slotAUrl.set(resolvedSrc);
          } else {
            this.slotBFallbackCss.set(useCssBlur);
            this.slotBUrl.set(resolvedSrc);
          }
          this.lastRenderedUrl = url;
          this.activeSlot.set(targetSlot);
          this.hasImage.set(true);
        };

        img.onerror = () => {
          if (cancelled) return;
          if (withCors) {
            loadImage(false);
          }
        };

        img.src = withCors ? withCorsParam(url) : url;
      };

      if (alreadyShowing) {
        timer = setTimeout(() => {
          timer = null;
          loadImage(true);
        }, BACKDROP_SWITCH_STAGGER_MS);
      } else {
        loadImage(true);
      }

      onCleanup(() => {
        cancelled = true;
        if (timer) clearTimeout(timer);
        if (activeImg) {
          activeImg.onload = null;
          activeImg.onerror = null;
        }
      });
    });
  }

  private extractAlbumColors(img: HTMLImageElement): void {
    let sample: HTMLCanvasElement | null = null;
    try {
      sample = document.createElement('canvas');
      sample.width = 64;
      sample.height = 64;
      const ctx = sample.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, 64, 64);
      const isDuet = untracked(() => this.songs.currentSong()?.is_duet === true);
      this.lyricsColors.extractFromCanvas(sample, isDuet);
    } catch {
      // Ignore tainted canvas / decode errors gracefully.
    } finally {
      if (sample) {
        sample.width = 0;
        sample.height = 0;
      }
    }
  }

  /**
   * Produces the exact original 320x180 `#2a3033` + `blur(24px) brightness(0.65) saturate(0.88)`
   * backdrop as a short-lived JPEG data URL (avoids persistent GPU canvas layers while preserving
   * exact blur and lyric contrast).
   */
  private paintBlurredDataUrl(img: HTMLImageElement): string | null {
    let canvas: HTMLCanvasElement | null = null;
    let tiny: HTMLCanvasElement | null = null;
    try {
      canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;

      const w = canvas.width;
      const h = canvas.height;
      const overscan = 1.32;
      const imgAspect = (img.naturalWidth || 1) / (img.naturalHeight || 1);
      const boxAspect = w / h;

      let drawW = w * overscan;
      let drawH = h * overscan;
      if (imgAspect > boxAspect) {
        drawW = drawH * imgAspect;
      } else {
        drawH = drawW / imgAspect;
      }
      const dx = (w - drawW) / 2;
      const dy = (h - drawH) / 2;

      ctx.save();
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#2a3033';
      ctx.fillRect(0, 0, w, h);

      const supportsFilter = typeof (ctx as { filter?: unknown }).filter === 'string';
      if (supportsFilter) {
        ctx.filter = 'blur(24px) brightness(0.65) saturate(0.88)';
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, dx, dy, drawW, drawH);
      } else {
        tiny = document.createElement('canvas');
        tiny.width = 24;
        tiny.height = 14;
        const tctx = tiny.getContext('2d', { willReadFrequently: true });
        if (tctx) {
          tctx.imageSmoothingEnabled = true;
          tctx.imageSmoothingQuality = 'high';
          tctx.drawImage(img, 0, 0, 24, 14);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.globalAlpha = 0.68;
          ctx.drawImage(tiny, -18, -12, w + 36, h + 24);
        } else {
          ctx.globalAlpha = 0.65;
          ctx.drawImage(img, dx, dy, drawW, drawH);
        }
      }
      ctx.restore();

      return canvas.toDataURL('image/jpeg', 0.9);
    } catch {
      return null;
    } finally {
      if (tiny) {
        tiny.width = 0;
        tiny.height = 0;
      }
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  }
}