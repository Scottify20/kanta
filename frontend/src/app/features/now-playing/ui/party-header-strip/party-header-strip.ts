import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  TemplateRef,
  ViewContainerRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { LucideBookmark, LucidePencil, LucideUserMinus } from '@lucide/angular';

import { PopupHoverGroupService, PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { SongAssignmentDialog } from '../../../../shared/components/song-assignment-dialog/song-assignment-dialog';
import { PopupStateService } from '../../../../shared/services/popup-state.service';
import {
  PartySessionService,
  QueueSingerAssignment,
  UserProfile,
} from '../../../../shared/services/party-session.service';
import { SongsService } from '../../../../shared/services/songs.service';
import { QueueService } from '../../../queue/data-access/queue.service';
import { QueueItem } from '../../../queue/interfaces/queue.models';
import { ToastService } from '../../../../shared/services/toast.service';
import { VocalRangeModal } from '../../../settings/ui/vocal-range-modal/vocal-range-modal';

import {
  PartyQueuePreview,
  QueuePreviewSelectEvent,
  UpNextMorphPayload,
} from './party-queue-preview/party-queue-preview';
import { PartyAddSinger } from './party-add-singer/party-add-singer';
import { PartyEditSinger } from './party-edit-singer/party-edit-singer';
import { PartyRemoveSinger, RemoveSingerConfirmation } from './party-remove-singer/party-remove-singer';
import { computeInitials } from './party-singer-form.util';

interface ActiveMorphGhost extends UpNextMorphPayload {
  targetPrimary: UserProfile;
  targetSecondary: UserProfile | null;
  targetIsDuet: boolean;
}

interface ExitingAvatarGhost {
  key: string;
  singer: UserProfile;
  left: number;
  top: number;
}

interface ExitingRosterPillGhost {
  rect: DOMRect;
  singers: UserProfile[];
}

interface HeaderRectSnapshot {
  currentSingerRect: DOMRect | null;
  rosterMoreRect: DOMRect | null;
  avatarRects: Map<string, DOMRect>;
  trackRects: Map<string, DOMRect>;
  prevVisibleInactive: UserProfile[];
}

const MORPH_DURATION_MS = 380;
const HEADER_FLIP_MS = 340;
const FLUID_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

@Component({
  selector: 'app-party-header-strip',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    SongAssignmentDialog,
    VocalRangeModal,
    PartyQueuePreview,
    PartyAddSinger,
    PartyEditSinger,
    PartyRemoveSinger,
    LucideBookmark,
    LucidePencil,
    LucideUserMinus,
  ],
  templateUrl: './party-header-strip.html',
  styleUrl: './party-header-strip.scss',
})
export class PartyHeaderStrip {
  readonly active = input(true);
  readonly queuePreview = input<QueueItem[]>([]);
  readonly upNextActive = input<boolean | null>(null);
  readonly playing = input(false);
  readonly currentTime = input(0);
  readonly duration = input(0);

  readonly announcementOrigin = output<DOMRect>();
  readonly trackSelected = output<QueuePreviewSelectEvent>();

  protected readonly party = inject(PartySessionService);
  protected readonly hoverGroups = inject(PopupHoverGroupService);
  private readonly songs = inject(SongsService);
  private readonly queue = inject(QueueService);
  private readonly popups = inject(PopupStateService);
  private readonly toast = inject(ToastService);
  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly queueSnapshot = toSignal(this.queue.queue$, { initialValue: null });

  private readonly partyPopupGroup = viewChild<ElementRef<HTMLElement>>('partyPopupGroup');
  private readonly queuePreviewComp = viewChild(PartyQueuePreview);
  private readonly singerMenu = viewChild<PopupPanel>('singerMenu');
  private readonly songAssignMenu = viewChild<PopupPanel>('songAssignMenu');
  private readonly editSingerComponent = viewChild(PartyEditSinger);
  private readonly addSingerComponent = viewChild(PartyAddSinger);
  private readonly removeSingerComponent = viewChild(PartyRemoveSinger);
  private readonly calibrationModalTemplate = viewChild<TemplateRef<unknown>>('calibrationModalTemplate');

