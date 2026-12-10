import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { LucideRotateCcw, LucideSparkles, LucideTimer } from '@lucide/angular';

import { PopupPanel } from '../../../../shared/ui/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';

@Component({
  selector: 'app-lyrics-timing-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PopupPanel, Tooltip, LucideRotateCcw, LucideSparkles, LucideTimer],
  templateUrl: './lyrics-timing-control.html',
  styleUrl: './lyrics-timing-control.scss',
})
export class LyricsTimingControl {
  private readonly destroyRef = inject(DestroyRef);
  private readonly triggerValueEl = viewChild<ElementRef<HTMLElement>>('triggerValueEl');

  readonly offsetMs = input.required<number>();
  readonly maxOffsetMs = input(10_000);
  readonly disabled = input(false);
  readonly autoSyncing = input(false);
  readonly adjust = output<number>();
  readonly offsetChange = output<number>();
  readonly save = output<void>();
  readonly reset = output<void>();
  readonly autoSync = output<void>();

  private previousSeconds: number | null = null;
  private valueAnim: Animation | null = null;

  readonly offsetSeconds = computed(() => Math.round(this.offsetMs() / 100) / 10);

  readonly triggerLabel = computed<string | null>(() => {
    const sec = this.offsetSeconds();
    if (sec === 0) return null;
    const abs = Math.abs(sec);
    const formatted = Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
    return `${sec > 0 ? '+' : '−'}${formatted}s`;
  });

  readonly statusLabel = computed(() => {
    const sec = this.offsetSeconds();
    if (sec > 0) return `+${sec.toFixed(1)}s · Later`;
    if (sec < 0) return `−${Math.abs(sec).toFixed(1)}s · Earlier`;
    return 'In sync';
  });

  constructor() {
    effect(() => {
      const next = this.offsetSeconds();
      untracked(() => {
        const prev = this.previousSeconds;
        this.previousSeconds = next;
        if (prev === null || prev === next) return;
        this.animateValueSwap(next > prev ? 1 : -1);
      });
    });

    this.destroyRef.onDestroy(() => {
      this.valueAnim?.cancel();
      this.valueAnim = null;
    });
  }

  updateOffset(event: Event): void {
    const seconds = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(seconds)) {
      this.offsetChange.emit(seconds);
    }
  }

  private animateValueSwap(direction: 1 | -1): void {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const el = this.triggerValueEl()?.nativeElement;
    if (!el || !el.isConnected || el.offsetParent === null) return;

    this.valueAnim?.cancel();
    this.valueAnim = el.animate(
      [
        { opacity: 0, transform: `translate3d(0, ${direction * 7}px, 0) scale(0.86)` },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ],
      { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }
}