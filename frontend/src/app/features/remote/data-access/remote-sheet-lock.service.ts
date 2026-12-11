import { Injectable } from '@angular/core';

/**
 * Refcounted scroll-lock service for mobile Party Remote bottom sheets & overlays.
 * Prevents touch-scroll bleed-through onto the underlying Browse/Queue document on iOS/Android
 * without losing the user's current scroll position.
 */
@Injectable({ providedIn: 'root' })
export class RemoteSheetLockService {
  private depth = 0;
  private savedScrollY = 0;

  acquire(): () => void {
    this.depth += 1;
    if (this.depth === 1 && typeof document !== 'undefined') {
      this.savedScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
      const root = document.documentElement;
      const body = document.body;
      root.classList.add('remote-sheet-open');
      body.style.top = `-${this.savedScrollY}px`;
      body.style.position = 'fixed';
      body.style.left = '0';
      body.style.right = '0';
      body.style.width = '100%';
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  private release(): void {
    if (this.depth <= 0) return;
    this.depth -= 1;
    if (this.depth === 0 && typeof document !== 'undefined') {
      const root = document.documentElement;
      const body = document.body;
      root.classList.remove('remote-sheet-open');
      body.style.position = '';
      body.style.top = '';
      body.style.left = '';
      body.style.right = '';
      body.style.width = '';
      if (typeof window !== 'undefined') {
        window.scrollTo(0, this.savedScrollY);
      }
    }
  }
}
