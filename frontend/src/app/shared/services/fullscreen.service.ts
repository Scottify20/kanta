import { DOCUMENT } from '@angular/common';
import { Injectable, NgZone, inject, signal } from '@angular/core';

import { ShortcutsService } from './shortcuts.service';

type TauriWindow = {
  isFullscreen(): Promise<boolean>;
  setFullscreen(fullscreen: boolean): Promise<void>;
};

@Injectable({ providedIn: 'root' })
export class FullscreenService {
  private readonly document = inject(DOCUMENT);
  private readonly zone = inject(NgZone);
  private readonly shortcuts = inject(ShortcutsService);
  private readonly isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  private tauriWindow: TauriWindow | null = null;
  private busy = false;

  readonly active = signal(false);

  constructor() {
    const view = this.document.defaultView;
    if (!view) return;

    this.zone.runOutsideAngular(() => {
      this.document.addEventListener('fullscreenchange', () => void this.sync());
      this.document.addEventListener('visibilitychange', () => {
        if (this.document.visibilityState === 'visible') void this.sync();
      });
      view.addEventListener('resize', () => void this.sync());
      view.matchMedia?.('(display-mode: fullscreen)').addEventListener?.('change', () => {
        void this.sync();
      });
      this.document.addEventListener('keydown', (event) => this.onShortcut(event));

      // Detect fullscreen state immediately on startup/refresh (plus settle tick for F11 / Tauri).
      void this.sync();
      setTimeout(() => void this.sync(), 180);
    });
  }

  private onShortcut(event: KeyboardEvent): void {
    if (
      event.repeat ||
      event.defaultPrevented ||
      this.shortcuts.isRecording() ||
      this.shortcuts.isBypassed()
    ) {
      return;
    }

    const bareF11 =
      event.key === 'F11' &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey;

    if (bareF11) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void this.toggle();
      return;
    }

    const target = event.target as HTMLElement | null;
    const typing =
      !!target &&
      (target.isContentEditable || Boolean(target.closest('input, textarea, select')));
    if (typing) return;

    if (!this.shortcuts.matches('toggle-fullscreen', event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void this.toggle();
  }

  async toggle(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.set(!(await this.read()));
    } catch (error) {
      console.error('Error toggling fullscreen:', error);
    } finally {
      this.busy = false;
      await this.sync();
    }
  }

  async exit(): Promise<void> {
    if (this.busy || !(await this.read())) return;
    this.busy = true;
    try {
      await this.set(false);
    } catch (error) {
      console.error('Error exiting fullscreen:', error);
    } finally {
      this.busy = false;
      await this.sync();
    }
  }

  private async set(on: boolean): Promise<void> {
    if (this.isTauri) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('set_window_fullscreen', { fullscreen: on });
        return;
      } catch {
        // Fallback to standard Tauri window API if native command is unavailable.
      }
    }

    const tauri = await this.getTauriWindow();
    if (tauri) {
      await tauri.setFullscreen(on);
    } else if (on) {
      await this.document.documentElement.requestFullscreen();
      try {
        await (
          navigator as unknown as { keyboard?: { lock?: (keys: string[]) => Promise<void> } }
        ).keyboard?.lock?.(['Escape']);
      } catch {}
    } else if (this.document.fullscreenElement) {
      try {
        (navigator as unknown as { keyboard?: { unlock?: () => void } }).keyboard?.unlock?.();
      } catch {}
      await this.document.exitFullscreen();
    }
  }

  private async read(): Promise<boolean> {
    const tauri = await this.getTauriWindow();
    if (tauri) return tauri.isFullscreen();
    const view = this.document.defaultView;
    if (this.document.fullscreenElement) return true;
    if (!view) return false;
    if (view.matchMedia?.('(display-mode: fullscreen)').matches) return true;
    return (
      Math.abs(view.innerHeight - view.screen.height) <= 2 &&
      Math.abs(view.innerWidth - view.screen.width) <= 2
    );
  }

  private async sync(): Promise<void> {
    const next = await this.read();
    if (next !== this.active()) {
      this.zone.run(() => this.active.set(next));
    }
  }

  private async getTauriWindow(): Promise<TauriWindow | null> {
    if (!this.isTauri) return null;
    if (!this.tauriWindow) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        this.tauriWindow = getCurrentWindow();
      } catch {
        return null;
      }
    }
    return this.tauriWindow;
  }
}