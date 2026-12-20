export { MonotonicPlayheadClock, type PlayheadClockSample } from '../../../../core/audio/playhead-clock.util';

export type ScheduleFrameFn = (cb: (nowMs: number) => void) => number;
export type CancelFrameFn = (handle: number) => void;

/**
 * Generation-guarded requestAnimationFrame lifecycle controller.
 * Guarantees at most one scheduled frame at any time and prevents cancelled/stale
 * callbacks from re-scheduling after pause, mode switch, or destroy.
 */
export class RibbonRafController {
  private rafId: number | null = null;
  private generation = 0;

  constructor(
    private readonly onTick: (nowPerfMs: number) => boolean,
    private readonly scheduleFrame: ScheduleFrameFn = (cb) => requestAnimationFrame(cb),
    private readonly cancelFrame: CancelFrameFn = (id) => cancelAnimationFrame(id),
  ) {}

  get isRunning(): boolean {
    return this.rafId !== null;
  }

  start(): void {
    if (this.rafId !== null) return;
    const gen = ++this.generation;
    const tick = (nowMs: number): void => {
      if (gen !== this.generation) return;
      this.rafId = null;
      const keepGoing = this.onTick(nowMs);
      if (gen === this.generation && keepGoing && this.rafId === null) {
        this.rafId = this.scheduleFrame(tick);
      }
    };
    this.rafId = this.scheduleFrame(tick);
  }

  stop(): void {
    this.generation++;
    if (this.rafId !== null) {
      const id = this.rafId;
      this.rafId = null;
      this.cancelFrame(id);
    }
  }
}
