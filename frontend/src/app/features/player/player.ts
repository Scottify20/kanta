import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  Injector,
  OnDestroy,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  LucideCheck,
  LucideLayoutGrid,
  LucideListMusic,
  LucideMusic,
  LucidePanelLeft,
  LucideQrCode,
  LucideSettings,
  LucideUsers,
  LucideX,
} from '@lucide/angular';

import { SearchBar } from '../../shared/ui/search-bar/search-bar';
import { FullscreenService } from '../../core/shell/fullscreen.service';
import { LayoutService } from '../../core/shell/layout.service';
import { NavigationGuideService } from '../../core/shell/navigation-guide.service';
import { CatalogService } from '../../core/catalog/catalog.service';
import { PartyRemoteService } from '../../core/party/party-remote.service';
import { PopupStateService } from '../../core/shell/popup-state.service';
import { ShortcutsService } from '../../core/shell/shortcuts.service';
import { isImageReady, markImageReady } from '../../shared/util/image-preload';
import { PlayerControllerService } from './data-access/player-controller.service';
import { LyricsStage } from './ui/lyrics-stage/lyrics-stage';
import { PartyHeaderStrip } from './ui/party-header-strip/party-header-strip';
import { PlayerDock } from './ui/player-dock/player-dock';
import { ScoringRecapModal } from './ui/scoring-recap-modal/scoring-recap-modal';

const MORPH_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const ENTRY_MORPH_MS = 480;
const EXIT_MORPH_MS = 460;

@Component({
  selector: 'app-player',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [PlayerControllerService],
  imports: [
    RouterLink,
    SearchBar,
    LyricsStage,
    PlayerDock,
    PartyHeaderStrip,
    ScoringRecapModal,
    LucideCheck,
    LucideLayoutGrid,
    LucideListMusic,
    LucideMusic,
    LucidePanelLeft,
    LucideQrCode,
    LucideUsers,
    LucideX,
    LucideSettings,
  ],
  templateUrl: './player.html',
  styleUrl: './player.scss',
})
export class Player implements OnDestroy {
  readonly active = input(true);

  private readonly searchBar = viewChild(SearchBar);
  readonly searchActive = computed(
    () => !!(this.searchBar()?.focused() || this.searchBar()?.open()),
  );

  readonly controller = inject(PlayerControllerService);
  readonly layout = inject(LayoutService);
  readonly navGuide = inject(NavigationGuideService);
  readonly partyRemote = inject(PartyRemoteService);
  private readonly fullscreen = inject(FullscreenService);
  private readonly popupState = inject(PopupStateService);
  private readonly shortcuts = inject(ShortcutsService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);

  readonly library = inject(CatalogService);
  readonly catalogEmpty = computed(
    () => this.library.loaded() && this.library.totalSongsCount() === 0,
  );

  private readonly announcementCardEl = viewChild<ElementRef<HTMLElement>>('announcementCard');
  private readonly announcementArtEl = viewChild<ElementRef<HTMLElement>>('announcementArt');
  private readonly announcementTitleEl = viewChild<ElementRef<HTMLElement>>('announcementTitle');
  private readonly announcementArtistEl = viewChild<ElementRef<HTMLElement>>('announcementArtist');
  private readonly announcementEyebrowEl =
    viewChild<ElementRef<HTMLElement>>('announcementEyebrow');
  private readonly announcementSingersEl =
    viewChild<ElementRef<HTMLElement>>('announcementSingers');
  private readonly announcementProgressEl =
    viewChild<ElementRef<HTMLElement>>('announcementProgress');
  private readonly announcementProgressFillEl = viewChild<ElementRef<HTMLElement>>(
    'announcementProgressFill',
  );

  readonly trackAreaCollapsed = signal(false);
  readonly isSeeking = signal(false);
  private readonly loadedAnnouncementCover = signal<string | null>(null);

  readonly announcementCoverInstant = computed(() => {
    const url = this.controller.announcement()?.coverUrl;
    return !!url && isImageReady(url);
  });

  readonly announcementCoverLoaded = computed(() => {
    const url = this.controller.announcement()?.coverUrl;
    return !!url && (this.announcementCoverInstant() || this.loadedAnnouncementCover() === url);
  });

  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAnimatedAnnouncementId = 0;
  private morphSeq = 0;
  private activeMorphAnimations: Animation[] = [];
  private progressAnim: Animation | null = null;

