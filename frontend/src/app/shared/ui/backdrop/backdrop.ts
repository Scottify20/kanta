import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { distinctUntilChanged, filter, map, startWith } from 'rxjs';

import { QueueService } from '../../../core/catalog/queue.service';
import { AudioPlayerService } from '../../../core/audio/audio-player.service';
import { LayoutService } from '../../../core/shell/layout.service';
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
  tileSize: 64,
  displaySize: 128,
  alpha: 18,
  opacity: 0.45,
  blendMode: 'overlay',
  distribution: 'triangular',
  pixelated: false,
};

const BACKDROP_SWITCH_STAGGER_MS = 130;
/** ~12 FPS on a 480x270 buffer eliminates bilinear grid artifacts while keeping iGPU load minimal. */
const AMBIENT_FRAME_INTERVAL_MS = 84;

interface AmbientBlobDef {
  baseX: number;
  baseY: number;
  radius: number;
  dx1: number;
  dy1: number;
  dx2: number;
  dy2: number;
  s0: number;
  s1: number;
  s2: number;
  periodMs: number;
  stops: readonly [number, string][];
}

const AMBIENT_BLOBS: readonly AmbientBlobDef[] = [
  {
    baseX: 0.18,
    baseY: 0.22,
    radius: 0.48,
    dx1: 0.14,
    dy1: 0.09,
    dx2: 0.06,
    dy2: 0.18,
    s0: 1.0,
    s1: 1.1,
    s2: 0.95,
    periodMs: 22_000,
    stops: [
      [0, 'rgba(118, 168, 255, 0.34)'],
      [0.2, 'rgba(106, 152, 250, 0.25)'],
      [0.4, 'rgba(92, 134, 244, 0.14)'],
      [0.6, 'rgba(68, 102, 206, 0.05)'],
      [0.78, 'rgba(68, 102, 206, 0.012)'],
      [1, 'rgba(68, 102, 206, 0)'],
    ],
  },
  {
    baseX: 0.84,
    baseY: 0.82,
    radius: 0.45,
    dx1: -0.15,
    dy1: -0.1,
    dx2: -0.07,
    dy2: -0.2,
    s0: 1.0,
    s1: 1.12,
    s2: 0.96,
    periodMs: 26_000,
    stops: [
      [0, 'rgba(255, 128, 174, 0.28)'],
      [0.2, 'rgba(238, 110, 168, 0.2)'],
      [0.4, 'rgba(218, 94, 162, 0.11)'],
      [0.6, 'rgba(164, 68, 144, 0.038)'],
      [0.78, 'rgba(164, 68, 144, 0.01)'],
      [1, 'rgba(164, 68, 144, 0)'],
    ],
  },
  {
    baseX: 0.72,
    baseY: 0.34,
    radius: 0.4,
    dx1: -0.12,
    dy1: 0.14,
    dx2: -0.22,
    dy2: 0.04,
    s0: 1.04,
    s1: 0.92,
    s2: 1.08,
    periodMs: 29_000,
    stops: [
      [0, 'rgba(158, 126, 255, 0.26)'],
      [0.2, 'rgba(142, 112, 244, 0.18)'],
      [0.4, 'rgba(124, 96, 232, 0.095)'],
      [0.62, 'rgba(94, 72, 194, 0.03)'],
      [0.8, 'rgba(94, 72, 194, 0.008)'],
      [1, 'rgba(94, 72, 194, 0)'],
    ],
  },
  {
    baseX: 0.28,
    baseY: 0.88,
    radius: 0.38,
    dx1: 0.16,
    dy1: -0.12,
    dx2: 0.24,
    dy2: -0.04,
    s0: 0.96,
    s1: 1.1,
    s2: 1.0,
    periodMs: 24_000,
    stops: [
      [0, 'rgba(88, 208, 224, 0.22)'],
      [0.2, 'rgba(74, 186, 212, 0.15)'],
      [0.4, 'rgba(60, 166, 198, 0.08)'],
      [0.62, 'rgba(42, 122, 162, 0.025)'],
      [0.8, 'rgba(42, 122, 162, 0.006)'],
      [1, 'rgba(42, 122, 162, 0)'],
    ],
  },
];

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
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const r1 = (seed >>> 24) & 0xff;
      let v = r1;
      if (triangular) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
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

function easeInOutSine(t: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
}

function interpKeyframes(t: number, v0: number, v1: number, v2: number): number {
  if (t <= 0.5) {
    const u = easeInOutSine(t * 2);
    return v0 + (v1 - v0) * u;
  }
  const u = easeInOutSine((t - 0.5) * 2);
  return v1 + (v2 - v1) * u;
}

function withCorsParam(url: string): string {
  if (/^(?:data:|blob:)/i.test(url)) return url;
  return url.includes('?') ? `${url}&cors=1` : `${url}?cors=1`;
}

