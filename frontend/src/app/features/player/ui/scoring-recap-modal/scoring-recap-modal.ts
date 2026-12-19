import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import {
  LucideMusic,
  LucidePause,
  LucidePlay,
  LucideRepeat,
  LucideRotateCcw,
  LucideSkipForward,
  LucideSparkles,
  LucideTrophy,
  LucideX,
} from '@lucide/angular';

import type { PerformanceRecap } from '../../../../core/audio/pitch-scoring.util';
import { ModalShell } from '../../../../shared/ui/modal-shell/modal-shell';

interface SubMetricRow {
  label: string;
  value: number;
  color: string;
}

const RING_RADIUS = 44;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function formatTime(ms: number): string {
  const whole = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

@Component({
  selector: 'app-scoring-recap-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ModalShell,
    LucideMusic,
    LucidePause,
    LucidePlay,
    LucideRepeat,
    LucideRotateCcw,
    LucideSkipForward,
    LucideSparkles,
    LucideTrophy,
    LucideX,
  ],
  templateUrl: './scoring-recap-modal.html',
  styleUrl: './scoring-recap-modal.scss',
})
export class ScoringRecapModal {
  readonly recap = input<PerformanceRecap | null>(null);
  readonly countdownSec = input<number | null>(null);
  readonly countdownPaused = input<boolean>(false);

  readonly dismiss = output<void>();
  readonly advanceNext = output<void>();
  readonly singAgain = output<void>();
  readonly loopHardest = output<void>();
  readonly togglePauseCountdown = output<void>();

  readonly ringCircumference = RING_CIRCUMFERENCE;

  readonly ringOffset = computed(() => {
    const score = this.recap()?.score;
    if (score === null || score === undefined) return RING_CIRCUMFERENCE;
    const clamped = Math.max(0, Math.min(100, score));
    return RING_CIRCUMFERENCE * (1 - clamped / 100);
  });

  readonly rankTone = computed(() => {
    const r = this.recap()?.rank;
    if (r === 'S') return '#f5c26b';
    if (r === 'A') return '#71cfa9';
    if (r === 'B') return '#6fd3e3';
    if (r === 'C') return '#b6a8e6';
    return '#94a3b8';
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
    return [
      { label: 'Pitch Accuracy', value: Math.round(m.pitchAccuracy), color: '#71cfa9' },
      { label: 'Tone & Stability', value: Math.round(m.toneStability), color: '#6fd3e3' },
      { label: 'Timing & Phrasing', value: Math.round(m.timingPhrasing), color: '#b6a8e6' },
      { label: 'Dynamics / Range', value: Math.round(m.dynamicsRange), color: '#f5c26b' },
    ];
  });

  readonly hardestPhraseLabel = computed(() => {
    const p = this.recap()?.hardestPhrase;
    if (!p) return '';
    return `${formatTime(p.startMs)}–${formatTime(p.endMs)} · ${p.minNoteLabel}–${p.maxNoteLabel}`;
  });
}