  constructor() {
    this.controller.setExitMorphHandler(() => this.runAnnouncementExitMorph());

    effect(() => {
      if (!this.active()) {
        untracked(() => {
          this.morphSeq++;
          this.popupState.closeGroup('player');
          this.cancelMorphAnimations();
          this.cancelProgressAnimation();
        });
      }
    });

    // Keep the announcement progress bar synchronized when user pauses/resumes during lead-in.
    effect(() => {
      const paused = this.controller.leadInPaused();
      untracked(() => {
        if (!this.progressAnim) return;
        if (paused) this.progressAnim.pause();
        else this.progressAnim.play();
      });
    });

    effect(() => {
      const isActive = this.active();
      const intro = this.controller.announcement();
      if (!intro) {
        untracked(() => {
          this.morphSeq++;
          this.cancelMorphAnimations();
          this.cancelProgressAnimation();
        });
        return;
      }
      if (!isActive || intro.exiting || intro.id === this.lastAnimatedAnnouncementId) {
        return;
      }
      this.lastAnimatedAnnouncementId = intro.id;

      const seq = ++this.morphSeq;
      untracked(() => {
        this.cancelMorphAnimations();
        this.cancelProgressAnimation();
        afterNextRender(
          () => {
            if (seq !== this.morphSeq || !this.active()) return;
            this.runAnnouncementEntryMorph(intro.originRect, intro.durationMs);
          },
          { injector: this.injector },
        );
      });
    });

    effect((onCleanup) => {
      if (!this.active() || !this.controller.announcement()) return;
      const onKeydown = (event: KeyboardEvent): void => {
        if (this.shortcuts.isRecording()) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest('input, textarea, select')) return;
        if (event.code === 'Space' || event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          this.controller.skipAnnouncement();
        }
      };
      this.document.addEventListener('keydown', onKeydown, { capture: true });
      onCleanup(() => this.document.removeEventListener('keydown', onKeydown, { capture: true }));
    });

    // Configurable stage shortcuts routed through ShortcutsService.
    effect((onCleanup) => {
      if (!this.active()) return;
      const onShortcut = (event: KeyboardEvent): void => {
        if (
          event.defaultPrevented ||
          event.repeat ||
          this.shortcuts.isRecording() ||
          this.controller.announcement() ||
          this.searchActive()
        ) {
          return;
        }
        const target = event.target as HTMLElement | null;
        if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
        if (this.document.querySelector('[aria-modal="true"]')) return;

        const onSlider = Boolean(target?.closest('[role="slider"], input[type="range"]'));

        if (this.shortcuts.matches('prev-track', event) && this.controller.hasPrevious()) {
          event.preventDefault();
          void this.controller.playPrevious();
        } else if (this.shortcuts.matches('next-track', event) && this.controller.hasNext()) {
          event.preventDefault();
          void this.controller.playNext();
        } else if (!onSlider && this.shortcuts.matches('seek-back', event)) {
          event.preventDefault();
          this.controller.seekRelativeSeconds(-5);
          this.revealDock();
        } else if (!onSlider && this.shortcuts.matches('seek-forward', event)) {
          event.preventDefault();
          this.controller.seekRelativeSeconds(5);
          this.revealDock();
        } else if (
          this.shortcuts.matches('cycle-guide-melody', event) &&
          this.controller.canControlGuideMelody()
        ) {
          event.preventDefault();
          this.controller.cycleGuideMelodyModeShortcut();
        } else if (this.shortcuts.matches('cycle-pitch-guide', event)) {
          event.preventDefault();
          this.controller.cyclePitchGuideModeShortcut();
        } else if (
          this.shortcuts.matches('toggle-playback-mode', event) &&
          this.controller.canSwitchPlaybackMode()
        ) {
          event.preventDefault();
          this.controller.togglePlaybackModeShortcut();
        } else if (this.shortcuts.matches('lyrics-offset-back', event)) {
          event.preventDefault();
          this.controller.nudgeLyricsOffsetShortcut(-0.1);
        } else if (this.shortcuts.matches('lyrics-offset-forward', event)) {
          event.preventDefault();
          this.controller.nudgeLyricsOffsetShortcut(0.1);
        }
      };
      this.document.addEventListener('keydown', onShortcut);
      onCleanup(() => this.document.removeEventListener('keydown', onShortcut));
    });

    // Re-arm dock auto-hide whenever fullscreen is active on boot/refresh or when returning to Player.
    effect(() => {
      const fs = this.fullscreen.active();
      const visible = this.active();
      const hasTrack = this.controller.hasTrack();
      if (fs && visible && hasTrack) {
        untracked(() => this.startHideTimer());
      } else if (!fs) {
        untracked(() => {
          this.clearHideTimer();
          this.trackAreaCollapsed.set(false);
        });
      }
    });

