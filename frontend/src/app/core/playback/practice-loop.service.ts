import {
  DestroyRef,
  Injectable,
  NgZone,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';

import { AudioPlayerService } from '../audio/audio-player.service';
import { PitchGuideService } from '../audio/pitch-guide.service';

const MIN_LOOP_GAP_SEC = 1.5;
const COUNT_IN_CYCLE: readonly number[] = [0, 1.5, 2, 3];
const COUNT_IN_STORAGE_KEY = 'kanta.practice.countInSec';
const LOOP_CHECK_INTERVAL_MS = 40;
const LOOP_SEEK_DEBOUNCE_MS = 250;

function readStoredCountIn(): number {
  try {
    const raw = globalThis.localStorage?.getItem(COUNT_IN_STORAGE_KEY);
    if (raw === null) return 2;
    const val = Number(raw);
    return Number.isFinite(val) && COUNT_IN_CYCLE.includes(val) ? val : 2;
  } catch {
    return 2;
  }
}

@Injectable({ providedIn: 'root' })
export class PracticeLoopService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly pitchGuide = inject(PitchGuideService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly enabled = signal(false);
  readonly startSec = signal<number | null>(null);
  readonly endSec = signal<number | null>(null);
  readonly countInSec = signal<number>(readStoredCountIn());

  readonly hasRange = computed(() => {
    const a = this.startSec();
    const b = this.endSec();
    return a !== null && b !== null && b - a >= MIN_LOOP_GAP_SEC;
  });

  readonly activeLoop = computed(
    () => this.enabled() && this.pitchGuide.isPracticeMode() && this.hasRange(),
  );

  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private lastLoopSeekPerfMs = 0;

  constructor() {
    this.destroyRef.onDestroy(() => this.stopWatcher());

    // Automatically disable loop enforcement when leaving Practice Studio mode.
    effect(() => {
      if (!this.pitchGuide.isPracticeMode()) {
        untracked(() => {
          this.stopWatcher();
          if (this.enabled()) this.enabled.set(false);
        });
      }
    });

    // Run lightweight 40ms loop monitor strictly while actively looping and playing.
    effect(() => {
      const shouldWatch = this.activeLoop() && this.audioPlayer.isPlaying();
      untracked(() => {
        if (shouldWatch) this.startWatcher();
        else this.stopWatcher();
      });
    });
  }

  setPointA(sec: number, durationSec: number): void {
    const maxDur = Math.max(0, Number.isFinite(durationSec) ? durationSec : 0);
    const a = Math.max(0, Math.min(maxDur > 0 ? maxDur - MIN_LOOP_GAP_SEC : sec, sec));
    this.startSec.set(Math.round(a * 100) / 100);
    const curB = this.endSec();
    if (curB !== null && curB < a + MIN_LOOP_GAP_SEC) {
      const nextB = maxDur > 0 ? Math.min(maxDur, a + MIN_LOOP_GAP_SEC) : a + MIN_LOOP_GAP_SEC;
      this.endSec.set(Math.round(nextB * 100) / 100);
    }
  }

  setPointB(sec: number, durationSec: number): void {
    const maxDur = Math.max(0, Number.isFinite(durationSec) ? durationSec : 0);
    let a = this.startSec();
    if (a === null) {
      a = Math.max(0, sec - 8);
      this.startSec.set(Math.round(a * 100) / 100);
    }
    const minB = a + MIN_LOOP_GAP_SEC;
    const rawB = Math.max(minB, maxDur > 0 ? Math.min(maxDur, sec) : sec);
    this.endSec.set(Math.round(rawB * 100) / 100);
    if (this.hasRange()) {
      this.enabled.set(true);
    }
  }

  setRange(aSec: number, bSec: number, durationSec: number): void {
    const maxDur = Math.max(MIN_LOOP_GAP_SEC, Number.isFinite(durationSec) ? durationSec : 0);
    let a = Math.max(0, Math.min(maxDur - MIN_LOOP_GAP_SEC, aSec));
    let b = Math.max(a + MIN_LOOP_GAP_SEC, Math.min(maxDur, bSec));
    a = Math.round(a * 100) / 100;
    b = Math.round(b * 100) / 100;
    this.startSec.set(a);
    this.endSec.set(b);
  }

  toggleLoop(currentSec: number, durationSec: number): void {
    if (this.enabled() && this.hasRange()) {
      this.enabled.set(false);
      return;
    }
    if (!this.hasRange()) {
      const maxDur = Math.max(MIN_LOOP_GAP_SEC, Number.isFinite(durationSec) ? durationSec : 0);
      const a = Math.max(0, Math.min(maxDur - MIN_LOOP_GAP_SEC, currentSec - 2));
      const b = Math.min(maxDur, a + 12);
      this.setRange(a, b, maxDur);
    }
    this.enabled.set(this.hasRange());
  }

  cycleCountIn(): number {
    const cur = this.countInSec();
    const idx = COUNT_IN_CYCLE.indexOf(cur);
    const next = COUNT_IN_CYCLE[(idx + 1) % COUNT_IN_CYCLE.length];
    this.countInSec.set(next);
    try {
      globalThis.localStorage?.setItem(COUNT_IN_STORAGE_KEY, String(next));
    } catch {
      // Ignore unavailable storage.
    }
    return next;
  }

  getJumpBackTargetSec(): number | null {
    const a = this.startSec();
    if (a === null) return null;
    return Math.max(0, a - this.countInSec());
  }

  jumpToLoopStart(): void {
    const target = this.getJumpBackTargetSec();
    if (target === null) return;
    this.lastLoopSeekPerfMs = performance.now();
    this.audioPlayer.seek(target);
  }

  clearLoop(): void {
    this.stopWatcher();
    this.enabled.set(false);
    this.startSec.set(null);
    this.endSec.set(null);
  }

  private startWatcher(): void {
    if (this.loopTimer !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.loopTimer = setInterval(() => {
        if (!this.activeLoop() || !this.audioPlayer.isPlaying()) return;
        const end = this.endSec();
        const start = this.startSec();
        if (end === null || start === null) return;
        const nowPerf = performance.now();
        if (nowPerf - this.lastLoopSeekPerfMs < LOOP_SEEK_DEBOUNCE_MS) return;
        const liveSec = this.audioPlayer.getLiveCurrentTime();
        if (liveSec >= end) {
          this.lastLoopSeekPerfMs = nowPerf;
          const target = Math.max(0, start - this.countInSec());
          this.audioPlayer.seek(target);
        }
      }, LOOP_CHECK_INTERVAL_MS);
    });
  }

  private stopWatcher(): void {
    if (this.loopTimer !== null) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
  }
}
