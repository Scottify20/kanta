import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  HostListener,
  NgZone,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  untracked,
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

import { MetadataEditor } from './shared/modals/metadata-editor/metadata-editor';
import { PartyRemoteModal } from './shared/modals/party-remote-modal/party-remote-modal';
import { QueueSheet } from './features/queue/ui/queue-sheet/queue-sheet';
import { MiniLyrics } from './features/player/ui/mini-lyrics/mini-lyrics';
import { Player } from './features/player/player';
import { Backdrop } from './shared/ui/backdrop/backdrop';
import { ContextMenu } from './shared/ui/context-menu/context-menu';
import { ToastHost } from './shared/ui/toast-host/toast-host';
import { SetupModal } from './shared/modals/setup-modal/setup-modal';
import { Sidebar } from './shared/ui/sidebar/sidebar';
import { AudioPlayerService } from './core/audio/audio-player.service';
import { ClientLogBridgeService } from './core/api/client-log-bridge.service';
import { DevLogsService } from './core/shell/dev-logs.service';
import { FullscreenService } from './core/shell/fullscreen.service';
import { KANTA_DRAG_TYPE, LayoutService } from './core/shell/layout.service';
import { OverlayScrollbarService } from './core/shell/overlay-scrollbar.service';
import { autoScrollDuringDrag } from './shared/util/drag-autoscroll';
import { EntryActionsService } from './core/catalog/entry-actions.service';
import { CatalogService, SongRef, songKey } from './core/catalog/catalog.service';
import { LyricsColorService } from './core/playback/lyrics-color.service';
import { LyricsDisplayService } from './core/playback/lyrics-display.service';
import { MicPitchService } from './core/audio/mic-pitch.service';
import { PartySessionService } from './core/party/party-session.service';
import { PartyRemoteBridgeService } from './core/party/party-remote-bridge.service';
import { PlaybackSettingsService } from './core/playback/playback-settings.service';
import { PlaybackTransportService } from './core/playback/playback-transport.service';
import { PlaylistsService } from './core/api/playlists.service';
import { SetupService } from './core/api/setup.service';
import { SettingsService } from './core/api/settings.service';
import { ShortcutsService } from './core/shell/shortcuts.service';
import { SongManifest, SongsService } from './core/api/songs.service';
import { SplashScreenService } from './core/shell/splash-screen.service';
import { VocalPocketService } from './core/audio/vocal-pocket.service';
import { VocalTimbreService } from './core/audio/vocal-timbre.service';
import { VoiceFxEngineService } from './core/audio/voice-fx-engine.service';
import { QueueItem } from './core/catalog/queue.models';
import { PopupStateService } from './core/shell/popup-state.service';
import { ToastService } from './core/shell/toast.service';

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
    PartyRemoteModal,
    MiniLyrics,
    Player,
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
  readonly library = inject(CatalogService);

  private readonly clientLogs = inject(ClientLogBridgeService);
  private readonly devLogs = inject(DevLogsService);
  private readonly partySession = inject(PartySessionService);
  private readonly partyRemoteBridge = inject(PartyRemoteBridgeService);
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly transport = inject(PlaybackTransportService);
  private readonly playlists = inject(PlaylistsService);
  private readonly lyricsColors = inject(LyricsColorService);
  private readonly lyricsDisplay = inject(LyricsDisplayService);
  private readonly micPitch = inject(MicPitchService);
  private readonly voiceFx = inject(VoiceFxEngineService);
  private readonly vocalPocket = inject(VocalPocketService);
  private readonly vocalTimbre = inject(VocalTimbreService);
  private readonly shortcuts = inject(ShortcutsService);
  private readonly splash = inject(SplashScreenService);
  private readonly ngZone = inject(NgZone);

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
  private readonly isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  private lastKeepAwake = false;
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
  private readonly onSuppressNativeTooltip = (event: Event): void => {
    let node = event.target instanceof Element ? event.target : null;
    while (node && node !== this.document.documentElement) {
      if (node.hasAttribute('title')) {
        const val = node.getAttribute('title');
        if (val !== null) {
          node.setAttribute('data-suppressed-title', val);
        }
        node.removeAttribute('title');
      }
      node = node.parentElement;
    }
  };
  private readonly onDocumentDragOver = (event: DragEvent): void => {
    const types = event.dataTransfer?.types ?? [];
    const isSongs = types.includes(KANTA_DRAG_TYPE);
    const isFiles = types.includes('Files');
    if (!isSongs && !isFiles) return;
    event.preventDefault();
    if (!this.layout.dragActive()) {
      this.ngZone.run(() => this.layout.beginDrag([], isSongs ? 'songs' : 'files'));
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
      this.ngZone.run(() => this.onDragFinished());
    }
  };

  private readonly overlayScrollbar = inject(OverlayScrollbarService);
  private readonly popups = inject(PopupStateService);
  private readonly toast = inject(ToastService);
  readonly contextMenu = signal<{
    x: number;
    y: number;
    page: 'catalog' | 'settings' | 'other';
    input: HTMLInputElement | HTMLTextAreaElement | null;
    selection: string;
    start: number;
    end: number;
    value: string;
  } | null>(null);
  readonly logsWindow = typeof location !== 'undefined' && location.pathname.startsWith('/logs');

  constructor() {
    // Keep VocalPocketService, VocalTimbreService, and PartyRemoteBridgeService instantiated globally.
    void this.vocalPocket;
    void this.vocalTimbre;
    void this.partyRemoteBridge;

    // Prevent Windows display dimming / sleep during active karaoke playback.
    if (!this.logsWindow && this.isTauri) {
      effect(() => {
        const keepAwake = this.transport.isPlaying();
        untracked(() => {
          if (keepAwake === this.lastKeepAwake) return;
          this.lastKeepAwake = keepAwake;
          this.syncKeepAwake(keepAwake);
        });
      });
    }

    // Keep high-frequency DOM listeners outside NgZone so pointer movement never wakes change detection.
    this.ngZone.runOutsideAngular(() => {
      this.document.addEventListener('pointermove', this.onCursorPointerMove, { passive: true });
      this.document.addEventListener('pointerdown', this.onCursorInput, { passive: true });
      this.document.addEventListener('keydown', this.onCursorInput);
      this.document.addEventListener('visibilitychange', this.onCursorVisibilityChange);
      this.document.addEventListener('dragover', this.onDocumentDragOver);
      this.document.addEventListener('dragleave', this.onDocumentDragLeave);
      this.resetIdleCursorTimer();

      if (!this.logsWindow) {
        this.document.addEventListener('mouseover', this.onSuppressNativeTooltip, {
          capture: true,
          passive: true,
        });
        this.document.addEventListener('focusin', this.onSuppressNativeTooltip, {
          capture: true,
          passive: true,
        });
      }
    });

    if (!this.logsWindow) {
      this.clientLogs.install();
      this.splash.armBootDismiss();
    } else {
      this.splash.dismissBootSplash();
    }

    // Hydrate backend preferences once Python finishes booting (skipped in the standalone /logs popup).
    if (!this.logsWindow) {
      this.settings
        .getBootstrapSettings()
        .pipe(
          retry({ count: 15, delay: 1500 }),
          catchError(() => {
            this.splash.dismissBootSplash();
            return EMPTY;
          }),
          takeUntilDestroyed(),
        )
        .subscribe((appSettings) => {
          const ui = appSettings.ui ?? appSettings.ui_defaults;
          this.layout.hydrateUiScaleFromBackend(ui);
          this.shortcuts.hydrateFromBackend(ui);
          this.playbackSettings.hydrateFromBackend(ui);
          this.toast.hydrateFromBackend(ui);
          this.partySession.hydrateUiFromBackend(ui);
          this.lyricsColors.hydrateFromBackend(ui);
          this.lyricsDisplay.hydrateFromBackend(ui);
          this.audioPlayer.hydrateFromBackend(ui);
          this.splash.dismissBootSplash();
        });
    }

    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((event) => {
        if (!this.logsWindow) {
          this.clientLogs.debug('router', `Route → ${event.urlAfterRedirects || '/'}`, 'ui');
        }
        if (!this.isCatalogRoute(event.urlAfterRedirects)) {
          const content = this.contentElement()?.nativeElement;
          if (content) content.scrollTop = 0;
        }
      });
  }

  private syncKeepAwake(enabled: boolean): void {
    if (!this.isTauri) return;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('set_keep_awake', { enabled }))
      .catch(() => undefined);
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
    if (this.lastKeepAwake) {
      this.lastKeepAwake = false;
      this.syncKeepAwake(false);
    }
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
    if (!this.logsWindow) {
      this.document.removeEventListener('mouseover', this.onSuppressNativeTooltip, true);
      this.document.removeEventListener('focusin', this.onSuppressNativeTooltip, true);
    }
  }

  private isCatalogRoute(url: string): boolean {
    return this.router.parseUrl(url).root.children['primary']?.segments[0]?.path === 'catalog';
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
    const hasOpenModal = Boolean(
      this.document.querySelector('[aria-modal="true"]'),
    );
    if (hasOpenModal) {
      this.contextMenu.set(null);
      return;
    }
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
      page: this.isCatalogRoute(url) ? 'catalog' : this.isSettingsRoute(url) ? 'settings' : 'other',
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

  openContextCatalog(): void {
    this.contextMenu.set(null);
    void this.router.navigateByUrl('/catalog');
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

  refreshContextCatalog(): void {
    this.contextMenu.set(null);
    void this.library.refreshFromDisk().catch((error: unknown) => {
      console.error('Could not refresh catalog:', error);
    });
  }

  openDevLogs(): void {
    this.contextMenu.set(null);
    void this.devLogs.openWindow();
  }

  @HostListener('document:keydown', ['$event'])
  onGlobalShortcuts(event: KeyboardEvent): void {
    if (
      this.logsWindow ||
      event.repeat ||
      event.defaultPrevented ||
      this.shortcuts.isRecording() ||
      this.shortcuts.isBypassed()
    ) {
      return;
    }

    if (this.shortcuts.matches('webview-find', event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void this.shortcuts.triggerWebViewFind();
      return;
    }

    const target = event.target as HTMLElement | null;
    const isTyping = Boolean(
      target?.isContentEditable || target?.closest('input, textarea, select'),
    );
    const hasModifier = event.ctrlKey || event.metaKey || event.altKey;

    if (!isTyping || hasModifier) {
      if (this.shortcuts.matches('nav-player', event)) {
        event.preventDefault();
        this.layout.closeSidebar();
        void this.router.navigateByUrl('/');
        return;
      }
      if (this.shortcuts.matches('nav-library', event)) {
        event.preventDefault();
        this.layout.closeSidebar();
        void this.router.navigateByUrl('/catalog');
        return;
      }
      if (this.shortcuts.matches('nav-settings', event)) {
        event.preventDefault();
        this.layout.closeSidebar();
        void this.router.navigateByUrl('/settings');
        return;
      }
    }

    if (isTyping) return;

    const hasModal = Boolean(
      this.document.querySelector('[aria-modal="true"]'),
    );

    if (!hasModal) {
      if (this.shortcuts.matches('toggle-sidebar', event)) {
        event.preventDefault();
        this.layout.toggleSidebar();
        return;
      }
      if (this.shortcuts.matches('toggle-queue', event)) {
        event.preventDefault();
        this.layout.toggleQueue();
        return;
      }
      if (this.shortcuts.matches('mic-mute', event)) {
        event.preventDefault();
        this.micPitch.toggleMute(true);
        return;
      }
      if (this.shortcuts.matches('toggle-mic-monitor', event)) {
        event.preventDefault();
        const next = !this.micPitch.monitorEnabled();
        void this.micPitch.setMonitorEnabled(next);
        this.toast.toggle('mic-monitor', next ? 'Live monitor on' : 'Live monitor off', {
          icon: 'headphones',
          accentColor: next ? '#71cfa9' : '#94a3b8',
        });
        return;
      }
      if (this.shortcuts.matches('toggle-voice-fx', event)) {
        event.preventDefault();
        const next = !this.voiceFx.masterEnabled();
        this.voiceFx.setMasterEnabled(next);
        this.toast.toggle('voice-fx', next ? 'Voice FX on' : 'Voice FX bypassed', {
          icon: 'sparkles',
          accentColor: next ? '#b6a8e6' : '#94a3b8',
        });
        return;
      }
      if (this.shortcuts.matches('toggle-auto-key', event)) {
        event.preventDefault();
        const next = !this.partySession.autoAdjustKey();
        this.partySession.setAutoAdjustKey(next);
        this.toast.toggle('auto-key', next ? 'Auto key match on' : 'Auto key match off', {
          icon: 'sliders',
          accentColor: next ? '#6fd3e3' : '#94a3b8',
        });
        return;
      }
      if (this.shortcuts.matches('toggle-lyrics-script', event)) {
        event.preventDefault();
        const next =
          this.lyricsDisplay.mode() === 'transliteration' ? 'original' : 'transliteration';
        this.lyricsDisplay.setMode(next);
        this.toast.toggle(
          'lyrics-script',
          next === 'transliteration' ? 'Lyrics: Romanized' : 'Lyrics: Original script',
          {
            icon: 'languages',
            accentColor: '#b6a8e6',
          },
        );
        return;
      }
    }

    if (
      !this.shortcuts.matches('play-pause', event) ||
      target?.closest('button, a, [role="button"], [role="slider"]')
    ) {
      return;
    }

    if (this.audioPlayer.isPlaying()) {
      event.preventDefault();
      this.audioPlayer.pause();
    } else if (this.audioPlayer.hasMedia) {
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

  onMetadataSaved(updated: SongManifest): void {
    const previous = this.entryActions.editingSong();
    const renamed =
      !!previous &&
      (previous.artist !== updated.artist ||
        previous.album !== updated.album ||
        previous.title !== updated.title);
    const coverChanged = !!previous && previous.cover_url !== updated.cover_url;

    if (previous) {
      this.library.replaceSong(previous, updated);
    } else {
      this.library.replaceSong(updated, updated);
    }
    this.entryActions.editingSongs.set([updated]);

    const active = this.songs.currentSong();
    const matchKey = songKey(previous ?? updated);
    if (active && (songKey(active) === matchKey || songKey(active) === songKey(updated))) {
      this.songs.setNowPlaying(updated, this.songs.currentQueueTaskId());
    }

    if (renamed || coverChanged) {
      this.playlists.refresh();
    }
  }

  onBatchMetadataSaved(event: {
    pairs: { previous: SongRef; updated: SongManifest }[];
  }): void {
    if (!event.pairs.length) return;
    this.library.replaceSongsBatch(event.pairs);

    const byOld = new Map(event.pairs.map((p) => [songKey(p.previous), p.updated]));
    this.entryActions.editingSongs.update((list) =>
      list.map((song) => byOld.get(songKey(song)) ?? song),
    );

    const active = this.songs.currentSong();
    if (active) {
      const replacement = byOld.get(songKey(active));
      if (replacement) {
        this.songs.setNowPlaying(replacement, this.songs.currentQueueTaskId());
      }
    }

    const anyPlaylistImpact = event.pairs.some(
      ({ previous, updated }) =>
        previous.artist !== updated.artist ||
        previous.album !== updated.album ||
        previous.title !== updated.title ||
        ('cover_url' in previous && (previous as SongManifest).cover_url !== updated.cover_url),
    );
    if (anyPlaylistImpact) {
      this.playlists.refresh();
    }
  }

  onMidiPromoted(event: { removed: SongRef; studio: SongManifest }): void {
    this.library.promoteSongCleanup(event.removed, event.studio);
    this.entryActions.editingSongs.set([event.studio]);

    const active = this.songs.currentSong();
    if (active && songKey(active) === songKey(event.removed)) {
      this.songs.setNowPlaying(event.studio, this.songs.currentQueueTaskId());
    }
    this.playlists.refresh();
  }
}