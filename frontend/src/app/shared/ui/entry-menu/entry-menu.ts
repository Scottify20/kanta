import {
  CdkConnectedOverlay,
  CdkOverlayOrigin,
  ConnectedOverlayPositionChange,
  ConnectedPosition,
} from '@angular/cdk/overlay';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ViewEncapsulation,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  LucideChevronRight,
  LucideDisc,
  LucideFileText,
  LucideFolderOpen,
  LucideImage,
  LucideLayers,
  LucideListMusic,
  LucideListPlus,
  LucideMoreHorizontal,
  LucidePencil,
  LucidePlay,
  LucideShuffle,
  LucideSkipForward,
  LucideSparkles,
  LucideTag,
  LucideTrash2,
  LucideUser,
  LucideX,
} from '@lucide/angular';

import { Playlist } from '../../../core/api/playlists.service';
import { PopupStateService } from '../../../core/shell/popup-state.service';
import { PlaylistPicker } from '../playlist-picker/playlist-picker';
import { PopupPanel } from '../popup-panel/popup-panel';
import { ContextMenu } from '../context-menu/context-menu';
import { EntryActionsService } from '../../../core/catalog/entry-actions.service';

export type EntryKind = 'song' | 'album' | 'artist' | 'genre' | 'playlist';

export type EntryAction =
  | 'play'
  | 'shuffle'
  | 'play-next'
  | 'queue'
  | 'fetch-lyrics'
  | 'fetch-metadata'
  | 'fetch-covers'
  | 'analyze'
  | 'upgrade-stems'
  | 'edit'
  | 'delete'
  | 'open'
  | 'go-album'
  | 'go-artist'
  | 'delete-playlist'
  | 'rename-playlist'
  | 'remove-from-playlist'
  | `playlist:${string}`
  | `new-playlist:${string}`;

const SUBMENU_OPEN_DELAY_MS = 90;
const SUBMENU_CLOSE_DELAY_MS = 210;
const SUBMENU_LEAVE_ANIM_MS = 130;

@Component({
  selector: 'app-entry-menu',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CdkConnectedOverlay,
    CdkOverlayOrigin,
    PopupPanel,
    PlaylistPicker,
    ContextMenu,
    LucideChevronRight,
    LucideDisc,
    LucideFileText,
    LucideFolderOpen,
    LucideImage,
    LucideLayers,
    LucideListMusic,
    LucideListPlus,
    LucideMoreHorizontal,
    LucidePencil,
    LucidePlay,
    LucideShuffle,
    LucideSkipForward,
    LucideSparkles,
    LucideTag,
    LucideTrash2,
    LucideUser,
    LucideX,
  ],
  templateUrl: './entry-menu.html',
  styleUrl: './entry-menu.scss',
  encapsulation: ViewEncapsulation.None,
  host: {
    '[class.reveal]': 'revealOnHover()',
    '[class.is-headless]': 'headless()',
  },
})
export class EntryMenu {
  readonly kind = input.required<EntryKind>();
  readonly popupId = input.required<string>();
  readonly group = input('library');
  readonly playlists = input<Playlist[]>([]);
  readonly inPlaylist = input(false);
  readonly canRename = input(true);
  readonly revealOnHover = input(false);
  readonly headless = input(false);
  readonly selectedCount = input<number>(0);
  readonly playable = input(true);
  readonly action = output<EntryAction>();

  private readonly popup = viewChild(PopupPanel);
  private readonly contextMenu = viewChild<ContextMenu>('menu');
  private readonly popupState = inject(PopupStateService);
  private readonly entryActions = inject(EntryActionsService, { optional: true });
  private readonly destroyRef = inject(DestroyRef);

  readonly submenuOrigin = signal<CdkOverlayOrigin | null>(null);
  readonly submenuOpen = signal(false);
  readonly submenuLeaving = signal(false);
  readonly submenuFromLeft = signal(false);

