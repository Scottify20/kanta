import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import {
  LucideAlertCircle,
  LucideCheckCircle2,
  LucideCrown,
  LucideListMusic,
  LucideMaximize2,
  LucideMinimize2,
  LucideQrCode,
  LucideRefreshCw,
  LucideSearch,
  LucideShield,
  LucideSlidersHorizontal,
  LucideUser,
  LucideWifiOff,
} from '@lucide/angular';

import { RemoteApiService } from './data-access/remote-api.service';
import { RemoteHapticsService } from './data-access/remote-haptics.service';
import { RemoteTabId } from './data-access/remote.models';
import { RemoteBrowse } from './ui/remote-browse/remote-browse';
import { RemoteControls } from './ui/remote-controls/remote-controls';
import { RemoteHostSheet } from './ui/remote-host-sheet/remote-host-sheet';
import { RemoteMetadataEditor } from './ui/remote-metadata-editor/remote-metadata-editor';
import { RemoteOnboarding } from './ui/remote-onboarding/remote-onboarding';
import { RemoteProfileEditor } from './ui/remote-profile-editor/remote-profile-editor';
import { RemoteQrScanner } from './ui/remote-qr-scanner/remote-qr-scanner';
import { RemoteQueue } from './ui/remote-queue/remote-queue';
import { RemoteRecapSheet } from './ui/remote-recap-sheet/remote-recap-sheet';
import { RemoteSelectHost } from './ui/remote-select/remote-select-host';
import { RemoteVocalRange } from './ui/remote-vocal-range/remote-vocal-range';

const REMOTE_TABS: readonly { id: RemoteTabId; label: string }[] = [
  { id: 'browse', label: 'Browse' },
  { id: 'queue', label: 'Queue' },
  { id: 'controls', label: 'Controls' },
];

@Component({
  selector: 'app-remote-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RemoteBrowse,
    RemoteQueue,
    RemoteControls,
    RemoteOnboarding,
    RemoteHostSheet,
    RemoteVocalRange,
    RemoteProfileEditor,
    RemoteQrScanner,
    RemoteRecapSheet,
    RemoteMetadataEditor,
    RemoteSelectHost,
    LucideAlertCircle,
    LucideCheckCircle2,
    LucideCrown,
    LucideListMusic,
    LucideMaximize2,
    LucideMinimize2,
    LucideQrCode,
    LucideRefreshCw,
    LucideSearch,
    LucideShield,
    LucideSlidersHorizontal,
    LucideUser,
    LucideWifiOff,
  ],
  templateUrl: './remote.html',
  styleUrl: './remote.scss',
})
export class RemoteApp {
  readonly api = inject(RemoteApiService);
  private readonly haptics = inject(RemoteHapticsService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly tabs = REMOTE_TABS;
  readonly activeTab = signal<RemoteTabId>('browse');

  readonly indicator = signal({ x: 0, width: 0, ready: false });
  readonly indicatorAnimated = signal(false);
  readonly indicatorTransform = computed(
    () => `translate3d(${this.indicator().x}px, 0, 0)`,
  );

  readonly fullscreenSupported = computed(() => {
    if (typeof document === 'undefined') return false;
    const doc = document as Document & { webkitFullscreenEnabled?: boolean };
    const el = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    return Boolean(doc.fullscreenEnabled || doc.webkitFullscreenEnabled || el.webkitRequestFullscreen);
  });
  readonly isFullscreen = signal(false);
  readonly isLandscape = signal(false);

  readonly browsePanelEl = viewChild<ElementRef<HTMLElement>>('browsePanel');
  private readonly queuePanelEl = viewChild<ElementRef<HTMLElement>>('queuePanel');
  private readonly controlsPanelEl = viewChild<ElementRef<HTMLElement>>('controlsPanel');
  private readonly browseCmp = viewChild<RemoteBrowse>('browseCmp');
  private readonly topBarEl = viewChild<ElementRef<HTMLElement>>('topBar');
  private readonly tabBarEl = viewChild<ElementRef<HTMLElement>>('tabBar');
  private readonly tabBtnEls = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');
  private resizeObserver: ResizeObserver | null = null;
  private topBarObserver: ResizeObserver | null = null;
  private rafId: number | null = null;
  private lastTabTap: { tab: RemoteTabId; atMs: number } | null = null;
  private readonly onContextMenu = (ev: MouseEvent): void => {
    const target = ev.target as HTMLElement | null;
    if (target && (target.tagName === 'IMG' || target.closest('img'))) {
      ev.preventDefault();
    }
  };

  private readonly syncTopBarHeight = (): void => {
    const topBar = this.topBarEl()?.nativeElement;
    if (!topBar || typeof document === 'undefined') return;
    const h = Math.ceil(topBar.getBoundingClientRect().height);
    if (h > 0) {
      document.documentElement.style.setProperty('--remote-topbar-height', `${h}px`);
    }
  };

  private readonly onFullscreenChange = (): void => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    this.isFullscreen.set(Boolean(doc.fullscreenElement || doc.webkitFullscreenElement));
    this.syncOrientation();
    requestAnimationFrame(() => this.syncTopBarHeight());
  };