    effect(() => {
      if (!this.popupState.anyOpen() && !this.isSeeking() && untracked(() => this.isFullScreen())) {
        untracked(() => this.startHideTimer());
      }
    });
  }

  onAnnouncementCoverLoad(url: string): void {
    markImageReady(url);
    this.loadedAnnouncementCover.set(url);
  }

  onAnnouncementOrigin(rect: DOMRect): void {
    this.controller.recordAnnouncementOrigin(rect);
  }

  isFullScreen(): boolean {
    return this.fullscreen.active();
  }

  toggleFullScreen(): Promise<void> {
    return this.fullscreen.toggle();
  }

  ngOnDestroy(): void {
    this.morphSeq++;
    this.controller.setExitMorphHandler(null);
    this.cancelMorphAnimations();
    this.cancelProgressAnimation();
    this.clearHideTimer();
  }

  onDockEnter(): void {
    if (!this.trackAreaCollapsed()) this.clearHideTimer();
  }

  revealDock(): void {
    if (!this.isFullScreen()) return;
    this.clearHideTimer();
    this.trackAreaCollapsed.set(false);
  }

  onDockLeave(): void {
    if (!this.isFullScreen() || this.isSeeking()) return;
    this.startHideTimer();
  }

  private hasVisibleOrigin(rect: DOMRect | null): rect is DOMRect {
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    if (typeof window === 'undefined') return true;
    return (
      rect.right > 0 &&
      rect.left < window.innerWidth &&
      rect.bottom > 0 &&
      rect.top < window.innerHeight
    );
  }

  private runAnnouncementEntryMorph(originRect: DOMRect | null, durationMs: number): void {
    this.cancelMorphAnimations();
    this.cancelProgressAnimation();
    if (!this.active()) return;

    const titleEl = this.announcementTitleEl()?.nativeElement;
    const artistEl = this.announcementArtistEl()?.nativeElement;
    if (titleEl) titleEl.style.transformOrigin = '';
    if (artistEl) artistEl.style.transformOrigin = '';

    const fillEl = this.announcementProgressFillEl()?.nativeElement;
    if (fillEl && fillEl.isConnected && durationMs > 0) {
      this.progressAnim = fillEl.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
        duration: durationMs,
        easing: 'linear',
        fill: 'forwards',
      });
      if (this.controller.leadInPaused()) {
        this.progressAnim.pause();
      }
    }

    if (this.prefersReducedMotion()) return;

    const card = this.announcementCardEl()?.nativeElement;
    if (!card || !card.isConnected) return;

    if (this.hasVisibleOrigin(originRect)) {
      const cardRect = card.getBoundingClientRect();
      const dx = originRect.left + originRect.width / 2 - (cardRect.left + cardRect.width / 2);
      const dy = originRect.top + originRect.height / 2 - (cardRect.top + cardRect.height / 2);
      this.trackAnimation(
        card.animate(
          [
            { opacity: 0, transform: `translate3d(${dx}px, ${dy}px, 0) scale(0.32)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
          ],
          { duration: ENTRY_MORPH_MS, easing: MORPH_EASING, fill: 'backwards' },
        ),
      );
    } else {
      this.trackAnimation(
        card.animate(
          [
            { opacity: 0, transform: 'translate3d(0, 18px, 0) scale(0.94)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
          ],
          { duration: 360, easing: MORPH_EASING, fill: 'backwards' },
        ),
      );
    }
  }

  /** Morphs announcement album art, song title, and artist seamlessly into the stage & dock. */
  private async runAnnouncementExitMorph(): Promise<void> {
    const seq = ++this.morphSeq;
    this.cancelMorphAnimations();
    if (!this.active() || this.prefersReducedMotion()) return;

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (seq !== this.morphSeq || !this.active()) return;

    const root = this.host.nativeElement;
    const artEl = this.announcementArtEl()?.nativeElement;
    const titleEl = this.announcementTitleEl()?.nativeElement;
    const artistEl = this.announcementArtistEl()?.nativeElement;
    const eyebrowEl = this.announcementEyebrowEl()?.nativeElement;
    const singersEl = this.announcementSingersEl()?.nativeElement;
    const progressEl = this.announcementProgressEl()?.nativeElement;

    const targetArt = root.querySelector<HTMLElement>('.album-art-frame');
    const targetTitle = root.querySelector<HTMLElement>('.player-dock .track-title');
    const targetArtist = root.querySelector<HTMLElement>('.player-dock .track-artist-album');

    const animations: Animation[] = [];

    for (const el of [eyebrowEl, singersEl, progressEl]) {
      if (!el) continue;
      animations.push(
        this.trackAnimation(
          el.animate(
            [
              { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
              { opacity: 0, transform: 'translate3d(0, -10px, 0) scale(0.95)' },
            ],
            { duration: 200, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' },
          ),
        ),
      );
    }

    if (artEl) {
      const src = artEl.getBoundingClientRect();
      const tgt = targetArt?.getBoundingClientRect();
      if (tgt && tgt.width > 0 && tgt.height > 0 && src.width > 0) {
        const dx = tgt.left + tgt.width / 2 - (src.left + src.width / 2);
        const dy = tgt.top + tgt.height / 2 - (src.top + src.height / 2);
        const scale = tgt.width / src.width;
        const srcRadius = parseFloat(getComputedStyle(artEl).borderRadius) || 22;
        const tgtRadius = parseFloat(getComputedStyle(targetArt!).borderRadius) || 18;
        const endRadius = `${(tgtRadius / scale).toFixed(2)}px`;
        animations.push(
          this.trackAnimation(
            artEl.animate(
              [
                {
                  transform: 'translate3d(0, 0, 0) scale(1)',
                  borderRadius: `${srcRadius}px`,
                  opacity: 1,
                },
                {
                  transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`,
                  borderRadius: endRadius,
                  opacity: 1,
                },
              ],
              { duration: EXIT_MORPH_MS, easing: MORPH_EASING, fill: 'forwards' },
            ),
          ),
        );
      } else {
        animations.push(
          this.trackAnimation(
            artEl.animate(
              [
                { opacity: 1, transform: 'scale(1)' },
                { opacity: 0, transform: 'scale(0.88)' },
              ],
              { duration: 280, easing: MORPH_EASING, fill: 'forwards' },
            ),
          ),
        );
      }
    }

    if (titleEl) {
      const src = titleEl.getBoundingClientRect();
      const tgt = targetTitle?.getBoundingClientRect();
      if (tgt && tgt.width > 0 && tgt.height > 0 && src.width > 0) {
        const srcFont = parseFloat(getComputedStyle(titleEl).fontSize) || 36;
        const tgtFont = parseFloat(getComputedStyle(targetTitle!).fontSize) || 24;
        const scale = Math.max(0.45, Math.min(1, tgtFont / srcFont));
        const dx = tgt.left - src.left;
        const dy = tgt.top - src.top;
        const wrapped = src.height > srcFont * 1.65;
        titleEl.style.transformOrigin = '0 0';
        animations.push(
          this.trackAnimation(
            titleEl.animate(
              wrapped
                ? [
                    { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 },
                    {
                      transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`,
                      opacity: 0.9,
                      offset: 0.8,
                    },
                    { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`, opacity: 0 },
                  ]
                : [
                    { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 },
                    { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`, opacity: 1 },
                  ],
              { duration: EXIT_MORPH_MS, easing: MORPH_EASING, fill: 'forwards' },
            ),
          ),
        );
      } else {
        animations.push(
          this.trackAnimation(
            titleEl.animate([{ opacity: 1 }, { opacity: 0 }], {
              duration: 240,
              easing: 'ease-out',
              fill: 'forwards',
            }),
          ),
        );
      }
    }

    if (artistEl) {
      const src = artistEl.getBoundingClientRect();
      const tgt = targetArtist?.getBoundingClientRect();
      if (tgt && tgt.width > 0 && tgt.height > 0 && src.width > 0) {
        const srcFont = parseFloat(getComputedStyle(artistEl).fontSize) || 19;
        const tgtFont = parseFloat(getComputedStyle(targetArtist!).fontSize) || 15;
        const scale = Math.max(0.6, Math.min(1, tgtFont / srcFont));
        const dx = tgt.left - src.left;
        const dy = tgt.top - src.top;
        artistEl.style.transformOrigin = '0 0';
        animations.push(
          this.trackAnimation(
            artistEl.animate(
              [
                { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 },
                { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`, opacity: 1 },
              ],
              { duration: EXIT_MORPH_MS, easing: MORPH_EASING, fill: 'forwards' },
            ),
          ),
        );
      } else {
        animations.push(
          this.trackAnimation(
            artistEl.animate([{ opacity: 1 }, { opacity: 0 }], {
              duration: 220,
              easing: 'ease-out',
              fill: 'forwards',
            }),
          ),
        );
      }
    }

    if (!animations.length) return;
    await Promise.allSettled(animations.map((anim) => anim.finished));
  }

  private trackAnimation(anim: Animation): Animation {
    this.activeMorphAnimations.push(anim);
    anim.finished
      .catch(() => undefined)
      .finally(() => {
        this.activeMorphAnimations = this.activeMorphAnimations.filter((a) => a !== anim);
      });
    return anim;
  }

  private cancelMorphAnimations(): void {
    for (const anim of this.activeMorphAnimations) {
      anim.cancel();
    }
    this.activeMorphAnimations = [];
  }

  private cancelProgressAnimation(): void {
    this.progressAnim?.cancel();
    this.progressAnim = null;
  }

  private prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    );
  }

  private startHideTimer(): void {
    this.clearHideTimer();
    this.hideTimer = setTimeout(() => {
      if (this.isFullScreen() && !this.isSeeking() && !this.popupState.anyOpen()) {
        this.trackAreaCollapsed.set(true);
      }
    }, 3000);
  }

  private clearHideTimer(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
}
