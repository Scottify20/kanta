import { Injectable, signal } from '@angular/core';

const NAV_GUIDE_DISMISSED_KEY = 'kanta.navGuide.dismissed';
const FULLSCREEN_HINT_DISMISSED_KEY = 'kanta.fullscreenHint.dismissed';

function readFlag(key: string): boolean {
  try {
    return globalThis.localStorage?.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    if (value) globalThis.localStorage?.setItem(key, '1');
    else globalThis.localStorage?.removeItem(key);
  } catch {
    // Storage unavailable; fall back to in-memory state.
  }
}

/**
 * Tracks first-run player navigation walkthrough and dock fullscreen hint state.
 * Rerunning the setup wizard resets both flags so users see the quick hints again.
 */
@Injectable({ providedIn: 'root' })
export class NavigationGuideService {
  readonly dismissed = signal(readFlag(NAV_GUIDE_DISMISSED_KEY));
  readonly fullscreenHintDismissed = signal(readFlag(FULLSCREEN_HINT_DISMISSED_KEY));

  dismiss(): void {
    if (this.dismissed()) return;
    writeFlag(NAV_GUIDE_DISMISSED_KEY, true);
    this.dismissed.set(true);
  }

  dismissFullscreenHint(): void {
    if (this.fullscreenHintDismissed()) return;
    writeFlag(FULLSCREEN_HINT_DISMISSED_KEY, true);
    this.fullscreenHintDismissed.set(true);
  }

  reset(): void {
    writeFlag(NAV_GUIDE_DISMISSED_KEY, false);
    writeFlag(FULLSCREEN_HINT_DISMISSED_KEY, false);
    this.dismissed.set(false);
    this.fullscreenHintDismissed.set(false);
  }
}
