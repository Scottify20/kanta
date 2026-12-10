import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  CdkConnectedOverlay,
  CdkOverlayOrigin,
  ConnectedOverlayPositionChange,
  ConnectedPosition,
} from '@angular/cdk/overlay';
import { firstValueFrom } from 'rxjs';
import {
  LucideArrowDown,
  LucideArrowUp,
  LucideChevronRight,
  LucideDisc3,
  LucideListMusic,
  LucideMoreHorizontal,
  LucidePause,
  LucidePencil,
  LucidePlay,
  LucideTrash2,
  LucideUser,
  LucideX,
} from '@lucide/angular';

import { ContextMenu } from '../../../../shared/components/context-menu/context-menu';
import { PlaylistPicker } from '../../../../shared/components/playlist-picker/playlist-picker';
import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { EntryActionsService } from '../../../../shared/services/entry-actions.service';
import { LibraryService, songKey } from '../../../../shared/services/library.service';
import { PlaylistsService } from '../../../../shared/services/playlists.service';
import { SongManifest, SongsService } from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';
import { UPLOAD_TASK_PREFIX } from '../../data-access/queue-import.service';
import { QueueItem } from '../../interfaces/queue.models';

const SUBMENU_OPEN_DELAY_MS = 70;
const SUBMENU_CLOSE_DELAY_MS = 160;
const SUBMENU_LEAVE_MS = 130;

@Component({
  selector: 'app-queue-item-actions',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CdkConnectedOverlay,
    CdkOverlayOrigin,
    PopupPanel,
    PlaylistPicker,
    Tooltip,
    ContextMenu,
    LucideArrowDown,
    LucideArrowUp,
    LucideChevronRight,
    LucideListMusic,
    LucideMoreHorizontal,
    LucidePause,
    LucidePencil,
    LucidePlay,
    LucideTrash2,
    LucideX,
    LucideDisc3,
    LucideUser,
  ],
  templateUrl: './queue-item-actions.html',
  styleUrl: './queue-item-actions.scss',
})
export class QueueItemActions {
  readonly item = input.required<QueueItem>();
  readonly queue = input.required<'karaoke_queue' | 'processing_queue'>();
  readonly current = input(false);
  readonly playbackActive = input(false);
  readonly selectedCount = input<number>(0);
  readonly selectedItems = input<QueueItem[]>([]);
  readonly isFirst = input(false);
  readonly isLast = input(false);
  readonly canBatchMoveUp = input(false);
  readonly canBatchMoveDown = input(false);

  readonly pause = output<void>();
  readonly resume = output<void>();
  readonly remove = output<void>();
  readonly select = output<void>();
  readonly moveUp = output<void>();
  readonly moveDown = output<void>();
  readonly batchMoveUp = output<void>();
  readonly batchMoveDown = output<void>();
  readonly batchPause = output<void>();
  readonly batchResume = output<void>();
  readonly batchRemove = output<void>();

