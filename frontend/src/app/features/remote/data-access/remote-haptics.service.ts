import { Injectable } from '@angular/core';

/**
 * Lightweight, reduced-motion-aware haptic feedback for touch devices using navigator.vibrate.
 */
@Injectable({ providedIn: 'root' })
export class RemoteHapticsService {
  private lastTickAtMs = 0;

  private canVibrate(): boolean {
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') {
      return false;
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return false;
    }
    return true;
  }

  private pulse(pattern: number | number[]): void {
    if (!this.canVibrate()) return;
    try {
      navigator.vibrate(pattern);
    } catch {
      // Ignore browser gesture or sandbox blocks
    }
  }

  tap(): void {
    this.pulse(8);
  }

  tick(): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastTickAtMs < 35) return;
    this.lastTickAtMs = now;
    this.pulse(6);
  }

  impact(): void {
    this.pulse(16);
  }

  confirm(): void {
    this.pulse([10, 26, 16]);
  }

  warning(): void {
    this.pulse([14, 28, 14]);
  }
}