  private readonly currentSingerButton = viewChild<ElementRef<HTMLElement>>('currentSingerButton');
  private readonly currentSingerBg = viewChild<ElementRef<HTMLElement>>('currentSingerBg');
  private readonly rosterMoreButton = viewChild<ElementRef<HTMLElement>>('rosterMoreButton');
  private readonly rosterMoreBg = viewChild<ElementRef<HTMLElement>>('rosterMoreBg');

  private readonly morphGhostEl = viewChild<ElementRef<HTMLElement>>('morphGhostEl');
  private readonly morphBgFromEl = viewChild<ElementRef<HTMLElement>>('morphBgFromEl');
  private readonly morphBgToEl = viewChild<ElementRef<HTMLElement>>('morphBgToEl');
  private readonly morphFromEl = viewChild<ElementRef<HTMLElement>>('morphFromEl');
  private readonly morphToEl = viewChild<ElementRef<HTMLElement>>('morphToEl');

  readonly selectedSinger = signal<UserProfile | null>(null);
  readonly editingProfile = signal<UserProfile | null>(null);

  readonly activatingSingerId = signal<string | null>(null);
  readonly handoffLanded = signal(false);
  readonly morphGhost = signal<ActiveMorphGhost | null>(null);
  readonly hidingCurrentSingerForMorph = signal(false);
  readonly exitingAvatars = signal<ExitingAvatarGhost[]>([]);
  readonly exitingRosterPill = signal<ExitingRosterPillGhost | null>(null);

  readonly calibratingProfile = signal<UserProfile | null>(null);
  private calibrationOverlayRef: OverlayRef | null = null;
  private calibratingTarget: 'guest-draft' | 'edit-profile' = 'guest-draft';

  private layoutInitialized = false;
  private lastLayoutKey = '';
  private lastVisibleInactive: UserProfile[] = [];
  private exitCounter = 0;
  private headerFlipSeq = 0;

  private activateTimer: ReturnType<typeof setTimeout> | null = null;
  private landedTimer: ReturnType<typeof setTimeout> | null = null;
  private clearEditTimer: ReturnType<typeof setTimeout> | null = null;
  private exitingPillTimer: ReturnType<typeof setTimeout> | null = null;
  private exitingAvatarTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private morphFrame1: number | null = null;
  private morphFrame2: number | null = null;
  private morphAnimations: Animation[] = [];
  private elementAnimations = new WeakMap<HTMLElement, Animation>();
  private activeHeaderAnimations = new Set<Animation>();

  readonly currentSong = this.songs.currentSong;

  private readonly currentQueueItem = computed<QueueItem | null>(() => {
    const taskId = this.songs.currentQueueTaskId();
    if (!taskId) return null;
    return this.queueSnapshot()?.karaoke_queue.find((item) => item.task_id === taskId) ?? null;
  });

  readonly mergedDuetSingers = computed<{ primary: UserProfile; secondary: UserProfile } | null>(() => {
    const isDuet = this.currentSong()?.is_duet === true || this.currentQueueItem()?.is_duet === true;
    if (!isDuet) return null;
    const taskId = this.songs.currentQueueTaskId();
    const primary = (taskId ? this.party.queueSinger(taskId, 'primary') : null) ?? this.party.currentSinger();
    const secondary = (taskId ? this.party.queueSinger(taskId, 'secondary') : null) ?? this.party.currentDuetSinger();
    if (!primary || !secondary || primary.id === secondary.id) return null;
    return { primary, secondary };
  });

  readonly activeSoloSinger = computed<UserProfile | null>(() => {
    if (this.mergedDuetSingers()) return null;
    return this.party.currentSinger() ?? this.party.roster()[0] ?? null;
  });