  private readonly syncOrientation = (): void => {
    if (typeof window === 'undefined') return;
    const land =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(orientation: landscape)').matches
        : window.innerWidth > window.innerHeight;
    if (this.isLandscape() !== land) {
      this.isLandscape.set(land);
      requestAnimationFrame(() => this.syncTopBarHeight());
    }
  };

  readonly isInteractive = computed(() => {
    const s = this.api.connectionState();
    return s === 'ready' || s === 'reconnecting';
  });

  constructor() {
    void this.api.init();

    // Measure sliding bottom-tab indicator whenever active tab or layout changes
    effect(() => {
      const tab = this.activeTab();
      const interactive = this.isInteractive();
      const buttons = this.tabBtnEls();
      void tab;
      void buttons;
      if (!interactive) return;
      untracked(() => this.measureIndicator());
    });

    // Attach ResizeObserver outside NgZone so viewport orientation changes stay jank-free
    effect((onCleanup) => {
      const bar = this.tabBarEl()?.nativeElement;
      if (!bar || typeof ResizeObserver === 'undefined') return;
      let barFrame: number | null = null;
      const scheduleMeasure = (): void => {
        if (barFrame !== null) return;
        barFrame = requestAnimationFrame(() => {
          barFrame = null;
          this.measureIndicator();
        });
      };
      this.ngZone.runOutsideAngular(() => {
        this.resizeObserver = new ResizeObserver(scheduleMeasure);
        this.resizeObserver.observe(bar);
      });
      onCleanup(() => {
        if (barFrame !== null) cancelAnimationFrame(barFrame);
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
      });
    });

    // Keep exact --remote-topbar-height synced for sticky Browse header positioning
    effect((onCleanup) => {
      const topBar = this.topBarEl()?.nativeElement;
      if (!topBar || typeof ResizeObserver === 'undefined') return;
      let topBarFrame: number | null = null;
      const scheduleTopBarSync = (): void => {
        if (topBarFrame !== null) return;
        topBarFrame = requestAnimationFrame(() => {
          topBarFrame = null;
          this.syncTopBarHeight();
        });
      };
      this.ngZone.runOutsideAngular(() => {
        this.syncTopBarHeight();
        this.syncOrientation();
        this.topBarObserver = new ResizeObserver(scheduleTopBarSync);
        this.topBarObserver.observe(topBar);
        window.addEventListener('resize', this.syncTopBarHeight, { passive: true });
        window.addEventListener('resize', this.syncOrientation, { passive: true });
        window.addEventListener('orientationchange', this.syncOrientation, { passive: true });
        window.visualViewport?.addEventListener('resize', this.syncTopBarHeight);
      });
      onCleanup(() => {
        if (topBarFrame !== null) cancelAnimationFrame(topBarFrame);
        this.topBarObserver?.disconnect();
        this.topBarObserver = null;
        window.removeEventListener('resize', this.syncTopBarHeight);
        window.removeEventListener('resize', this.syncOrientation);
        window.removeEventListener('orientationchange', this.syncOrientation);
        window.visualViewport?.removeEventListener('resize', this.syncTopBarHeight);
      });
    });

    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', this.onFullscreenChange);
      document.addEventListener('webkitfullscreenchange', this.onFullscreenChange);
      document.addEventListener('contextmenu', this.onContextMenu);
      this.onFullscreenChange();
    }

