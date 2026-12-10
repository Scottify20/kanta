import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  untracked,
  viewChild,
} from '@angular/core';
import { LucideGauge, LucideRotateCcw } from '@lucide/angular';

import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import type { SongManifest } from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';

const AUDIO_QUICK_STEPS: readonly number[] = [0.85, 0.9, 1, 1.1, 1.15];
const MIDI_QUICK_STEPS: readonly number[] = [0.75, 0.85, 1, 1.15, 1.25];

function formatTempoMultiplier(rate: number): string {
  const rounded = Math.round(rate * 100) / 100;
  const text = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(2).replace(/0$/, '');
  return `${text}×`;
}

@Component({
  selector: 'app-tempo-adjustment-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PopupPanel, Tooltip, LucideGauge, LucideRotateCcw],
  templateUrl: './tempo-adjustment-control.html',
  styleUrl: './tempo-adjustment-control.scss',
})
export class TempoAdjustmentControl {
  readonly audioPlayer = inject(AudioPlayerService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly triggerValueEl = viewChild<ElementRef<HTMLElement>>('triggerValueEl');
  private previousTempo: number | null = null;
  private valueAnim: Animation | null = null;

  readonly song = input<SongManifest | null>(null);

  readonly isMidi = computed(() => this.audioPlayer.playbackMode() === 'midi');
  readonly disabled = computed(() => !this.audioPlayer.canAdjustTempo());
  readonly isModified = computed(() => Math.abs(this.audioPlayer.tempo() - 1) >= 0.005);

  readonly quickSteps = computed(() => (this.isMidi() ? MIDI_QUICK_STEPS : AUDIO_QUICK_STEPS));

  readonly tempoLabel = computed(() => formatTempoMultiplier(this.audioPlayer.tempo()));
  readonly triggerLabel = this.tempoLabel;
  readonly minLabel = computed(() => formatTempoMultiplier(this.audioPlayer.minTempo()));
  readonly maxLabel = computed(() => formatTempoMultiplier(this.audioPlayer.maxTempo()));

  readonly triggerTooltip = computed(() => {
    if (this.disabled()) return 'Tempo unavailable on direct fallback audio';
    const bpm = this.adjustedBpm();
    if (bpm !== null && this.isModified()) {
      return `Tempo · ${this.tempoLabel()} (${bpm} BPM)`;
    }
    return this.isModified() ? `Tempo · ${this.tempoLabel()}` : 'Tempo & speed';
  });

  readonly modeSubtitle = computed(() => {
    if (this.isMidi()) return 'MIDI · Native speed';
    if (this.disabled()) return 'Unavailable on fallback audio';
    return 'Studio · Pitch-locked';
  });

  readonly adjustedBpm = computed<number | null>(() => {
    const base = this.song()?.bpm;
    if (typeof base !== 'number' || !Number.isFinite(base) || base <= 0) return null;
    return Math.round(base * this.audioPlayer.tempo());
  });

  readonly bpmTransition = computed<string | null>(() => {
    const base = this.song()?.bpm;
    const next = this.adjustedBpm();
    if (typeof base !== 'number' || !Number.isFinite(base) || base <= 0 || next === null) {
      return null;
    }
    return `${Math.round(base)} → ${next} BPM`;
  });

  constructor() {
    effect(() => {
      const next = this.audioPlayer.tempo();
      untracked(() => {
        const prev = this.previousTempo;
        this.previousTempo = next;
        if (prev === null || prev === next) return;
        this.animateValueSwap(next > prev ? 1 : -1);
      });
    });

    this.destroyRef.onDestroy(() => {
      this.valueAnim?.cancel();
      this.valueAnim = null;
    });
  }

  formatStepLabel(step: number): string {
    return formatTempoMultiplier(step);
  }

  isStepSelected(step: number): boolean {
    return Math.abs(this.audioPlayer.tempo() - step) < 0.005;
  }

  updateTempo(event: Event): void {
    this.handleTempoChange(
      this.audioPlayer.setTempo(Number((event.target as HTMLInputElement).value)),
    );
  }

  setTempo(rate: number): void {
    this.handleTempoChange(this.audioPlayer.setTempo(rate));
  }

  resetTempo(): void {
    this.handleTempoChange(this.audioPlayer.setTempo(1));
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

  private handleTempoChange(change: Promise<void>): void {
    void change.catch((error: unknown) => {
      console.error('Could not update playback tempo:', error);
      this.toast.error('Could not adjust the tempo.');
    });
  }
}