  private readonly activeSingerKey = computed<string>(() => {
    const duet = this.mergedDuetSingers();
    if (duet) return `duet:${duet.primary.id}:${duet.secondary.id}`;
    const solo = this.activeSoloSinger();
    return solo ? `solo:${solo.id}` : 'none';
  });

  readonly inactiveSingers = computed<UserProfile[]>(() => {
    const roster = this.party.roster();
    const duet = this.mergedDuetSingers();
    if (duet) {
      return roster.filter((s) => s.id !== duet.primary.id && s.id !== duet.secondary.id);
    }
    const active = this.activeSoloSinger();
    return active ? roster.filter((s) => s.id !== active.id) : roster;
  });

  readonly visibleInactiveSingers = computed<UserProfile[]>(() =>
    this.inactiveSingers().slice(0, 3),
  );

  private readonly headerLayoutKey = computed(() => {
    const active = this.activeSingerKey();
    const visible = this.visibleInactiveSingers().map((s) => s.id).join(',');
    const overflow = Math.max(0, this.inactiveSingers().length - 3);
    const activeName = this.mergedDuetSingers()
      ? `${this.mergedDuetSingers()!.primary.name}&${this.mergedDuetSingers()!.secondary.name}`
      : (this.activeSoloSinger()?.name ?? '');
    return `${active}|${activeName}|${visible}|${overflow}`;
  });

  readonly currentSongAssignment = computed<QueueSingerAssignment>(() => {
    const taskId = this.songs.currentQueueTaskId();
    if (taskId) return this.party.queueAssignment(taskId);
    const duet = this.mergedDuetSingers();
    if (duet) {
      return {
        primarySingerId: duet.primary.id,
        secondarySingerId: duet.secondary.id,
        prioritySingerId: null,
      };
    }
    return {
      primarySingerId: this.activeSoloSinger()?.id ?? null,
      secondarySingerId: null,
      prioritySingerId: null,
    };
  });

  constructor() {
    effect((onCleanup) => {
      const el = this.partyPopupGroup()?.nativeElement;
      if (!el) return;
      onCleanup(this.hoverGroups.registerContainer('party-header', el));
    });

    effect(() => {
      if (!this.active()) {
        untracked(() => {
          this.hoverGroups.disarm('party-header');
          this.cancelMorphFlight();
          this.cancelHeaderAnimations();
          this.exitingAvatars.set([]);
          this.exitingRosterPill.set(null);
        });
      }
    });

    effect(() => {
      const nextKey = this.headerLayoutKey();
      const nextVisibleInactive = this.visibleInactiveSingers();

      untracked(() => {
        if (!this.layoutInitialized || !this.active()) {
          this.layoutInitialized = true;
          this.lastLayoutKey = nextKey;
          this.lastVisibleInactive = nextVisibleInactive;
          return;
        }
        if (nextKey === this.lastLayoutKey) return;

        this.cancelHeaderAnimations();
        const snapshot = this.captureHeaderSnapshot();
        this.lastLayoutKey = nextKey;
        this.lastVisibleInactive = nextVisibleInactive;

        if (!this.prefersReducedMotion()) {
          this.scheduleHeaderFlip(snapshot, nextVisibleInactive);
        }
      });
    });

    this.destroyRef.onDestroy(() => {
      this.cancelMorphFlight();
      this.cancelHeaderAnimations();
      if (this.activateTimer) clearTimeout(this.activateTimer);
      if (this.landedTimer) clearTimeout(this.landedTimer);
      if (this.clearEditTimer) clearTimeout(this.clearEditTimer);
      if (this.exitingPillTimer) clearTimeout(this.exitingPillTimer);
      for (const timer of this.exitingAvatarTimers.values()) clearTimeout(timer);
      this.exitingAvatarTimers.clear();
    });
  }