  readonly submenuPositions: ConnectedPosition[] = [
    { originX: 'end', originY: 'top', overlayX: 'start', overlayY: 'top', offsetX: 8, offsetY: -8 },
    { originX: 'start', originY: 'top', overlayX: 'end', overlayY: 'top', offsetX: -8, offsetY: -8 },
    { originX: 'end', originY: 'bottom', overlayX: 'start', overlayY: 'bottom', offsetX: 8, offsetY: 8 },
    { originX: 'start', originY: 'bottom', overlayX: 'end', overlayY: 'bottom', offsetX: -8, offsetY: 8 },
  ];

  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private leaveAnimTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      if (!this.submenuOpen()) return;
      if (!this.popupState.isOpen(this.group(), this.popupId())) {
        untracked(() => this.forceCloseSubmenu());
      }
    });

    this.destroyRef.onDestroy(() => this.clearSubmenuTimers());
  }

  openAt(event: MouseEvent): void {
    this.forceCloseSubmenu();
    this.contextMenu()?.reset();
    this.popup()?.openAt(event);
  }

  onSubmenuTriggerEnter(origin: CdkOverlayOrigin): void {
    if (!this.playable() && this.selectedCount() <= 1) return;
    this.clearSubmenuTimers();
    this.submenuLeaving.set(false);
    if (this.submenuOpen() && this.submenuOrigin() === origin) return;
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      this.submenuOrigin.set(origin);
      this.submenuOpen.set(true);
    }, SUBMENU_OPEN_DELAY_MS);
  }

  onSubmenuTriggerLeave(): void {
    this.cancelOpenTimer();
    this.scheduleSubmenuClose(SUBMENU_CLOSE_DELAY_MS);
  }

  onSubmenuTriggerClick(event: MouseEvent, origin: CdkOverlayOrigin): void {
    event.stopPropagation();
    if (!this.playable() && this.selectedCount() <= 1) return;
    this.clearSubmenuTimers();
    if (this.submenuOpen() && !this.submenuLeaving()) {
      this.animateCloseSubmenu();
    } else {
      this.submenuLeaving.set(false);
      this.submenuOrigin.set(origin);
      this.submenuOpen.set(true);
    }
  }

  onSubmenuTriggerKeydown(event: KeyboardEvent, origin: CdkOverlayOrigin): void {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      this.clearSubmenuTimers();
      this.submenuLeaving.set(false);
      this.submenuOrigin.set(origin);
      this.submenuOpen.set(true);
    } else if (event.key === 'ArrowLeft' && this.submenuOpen()) {
      event.preventDefault();
      this.animateCloseSubmenu();
    }
  }

  onSubmenuPanelEnter(): void {
    this.clearSubmenuTimers();
    this.submenuLeaving.set(false);
  }

  onSubmenuPanelLeave(): void {
    this.scheduleSubmenuClose(SUBMENU_CLOSE_DELAY_MS);
  }

  onSiblingItemEnter(): void {
    this.cancelOpenTimer();
    if (this.submenuOpen() && !this.submenuLeaving()) {
      this.scheduleSubmenuClose(80);
    }
  }

  onSubmenuPositionChange(change: ConnectedOverlayPositionChange): void {
    this.submenuFromLeft.set(change.connectionPair.originX === 'start');
  }

  onSubmenuKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft' || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.animateCloseSubmenu();
    }
  }

  triggerAction(act: EntryAction, event: MouseEvent): void {
    this.forceCloseSubmenu();
    this.entryActions?.setAnchor(event.currentTarget as HTMLElement);
    this.action.emit(act);
  }

  pickPlaylist(id: string): void {
    this.forceCloseSubmenu();
    this.action.emit(`playlist:${id}`);
    this.popup()?.close();
  }

  createPlaylist(name: string): void {
    this.forceCloseSubmenu();
    this.action.emit(`new-playlist:${name}`);
    this.popup()?.close();
  }

  private scheduleSubmenuClose(delayMs: number): void {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      this.animateCloseSubmenu();
    }, delayMs);
  }

  private animateCloseSubmenu(): void {
    if (!this.submenuOpen()) return;
    this.submenuLeaving.set(true);
    if (this.leaveAnimTimer) clearTimeout(this.leaveAnimTimer);
    this.leaveAnimTimer = setTimeout(() => {
      this.leaveAnimTimer = null;
      this.submenuOpen.set(false);
      this.submenuLeaving.set(false);
      this.submenuOrigin.set(null);
    }, SUBMENU_LEAVE_ANIM_MS);
  }

  private forceCloseSubmenu(): void {
    this.clearSubmenuTimers();
    this.submenuOpen.set(false);
    this.submenuLeaving.set(false);
    this.submenuOrigin.set(null);
  }

  private cancelOpenTimer(): void {
    if (this.openTimer) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
  }

  private clearSubmenuTimers(): void {
    this.cancelOpenTimer();
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.leaveAnimTimer) {
      clearTimeout(this.leaveAnimTimer);
      this.leaveAnimTimer = null;
    }
  }
}