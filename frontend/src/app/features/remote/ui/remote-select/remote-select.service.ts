import { Injectable, inject, signal } from '@angular/core';

import { RemoteHapticsService } from '../../data-access/remote-haptics.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';
import type { RemoteSelectOption } from './remote-select';

export interface RemoteSelectSheetRequest<T = any> {
  title: string;
  options: readonly RemoteSelectOption<T>[];
  value: T | null;
  onSelect: (value: T) => void;
  onClose: () => void;
}

/**
 * Root-level overlay coordinator for <app-remote-select>.
 * Portals dropdown option sheets directly to the remote root so sticky toolbars,
 * backdrop-filter headers, and overflow containers never clip or trap them.
 */
@Injectable({ providedIn: 'root' })
export class RemoteSelectOverlayService {
  private readonly scrollLock = inject(RemoteSheetLockService);
  private readonly haptics = inject(RemoteHapticsService);
  private releaseLock: (() => void) | null = null;

  readonly active = signal<RemoteSelectSheetRequest | null>(null);

  open<T>(req: RemoteSelectSheetRequest<T>): void {
    this.haptics.tap();
    const prev = this.active();
    if (prev && prev !== req) {
      prev.onClose();
    }
    this.active.set(req);
    if (!this.releaseLock) {
      this.releaseLock = this.scrollLock.acquire();
    }
  }

  close(notify = true): void {
    const cur = this.active();
    if (!cur) return;
    this.active.set(null);
    if (notify) {
      cur.onClose();
    }
    this.releaseLock?.();
    this.releaseLock = null;
  }

  choose(opt: RemoteSelectOption): void {
    if (opt.disabled) return;
    this.haptics.tap();
    const cur = this.active();
    if (!cur) return;
    this.active.set(null);
    cur.onSelect(opt.value);
    cur.onClose();
    this.releaseLock?.();
    this.releaseLock = null;
  }
}