  private captureHeaderSnapshot(): HeaderRectSnapshot {
    const currentSingerRect = this.currentSingerButton()?.nativeElement.getBoundingClientRect() ?? null;
    const rosterEl = this.rosterMoreButton()?.nativeElement ?? null;
    const rosterMoreRect = rosterEl ? rosterEl.getBoundingClientRect() : null;
    const avatarRects = new Map<string, DOMRect>();
    if (rosterEl) {
      rosterEl.querySelectorAll<HTMLElement>('[data-avatar-id]').forEach((el) => {
        const id = el.dataset['avatarId'];
        if (id) avatarRects.set(id, el.getBoundingClientRect());
      });
    }
    const trackRects = this.queuePreviewComp()?.captureChipRects() ?? new Map<string, DOMRect>();
    return {
      currentSingerRect,
      rosterMoreRect,
      avatarRects,
      trackRects,
      prevVisibleInactive: this.lastVisibleInactive,
    };
  }

  private scheduleHeaderFlip(
    snapshot: HeaderRectSnapshot,
    nextVisibleInactive: UserProfile[],
  ): void {
    const seq = ++this.headerFlipSeq;
    afterNextRender(
      () => {
        if (seq !== this.headerFlipSeq || !this.active()) return;
        this.runHeaderFlip(snapshot, nextVisibleInactive);
      },
      { injector: this.injector },
    );
  }

