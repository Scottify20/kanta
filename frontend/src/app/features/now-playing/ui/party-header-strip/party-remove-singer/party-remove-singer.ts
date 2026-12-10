import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { LucideX } from '@lucide/angular';

import { PopupPanel } from '../../../../../shared/components/popup-panel/popup-panel';
import { UserProfile } from '../../../../../shared/services/party-session.service';
import { PopupStateService } from '../../../../../shared/services/popup-state.service';
import { QueueItem } from '../../../../queue/interfaces/queue.models';

export type RemoveSingerAction = 'remove-songs' | 'keep-songs';

export interface RemoveSingerConfirmation {
  singerId: string;
  action: RemoveSingerAction;
}

@Component({
  selector: 'app-party-remove-singer',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PopupPanel, LucideX],
  templateUrl: './party-remove-singer.html',
  styleUrl: './party-remove-singer.scss',
})
export class PartyRemoveSinger {
  readonly singer = signal<UserProfile | null>(null);
  readonly assignedSongs = signal<QueueItem[]>([]);

  readonly confirmed = output<RemoveSingerConfirmation>();
  readonly cancelled = output<void>();

  private readonly popup = viewChild(PopupPanel);
  private readonly popups = inject(PopupStateService);
  private readonly destroyRef = inject(DestroyRef);
  private clearTimer: ReturnType<typeof setTimeout> | null = null;
  private repositionFrame: number | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.clearTimer) clearTimeout(this.clearTimer);
      if (this.repositionFrame !== null) cancelAnimationFrame(this.repositionFrame);
    });
  }

  open(
    singer: UserProfile,
    assignedSongs: QueueItem[],
    event: MouseEvent,
    anchor?: HTMLElement | null,
  ): void {
    if (this.clearTimer) {
      clearTimeout(this.clearTimer);
      this.clearTimer = null;
    }
    this.singer.set(singer);
    this.assignedSongs.set(assignedSongs);
    if (anchor?.isConnected) this.popup()?.openAnchoredTo(anchor);
    else this.popup()?.openAt(event);

    if (this.repositionFrame !== null) cancelAnimationFrame(this.repositionFrame);
    this.repositionFrame = requestAnimationFrame(() => {
      this.repositionFrame = null;
      this.popup()?.reposition();
    });
  }

  confirm(action: RemoveSingerAction): void {
    const s = this.singer();
    if (!s) return;
    this.confirmed.emit({ singerId: s.id, action });
    this.close();
  }

  cancel(): void {
    this.close();
    this.cancelled.emit();
  }

  private close(): void {
    this.popups.close('player', 'party-singer-remove');
    if (this.clearTimer) clearTimeout(this.clearTimer);
    this.clearTimer = setTimeout(() => {
      this.clearTimer = null;
      if (!this.popups.isOpen('player', 'party-singer-remove')) {
        this.singer.set(null);
        this.assignedSongs.set([]);
      }
    }, 180);
  }
}