import { Injectable, signal, WritableSignal } from '@angular/core';

const STORAGE_KEY = 'kanta.lyricsScale';
const MINI_STORAGE_KEY = 'kanta.miniLyrics.scale';

@Injectable({ providedIn: 'root' })
export class LyricsSizeService {
  // Full player range (unchanged)
  readonly min = 0.7;
  readonly max = 1.5;

  // Mini lyrics dedicated range: previous 100% is now the minimum, up to 200%
  readonly miniMin = 1;
  readonly miniMax = 2;
  readonly miniDefault = 1.3;

  readonly step = 0.1;
  readonly scale = signal(this.load(STORAGE_KEY, 1, this.min, this.max));
  readonly miniScale = signal(this.load(MINI_STORAGE_KEY, this.miniDefault, this.miniMin, this.miniMax));

  set(value: number): void {
    this.setScale(this.scale, STORAGE_KEY, value, this.min, this.max);
  }

  setMini(value: number): void {
    this.setScale(this.miniScale, MINI_STORAGE_KEY, value, this.miniMin, this.miniMax);
  }

  private setScale(
    scale: WritableSignal<number>,
    key: string,
    value: number,
    min: number,
    max: number,
  ): void {
    if (!Number.isFinite(value)) {
      console.warn('Invalid lyrics size:', value);
      return;
    }
    const clamped = Math.min(max, Math.max(min, value));
    const next = Math.round(Math.round(clamped / this.step) * this.step * 100) / 100;
    if (next === scale()) return;
    scale.set(next);
    try {
      localStorage.setItem(key, String(next));
    } catch (error) {
      console.warn('Could not save lyrics size:', error);
    }
  }

  private load(key: string, fallback: number, min: number, max: number): number {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null && raw.trim() !== '') {
        const stored = Number(raw);
        if (Number.isFinite(stored)) {
          return Math.min(max, Math.max(min, stored));
        }
      }
    } catch {
      // Ignore unavailable storage.
    }
    return fallback;
  }
}