  private readonly popup = viewChild(PopupPanel);
  private readonly library = inject(LibraryService);
  private readonly songs = inject(SongsService);
  private readonly entryActions = inject(EntryActionsService);
  private readonly playlistsService = inject(PlaylistsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly playlists = this.playlistsService.playlists;
  readonly submenuOrigin = signal<CdkOverlayOrigin | null>(null);
  readonly submenuOpen = signal(false);
  readonly submenuLeaving = signal(false);
  readonly submenuFromLeft = signal(true);

  /** Queue drawer sits on the right edge, so open the playlist flyout to the left first. */
  readonly submenuPositions: ConnectedPosition[] = [
    { originX: 'start', originY: 'top', overlayX: 'end', overlayY: 'top', offsetX: -6, offsetY: -8 },
    { originX: 'start', originY: 'bottom', overlayX: 'end', overlayY: 'bottom', offsetX: -6, offsetY: 8 },
    { originX: 'end', originY: 'top', overlayX: 'start', overlayY: 'top', offsetX: 6, offsetY: -8 },
    { originX: 'end', originY: 'bottom', overlayX: 'start', overlayY: 'bottom', offsetX: 6, offsetY: 8 },
  ];

  readonly isUpload = computed(() => this.item().task_id.startsWith(UPLOAD_TASK_PREFIX));

  readonly allSelectedUploads = computed(() => {
    const items = this.selectedItems();
    return items.length > 0 && items.every((i) => i.task_id.startsWith(UPLOAD_TASK_PREFIX));
  });

  readonly playlistTargetItems = computed<QueueItem[]>(() => {
    const batch = this.selectedCount() > 1 ? this.selectedItems() : [this.item()];
    return batch.filter((track) => track.status === 'completed');
  });

  readonly canAddToPlaylist = computed(
    () => this.queue() === 'karaoke_queue' && this.playlistTargetItems().length > 0,
  );

  readonly canBatchPause = computed(() =>
    this.selectedItems().some(
      (i) =>
        !i.task_id.startsWith(UPLOAD_TASK_PREFIX) &&
        (i.status === 'pending' || i.status === 'processing'),
    ),
  );

  readonly canBatchResume = computed(() =>
    this.selectedItems().some(
      (i) => !i.task_id.startsWith(UPLOAD_TASK_PREFIX) && i.status === 'paused',
    ),
  );

  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => this.clearSubmenuTimers());
  }

  openAt(event: MouseEvent): void {
    this.closeSubmenuImmediate();
    this.popup()?.openAt(event);
  }

  onSiblingItemEnter(): void {
    this.scheduleSubmenuClose(80);
  }

  onSubmenuTriggerEnter(origin: CdkOverlayOrigin): void {
    if (!this.canAddToPlaylist()) return;
    this.clearCloseTimers();
    this.submenuOrigin.set(origin);
    this.playlistsService.refresh();
    if (this.submenuOpen() && !this.submenuLeaving()) return;

    this.clearOpenTimer();
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      this.submenuLeaving.set(false);
      this.submenuOpen.set(true);
    }, SUBMENU_OPEN_DELAY_MS);
  }

  onSubmenuTriggerLeave(): void {
    this.clearOpenTimer();
    this.scheduleSubmenuClose();
  }

  onSubmenuTriggerClick(event: MouseEvent, origin: CdkOverlayOrigin): void {
    event.stopPropagation();
    if (!this.canAddToPlaylist()) return;
    this.clearSubmenuTimers();
    this.submenuOrigin.set(origin);
    this.playlistsService.refresh();
    this.submenuLeaving.set(false);
    this.submenuOpen.set(!this.submenuOpen());
  }

  onSubmenuTriggerKeydown(event: KeyboardEvent, origin: CdkOverlayOrigin): void {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      if (!this.canAddToPlaylist()) return;
      this.clearSubmenuTimers();
      this.submenuOrigin.set(origin);
      this.playlistsService.refresh();
      this.submenuLeaving.set(false);
      this.submenuOpen.set(true);
    }
  }

  onSubmenuPanelEnter(): void {
    this.clearCloseTimers();
    this.submenuLeaving.set(false);
  }

  onSubmenuPanelLeave(): void {
    this.scheduleSubmenuClose();
  }

  onSubmenuKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      this.closeSubmenuImmediate();
    }
  }

  onSubmenuPositionChange(change: ConnectedOverlayPositionChange): void {
    this.submenuFromLeft.set(change.connectionPair.overlayX === 'end');
  }

  async pickPlaylist(playlistId: string): Promise<void> {
    const songs = await this.resolveTargetSongs();
    this.closeSubmenuImmediate();
    this.popup()?.close();
    if (!songs.length) {
      this.toast.error('No completed library songs in the selection.');
      return;
    }
    await this.entryActions.addToPlaylist(playlistId, songs);
  }

  async createPlaylist(name: string): Promise<void> {
    const songs = await this.resolveTargetSongs();
    this.closeSubmenuImmediate();
    this.popup()?.close();
    if (!songs.length) {
      this.toast.error('No completed library songs in the selection.');
      return;
    }
    await this.entryActions.addToNewPlaylist(name, songs);
  }

  async editMetadata(): Promise<void> {
    if (this.selectedCount() > 1) {
      const songs = await this.resolveTargetSongs();
      if (!songs.length) {
        this.toast.error('No completed library songs in the selection.');
        return;
      }
      this.entryActions.openEditor(songs);
      return;
    }

    const item = this.item();
    if (item.status !== 'completed') return;
    const cached = this.library.songByKey().get(songKey(item));
    if (cached) {
      this.entryActions.openEditor([cached]);
      return;
    }
    try {
      const manifest = await firstValueFrom(
        this.songs.getManifest(item.artist, item.album, item.title),
      );
      this.entryActions.openEditor([manifest]);
    } catch (error) {
      console.error('Could not load song metadata for editing:', error);
      this.toast.error('Could not open metadata editor for this song.');
    }
  }

  async navigateTo(action: 'go-artist' | 'go-album'): Promise<void> {
    const item = this.item();
    if (item.status !== 'completed') return;
    this.closeSubmenuImmediate();
    this.popup()?.close();
    const cached = this.library.songByKey().get(songKey(item));
    let song = cached ?? null;
    if (!song) {
      try {
        song = await firstValueFrom(
          this.songs.getManifest(item.artist, item.album, item.title),
        );
      } catch {
        this.toast.error('Could not open catalog entry for this song.');
        return;
      }
    }
    void this.entryActions.perform({ kind: 'song', title: song.title, songs: [song] }, action);
  }

  private async resolveTargetSongs(): Promise<SongManifest[]> {
    const targets = this.playlistTargetItems();
    const byKey = this.library.songByKey();
    const seen = new Set<string>();
    const resolved: SongManifest[] = [];

    for (const track of targets) {
      const key = songKey(track);
      if (seen.has(key)) continue;
      seen.add(key);

      const cached = byKey.get(key);
      if (cached) {
        resolved.push(cached);
        continue;
      }
      try {
        const manifest = await firstValueFrom(
          this.songs.getManifest(track.artist, track.album, track.title),
        );
        resolved.push(manifest);
      } catch {
        // Skip tracks that cannot be resolved to a catalog manifest.
      }
    }
    return resolved;
  }

  private scheduleSubmenuClose(delay = SUBMENU_CLOSE_DELAY_MS): void {
    this.clearCloseTimers();
    if (!this.submenuOpen()) return;
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      this.submenuLeaving.set(true);
      this.leaveTimer = setTimeout(() => {
        this.leaveTimer = null;
        this.submenuOpen.set(false);
        this.submenuLeaving.set(false);
      }, SUBMENU_LEAVE_MS);
    }, delay);
  }

  private closeSubmenuImmediate(): void {
    this.clearSubmenuTimers();
    this.submenuOpen.set(false);
    this.submenuLeaving.set(false);
  }

  private clearOpenTimer(): void {
    if (this.openTimer) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
  }

  private clearCloseTimers(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
  }

  private clearSubmenuTimers(): void {
    this.clearOpenTimer();
    this.clearCloseTimers();
  }
}