@Component({
  selector: 'app-backdrop',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <canvas
      #ambientCanvas
      class="ambient-layer"
      [class.is-hidden]="hasImage()"
      width="480"
      height="270"
      aria-hidden="true"
    ></canvas>
    <canvas #canvasA class="layer" [class.active]="activeSlot() === 0 && hasImage()" width="320" height="180"></canvas>
    <canvas #canvasB class="layer" [class.active]="activeSlot() === 1 && hasImage()" width="320" height="180"></canvas>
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
  private readonly layout = inject(LayoutService);
  protected readonly audioPlayer = inject(AudioPlayerService);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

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

  private readonly onPlayerRoute = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
      startWith(this.router.url),
      map(
        (url) =>
          (this.router.parseUrl(url).root.children['primary']?.segments.length ?? 0) === 0,
      ),
      distinctUntilChanged(),
    ),
    { initialValue: true },
  );

  private readonly pageVisible = signal(
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );
  private readonly reducedMotion =
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  private readonly ambientCanvas = viewChild<ElementRef<HTMLCanvasElement>>('ambientCanvas');
  private readonly canvasA = viewChild<ElementRef<HTMLCanvasElement>>('canvasA');
  private readonly canvasB = viewChild<ElementRef<HTMLCanvasElement>>('canvasB');

  readonly activeSlot = signal<0 | 1>(0);
  readonly hasImage = signal(false);

  /** Only animate the aurora when idle on the Player stage with no album art, tab visible, and Reduced Glass off. */
  private readonly shouldAnimateAmbient = computed(
    () =>
      !this.hasImage() &&
      !this.audioPlayer.isPlaying() &&
      !this.layout.reducedGlass() &&
      this.pageVisible() &&
      this.onPlayerRoute() &&
      !this.reducedMotion,
  );

  private lastRenderedUrl: string | null = null;
  private ambientRafId: number | null = null;
  private ambientElapsedMs = 0;
  private ambientLastFramePerf = 0;
  private ambientDrawnOnce = false;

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
    const onVisChange = (): void => {
      const visible = this.document.visibilityState !== 'hidden';
      if (visible !== this.pageVisible()) {
        this.ngZone.run(() => this.pageVisible.set(visible));
      }
    };
    this.ngZone.runOutsideAngular(() => {
      this.document.addEventListener('visibilitychange', onVisChange);
    });
    this.destroyRef.onDestroy(() => {
      this.stopAmbientLoop();
      this.document.removeEventListener('visibilitychange', onVisChange);
    });

    effect(() => {
      const canvas = this.ambientCanvas()?.nativeElement;
      const animate = this.shouldAnimateAmbient();
      if (!canvas) return;

      untracked(() => {
        if (!this.ambientDrawnOnce) {
          this.ambientDrawnOnce = true;
          this.paintAmbientFrame(canvas, this.ambientElapsedMs);
        }
        if (animate) {
          this.startAmbientLoop(canvas);
        } else {
          this.stopAmbientLoop();
        }
      });
    });

    effect((onCleanup) => {
      const url = this.coverUrl();
      const elA = this.canvasA()?.nativeElement;
      const elB = this.canvasB()?.nativeElement;
      if (!elA || !elB) return;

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
          const targetCanvas = targetSlot === 0 ? elA : elB;
          this.paintBlurred(targetCanvas, img);
          if (withCors) this.extractAlbumColors(img);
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

  private startAmbientLoop(canvas: HTMLCanvasElement): void {
    if (this.ambientRafId !== null) return;
    this.ambientLastFramePerf = performance.now();
    this.ngZone.runOutsideAngular(() => {
      const tick = (now: number): void => {
        this.ambientRafId = requestAnimationFrame(tick);
        const dt = now - this.ambientLastFramePerf;
        if (dt < AMBIENT_FRAME_INTERVAL_MS) return;
        this.ambientLastFramePerf = now;
        this.ambientElapsedMs += Math.min(dt, 250);
        this.paintAmbientFrame(canvas, this.ambientElapsedMs);
      };
      this.ambientRafId = requestAnimationFrame(tick);
    });
  }

  private stopAmbientLoop(): void {
    if (this.ambientRafId !== null) {
      cancelAnimationFrame(this.ambientRafId);
      this.ambientRafId = null;
    }
  }

  private paintAmbientFrame(canvas: HTMLCanvasElement, elapsedMs: number): void {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const vmax = Math.max(w, h);

    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#0f131b';
    ctx.fillRect(0, 0, w, h);

    const baseGrad = ctx.createRadialGradient(
      w * 0.5,
      h * 0.44,
      0,
      w * 0.5,
      h * 0.44,
      vmax * 0.62,
    );
    baseGrad.addColorStop(0, 'rgba(30, 38, 56, 0.58)');
    baseGrad.addColorStop(0.55, 'rgba(21, 27, 40, 0.78)');
    baseGrad.addColorStop(1, 'rgba(15, 19, 27, 0.94)');
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, w, h);

    ctx.globalCompositeOperation = 'lighter';
    for (const blob of AMBIENT_BLOBS) {
      const cycle = (elapsedMs / blob.periodMs) % 2;
      const t = cycle <= 1 ? cycle : 2 - cycle;

      const cx = (blob.baseX + interpKeyframes(t, 0, blob.dx1, blob.dx2)) * w;
      const cy = (blob.baseY + interpKeyframes(t, 0, blob.dy1, blob.dy2)) * h;
      const scale = interpKeyframes(t, blob.s0, blob.s1, blob.s2);
      const r = blob.radius * vmax * scale;

      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      for (const [stop, color] of blob.stops) {
        grad.addColorStop(stop, color);
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  private extractAlbumColors(img: HTMLImageElement): void {
    try {
      const sample = document.createElement('canvas');
      sample.width = 64;
      sample.height = 64;
      const ctx = sample.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, 64, 64);
      const isDuet = untracked(() => this.songs.currentSong()?.is_duet === true);
      this.lyricsColors.extractFromCanvas(sample, isDuet);
    } catch {
      // Ignore tainted canvas / decode errors gracefully.
    }
  }

  private paintBlurred(canvas: HTMLCanvasElement, img: HTMLImageElement): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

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
      const tiny = document.createElement('canvas');
      tiny.width = 24;
      tiny.height = 14;
      const tctx = tiny.getContext('2d');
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
  }
}