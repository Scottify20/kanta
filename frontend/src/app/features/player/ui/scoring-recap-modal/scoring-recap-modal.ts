import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  NgZone,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import {
  LucideActivity,
  LucideClock,
  LucideMusic,
  LucidePause,
  LucidePlay,
  LucideRepeat,
  LucideRotateCcw,
  LucideSkipForward,
  LucideSparkles,
  LucideTarget,
  LucideTrophy,
  LucideX,
} from '@lucide/angular';

import type { PerformanceRecap } from '../../../../core/audio/pitch-scoring.util';
import { ModalShell } from '../../../../shared/ui/modal-shell/modal-shell';

interface SubMetricRow {
  id: 'pitch' | 'tone' | 'timing' | 'dynamics';
  label: string;
  value: number;
  tag: string;
  color: string;
  colorEnd: string;
  delayMs: number;
}

const RING_RADIUS = 56;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const SCORE_COUNT_DURATION_MS = 850;
const TICK_ANGLES = Array.from({ length: 24 }, (_, i) => i * 15);

function formatTime(ms: number): string {
  const whole = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function metricTag(value: number): string {
  if (value >= 92) return 'Spot on';
  if (value >= 80) return 'Solid';
  if (value >= 65) return 'Good';
  return 'Growing';
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

@Component({
  selector: 'app-scoring-recap-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ModalShell,
    LucideActivity,
    LucideClock,
    LucideMusic,
    LucidePause,
    LucidePlay,
    LucideRepeat,
    LucideRotateCcw,
    LucideSkipForward,
    LucideSparkles,
    LucideTarget,
    LucideTrophy,
    LucideX,
  ],
  templateUrl: './scoring-recap-modal.html',
  styleUrl: './scoring-recap-modal.scss',
})
export class ScoringRecapModal {
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly recap = input<PerformanceRecap | null>(null);
  readonly countdownSec = input<number | null>(null);
  readonly countdownTotalSec = input<number | null>(null);
  readonly countdownPaused = input<boolean>(false);

  readonly dismiss = output<void>();
  readonly advanceNext = output<void>();
  readonly singAgain = output<void>();
  readonly loopHardest = output<void>();
  readonly togglePauseCountdown = output<void>();

  readonly ringCircumference = RING_CIRCUMFERENCE;
  readonly tickAngles = TICK_ANGLES;
  readonly displayedScore = signal(0);
  readonly barsRevealed = signal(false);

  private countRafId: number | null = null;
  private revealTimerId: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => this.cancelAnimations());

    effect(() => {
      const r = this.recap();
      this.cancelAnimations();
      if (!r || !r.scorable || r.score === null) {
        this.displayedScore.set(0);
        this.barsRevealed.set(false);
        return;
      }

      const target = Math.max(0, Math.min(100, Math.round(r.score)));
      if (prefersReducedMotion()) {
        this.displayedScore.set(target);
        this.barsRevealed.set(true);
        return;
      }

      this.displayedScore.set(0);
      this.barsRevealed.set(false);

      this.revealTimerId = setTimeout(() => {
        this.revealTimerId = null;
        this.barsRevealed.set(true);
      }, 60);

      const startPerf = performance.now();
      this.ngZone.runOutsideAngular(() => {
        const tick = (now: number): void => {
          const t = Math.min(1, Math.max(0, (now - startPerf) / SCORE_COUNT_DURATION_MS));
          const eased = 1 - Math.pow(1 - t, 3);
          const next = Math.round(target * eased);
          if (next !== this.displayedScore()) {
            this.ngZone.run(() => this.displayedScore.set(next));
          }
          if (t < 1) {
            this.countRafId = requestAnimationFrame(tick);
          } else {
            this.countRafId = null;
            this.ngZone.run(() => this.displayedScore.set(target));
          }
        };
        this.countRafId = requestAnimationFrame(tick);
      });
    });
  }

  readonly ringOffset = computed(() => {
    const r = this.recap();
    if (!r || !r.scorable || r.score === null || !this.barsRevealed()) {
      return RING_CIRCUMFERENCE;
    }
    const clamped = Math.max(0, Math.min(100, r.score));
    return RING_CIRCUMFERENCE * (1 - clamped / 100);
  });

  readonly rankTone = computed(() => {
    const r = this.recap()?.rank;
    if (r === 'S') return '#f5c26b';
    if (r === 'A') return '#66d9a8';
    if (r === 'B') return '#63d2ee';
    if (r === 'C') return '#b6a8f0';
    return '#94a3b8';
  });

  readonly rankToneEnd = computed(() => {
    const r = this.recap()?.rank;
    if (r === 'S') return '#ff9c6e';
    if (r === 'A') return '#5eead4';
    if (r === 'B') return '#60a5fa';
    if (r === 'C') return '#d8b4fe';
    return '#cbd5e1';
  });

  readonly isShowcaseRank = computed(() => {
    const r = this.recap()?.rank;
    return r === 'S' || r === 'A';
  });

  readonly rankHeadline = computed(() => {
    const r = this.recap();
    if (!r || r.score === null) return '';
    if (r.rank === 'S') return 'Encore-worthy performance';
    if (r.rank === 'A') return 'You owned the stage';
    if (r.rank === 'B') return 'Smooth phrasing and tone';
    if (r.rank === 'C') return 'Strong foundation — keep singing';
    return 'Great warmup take';
  });

  readonly bestDeltaLabel = computed(() => {
    const r = this.recap();
    if (!r || r.score === null || r.bestScore === null || r.isNewBest) return null;
    const diff = r.score - r.bestScore;
    if (diff === 0) return 'Tied best';
    return `${diff > 0 ? '+' : ''}${diff} vs best`;
  });

  readonly difficultyLabel = computed(() => {
    const r = this.recap();
    if (!r) return '';
    if (r.difficulty === 'studio') return 'Studio';
    if (r.difficulty === 'standard') return r.strictUnison ? 'Standard · Unison' : 'Standard';
    return 'Casual';
  });

  readonly freeSingLabel = computed(() => {
    const reason = this.recap()?.freeSingReason;
    if (reason === 'key_only_track') {
      return 'Key-only track — melody scoring unavailable on this song.';
    }
    if (reason === 'no_singing_detected') {
      return 'No sustained singing detected on the mic.';
    }
    return 'Not enough high-confidence melody reference to score reliably.';
  });

  readonly subMetricRows = computed<SubMetricRow[]>(() => {
    const m = this.recap()?.subMetrics;
    if (!m) return [];
    const pitch = Math.round(m.pitchAccuracy);
    const tone = Math.round(m.toneStability);
    const timing = Math.round(m.timingPhrasing);
    const dynamics = Math.round(m.dynamicsRange);
    return [
      { id: 'pitch', label: 'Pitch Accuracy', value: pitch, tag: metricTag(pitch), color: '#5eead4', colorEnd: '#4ade80', delayMs: 80 },
      { id: 'tone', label: 'Tone & Stability', value: tone, tag: metricTag(tone), color: '#6fd3e3', colorEnd: '#60a5fa', delayMs: 140 },
      { id: 'timing', label: 'Timing & Phrasing', value: timing, tag: metricTag(timing), color: '#a78bfa', colorEnd: '#d8b4fe', delayMs: 200 },
      { id: 'dynamics', label: 'Dynamics / Range', value: dynamics, tag: metricTag(dynamics), color: '#f5c26b', colorEnd: '#fb923c', delayMs: 260 },
    ];
  });

  readonly hardestPhraseLabel = computed(() => {
    const p = this.recap()?.hardestPhrase;
    if (!p) return '';
    return `${formatTime(p.startMs)}–${formatTime(p.endMs)} · ${p.minNoteLabel}–${p.maxNoteLabel}`;
  });

  private cancelAnimations(): void {
    if (this.countRafId !== null) {
      cancelAnimationFrame(this.countRafId);
      this.countRafId = null;
    }
    if (this.revealTimerId !== null) {
      clearTimeout(this.revealTimerId);
      this.revealTimerId = null;
    }
  }
}