    afterNextRender(() => this.measureIndicator());

    this.destroyRef.onDestroy(() => {
      this.resizeObserver?.disconnect();
      this.topBarObserver?.disconnect();
      if (this.rafId !== null) cancelAnimationFrame(this.rafId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('fullscreenchange', this.onFullscreenChange);
        document.removeEventListener('webkitfullscreenchange', this.onFullscreenChange);
        document.removeEventListener('contextmenu', this.onContextMenu);
      }
    });
  }

  selectTab(tab: RemoteTabId): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this.activeTab() === tab) {
      if (this.lastTabTap && this.lastTabTap.tab === tab && now - this.lastTabTap.atMs <= 380) {
        this.lastTabTap = null;
        this.scrollTabToTop(tab);
      } else {
        this.lastTabTap = { tab, atMs: now };
      }
      return;
    }
    this.lastTabTap = { tab, atMs: now };
    this.haptics.tap();
    this.activeTab.set(tab);
  }

  private scrollTabToTop(tab: RemoteTabId): void {
    this.haptics.tick();
    const el =
      tab === 'browse'
        ? this.browsePanelEl()?.nativeElement
        : tab === 'queue'
          ? this.queuePanelEl()?.nativeElement
          : this.controlsPanelEl()?.nativeElement;
    if (tab === 'browse') {
      this.browseCmp()?.revealChrome();
    }
    el?.scrollTo({ top: 0, behavior: 'smooth' });
  }

  openHostControls(): void {
    this.haptics.tap();
    this.api.openHostSheet();
  }

  openSingerSwitch(): void {
    this.haptics.tap();
    this.api.openSingerPicker();
  }

  openQrScanner(): void {
    this.haptics.tap();
    this.api.openQrScanner();
  }

  async toggleFullscreen(): Promise<void> {
    this.haptics.tap();
    if (typeof document === 'undefined') return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const root = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    try {
      if (doc.fullscreenElement || doc.webkitFullscreenElement) {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
      } else {
        if (root.requestFullscreen) await root.requestFullscreen();
        else if (root.webkitRequestFullscreen) await root.webkitRequestFullscreen();
      }
    } catch {
      this.api.showToast('Fullscreen is not permitted by this mobile browser.', 'info');
    }
  }

  private measureIndicator(): void {
    const bar = this.tabBarEl()?.nativeElement;
    const buttons = this.tabBtnEls();
    if (!bar || buttons.length === 0) return;

    const idx = this.tabs.findIndex((t) => t.id === this.activeTab());
    const target = buttons[idx]?.nativeElement;
    if (!target) return;

    const barRect = bar.getBoundingClientRect();
    const btnRect = target.getBoundingClientRect();
    if (btnRect.width <= 0) return;

    const x = Math.round(btnRect.left - barRect.left);
    const width = Math.round(btnRect.width);
    const wasReady = this.indicator().ready;
    this.indicator.set({ x, width, ready: true });

    // Enable CSS transitions only on the animation frame AFTER initial measurement (zero jump)
    if (!wasReady && !this.indicatorAnimated()) {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.indicatorAnimated.set(true);
      });
    }
  }
}
