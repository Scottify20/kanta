import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { distinctUntilChanged, map } from 'rxjs';

import { QueueService } from '../../../features/queue/data-access/queue.service';
import { AudioPlayerService } from '../../services/audio-player.service';
import { LyricsColorService } from '../../services/lyrics-color.service';
import { SongsService } from '../../services/songs.service';
import { songCover } from '../../services/library.service';
import { sizedImageUrl } from '../../util/image-url';

const BACKDROP_SWITCH_STAGGER_MS = 130;

function withCorsParam(url: string): string {
  if (/^(?:data:|blob:)/i.test(url)) return url;
  return url.includes('?') ? `${url}&cors=1` : `${url}?cors=1`;
}

@Component({
  selector: 'app-backdrop',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="ambient-layer"
      [class.is-hidden]="hasImage()"
      [class.is-paused]="audioPlayer.isPlaying()"
      aria-hidden="true"
    >
      <span class="ambient-blob blob-1"></span>
      <span class="ambient-blob blob-2"></span>
      <span class="ambient-blob blob-3"></span>
      <span class="ambient-blob blob-4"></span>
    </div>
    <canvas #canvasA class="layer" [class.active]="activeSlot() === 0 && hasImage()" width="160" height="90"></canvas>
    <canvas #canvasB class="layer" [class.active]="activeSlot() === 1 && hasImage()" width="160" height="90"></canvas>
    <div class="scrim"></div>
  `,
  styleUrl: './backdrop.scss',
})
export class Backdrop {
  private readonly songs = inject(SongsService);
  private readonly lyricsColors = inject(LyricsColorService);
  protected readonly audioPlayer = inject(AudioPlayerService);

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

  private readonly canvasA = viewChild<ElementRef<HTMLCanvasElement>>('canvasA');
  private readonly canvasB = viewChild<ElementRef<HTMLCanvasElement>>('canvasB');

  readonly activeSlot = signal<0 | 1>(0);
  readonly hasImage = signal(false);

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
      ctx.filter = 'blur(12px) brightness(0.65) saturate(0.88)';
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, dx, dy, drawW, drawH);
    } else {
      const tiny = document.createElement('canvas');
      tiny.width = 16;
      tiny.height = 9;
      const tctx = tiny.getContext('2d');
      if (tctx) {
        tctx.imageSmoothingEnabled = true;
        tctx.imageSmoothingQuality = 'high';
        tctx.drawImage(img, 0, 0, 16, 9);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.globalAlpha = 0.68;
        ctx.drawImage(tiny, -12, -8, w + 24, h + 16);
      } else {
        ctx.globalAlpha = 0.65;
        ctx.drawImage(img, dx, dy, drawW, drawH);
      }
    }
    ctx.restore();
  }
}