  private runHeaderFlip(
    snapshot: HeaderRectSnapshot,
    nextVisibleInactive: UserProfile[],
  ): void {
    this.queuePreviewComp()?.flipFromRects(snapshot.trackRects, HEADER_FLIP_MS);

    const currentEl = this.currentSingerButton()?.nativeElement ?? null;
    const currentBgEl = this.currentSingerBg()?.nativeElement ?? null;

    if (currentEl) {
      if (this.hidingCurrentSingerForMorph()) {
        this.elementAnimations.get(currentEl)?.cancel();
        if (currentBgEl) this.elementAnimations.get(currentBgEl)?.cancel();
      } else {
        const newRect = currentEl.getBoundingClientRect();
        if (snapshot.currentSingerRect && snapshot.currentSingerRect.width > 0) {
          const dx = snapshot.currentSingerRect.right - newRect.right;
          if (Math.abs(dx) > 0.5) {
            this.animateElement(
              currentEl,
              [
                { transform: `translate3d(${dx}px, 0, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: HEADER_FLIP_MS, easing: FLUID_EASING },
            );
          }
          if (currentBgEl && newRect.width - snapshot.currentSingerRect.width > 1.5) {
            const delta = Math.round(newRect.width - snapshot.currentSingerRect.width);
            this.animateElement(
              currentBgEl,
              [
                { clipPath: `inset(0 0 0 ${delta}px round 99rem)` },
                { clipPath: 'inset(0 0 0 0px round 99rem)' },
              ],
              { duration: HEADER_FLIP_MS, easing: FLUID_EASING },
            );
          }
          if (Math.abs(snapshot.currentSingerRect.width - newRect.width) > 1.5) {
            const copyEl = currentEl.querySelector<HTMLElement>('.singer-chip-copy');
            if (copyEl) {
              this.animateElement(
                copyEl,
                [{ opacity: 0.45 }, { opacity: 1 }],
                { duration: 220, easing: FLUID_EASING },
              );
            }
          }
        } else {
          this.animateElement(
            currentEl,
            [
              { opacity: 0, transform: 'translate3d(10px, 0, 0) scale(0.9)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
            ],
            { duration: 280, easing: FLUID_EASING },
          );
        }
      }
    }

    const rosterEl = this.rosterMoreButton()?.nativeElement ?? null;
    const rosterBgEl = this.rosterMoreBg()?.nativeElement ?? null;

    if (rosterEl && snapshot.rosterMoreRect && snapshot.rosterMoreRect.width > 0) {
      const newRosterRect = rosterEl.getBoundingClientRect();

      if (rosterBgEl && newRosterRect.width - snapshot.rosterMoreRect.width > 1.5) {
        const delta = Math.round(newRosterRect.width - snapshot.rosterMoreRect.width);
        this.animateElement(
          rosterBgEl,
          [
            { clipPath: `inset(0 0 0 ${delta}px round 99rem)` },
            { clipPath: 'inset(0 0 0 0px round 99rem)' },
          ],
          { duration: HEADER_FLIP_MS, easing: FLUID_EASING },
        );
      }

      const nextIds = new Set(nextVisibleInactive.map((s) => s.id));
      rosterEl.querySelectorAll<HTMLElement>('[data-avatar-id]').forEach((el) => {
        const id = el.dataset['avatarId'];
        if (!id) return;
        const oldRect = snapshot.avatarRects.get(id);
        if (oldRect) {
          const newElRect = el.getBoundingClientRect();
          const dx = oldRect.left - newElRect.left;
          if (Math.abs(dx) > 0.5) {
            this.animateElement(
              el,
              [
                { transform: `translate3d(${dx}px, 0, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: HEADER_FLIP_MS, easing: FLUID_EASING },
            );
          }
        } else {
          this.animateElement(
            el,
            [
              { opacity: 0, transform: 'scale(0.55)' },
              { opacity: 1, transform: 'scale(1)' },
            ],
            { duration: 260, delay: 40, easing: FLUID_EASING, fill: 'backwards' },
          );
        }
      });

      const removedSingers = snapshot.prevVisibleInactive.filter((s) => !nextIds.has(s.id));
      if (removedSingers.length) {
        const ghosts: ExitingAvatarGhost[] = [];
        for (const singer of removedSingers) {
          const oldRect = snapshot.avatarRects.get(singer.id);
          if (!oldRect) continue;
          const key = `avatar-exit:${++this.exitCounter}:${singer.id}`;
          ghosts.push({
            key,
            singer,
            left: Math.max(0, Math.min(newRosterRect.width - oldRect.width, oldRect.left - newRosterRect.left)),
            top: oldRect.top - newRosterRect.top,
          });
        }
        if (ghosts.length) {
          this.exitingAvatars.update((list) => [...list, ...ghosts]);
          for (const ghost of ghosts) {
            const timer = setTimeout(() => {
              this.exitingAvatarTimers.delete(ghost.key);
              this.exitingAvatars.update((list) => list.filter((g) => g.key !== ghost.key));
            }, 200);
            this.exitingAvatarTimers.set(ghost.key, timer);
          }
        }
      }
    } else if (rosterEl && !snapshot.rosterMoreRect) {
      this.animateElement(
        rosterEl,
        [
          { opacity: 0, transform: 'translate3d(8px, 0, 0) scale(0.86)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
        ],
        { duration: 280, easing: FLUID_EASING },
      );
    } else if (!rosterEl && snapshot.rosterMoreRect && snapshot.prevVisibleInactive.length) {
      this.exitingRosterPill.set({
        rect: snapshot.rosterMoreRect,
        singers: snapshot.prevVisibleInactive,
      });
      if (this.exitingPillTimer) clearTimeout(this.exitingPillTimer);
      this.exitingPillTimer = setTimeout(() => {
        this.exitingPillTimer = null;
        this.exitingRosterPill.set(null);
      }, 190);
    }
  }

  onUpNextMorph(payload: UpNextMorphPayload): void {
    if (!this.active()) return;
    this.announcementOrigin.emit(payload.sourceRect);

    if (this.prefersReducedMotion()) return;
    this.cancelMorphFlight();

    const duet = this.mergedDuetSingers();
    const solo = this.activeSoloSinger();
    const targetPrimary = duet?.primary ?? solo ?? payload.primary;
    const targetSecondary = duet?.secondary ?? (payload.isDuet ? payload.secondary : null);
    const targetIsDuet = Boolean(targetSecondary && targetSecondary.id !== targetPrimary.id);

    this.handoffLanded.set(false);
    this.hidingCurrentSingerForMorph.set(true);
    this.morphGhost.set({
      ...payload,
      targetPrimary,
      targetSecondary,
      targetIsDuet,
    });

    this.morphFrame1 = requestAnimationFrame(() => {
      this.morphFrame1 = null;
      this.morphFrame2 = requestAnimationFrame(() => {
        this.morphFrame2 = null;
        this.runMorphFlight();
      });
    });
  }

  private runMorphFlight(): void {
    const ghost = this.morphGhost();
    const ghostEl = this.morphGhostEl()?.nativeElement;
    const bgFromEl = this.morphBgFromEl()?.nativeElement;
    const bgToEl = this.morphBgToEl()?.nativeElement;
    const fromEl = this.morphFromEl()?.nativeElement;
    const toEl = this.morphToEl()?.nativeElement;
    const targetEl = this.currentSingerButton()?.nativeElement;

    if (!this.active() || !ghost || !ghostEl || !targetEl) {
      this.cancelMorphFlight();
      return;
    }

    this.elementAnimations.get(targetEl)?.cancel();

    const src = ghost.sourceRect;
    const tgt = targetEl.getBoundingClientRect();
    if (tgt.width === 0 || tgt.height === 0) {
      this.cancelMorphFlight();
      return;
    }

    const dx = tgt.left - src.left;
    const dy = tgt.top - src.top;

    const containerAnim = ghostEl.animate(
      [
        { transform: 'translate3d(0, 0, 0)', width: `${src.width}px` },
        { transform: `translate3d(${dx}px, ${dy}px, 0)`, width: `${tgt.width}px` },
      ],
      { duration: MORPH_DURATION_MS, easing: FLUID_EASING, fill: 'forwards' },
    );
    this.morphAnimations.push(containerAnim);

    if (bgFromEl) {
      this.morphAnimations.push(
        bgFromEl.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 240,
          easing: 'ease-out',
          fill: 'forwards',
        }),
      );
    }
    if (bgToEl) {
      this.morphAnimations.push(
        bgToEl.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 280,
          delay: 80,
          easing: FLUID_EASING,
          fill: 'both',
        }),
      );
    }

    if (fromEl) {
      this.morphAnimations.push(
        fromEl.animate(
          [
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            { opacity: 0, transform: 'translate3d(12px, 0, 0)' },
          ],
          { duration: 160, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' },
        ),
      );
    }

    if (toEl) {
      this.morphAnimations.push(
        toEl.animate(
          [
            { opacity: 0, transform: 'translate3d(-12px, 0, 0) scale(0.95)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
          ],
          { duration: 250, delay: 110, easing: FLUID_EASING, fill: 'both' },
        ),
      );
    }

    containerAnim.finished
      .then(() => {
        if (this.morphGhost() !== ghost) return;
        this.hidingCurrentSingerForMorph.set(false);
        this.morphGhost.set(null);
        this.morphAnimations = [];
        this.handoffLanded.set(true);
        if (this.landedTimer) clearTimeout(this.landedTimer);
        this.landedTimer = setTimeout(() => {
          this.handoffLanded.set(false);
          this.landedTimer = null;
        }, 260);
      })
      .catch(() => undefined);
  }

  private cancelMorphFlight(): void {
    if (this.morphFrame1 !== null) {
      cancelAnimationFrame(this.morphFrame1);
      this.morphFrame1 = null;
    }
    if (this.morphFrame2 !== null) {
      cancelAnimationFrame(this.morphFrame2);
      this.morphFrame2 = null;
    }
    for (const anim of this.morphAnimations) {
      anim.cancel();
    }
    this.morphAnimations = [];
    this.hidingCurrentSingerForMorph.set(false);
    this.morphGhost.set(null);
  }

  private animateElement(
    el: HTMLElement,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ): void {
    this.elementAnimations.get(el)?.cancel();
    const anim = el.animate(keyframes, options);
    this.elementAnimations.set(el, anim);
    this.activeHeaderAnimations.add(anim);
    anim.finished
      .catch(() => undefined)
      .finally(() => {
        this.activeHeaderAnimations.delete(anim);
        if (this.elementAnimations.get(el) === anim) {
          this.elementAnimations.delete(el);
        }
      });
  }

  private cancelHeaderAnimations(): void {
    this.headerFlipSeq++;
    for (const anim of this.activeHeaderAnimations) {
      anim.cancel();
    }
    this.activeHeaderAnimations.clear();
  }

  private prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }

  singerInitial(profile: UserProfile | null): string {
    if (!profile) return '?';
    return computeInitials(profile.name, profile.initials || '?');
  }

  rangeLabel(profile: UserProfile): string {
    return profile.minNote && profile.maxNote ? `${profile.minNote}–${profile.maxNote}` : 'Uncalibrated';
  }

  private pulseSelection(id: string): void {
    this.activatingSingerId.set(id);
    if (this.activateTimer) clearTimeout(this.activateTimer);
    this.activateTimer = setTimeout(() => {
      this.activatingSingerId.set(null);
      this.activateTimer = null;
    }, 300);
  }

  onCurrentSingerHover(event: PointerEvent): void {
    if (event.pointerType === 'touch' || !this.currentSong()) return;
    if (!this.hoverGroups.isArmed('party-header')) return;
    const anchor = this.currentSingerButton()?.nativeElement;
    const menu = this.songAssignMenu();
    if (!anchor || !menu || menu.isOpen()) return;
    this.cancelMorphFlight();
    menu.scheduleHoverOpenAnchoredTo(anchor);
  }

  onCurrentSingerLeave(): void {
    this.songAssignMenu()?.cancelPendingHoverOpen();
  }

  openAssignPopover(event: MouseEvent): void {
    event.stopPropagation();
    this.cancelMorphFlight();
    if (!this.currentSong()) return;
    const menu = this.songAssignMenu();
    if (!menu) return;
    if (menu.isOpen()) {
      if (menu.wasJustOpenedByHover()) return;
      menu.close();
      this.hoverGroups.disarm('party-header');
      return;
    }
    const anchor = this.currentSingerButton()?.nativeElement;
    if (anchor) menu.openAnchoredTo(anchor, { armHoverGroup: true });
    else menu.openAt(event);
  }

  onHeaderAssignmentChange(assignment: QueueSingerAssignment): void {
    const taskId = this.songs.currentQueueTaskId();
    if (taskId) {
      this.party.setExplicitQueueAssignment(taskId, assignment);
    } else if (assignment.primarySingerId) {
      this.party.setActiveSinger(assignment.primarySingerId);
    }
    this.pulseSelection(this.mergedDuetSingers() ? 'duet-merged' : (assignment.primarySingerId ?? 'active'));
  }

  openSingerContextMenu(event: MouseEvent, singer: UserProfile): void {
    event.preventDefault();
    event.stopPropagation();
    this.hoverGroups.disarm('party-header');
    this.selectedSinger.set(singer);
    this.singerMenu()?.openAt(event);
  }

  startEditingProfile(singer: UserProfile, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.clearEditTimer) {
      clearTimeout(this.clearEditTimer);
      this.clearEditTimer = null;
    }
    const anchor = this.rosterMoreButton()?.nativeElement ?? this.currentSingerButton()?.nativeElement ?? null;
    this.popups.close('context-menu', 'party-singer-context');
    this.editingProfile.set(singer);
    setTimeout(() => {
      if (anchor?.isConnected) this.editSingerComponent()?.openAnchoredTo(anchor);
      else this.editSingerComponent()?.openAt(event);
    }, 0);
  }

  clearEditingProfile(): void {
    if (this.clearEditTimer) clearTimeout(this.clearEditTimer);
    this.clearEditTimer = setTimeout(() => {
      this.clearEditTimer = null;
      if (!this.popups.isOpen('player', 'party-singer-edit')) {
        this.editingProfile.set(null);
      }
    }, 180);
  }

  promptRemoveSinger(singer: UserProfile, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    const anchor = this.rosterMoreButton()?.nativeElement ?? this.currentSingerButton()?.nativeElement ?? null;
    this.popups.close('context-menu', 'party-singer-context');
    const songs = this.singerAssignedSongs(singer.id);
    if (songs.length === 0) {
      this.confirmRemoveSinger({ singerId: singer.id, action: 'keep-songs' });
      return;
    }
    setTimeout(() => {
      this.removeSingerComponent()?.open(singer, songs, event, anchor);
    }, 0);
  }

  makeGuestPermanent(profile: UserProfile): void {
    this.popups.closeAll();
    try {
      this.party.promoteGuest(profile.id);
    } catch {
      this.toast.error('Could not make profile permanent.');
    }
  }

  singerAssignedSongs(singerId: string): QueueItem[] {
    const assignments = this.party.queueAssignments();
    const taskIds = new Set(
      Object.entries(assignments)
        .filter(([_, a]) => a.primarySingerId === singerId || a.secondarySingerId === singerId)
        .map(([id]) => id),
    );
    const allItems = this.queueSnapshot()?.karaoke_queue ?? this.queuePreview();
    return allItems.filter((track) => taskIds.has(track.task_id));
  }

  confirmRemoveSinger({ singerId, action }: RemoveSingerConfirmation): void {
    const singer = this.party.roster().find((s) => s.id === singerId);
    const songs = this.singerAssignedSongs(singerId);
    const removed = this.party.removeSinger(singerId, true);
    if (!removed) {
      this.toast.error('Could not remove singer.');
      return;
    }

    if (action === 'remove-songs' && songs.length > 0) {
      for (const song of songs) {
        this.party.removeQueueAssignment(song.task_id);
        this.queue.removeKaraokeTrack(song.task_id).subscribe({
          error: () => this.toast.error(`Could not remove “${song.raw_title || song.title}” from queue.`),
        });
      }
      this.toast.show(
        `Removed ${singer?.name ?? 'singer'} and ${songs.length} assigned ${songs.length === 1 ? 'song' : 'songs'}.`,
      );
    } else if (songs.length > 0) {
      this.toast.show(
        `Removed ${singer?.name ?? 'singer'}. Kept ${songs.length} unassigned ${songs.length === 1 ? 'song' : 'songs'} in queue.`,
      );
    } else {
      this.toast.show(`Removed ${singer?.name ?? 'singer'} from party.`);
    }
  }

  openCalibration(profile: UserProfile, target: 'guest-draft' | 'edit-profile'): void {
    this.hoverGroups.disarm('party-header');
    this.calibratingTarget = target;
    this.calibratingProfile.set(profile);
    const template = this.calibrationModalTemplate();
    if (!template) return;

    if (!this.calibrationOverlayRef) {
      this.calibrationOverlayRef = this.overlay.create({
        hasBackdrop: false,
        positionStrategy: this.overlay.position().global(),
        scrollStrategy: this.overlay.scrollStrategies.noop(),
        panelClass: 'kanta-calibration-pane',
      });
    }

    if (!this.calibrationOverlayRef.hasAttached()) {
      this.calibrationOverlayRef.attach(new TemplatePortal(template, this.viewContainer));
    }
  }

  onRangeCalibrated(calibrated: UserProfile): void {
    if (this.calibratingTarget === 'guest-draft') {
      this.addSingerComponent()?.applyCalibration(calibrated);
    } else {
      this.editSingerComponent()?.applyCalibration(calibrated);
    }
  }

  closeCalibration(): void {
    this.calibrationOverlayRef?.detach();
    this.calibrationOverlayRef?.dispose();
    this.calibrationOverlayRef = null;
    this.calibratingProfile.set(null);
  }

  selectedMicrophoneId(): string {
    try {
      return globalThis.localStorage?.getItem('kanta.microphoneDeviceId') ?? '';
    } catch {
      return '';
    }
  }
}