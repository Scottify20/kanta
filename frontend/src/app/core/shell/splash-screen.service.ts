import { DOCUMENT, DestroyRef, Injectable, NgZone, inject, signal } from '@angular/core';

const MIN_BOOT_VISIBLE_MS = 300;
const MAX_BOOT_WAIT_MS = 2800;
const FADE_DURATION_MS = 380;

const SPLASH_EMBLEM_MARKUP = `
  <div class="kanta-splash-inner">
    <div class="kanta-splash-emblem" aria-hidden="true">
      <img
        class="kanta-splash-icon"
        src="assets/kanta-icon.svg"
        width="120"
        height="120"
        alt=""
      />
    </div>
    <h1 class="kanta-splash-wordmark">Kanta</h1>
    <p class="kanta-splash-tagline">Your personal karaoke stage</p>
    <div class="kanta-splash-progress" aria-hidden="true"></div>
    <p style="margin: 0.75rem 0 0; font-size: 0.72rem; color: rgba(255, 255, 255, 0.36); letter-spacing: 0.02em;">
      Splash preview · Click or press Esc to close
    </p>
  </div>
`;

@Injectable({ providedIn: 'root' })
export class SplashScreenService {
  private readonly document = inject(DOCUMENT);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly previewing = signal(false);

  private bootDismissed = false;
  private bootSafetyTimer: ReturnType<typeof setTimeout> | null = null;
  private bootDelayTimer: ReturnType<typeof setTimeout> | null = null;
  private bootRemoveTimer: ReturnType<typeof setTimeout> | null = null;

  private previewEl: HTMLElement | null = null;
  private previewAutoTimer: ReturnType<typeof setTimeout> | null = null;
  private previewRemoveTimer: ReturnType<typeof setTimeout> | null = null;
  private previewKeyListener: ((e: KeyboardEvent) => void) | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.clearBootTimers();
      this.closePreview(true);
    });
  }

  /** Arms a hard fallback timer so offline or slow backend boots never stall on the splash screen. */
  armBootDismiss(): void {
    if (this.bootDismissed || this.bootSafetyTimer !== null) return;
    if (!this.document.getElementById('kanta-boot-splash')) {
      this.bootDismissed = true;
      return;
    }
    this.ngZone.runOutsideAngular(() => {
      this.bootSafetyTimer = setTimeout(() => {
        this.bootSafetyTimer = null;
        this.dismissBootSplash();
      }, MAX_BOOT_WAIT_MS);
    });
  }

  /** Smoothly fades out the initial boot splash once the app has hydrated. */
  dismissBootSplash(): void {
    if (this.bootDismissed) return;
    this.bootDismissed = true;
    this.clearBootTimers();

    const el = this.document.getElementById('kanta-boot-splash');
    if (!el) return;

    const reducedMotion = this.prefersReducedMotion();
    const elapsed = typeof performance !== 'undefined' ? performance.now() : MIN_BOOT_VISIBLE_MS;
    const waitMs = reducedMotion ? 0 : Math.max(0, MIN_BOOT_VISIBLE_MS - elapsed);

    this.ngZone.runOutsideAngular(() => {
      const fadeOut = (): void => {
        if (!el.isConnected) return;
        if (reducedMotion) {
          el.remove();
          return;
        }
        el.classList.add('is-hidden');
        this.bootRemoveTimer = setTimeout(() => {
          this.bootRemoveTimer = null;
          el.remove();
        }, FADE_DURATION_MS);
      };

      if (waitMs > 0) {
        this.bootDelayTimer = setTimeout(() => {
          this.bootDelayTimer = null;
          fadeOut();
        }, waitMs);
      } else {
        fadeOut();
      }
    });
  }

  /** Replays the animated boot splash as an interactive preview (used in Settings -> About). */
  preview(durationMs = 2600): void {
    this.closePreview(true);

    const host = this.document.createElement('div');
    host.id = 'kanta-boot-splash';
    host.setAttribute('role', 'dialog');
    host.setAttribute('aria-modal', 'true');
    host.setAttribute('aria-label', 'Kanta splash screen preview');
    host.style.cursor = 'pointer';
    host.innerHTML = SPLASH_EMBLEM_MARKUP;

    host.addEventListener('click', () => this.ngZone.run(() => this.closePreview(false)), {
      once: true,
    });

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' || event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        this.ngZone.run(() => this.closePreview(false));
      }
    };
    this.previewKeyListener = onKey;
    this.document.addEventListener('keydown', onKey, true);

    this.document.body.appendChild(host);
    this.previewEl = host;
    this.previewing.set(true);

    this.ngZone.runOutsideAngular(() => {
      this.previewAutoTimer = setTimeout(() => {
        this.previewAutoTimer = null;
        this.ngZone.run(() => this.closePreview(false));
      }, durationMs);
    });
  }

  closePreview(immediate = false): void {
    if (this.previewAutoTimer !== null) {
      clearTimeout(this.previewAutoTimer);
      this.previewAutoTimer = null;
    }
    if (this.previewRemoveTimer !== null) {
      clearTimeout(this.previewRemoveTimer);
      this.previewRemoveTimer = null;
    }
    if (this.previewKeyListener) {
      this.document.removeEventListener('keydown', this.previewKeyListener, true);
      this.previewKeyListener = null;
    }

    const el = this.previewEl;
    this.previewEl = null;
    this.previewing.set(false);
    if (!el || !el.isConnected) return;

    if (immediate || this.prefersReducedMotion()) {
      el.remove();
      return;
    }

    el.classList.add('is-hidden');
    this.ngZone.runOutsideAngular(() => {
      this.previewRemoveTimer = setTimeout(() => {
        this.previewRemoveTimer = null;
        el.remove();
      }, FADE_DURATION_MS);
    });
  }

  private clearBootTimers(): void {
    if (this.bootSafetyTimer !== null) {
      clearTimeout(this.bootSafetyTimer);
      this.bootSafetyTimer = null;
    }
    if (this.bootDelayTimer !== null) {
      clearTimeout(this.bootDelayTimer);
      this.bootDelayTimer = null;
    }
    if (this.bootRemoveTimer !== null) {
      clearTimeout(this.bootRemoveTimer);
      this.bootRemoveTimer = null;
    }
  }

  private prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    );
  }
}