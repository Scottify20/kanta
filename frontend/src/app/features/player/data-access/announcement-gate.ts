import { DestroyRef, inject, signal } from '@angular/core';

import { AudioPlayerService } from '../../../core/audio/audio-player.service';
import { PlaybackSettingsService } from '../../../core/playback/playback-settings.service';
import type { PrePlayClock, SongAnnouncement } from './player.util';

const ANNOUNCEMENT_EXIT_FALLBACK_MS = 460;
const ANNOUNCEMENT_MORPH_BUFFER_SEC = 0.5;
/** 1s visual settle after announcement morph + full 3s lead-in countdown cue. */
const MIN_LYRICS_PREVIEW_SEC = 4;
const MIN_EARLY_PLAY_HOLD_SEC = 1.5;
const PREPARE_STAGGER_MS = 130;

export interface GatedPlaybackParams {
  announceId: number | null;
  preparePromise: Promise<boolean>;
  holdDone: Promise<void>;
  isCurrent: () => boolean;
  getFirstVocalSec: () => number | null;
  getBaseLyricSec: () => number;
}

/**
 * Manages the Song Announcement hold/morph lifecycle, pausable pre-play count-in clock,
 * and live lead-in padding telemetry (`leadInTotalSec` / `leadInElapsedSec`) for the progress bar.
 */
export class AnnouncementGate {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly playbackSettings = inject(PlaybackSettingsService);

  readonly announcement = signal<SongAnnouncement | null>(null);
  readonly prePlayClock = signal<PrePlayClock | null>(null);

  /** True when an auto-staged first queued track is showing its announcement calmly prior to user interaction. */
  readonly isStaged = signal(false);

  /** True while announcement wait or pre-play lead-in padding is actively running (before audio starts). */
  readonly leadInActive = signal(false);
  /** True when the user explicitly paused during the announcement or pre-play countdown. */
  readonly leadInPaused = signal(false);
  /** Total lead-in padding duration (seconds) prepended to the progress bar for the current track. */
  readonly leadInTotalSec = signal(0);
  /** Smoothly advancing elapsed lead-in padding (seconds, clamped to [0, leadInTotalSec]). */
  readonly leadInElapsedSec = signal(0);

  private announcementSeq = 0;
  private suppressAutoplayAnnouncementId: number | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdDeadlineMs = 0;
  private pausedHoldRemainingMs: number | null = null;
  private exitTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveHold: (() => void) | null = null;
  private prepareStaggerTimer: ReturnType<typeof setTimeout> | null = null;
  private resolvePrepareStagger: (() => void) | null = null;
  private prePlayTimer: ReturnType<typeof setTimeout> | null = null;
  private prePlayDeadlineMs = 0;
  private pausedPrePlayRemainingMs: number | null = null;
  private resolvePrePlay: ((proceed: boolean) => void) | null = null;
  private unpauseResolvers: Array<() => void> = [];
  private recentOriginRect: { rect: DOMRect; capturedAt: number } | null = null;
  private exitMorphHandler: (() => Promise<void>) | null = null;

