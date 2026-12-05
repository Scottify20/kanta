import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import {
  LucideCheckCheck,
  LucideClipboardPaste,
  LucideCopy,
  LucideDisc3,
  LucideLayoutGrid,
  LucidePin,
  LucidePinOff,
  LucideRefreshCw,
  LucideScissors,
  LucideSettings,
  LucideTerminal,
} from '@lucide/angular';
import { EMPTY, catchError, filter, map, retry, startWith } from 'rxjs';

import { MetadataEditor } from './features/library/ui/metadata-editor/metadata-editor';
import { QueueSheet } from './features/queue/ui/queue-sheet/queue-sheet';
import { MiniLyrics } from './features/now-playing/ui/mini-lyrics/mini-lyrics';
import { NowPlaying } from './features/now-playing/now-playing';
import { Backdrop } from './shared/components/backdrop/backdrop';
import { ContextMenu } from './shared/components/context-menu/context-menu';
import { ToastHost } from './shared/components/toast-host/toast-host';
import { SetupModal } from './shared/components/setup-modal/setup-modal';
import { Sidebar } from './shared/components/sidebar/sidebar';
import { AudioPlayerService } from './shared/services/audio-player.service';
import { DevLogsService } from './shared/services/dev-logs.service';
import { FullscreenService } from './shared/services/fullscreen.service';
import { KANTA_DRAG_TYPE, LayoutService } from './shared/services/layout.service';
import { OverlayScrollbarService } from './shared/services/overlay-scrollbar.service';
import { autoScrollDuringDrag } from './shared/util/drag-autoscroll';
import { EntryActionsService } from './shared/services/entry-actions.service';
import { LibraryService } from './shared/services/library.service';
import { LyricsColorService } from './shared/services/lyrics-color.service';
import { LyricsDisplayService } from './shared/services/lyrics-display.service';
import { PartySessionService } from './shared/services/party-session.service';
import { PlaybackSettingsService } from './shared/services/playback-settings.service';
import { SetupService } from './shared/services/setup.service';
import { SettingsService } from './shared/services/settings.service';
import { SongManifest, SongsService } from './shared/services/songs.service';
import { QueueItem } from './features/queue/interfaces/queue.models';
import { PopupStateService } from './shared/services/popup-state.service';
import { ToastService } from './shared/services/toast.service';

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterOutlet,
    Backdrop,
    Sidebar,
    QueueSheet,
    SetupModal,
    ToastHost,
    MetadataEditor,
    MiniLyrics,
    NowPlaying,
    ContextMenu,
    LucideCheckCheck,
    LucideClipboardPaste,
    LucideCopy,
    LucideDisc3,
    LucideLayoutGrid,
    LucidePin,
    LucidePinOff,
    LucideRefreshCw,
    LucideScissors,
    LucideSettings,
    LucideTerminal,
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnDestroy {
  readonly layout = inject(LayoutService);
  readonly songs = inject(SongsService);
  readonly audioPlayer = inject(AudioPlayerService);
  readonly setup = inject(SetupService);
  readonly settings = inject(SettingsService);
  readonly entryActions = inject(EntryActionsService);
  readonly library = inject(LibraryService);

  private readonly devLogs = inject(DevLogsService);
  private readonly partySession = inject(PartySessionService);
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly lyricsColors = inject(LyricsColorService);
  private readonly lyricsDisplay = inject(LyricsDisplayService);

  private readonly router = inject(Router);
  private readonly route = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
      startWith(this.router.url),
    ),
    { initialValue: this.router.url },
  );
  readonly playerVisible = computed(
    () => (this.router.parseUrl(this.route()).root.children['primary']?.segments.length ?? 0) === 0,
  );
  private readonly contentElement = viewChild<ElementRef<HTMLElement>>('content');
  private readonly fullscreen = inject(FullscreenService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly document = inject(DOCUMENT);
  private cursorHideTimer: ReturnType<typeof setTimeout> | null = null;
  private dragScrollRaf: number | null = null;
  private lastDragEvent: DragEvent | null = null;

  private readonly onCursorPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse' || event.pointerType === 'pen') this.resetIdleCursorTimer();
  };
  private readonly onCursorInput = (): void => this.resetIdleCursorTimer();
  private readonly onCursorVisibilityChange = (): void => {
    if (this.document.visibilityState === 'hidden') {
      this.clearIdleCursorTimer();
      this.document.documentElement.classList.remove('cursor-idle');
    } else {
      this.resetIdleCursorTimer();
    }
  };
  private readonly onDocumentDragOver = (event: DragEvent): void => {
    const types = event.dataTransfer?.types ?? [];
    const isSongs = types.includes(KANTA_DRAG_TYPE);
    const isFiles = types.includes('Files');
    if (!isSongs && !isFiles) return;
    event.preventDefault();
    if (!this.layout.dragActive()) {
      this.layout.beginDrag([], isSongs ? 'songs' : 'files');
    }
    this.lastDragEvent = event;
    if (this.dragScrollRaf === null) {
      this.dragScrollRaf = requestAnimationFrame(() => {
        this.dragScrollRaf = null;
        if (!this.lastDragEvent) return;
        autoScrollDuringDrag(
          this.lastDragEvent,
          this.host.nativeElement.querySelectorAll<HTMLElement>('.content, .queue-section'),
        );
      });
    }
  };
  private readonly onDocumentDragLeave = (event: DragEvent): void => {
    if (this.layout.dragKind() !== 'files') return;
    const leftWindow =
      event.relatedTarget === null &&
      (event.clientX <= 0 ||
        event.clientY <= 0 ||
        event.clientX >= window.innerWidth ||
        event.clientY >= window.innerHeight);
    if (leftWindow) {
      this.onDragFinished();
    }
  };

  private readonly overlayScrollbar = inject(OverlayScrollbarService);
  private readonly popups = inject(PopupStateService);
  private readonly toast = inject(ToastService);
  readonly contextMenu = signal<{
    x: number;
    y: number;
    page: 'library' | 'settings' | 'other';
    input: HTMLInputElement | HTMLTextAreaElement | null;
    selection: string;
    start: number;
    end: number;
    value: string;
  } | null>(null);
  readonly logsWindow = typeof location !== 'undefined' && location.pathname.startsWith('/logs');

  constructor() {
    this.document.addEventListener('pointermove', this.onCursorPointerMove, { passive: true });
    this.document.addEventListener('pointerdown', this.onCursorInput, { passive: true });
    this.document.addEventListener('keydown', this.onCursorInput);
    this.document.addEventListener('visibilitychange', this.onCursorVisibilityChange);
    this.document.addEventListener('dragover', this.onDocumentDragOver);
    this.document.addEventListener('dragleave', this.onDocumentDragLeave);
    this.resetIdleCursorTimer();

    // Hydrate backend preferences once Python finishes booting (skipped in the standalone /logs popup).
    if (!this.logsWindow) {
      this.settings
        .getSettings()
        .pipe(
          retry({ count: 15, delay: 1500 }),
          catchError(() => EMPTY),
          takeUntilDestroyed(),
        )
        .subscribe((appSettings) => {
          const ui = appSettings.ui ?? appSettings.ui_defaults;
          this.playbackSettings.hydrateFromBackend(ui);
          this.partySession.hydrateUiFromBackend(ui);
          this.lyricsColors.hydrateFromBackend(ui);
          this.lyricsDisplay.hydrateFromBackend(ui);
          this.audioPlayer.hydrateFromBackend(ui);
        });
    }

    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((event) => {
        if (!this.isLibraryRoute(event.urlAfterRedirects)) {
          const content = this.contentElement()?.nativeElement;
          if (content) content.scrollTop = 0;
        }
      });
  }

  private resetIdleCursorTimer(): void {
    this.clearIdleCursorTimer();
    this.document.documentElement.classList.remove('cursor-idle');
    if (this.document.visibilityState === 'hidden') return;
    this.cursorHideTimer = setTimeout(() => {
      this.document.documentElement.classList.add('cursor-idle');
      this.cursorHideTimer = null;
    }, 5000);
  }

  private clearIdleCursorTimer(): void {
    if (this.cursorHideTimer) {
      clearTimeout(this.cursorHideTimer);
      this.cursorHideTimer = null;
    }
  }

  ngOnDestroy(): void {
    this.clearIdleCursorTimer();
    if (this.dragScrollRaf !== null) {
      cancelAnimationFrame(this.dragScrollRaf);
      this.dragScrollRaf = null;
    }
    this.lastDragEvent = null;
    this.document.documentElement.classList.remove('cursor-idle');
    this.document.removeEventListener('pointermove', this.onCursorPointerMove);
    this.document.removeEventListener('pointerdown', this.onCursorInput);
    this.document.removeEventListener('keydown', this.onCursorInput);
    this.document.removeEventListener('visibilitychange', this.onCursorVisibilityChange);
    this.document.removeEventListener('dragover', this.onDocumentDragOver);
    this.document.removeEventListener('dragleave', this.onDocumentDragLeave);
  }

  private isLibraryRoute(url: string): boolean {
    return this.router.parseUrl(url).root.children['primary']?.segments[0]?.path === 'library';
  }

  private isSettingsRoute(url: string): boolean {
    return this.router.parseUrl(url).root.children['primary']?.segments[0]?.path === 'settings';
  }

  @HostListener('document:contextmenu', ['$event'])
  onContextMenu(event: MouseEvent): void {
    if (event.defaultPrevented) {
      this.contextMenu.set(null);
      return;
    }
    event.preventDefault();
    this.popups.closeAll();
    const target = event.target instanceof Element ? event.target.closest('input, textarea') : null;
    const candidate =
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
    const input = candidate && candidate.selectionStart !== null ? candidate : null;
    const secret = input instanceof HTMLInputElement && input.type === 'password';
    const selection = input
      ? secret
        ? ''
        : input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)
      : (window.getSelection()?.toString() ?? '');
    const url = this.route();
    this.contextMenu.set({
      x: event.clientX,
      y: event.clientY,
      page: this.isLibraryRoute(url) ? 'library' : this.isSettingsRoute(url) ? 'settings' : 'other',
      input,
      selection,
      start: input?.selectionStart ?? 0,
      end: input?.selectionEnd ?? 0,
      value: input?.value ?? '',
    });
  }

  @HostListener('document:click')
  @HostListener('document:keydown.escape')
  closeContextMenu(): void {
    this.contextMenu.set(null);
  }

  async clipboardAction(action: 'copy' | 'cut' | 'paste'): Promise<void> {
    const context = this.contextMenu();
    if (!context) return;
    this.contextMenu.set(null);
    try {
      if (!navigator.clipboard) throw new Error('Clipboard access is unavailable');
      if (action === 'paste') {
        const text = await navigator.clipboard.readText();
        if (!context.input || context.input.readOnly || context.input.disabled) {
          throw new Error('The text field is no longer editable');
        }
        if (context.input.value !== context.value) {
          throw new Error('Text changed while accessing the clipboard');
        }
        context.input.setRangeText(text, context.start, context.end, 'end');
        context.input.dispatchEvent(new Event('input', { bubbles: true }));
        context.input.focus();
      } else {
        await navigator.clipboard.writeText(context.selection);
        if (action === 'cut') {
          if (!context.input || context.input.readOnly || context.input.disabled) {
            throw new Error('The text field is no longer editable');
          }
          if (context.input.value !== context.value) {
            throw new Error('Text changed while accessing the clipboard');
          }
          context.input.setRangeText('', context.start, context.end, 'end');
          context.input.dispatchEvent(new Event('input', { bubbles: true }));
          context.input.focus();
        }
      }
    } catch (error) {
      console.error(`Clipboard ${action} failed:`, error);
      this.toast.error(`Could not ${action}. Check clipboard permissions and try again.`);
    }
  }

  selectContextInput(): void {
    const input = this.contextMenu()?.input;
    this.contextMenu.set(null);
    input?.focus();
    input?.select();
  }

  openContextLibrary(): void {
    this.contextMenu.set(null);
    void this.router.navigateByUrl('/library');
  }

  openContextSettings(): void {
    this.contextMenu.set(null);
    void this.router.navigateByUrl('/settings');
  }

  openContextPlayer(): void {
    this.contextMenu.set(null);
    void this.router.navigateByUrl('/');
  }

  openContextQueue(): void {
    this.contextMenu.set(null);
    this.layout.toggleQueue();
  }

  refreshContextLibrary(): void {
    this.contextMenu.set(null);
    void this.library.refreshFromDisk().catch((error: unknown) => {
      console.error('Could not refresh library:', error);
    });
  }

  openDevLogs(): void {
    this.contextMenu.set(null);
    void this.devLogs.openWindow();
  }

  @HostListener('document:keydown', ['$event'])
  onPlaybackShortcut(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (
      this.logsWindow ||
      event.code !== 'Space' ||
      event.repeat ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      target?.isContentEditable ||
      target?.closest('input, textarea, select, button, a, [role="button"], [role="slider"]')
    )
      return;
    if (this.audioPlayer.isPlaying()) {
      event.preventDefault();
      this.audioPlayer.pause();
    } else if (this.audioPlayer.hasStems) {
      event.preventDefault();
      void this.audioPlayer.play().catch((error) => console.error('Playback failed:', error));
    } else {
      const song = this.songs.currentSong();
      if (!song) return;
      event.preventDefault();
      this.songs.selectSong(song, true, this.songs.currentQueueTaskId());
      void this.router.navigateByUrl('/');
    }
  }

  @HostListener('document:pointerdown', ['$event'])
  onOutsidePointer(event: PointerEvent): void {
    if (!this.layout.sidebarOpen() && !this.layout.queueHovered()) return;
    if (this.layout.dragActive() || event.button !== 0) return;
    const target = event.target as Element | null;
    if (!target?.isConnected) return;
    if (target.closest('.panel, .cdk-overlay-container, [aria-expanded], [role="dialog"], dialog')) {
      return;
    }
    if (this.overlayScrollbar.isScrollbarInside(target, '.panel')) return;
    this.layout.closeSidebar();
    if (!this.layout.queuePinned() && !target.closest('[draggable="true"]')) {
      this.layout.setQueueHovered(false);
    }
  }

  @HostListener('document:dragend')
  @HostListener('document:drop')
  onDragFinished(): void {
    if (this.dragScrollRaf !== null) {
      cancelAnimationFrame(this.dragScrollRaf);
      this.dragScrollRaf = null;
    }
    this.lastDragEvent = null;
    if (this.layout.dragActive()) this.layout.endDrag();
  }

  selectQueueTrack(item: QueueItem): void {
    this.songs.requestQueueTrack(item);
    void this.router.navigateByUrl('/');
  }

  onMetadataSaved(song: SongManifest): void {
    const previous = this.entryActions.editingSong();
    if (previous) {
      this.library.songs.update((songs) =>
        songs.map((entry) =>
          entry.artist === previous.artist &&
          entry.album === previous.album &&
          entry.title === previous.title
            ? song
            : entry,
        ),
      );
    }
    this.entryActions.editingSong.set(song);
    this.library.load(true).catch((error: unknown) => {
      console.error('Could not refresh library after saving metadata:', error);
      this.toast.error('Metadata saved, but the library could not be refreshed.');
    });
  }
}