  private leadInRafId: number | null = null;
  private leadInLastTickMs = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.cancel());
  }

  hasActivePrePlay(): boolean {
    return this.prePlayTimer !== null || this.pausedPrePlayRemainingMs !== null;
  }

  /** True whenever either the announcement card or pre-play countdown is currently in progress. */
  isInGatePhase(): boolean {
    return this.leadInActive() || this.announcement() !== null || this.hasActivePrePlay();
  }

  recordOrigin(rect: DOMRect): void {
    this.recentOriginRect = { rect, capturedAt: performance.now() };
    const current = this.announcement();
    if (current && !current.originRect && !current.exiting) {
      this.announcement.set({ ...current, originRect: rect });
    }
  }

  setOrigin(rect: DOMRect | null | undefined): void {
    this.recentOriginRect = rect ? { rect, capturedAt: performance.now() } : null;
  }

  clearOrigin(): void {
    this.recentOriginRect = null;
  }

  setExitMorphHandler(handler: (() => Promise<void>) | null): void {
    this.exitMorphHandler = handler;
  }

  start(
    payload: Omit<SongAnnouncement, 'id' | 'exiting' | 'durationMs' | 'originRect'>,
  ): { id: number; holdDone: Promise<void> } {
    this.cancel();
    this.isStaged.set(false);
    const id = ++this.announcementSeq;
    const reducedMotion = this.prefersReducedMotion();
    const durationMs = reducedMotion ? 600 : this.playbackSettings.announcementDurationMs();

    this.announcement.set({
      ...payload,
      id,
      originRect: this.consumeRecentOriginRect(),
      durationMs,
      exiting: false,
    });

    this.leadInPaused.set(false);
    this.leadInActive.set(true);
    this.leadInTotalSec.set(durationMs / 1000);
    this.leadInElapsedSec.set(0);
    this.startLeadInTicker();

    this.holdDeadlineMs = performance.now() + durationMs;
    const holdDone = new Promise<void>((resolve) => {
      this.resolveHold = resolve;
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this.holdDeadlineMs = 0;
        this.pausedHoldRemainingMs = null;
        this.resolveHold = null;
        resolve();
      }, durationMs);
    });

    return { id, holdDone };
  }

  /** Shows an announcement calmly without auto-starting a countdown timer until interacted with or played. */
  showStaged(
    payload: Omit<SongAnnouncement, 'id' | 'exiting' | 'durationMs' | 'originRect'>,
  ): number {
    this.cancel();
    const id = ++this.announcementSeq;
    this.isStaged.set(true);
    this.announcement.set({
      ...payload,
      id,
      originRect: null,
      durationMs: 0,
      exiting: false,
    });
    return id;
  }

  update(announceId: number, updater: (current: SongAnnouncement) => SongAnnouncement): void {
    this.announcement.update((cur) => (cur && cur.id === announceId ? updater(cur) : cur));
  }

  /** Pauses announcement hold and/or pre-play countdown so the Play/Pause button controls lead-in cleanly. */
  pauseLeadIn(): void {
    if (!this.isInGatePhase() || this.leadInPaused()) return;
    const now = performance.now();
    this.leadInPaused.set(true);
    this.stopLeadInTicker();

    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
      this.pausedHoldRemainingMs = Math.max(0, this.holdDeadlineMs - now);
      this.holdDeadlineMs = 0;
    }

    if (this.prePlayTimer) {
      clearTimeout(this.prePlayTimer);
      this.prePlayTimer = null;
      this.pausedPrePlayRemainingMs = Math.max(0, this.prePlayDeadlineMs - now);
      this.prePlayDeadlineMs = 0;
      this.prePlayClock.update((clock) => (clock ? { ...clock, pausedAtPerfMs: now } : null));
    }
  }

  /** Resumes a paused announcement hold or pre-play countdown right from where it stopped. */
  resumeLeadIn(): void {
    if (!this.leadInPaused()) return;
    const now = performance.now();
    this.leadInPaused.set(false);

    if (this.pausedHoldRemainingMs !== null && this.resolveHold) {
      const remaining = this.pausedHoldRemainingMs;
      this.pausedHoldRemainingMs = null;
      this.holdDeadlineMs = now + remaining;
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this.holdDeadlineMs = 0;
        const resolve = this.resolveHold;
        this.resolveHold = null;
        resolve?.();
      }, remaining);
    }

    if (this.pausedPrePlayRemainingMs !== null && this.resolvePrePlay) {
      const remaining = this.pausedPrePlayRemainingMs;
      this.pausedPrePlayRemainingMs = null;
      this.prePlayDeadlineMs = now + remaining;
      this.prePlayClock.update((clock) => {
        if (!clock) return null;
        const pauseShift = clock.pausedAtPerfMs ? now - clock.pausedAtPerfMs : 0;
        return {
          ...clock,
          startPerfMs: clock.startPerfMs + pauseShift,
          pausedAtPerfMs: null,
        };
      });
      this.prePlayTimer = setTimeout(() => {
        this.prePlayTimer = null;
        this.prePlayDeadlineMs = 0;
        this.prePlayClock.set(null);
        const resolve = this.resolvePrePlay;
        this.resolvePrePlay = null;
        resolve?.(true);
      }, remaining);
    }

    if (this.leadInActive()) {
      this.startLeadInTicker();
    }

    const waiters = this.unpauseResolvers.splice(0);
    for (const fn of waiters) fn();
  }

  /** Finishes the lead-in immediately (used when skipping the card or seeking straight into the track). */
  completeLeadInNow(): void {
    this.stopLeadInTicker();
    this.leadInPaused.set(false);
    this.leadInActive.set(false);
    const currentElapsed = this.leadInElapsedSec();
    this.leadInTotalSec.set(currentElapsed > 0.25 ? currentElapsed : 0);
    this.leadInElapsedSec.set(this.leadInTotalSec());
    const waiters = this.unpauseResolvers.splice(0);
    for (const fn of waiters) fn();
  }

  /** Resets padding values back to 0 when starting a track with no announcement or stopping playback. */
  resetLeadInPadding(): void {
    this.stopLeadInTicker();
    this.leadInPaused.set(false);
    this.leadInActive.set(false);
    this.leadInTotalSec.set(0);
    this.leadInElapsedSec.set(0);
  }

  skip(): void {
    this.dismiss(true);
  }

  dismiss(autoPlay = true): void {
    const active = this.announcement();
    if (!active) {
      if (this.hasActivePrePlay()) {
        this.completeLeadInNow();
        this.cancelPrePlay(autoPlay);
      }
      return;
    }

    if (this.isStaged()) {
      this.isStaged.set(false);
      void this.finish(active.id);
      return;
    }

    if (!autoPlay) {
      this.suppressAutoplayAnnouncementId = active.id;
    }
    this.leadInPaused.set(false);
    this.pausedHoldRemainingMs = null;

    if (active.exiting) {
      this.completeLeadInNow();
      return;
    }

    this.flushPrepareStagger();
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    this.holdDeadlineMs = 0;
    this.completeLeadInNow();

    const resolve = this.resolveHold;
    this.resolveHold = null;
    if (resolve) {
      resolve();
    } else {
      void this.finish(active.id);
    }
  }

  waitForPrepareStagger(isCurrent: () => boolean): Promise<boolean> {
    this.flushPrepareStagger();
    return new Promise<boolean>((resolve) => {
      const done = (): void => {
        if (this.prepareStaggerTimer) {
          clearTimeout(this.prepareStaggerTimer);
          this.prepareStaggerTimer = null;
        }
        this.resolvePrepareStagger = null;
        resolve(isCurrent());
      };
      this.resolvePrepareStagger = done;
      this.prepareStaggerTimer = setTimeout(done, PREPARE_STAGGER_MS);
    });
  }

  waitForPrePlayDelay(
    delayMs: number,
    baseLyricSec: number,
    tempo: number,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    this.cancelPrePlay(false);
    if (delayMs <= 0) return Promise.resolve(isCurrent());

    const now = performance.now();
    this.prePlayDeadlineMs = now + delayMs;
    this.pausedPrePlayRemainingMs = null;
    this.prePlayClock.set({
      startPerfMs: now,
      delayMs,
      baseLyricSec,
      tempo,
      pausedAtPerfMs: null,
    });

    return new Promise<boolean>((resolve) => {
      this.resolvePrePlay = (proceed: boolean) => resolve(proceed && isCurrent());
      this.prePlayTimer = setTimeout(() => {
        this.prePlayTimer = null;
        this.prePlayDeadlineMs = 0;
        this.prePlayClock.set(null);
        const fn = this.resolvePrePlay;
        this.resolvePrePlay = null;
        fn?.(true);
      }, delayMs);
    });
  }

  cancelPrePlay(proceed = false): void {
    if (this.prePlayTimer) {
      clearTimeout(this.prePlayTimer);
      this.prePlayTimer = null;
    }
    this.prePlayDeadlineMs = 0;
    this.pausedPrePlayRemainingMs = null;
    if (this.prePlayClock() !== null) {
      this.prePlayClock.set(null);
    }
    const resolve = this.resolvePrePlay;
    this.resolvePrePlay = null;
    resolve?.(proceed);
  }

  cancel(): void {
    this.flushPrepareStagger();
    this.cancelPrePlay(false);
    this.resetLeadInPadding();
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    this.holdDeadlineMs = 0;
    this.pausedHoldRemainingMs = null;
    if (this.exitTimer) {
      clearTimeout(this.exitTimer);
      this.exitTimer = null;
    }
    const resolve = this.resolveHold;
    this.resolveHold = null;
    resolve?.();
    const waiters = this.unpauseResolvers.splice(0);
    for (const fn of waiters) fn();
    this.isStaged.set(false);
    this.announcement.set(null);
  }

  async runGatedSequence(params: GatedPlaybackParams): Promise<void> {
    const { announceId, preparePromise, holdDone, isCurrent, getFirstVocalSec, getBaseLyricSec } =
      params;

    const ready = await preparePromise;
    if (!isCurrent() || !ready) {
      if (announceId !== null && this.announcement()?.id === announceId) {
        this.cancel();
      }
      if (isCurrent()) this.audioPlayer.transitioning.set(false);
      return;
    }

    if (announceId === null) {
      this.resetLeadInPadding();
      await this.audioPlayer.play();
      return;
    }

    const firstVocalSec = getFirstVocalSec();
    const tempo = this.audioPlayer.tempo() || 1;
    const morphSec = this.morphBufferSeconds();

    if (this.canPlayDuringAnnouncement(firstVocalSec)) {
      // Wait if user paused during initial prepare stagger.
      await this.waitUntilUnpaused(isCurrent);
      if (!isCurrent()) return;

      if (this.suppressAutoplayAnnouncementId !== announceId) {
        // Audio starts immediately under the announcement card -> lock padding to 0 so media clock drives bar.
        this.resetLeadInPadding();
        await this.audioPlayer.play();
        if (!isCurrent()) return;
        if (firstVocalSec !== null) {
          const realTimeUntilFirstVocal =
            Math.max(0, firstVocalSec - this.audioPlayer.currentTime()) / tempo;
          const maxRemainingHoldMs = Math.max(
            0,
            (realTimeUntilFirstVocal - MIN_LYRICS_PREVIEW_SEC - morphSec) * 1000,
          );
          this.clampHold(maxRemainingHoldMs);
        }
      } else {
        this.resetLeadInPadding();
        this.audioPlayer.transitioning.set(false);
      }
      await holdDone;
      if (!isCurrent()) return;
      await this.finish(announceId);
      return;
    }

    // Audio waits until announcement hold + morph + pre-play count-in complete.
    const realNaturalLeadSec =
      firstVocalSec !== null
        ? Math.max(0, firstVocalSec - this.audioPlayer.currentTime()) / tempo
        : Infinity;
    const prePlayDelayMs =
      realNaturalLeadSec < MIN_LYRICS_PREVIEW_SEC
        ? Math.round((MIN_LYRICS_PREVIEW_SEC - realNaturalLeadSec) * 1000)
        : 0;

    // Update total padding so the progress bar smoothly covers hold + morph + pre-play.
    const annDurSec = (this.announcement()?.durationMs ?? 0) / 1000;
    const plannedTotalSec = annDurSec + morphSec + prePlayDelayMs / 1000;
    if (this.leadInActive() && plannedTotalSec > this.leadInTotalSec()) {
      this.leadInTotalSec.set(plannedTotalSec);
    }

    await holdDone;
    if (!isCurrent()) return;
    await this.waitUntilUnpaused(isCurrent);
    if (!isCurrent()) return;

    await this.finish(announceId);
    if (!isCurrent()) return;

    if (this.suppressAutoplayAnnouncementId === announceId) {
      this.leadInActive.set(false);
      this.stopLeadInTicker();
      this.audioPlayer.transitioning.set(false);
      return;
    }

    if (prePlayDelayMs > 0 && this.leadInActive()) {
      const shouldProceed = await this.waitForPrePlayDelay(
        prePlayDelayMs,
        getBaseLyricSec(),
        tempo,
        isCurrent,
      );
      if (!shouldProceed || !isCurrent()) {
        this.stopLeadInTicker();
        this.leadInActive.set(false);
        if (isCurrent()) this.audioPlayer.transitioning.set(false);
        return;
      }
    }

    // Lead-in finished cleanly: snap elapsed padding to total padding and launch audio seamlessly at 0:00.
    this.stopLeadInTicker();
    this.leadInElapsedSec.set(this.leadInTotalSec());
    this.leadInActive.set(false);
    this.leadInPaused.set(false);

    if (!this.audioPlayer.isPlaying()) {
      await this.audioPlayer.play();
    }
  }

  private waitUntilUnpaused(isCurrent: () => boolean): Promise<void> {
    if (!this.leadInPaused() || !isCurrent()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.unpauseResolvers.push(resolve);
    });
  }

  private startLeadInTicker(): void {
    this.stopLeadInTicker();
    this.leadInLastTickMs = performance.now();
    const tick = (): void => {
      if (!this.leadInActive() || this.leadInPaused()) {
        this.leadInRafId = null;
        return;
      }
      const now = performance.now();
      const dtSec = Math.max(0, (now - this.leadInLastTickMs) / 1000);
      this.leadInLastTickMs = now;
      const total = this.leadInTotalSec();
      const next = Math.min(total, this.leadInElapsedSec() + dtSec);
      this.leadInElapsedSec.set(next);
      this.leadInRafId = requestAnimationFrame(tick);
    };
    this.leadInRafId = requestAnimationFrame(tick);
  }

  private stopLeadInTicker(): void {
    if (this.leadInRafId !== null) {
      cancelAnimationFrame(this.leadInRafId);
      this.leadInRafId = null;
    }
  }

  private clampHold(maxRemainingMs: number): void {
    if (!this.holdTimer || !this.resolveHold) return;
    const clamped = Math.max(0, Math.round(maxRemainingMs));
    const remaining = this.holdDeadlineMs - performance.now();
    if (remaining <= clamped) return;

    clearTimeout(this.holdTimer);
    this.holdTimer = null;

    if (clamped === 0) {
      this.holdDeadlineMs = 0;
      const resolve = this.resolveHold;
      this.resolveHold = null;
      resolve();
      return;
    }

    this.holdDeadlineMs = performance.now() + clamped;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.holdDeadlineMs = 0;
      const resolve = this.resolveHold;
      this.resolveHold = null;
      resolve?.();
    }, clamped);
  }

  private async finish(id: number): Promise<void> {
    const current = this.announcement();
    if (!current || current.id !== id || current.exiting) return;

    if (this.prefersReducedMotion()) {
      this.announcement.set(null);
      return;
    }

    this.announcement.set({ ...current, exiting: true });
    if (this.exitMorphHandler) {
      await this.exitMorphHandler();
      if (this.announcement()?.id === id) {
        this.announcement.set(null);
      }
      return;
    }

    await new Promise<void>((resolve) => {
      this.exitTimer = setTimeout(() => {
        this.exitTimer = null;
        if (this.announcement()?.id === id) {
          this.announcement.set(null);
        }
        resolve();
      }, ANNOUNCEMENT_EXIT_FALLBACK_MS);
    });
  }

  private flushPrepareStagger(): void {
    if (this.prepareStaggerTimer) {
      clearTimeout(this.prepareStaggerTimer);
      this.prepareStaggerTimer = null;
    }
    const resolve = this.resolvePrepareStagger;
    this.resolvePrepareStagger = null;
    resolve?.();
  }

  private consumeRecentOriginRect(): DOMRect | null {
    const recent = this.recentOriginRect;
    this.recentOriginRect = null;
    if (recent && performance.now() - recent.capturedAt < 450) {
      return recent.rect;
    }
    return null;
  }

  private morphBufferSeconds(): number {
    return this.prefersReducedMotion() ? 0 : ANNOUNCEMENT_MORPH_BUFFER_SEC;
  }

  private canPlayDuringAnnouncement(firstVocalSec: number | null): boolean {
    const mode = this.playbackSettings.announcementIntroMode();
    if (mode === 'wait') return false;
    if (firstVocalSec === null) return true;

    const tempo = this.audioPlayer.tempo() || 1;
    const realFirstVocalSec = firstVocalSec / tempo;
    const minNeededForEarlyPlay = MIN_LYRICS_PREVIEW_SEC + this.morphBufferSeconds();

    if (mode === 'immediate') {
      return realFirstVocalSec >= minNeededForEarlyPlay;
    }
    const threshold = this.playbackSettings.announcementIntroThresholdSec();
    return (
      firstVocalSec > threshold &&
      realFirstVocalSec >= minNeededForEarlyPlay + MIN_EARLY_PLAY_HOLD_SEC
    );
  }

  private prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    );
  }
}