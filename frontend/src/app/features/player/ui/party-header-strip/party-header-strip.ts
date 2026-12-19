import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  NgZone,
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
import {
  LucideBookmark,
  LucideGripVertical,
  LucidePencil,
  LucideQrCode,
  LucideRefreshCw,
  LucideUserMinus,
  LucideUserPlus,
  LucideUsers,
} from '@lucide/angular';

import {
  PopupHoverGroupService,
  PopupPanel,
} from '../../../../shared/ui/popup-panel/popup-panel';
import { SongAssignmentDialog } from '../../../../shared/modals/song-assignment-dialog/song-assignment-dialog';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { PopupStateService } from '../../../../core/shell/popup-state.service';
import { LayoutService } from '../../../../core/shell/layout.service';
import { PartySessionService, QueueSingerAssignment, UserProfile } from '../../../../core/party/party-session.service';
import { PartyRemoteService } from '../../../../core/party/party-remote.service';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import { PitchScoringService } from '../../../../core/audio/pitch-scoring.service';
import { PlaybackActions } from '../../../../core/playback/playback-actions.service';
import { SongsService } from '../../../../core/api/songs.service';
import { ToastAvatar, ToastService } from '../../../../core/shell/toast.service';
import { QueueService } from '../../../../core/catalog/queue.service';
import { QueueItem } from '../../../../core/catalog/queue.models';
import { VocalRangeModal } from '../../../../shared/modals/vocal-range-modal/vocal-range-modal';

import {
  PartyQueuePreview,
  QueuePreviewSelectEvent,
  UpNextMorphPayload,
} from './party-queue-preview/party-queue-preview';
import { PartyAddSinger } from './party-add-singer/party-add-singer';
import { PartyEditSinger } from './party-edit-singer/party-edit-singer';
import {
  PartyRemoveSinger,
  RemoveSingerConfirmation,
} from './party-remove-singer/party-remove-singer';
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

interface RosterDragState {
  pointerId: number;
  singerId: string;
  rowEl: HTMLElement;
  anchorY: number;
  startY: number;
  rowStride: number;
  activeIndex: number;
  moved: boolean;
  didReorder: boolean;
}

const MORPH_DURATION_MS = 380;
const HEADER_FLIP_MS = 340;
const ROW_FLIP_MS = 210;
const DRAG_THRESHOLD_PX = 4;
const FLUID_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

@Component({
  selector: 'app-party-header-strip',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    SongAssignmentDialog,
    Tooltip,
    VocalRangeModal,
    PartyQueuePreview,
    PartyAddSinger,
    PartyEditSinger,
    PartyRemoveSinger,
    LucideBookmark,
    LucideGripVertical,
    LucidePencil,
    LucideQrCode,
    LucideRefreshCw,
    LucideUserMinus,
    LucideUserPlus,
    LucideUsers,
  ],
  templateUrl: './party-header-strip.html',
  styleUrl: './party-header-strip.scss',
})
export class PartyHeaderStrip {
  readonly active = input(true);
  readonly fullscreen = input(false);
  readonly queuePreview = input<QueueItem[]>([]);
  readonly upNextActive = input<boolean | null>(null);
  readonly playing = input(false);
  readonly currentTime = input(0);
  readonly duration = input(0);

  readonly announcementOrigin = output<DOMRect>();
  readonly trackSelected = output<QueuePreviewSelectEvent>();

  protected readonly party = inject(PartySessionService);
  protected readonly partyRemote = inject(PartyRemoteService);
  protected readonly pitchGuide = inject(PitchGuideService);
  protected readonly pitchScoring = inject(PitchScoringService);
  protected readonly hoverGroups = inject(PopupHoverGroupService);

  protected readonly showScorePill = computed(
    () =>
      this.pitchScoring.scoringEnabled() &&
      this.playing() &&
      this.pitchGuide.status() === 'ready',
  );
  protected readonly scoreRingCircumference = 2 * Math.PI * 7.5;
  protected readonly scoreRingOffset = computed(() => {
    const score = this.pitchScoring.liveScore();
    if (score === null) return this.scoreRingCircumference;
    const clamped = Math.max(0, Math.min(100, score));
    return this.scoreRingCircumference * (1 - clamped / 100);
  });
  protected readonly scorePillLabel = computed(() => {
    if (!this.pitchScoring.liveScorable()) return 'Free';
    const score = this.pitchScoring.liveScore();
    return score === null ? '—' : String(score);
  });
  private readonly playbackActions = inject(PlaybackActions);
  private readonly songs = inject(SongsService);
  private readonly queue = inject(QueueService);
  private readonly popups = inject(PopupStateService);
  private readonly layoutService = inject(LayoutService);
  private readonly toast = inject(ToastService);
  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly injector = inject(Injector);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  private readonly queueSnapshot = toSignal(this.queue.queue$, { initialValue: null });

  private readonly partyPopupGroup = viewChild<ElementRef<HTMLElement>>('partyPopupGroup');
  private readonly queuePreviewComp = viewChild(PartyQueuePreview);
  private readonly songAssignMenu = viewChild<PopupPanel>('songAssignMenu');
  private readonly rosterMoreMenu = viewChild<PopupPanel>('rosterMoreMenu');
  private readonly rosterListEl = viewChild<ElementRef<HTMLElement>>('rosterListEl');
  private readonly editSingerComponent = viewChild(PartyEditSinger);
  private readonly addSingerComponent = viewChild(PartyAddSinger);
  private readonly removeSingerComponent = viewChild(PartyRemoveSinger);
  private readonly calibrationModalTemplate = viewChild<TemplateRef<unknown>>('calibrationModalTemplate');

  private readonly currentSingerButton = viewChild<ElementRef<HTMLElement>>('currentSingerButton');
  private readonly currentSingerBg = viewChild<ElementRef<HTMLElement>>('currentSingerBg');
  private readonly rosterMoreButton = viewChild<ElementRef<HTMLElement>>('rosterMoreButton');
  private readonly rosterMoreBg = viewChild<ElementRef<HTMLElement>>('rosterMoreBg');
  private readonly mgmtDock = viewChild<ElementRef<HTMLElement>>('mgmtDock');
  private readonly mgmtCompactPill = viewChild<ElementRef<HTMLElement>>('mgmtCompactPill');
  private readonly mgmtExpandedItems = viewChild<ElementRef<HTMLElement>>('mgmtExpandedItems');

  private readonly morphGhostEl = viewChild<ElementRef<HTMLElement>>('morphGhostEl');
  private readonly morphBgFromEl = viewChild<ElementRef<HTMLElement>>('morphBgFromEl');
  private readonly morphBgToEl = viewChild<ElementRef<HTMLElement>>('morphBgToEl');
  private readonly morphFromEl = viewChild<ElementRef<HTMLElement>>('morphFromEl');
  private readonly morphToEl = viewChild<ElementRef<HTMLElement>>('morphToEl');

  readonly editingProfile = signal<UserProfile | null>(null);
  readonly draggingSingerId = signal<string | null>(null);
  readonly mgmtHovered = signal(false);
  readonly mgmtFocused = signal(false);
  readonly mgmtCompactWidth = signal(0);
  readonly mgmtExpandedWidth = signal(0);
  readonly mgmtReady = signal(false);
  private mgmtLeaveTimer: ReturnType<typeof setTimeout> | null = null;
  private mgmtReadyFrame: number | null = null;

  readonly isMgmtConsolidated = computed(
    () =>
      this.fullscreen() &&
      !this.mgmtHovered() &&
      !this.mgmtFocused() &&
      !this.partyRemote.modalOpen() &&
      !this.popups.isOpen('player', 'party-roster-more') &&
      !this.popups.isOpen('player', 'party-roster-add') &&
      !this.popups.isOpen('player', 'party-singer-edit') &&
      !this.popups.isOpen('player', 'party-singer-remove') &&
      !this.editingProfile() &&
      !this.calibratingProfile(),
  );

  readonly compactPreviewSingers = computed(() => {
    const inactive = this.visibleInactiveSingers();
    if (inactive.length > 0) return inactive.slice(0, 2);
    return this.party.roster().slice(0, 2);
  });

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
  private rowFlipSeq = 0;

  private activateTimer: ReturnType<typeof setTimeout> | null = null;
  private landedTimer: ReturnType<typeof setTimeout> | null = null;
  private clearEditTimer: ReturnType<typeof setTimeout> | null = null;
  private exitingPillTimer: ReturnType<typeof setTimeout> | null = null;
  private reopenRosterTimer: ReturnType<typeof setTimeout> | null = null;
  private exitingAvatarTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private morphFrame1: number | null = null;
  private morphFrame2: number | null = null;
  private morphAnimations: Animation[] = [];
  private elementAnimations = new WeakMap<HTMLElement, Animation>();
  private activeHeaderAnimations = new Set<Animation>();
  private rosterDrag: RosterDragState | null = null;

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
    if (taskId) {
      const primary = this.party.queueSinger(taskId, 'primary');
      const secondary = this.party.queueSinger(taskId, 'secondary');
      if (!primary || !secondary || primary.id === secondary.id) return null;
      return { primary, secondary };
    }
    const primary = this.party.currentSinger();
    const secondary = this.party.currentDuetSinger();
    if (!primary || !secondary || primary.id === secondary.id) return null;
    return { primary, secondary };
  });

  readonly activeSoloSinger = computed<UserProfile | null>(() => {
    if (this.mergedDuetSingers()) return null;
    const taskId = this.songs.currentQueueTaskId();
    if (taskId) {
      return this.party.queueSinger(taskId, 'primary') ?? this.party.queueSinger(taskId, 'secondary');
    }
    return this.party.currentSinger();
  });

  readonly activeChipStateId = computed<string>(() => {
    const duet = this.mergedDuetSingers();
    if (duet) return 'duet-merged';
    return this.activeSoloSinger()?.id ?? 'anyone';
  });

  readonly currentChipPrimaryColor = computed<string>(() => {
    const duet = this.mergedDuetSingers();
    if (duet) return duet.primary.accentColor;
    return this.activeSoloSinger()?.accentColor ?? '#ffffff';
  });

  readonly currentChipSecondaryColor = computed<string>(() => {
    const duet = this.mergedDuetSingers();
    if (duet) return duet.secondary.accentColor;
    return this.activeSoloSinger()?.accentColor ?? '#ffffff';
  });

  readonly currentChipAriaLabel = computed<string>(() => {
    const duet = this.mergedDuetSingers();
    if (duet) {
      return `Duet: ${duet.primary.name} & ${duet.secondary.name}. Click to reassign.`;
    }
    const solo = this.activeSoloSinger();
    if (solo) {
      return `${solo.name}. Click to reassign singer.`;
    }
    return 'Anyone singing. Click to assign a singer.';
  });

  readonly currentChipTitle = computed<string | null>(() => {
    if (this.hoverGroups.isArmed('party-header')) return null;
    const duet = this.mergedDuetSingers();
    if (duet) return `${duet.primary.name} & ${duet.secondary.name} · Click to reassign`;
    const solo = this.activeSoloSinger();
    if (solo) return `${solo.name} · Click to reassign`;
    return 'Anyone · Click to assign a singer';
  });

  private readonly activeSingerKey = computed<string>(() => {
    const duet = this.mergedDuetSingers();
    if (duet) return `duet:${duet.primary.id}:${duet.secondary.id}`;
    const solo = this.activeSoloSinger();
    return solo ? `solo:${solo.id}` : 'anyone';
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
    const turns = this.party.roundRobinEnabled() ? 1 : 0;
    const activeName = this.mergedDuetSingers()
      ? `${this.mergedDuetSingers()!.primary.name}&${this.mergedDuetSingers()!.secondary.name}`
      : (this.activeSoloSinger()?.name ?? 'Anyone');
    return `${active}|${activeName}|${visible}|${overflow}|${turns}`;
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

  private readonly onRosterPointerMove = (event: PointerEvent): void => {
    const drag = this.rosterDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;

    const rawDy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.abs(rawDy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      this.ngZone.run(() => this.draggingSingerId.set(drag.singerId));
    }

    const offsetY = event.clientY - drag.anchorY;
    const roster = untracked(() => this.party.roster());
    const deltaIdx = Math.round(offsetY / Math.max(1, drag.rowStride));
    const nextIndex = Math.max(0, Math.min(roster.length - 1, drag.activeIndex + deltaIdx));

    if (nextIndex !== drag.activeIndex) {
      const beforeRects = this.captureRosterRowRects();
      const ids = roster.map((s) => s.id);
      const [movedId] = ids.splice(drag.activeIndex, 1);
      ids.splice(nextIndex, 0, movedId);

      drag.anchorY += (nextIndex - drag.activeIndex) * drag.rowStride;
      drag.activeIndex = nextIndex;
      drag.didReorder = true;

      this.ngZone.run(() => {
        this.party.reorderRoster(ids);
        this.scheduleRosterRowFlip(beforeRects, drag.singerId);
      });
    }

    const liveDy = event.clientY - drag.anchorY;
    drag.rowEl.style.transform = `translate3d(0, ${liveDy.toFixed(1)}px, 0) scale(1.018)`;
  };

  private readonly onRosterPointerUp = (event: PointerEvent): void => {
    const drag = this.rosterDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.finishRosterDrag(false);
  };

  private readonly onRosterPointerCancel = (event: PointerEvent): void => {
    const drag = this.rosterDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.finishRosterDrag(true);
  };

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
          if (this.mgmtLeaveTimer) {
            clearTimeout(this.mgmtLeaveTimer);
            this.mgmtLeaveTimer = null;
          }
          this.mgmtHovered.set(false);
          this.mgmtFocused.set(false);
          this.finishRosterDrag(true);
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
        } else {
          this.repositionOpenHeaderPopups();
        }
      });
    });

    effect((onCleanup) => {
      const isFullscreen = this.fullscreen();
      this.party.roster();
      this.inactiveSingers();
      this.party.roundRobinEnabled();
      this.partyRemote.enabled();
      this.partyRemote.connectedGuests();
      this.layoutService.uiScale();

      if (!isFullscreen) {
        untracked(() => {
          if (this.mgmtReadyFrame !== null) {
            cancelAnimationFrame(this.mgmtReadyFrame);
            this.mgmtReadyFrame = null;
          }
          this.mgmtReady.set(false);
        });
        return;
      }

      let cancelled = false;
      afterNextRender(
        () => {
          if (cancelled) return;
          const compactEl = this.mgmtCompactPill()?.nativeElement;
          const expandedEl = this.mgmtExpandedItems()?.nativeElement;
          const nextCompactW = compactEl ? Math.ceil(compactEl.offsetWidth) : 0;
          const nextExpandedW = expandedEl ? Math.ceil(expandedEl.offsetWidth) : 0;

          if (nextCompactW > 0 && nextCompactW !== untracked(() => this.mgmtCompactWidth())) {
            this.mgmtCompactWidth.set(nextCompactW);
          }
          if (nextExpandedW > 0 && nextExpandedW !== untracked(() => this.mgmtExpandedWidth())) {
            this.mgmtExpandedWidth.set(nextExpandedW);
          }

          if (!untracked(() => this.mgmtReady()) && this.mgmtReadyFrame === null) {
            this.ngZone.runOutsideAngular(() => {
              this.mgmtReadyFrame = requestAnimationFrame(() => {
                this.mgmtReadyFrame = null;
                if (!cancelled) {
                  this.ngZone.run(() => this.mgmtReady.set(true));
                }
              });
            });
          }
        },
        { injector: this.injector },
      );

      onCleanup(() => {
        cancelled = true;
      });
    });

    this.destroyRef.onDestroy(() => {
      this.finishRosterDrag(true);
      this.cancelMorphFlight();
      this.cancelHeaderAnimations();
      if (this.activateTimer) clearTimeout(this.activateTimer);
      if (this.landedTimer) clearTimeout(this.landedTimer);
      if (this.clearEditTimer) clearTimeout(this.clearEditTimer);
      if (this.exitingPillTimer) clearTimeout(this.exitingPillTimer);
      if (this.reopenRosterTimer) clearTimeout(this.reopenRosterTimer);
      if (this.mgmtLeaveTimer) clearTimeout(this.mgmtLeaveTimer);
      if (this.mgmtReadyFrame !== null) cancelAnimationFrame(this.mgmtReadyFrame);
      for (const timer of this.exitingAvatarTimers.values()) clearTimeout(timer);
      this.exitingAvatarTimers.clear();
    });
  }

  isCurrentlySinging(singerId: string): boolean {
    const duet = this.mergedDuetSingers();
    if (duet) return duet.primary.id === singerId || duet.secondary.id === singerId;
    return this.activeSoloSinger()?.id === singerId;
  }

  toggleRoundRobin(enabled: boolean): void {
    this.party.setRoundRobinEnabled(enabled);
    if (enabled) {
      void this.playbackActions.reorderQueueRoundRobin();
    }
  }

  onRosterRowPointerDown(event: PointerEvent, singer: UserProfile): void {
    if (event.button !== 0 || this.party.roster().length < 2) return;
    const target = event.target as Element | null;
    if (target?.closest('button, input, a')) return;

    const rowEl = event.currentTarget as HTMLElement;
    const listEl = this.rosterListEl()?.nativeElement;
    if (!rowEl || !listEl) return;

    const rows = Array.from(listEl.querySelectorAll<HTMLElement>('.roster-drag-row'));
    const activeIndex = rows.indexOf(rowEl);
    if (activeIndex < 0) return;

    let rowStride = rowEl.getBoundingClientRect().height + 4;
    if (rows.length >= 2) {
      const r0 = rows[0].getBoundingClientRect();
      const r1 = rows[1].getBoundingClientRect();
      const measured = r1.top - r0.top;
      if (measured > 20) rowStride = measured;
    }

    event.preventDefault();
    this.hoverGroups.beginPanelDrag();

    this.rosterDrag = {
      pointerId: event.pointerId,
      singerId: singer.id,
      rowEl,
      anchorY: event.clientY,
      startY: event.clientY,
      rowStride,
      activeIndex,
      moved: false,
      didReorder: false,
    };

    try {
      rowEl.setPointerCapture(event.pointerId);
    } catch {
      // ignore if capture is unavailable
    }

    this.ngZone.runOutsideAngular(() => {
      window.addEventListener('pointermove', this.onRosterPointerMove, { passive: true });
      window.addEventListener('pointerup', this.onRosterPointerUp);
      window.addEventListener('pointercancel', this.onRosterPointerCancel);
    });
  }

  onRosterRowKeydown(event: KeyboardEvent, singer: UserProfile): void {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const roster = this.party.roster();
    const idx = roster.findIndex((s) => s.id === singer.id);
    if (idx < 0) return;
    const nextIdx = event.key === 'ArrowUp' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= roster.length) return;

    event.preventDefault();
    event.stopPropagation();

    const beforeRects = this.captureRosterRowRects();
    const ids = roster.map((s) => s.id);
    const [moved] = ids.splice(idx, 1);
    ids.splice(nextIdx, 0, moved);

    this.party.reorderRoster(ids);
    this.scheduleRosterRowFlip(beforeRects, null);
    if (this.party.roundRobinEnabled()) {
      void this.playbackActions.reorderQueueRoundRobin();
    }
  }

  private finishRosterDrag(cancelled: boolean): void {
    const drag = this.rosterDrag;
    if (!drag) return;
    this.rosterDrag = null;

    window.removeEventListener('pointermove', this.onRosterPointerMove);
    window.removeEventListener('pointerup', this.onRosterPointerUp);
    window.removeEventListener('pointercancel', this.onRosterPointerCancel);

    try {
      if (drag.rowEl.hasPointerCapture(drag.pointerId)) {
        drag.rowEl.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // ignore
    }

    const fromTransform = drag.rowEl.style.transform;
    drag.rowEl.style.transform = '';
    if (drag.moved && fromTransform && !cancelled && !this.prefersReducedMotion()) {
      drag.rowEl.animate(
        [{ transform: fromTransform }, { transform: 'translate3d(0, 0, 0) scale(1)' }],
        { duration: 190, easing: FLUID_EASING },
      );
    }

    this.ngZone.run(() => {
      this.draggingSingerId.set(null);
      if (drag.didReorder && !cancelled && this.party.roundRobinEnabled()) {
        void this.playbackActions.reorderQueueRoundRobin();
      }
    });
  }

  private captureRosterRowRects(): Map<string, DOMRect> {
    const map = new Map<string, DOMRect>();
    const list = this.rosterListEl()?.nativeElement;
    if (!list) return map;
    list.querySelectorAll<HTMLElement>('.roster-drag-row[data-singer-id]').forEach((el) => {
      const id = el.dataset['singerId'];
      if (id) map.set(id, el.getBoundingClientRect());
    });
    return map;
  }

  private scheduleRosterRowFlip(
    beforeRects: ReadonlyMap<string, DOMRect>,
    excludeSingerId: string | null,
  ): void {
    if (this.prefersReducedMotion() || !beforeRects.size) return;
    const seq = ++this.rowFlipSeq;
    afterNextRender(
      () => {
        if (seq !== this.rowFlipSeq) return;
        const list = this.rosterListEl()?.nativeElement;
        if (!list) return;
        this.ngZone.runOutsideAngular(() => {
          list.querySelectorAll<HTMLElement>('.roster-drag-row[data-singer-id]').forEach((el) => {
            const id = el.dataset['singerId'];
            if (!id || id === excludeSingerId) return;
            const oldRect = beforeRects.get(id);
            if (!oldRect) return;
            const newRect = el.getBoundingClientRect();
            const dy = oldRect.top - newRect.top;
            if (Math.abs(dy) > 0.5) {
              el.animate(
                [
                  { transform: `translate3d(0, ${dy}px, 0)` },
                  { transform: 'translate3d(0, 0, 0)' },
                ],
                { duration: ROW_FLIP_MS, easing: FLUID_EASING },
              );
            }
          });
        });
      },
      { injector: this.injector },
    );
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
        this.ngZone.runOutsideAngular(() => this.runHeaderFlip(snapshot, nextVisibleInactive));
      },
      { injector: this.injector },
    );
  }

  private runHeaderFlip(
    snapshot: HeaderRectSnapshot,
    nextVisibleInactive: UserProfile[],
  ): void {
    this.queuePreviewComp()?.flipFromRects(snapshot.trackRects, HEADER_FLIP_MS);

    const assignOpen = untracked(() => this.songAssignMenu()?.isOpen() === true);
    const rosterOpen = untracked(() => this.rosterMoreMenu()?.isOpen() === true);
    const currentEl = this.currentSingerButton()?.nativeElement ?? null;
    const currentBgEl = this.currentSingerBg()?.nativeElement ?? null;

    if (currentEl) {
      if (untracked(() => this.hidingCurrentSingerForMorph())) {
        this.elementAnimations.get(currentEl)?.cancel();
        if (currentBgEl) this.elementAnimations.get(currentBgEl)?.cancel();
      } else {
        const newRect = currentEl.getBoundingClientRect();
        if (snapshot.currentSingerRect && snapshot.currentSingerRect.width > 0) {
          const dx = snapshot.currentSingerRect.right - newRect.right;
          if (!assignOpen && Math.abs(dx) > 0.5) {
            this.animateElement(
              currentEl,
              [
                { transform: `translate3d(${dx}px, 0, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: HEADER_FLIP_MS, easing: FLUID_EASING },
              () => this.repositionOpenHeaderPopups(),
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
                [
                  { opacity: 0.35, transform: 'translate3d(-4px, 0, 0)' },
                  { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                ],
                { duration: 240, easing: FLUID_EASING },
              );
            }
            const avatarEl = currentEl.querySelector<HTMLElement>('.singer-avatar, .duet-avatars');
            if (avatarEl) {
              this.animateElement(
                avatarEl,
                [{ transform: 'scale(0.86)' }, { transform: 'scale(1)' }],
                { duration: 240, easing: FLUID_EASING },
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
            () => this.repositionOpenHeaderPopups(),
          );
        }
      }
    }

    const rosterEl = this.rosterMoreButton()?.nativeElement ?? null;
    const rosterBgEl = this.rosterMoreBg()?.nativeElement ?? null;
    const mgmtConsolidated = untracked(() => this.isMgmtConsolidated());

    if (!mgmtConsolidated && rosterEl && snapshot.rosterMoreRect && snapshot.rosterMoreRect.width > 0) {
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
            left: Math.max(
              0,
              Math.min(newRosterRect.width - oldRect.width, oldRect.left - newRosterRect.left),
            ),
            top: oldRect.top - newRosterRect.top,
          });
        }
        if (ghosts.length) {
          this.ngZone.run(() => this.exitingAvatars.update((list) => [...list, ...ghosts]));
          for (const ghost of ghosts) {
            const timer = setTimeout(() => {
              this.exitingAvatarTimers.delete(ghost.key);
              this.ngZone.run(() =>
                this.exitingAvatars.update((list) => list.filter((g) => g.key !== ghost.key)),
              );
            }, 200);
            this.exitingAvatarTimers.set(ghost.key, timer);
          }
        }
      }
    } else if (!mgmtConsolidated && rosterEl && !snapshot.rosterMoreRect && !rosterOpen) {
      this.animateElement(
        rosterEl,
        [
          { opacity: 0, transform: 'translate3d(8px, 0, 0) scale(0.86)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
        ],
        { duration: 280, easing: FLUID_EASING },
      );
    } else if (!mgmtConsolidated && !rosterEl && snapshot.rosterMoreRect && snapshot.prevVisibleInactive.length) {
      this.ngZone.run(() =>
        this.exitingRosterPill.set({
          rect: snapshot.rosterMoreRect!,
          singers: snapshot.prevVisibleInactive,
        }),
      );
      if (this.exitingPillTimer) clearTimeout(this.exitingPillTimer);
      this.exitingPillTimer = setTimeout(() => {
        this.exitingPillTimer = null;
        this.ngZone.run(() => this.exitingRosterPill.set(null));
      }, 190);
    }

    if (assignOpen || rosterOpen) {
      this.repositionOpenHeaderPopups();
    }
  }

  private repositionOpenHeaderPopups(): void {
    this.songAssignMenu()?.reposition();
    this.rosterMoreMenu()?.reposition();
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

    this.ngZone.runOutsideAngular(() => {
      this.morphFrame1 = requestAnimationFrame(() => {
        this.morphFrame1 = null;
        this.morphFrame2 = requestAnimationFrame(() => {
          this.morphFrame2 = null;
          this.runMorphFlight();
        });
      });
    });
  }

  private runMorphFlight(): void {
    const ghost = untracked(() => this.morphGhost());
    const ghostEl = this.morphGhostEl()?.nativeElement;
    const bgFromEl = this.morphBgFromEl()?.nativeElement;
    const bgToEl = this.morphBgToEl()?.nativeElement;
    const fromEl = this.morphFromEl()?.nativeElement;
    const toEl = this.morphToEl()?.nativeElement;
    const targetEl = this.currentSingerButton()?.nativeElement;

    if (!untracked(() => this.active()) || !ghost || !ghostEl || !targetEl) {
      this.ngZone.run(() => this.cancelMorphFlight());
      return;
    }

    this.elementAnimations.get(targetEl)?.cancel();

    const src = ghost.sourceRect;
    const tgt = targetEl.getBoundingClientRect();
    if (tgt.width === 0 || tgt.height === 0) {
      this.ngZone.run(() => this.cancelMorphFlight());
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
        if (untracked(() => this.morphGhost()) !== ghost) return;
        this.ngZone.run(() => {
          this.hidingCurrentSingerForMorph.set(false);
          this.morphGhost.set(null);
          this.morphAnimations = [];
          this.handoffLanded.set(true);
          if (this.landedTimer) clearTimeout(this.landedTimer);
          this.landedTimer = setTimeout(() => {
            this.handoffLanded.set(false);
            this.landedTimer = null;
          }, 260);
        });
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
    onDone?: () => void,
  ): void {
    this.elementAnimations.get(el)?.cancel();
    const anim = el.animate(keyframes, options);
    this.elementAnimations.set(el, anim);
    this.activeHeaderAnimations.add(anim);
    anim.finished
      .then(() => onDone?.())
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
    return (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    );
  }

  singerInitial(profile: UserProfile | null): string {
    if (!profile) return '?';
    return computeInitials(profile.name, profile.initials || '?');
  }

  rangeLabel(profile: UserProfile): string {
    return profile.minNote && profile.maxNote
      ? `${profile.minNote}–${profile.maxNote}`
      : 'Uncalibrated';
  }

  private pulseSelection(id: string): void {
    this.activatingSingerId.set(id);
    if (this.activateTimer) clearTimeout(this.activateTimer);
    this.activateTimer = setTimeout(() => {
      this.activatingSingerId.set(null);
      this.activateTimer = null;
    }, 300);
  }

  onMgmtEnter(): void {
    if (this.mgmtLeaveTimer) {
      clearTimeout(this.mgmtLeaveTimer);
      this.mgmtLeaveTimer = null;
    }
    this.mgmtHovered.set(true);
  }

  onMgmtLeave(): void {
    if (this.mgmtLeaveTimer) clearTimeout(this.mgmtLeaveTimer);
    this.mgmtLeaveTimer = setTimeout(() => {
      this.mgmtLeaveTimer = null;
      this.mgmtHovered.set(false);
    }, 180);
  }

  onMgmtFocusIn(): void {
    if (this.mgmtLeaveTimer) {
      clearTimeout(this.mgmtLeaveTimer);
      this.mgmtLeaveTimer = null;
    }
    this.mgmtFocused.set(true);
  }

  onMgmtFocusOut(event: FocusEvent): void {
    const currentTarget = event.currentTarget as HTMLElement | null;
    const related = event.relatedTarget as Node | null;
    if (currentTarget && related && currentTarget.contains(related)) return;
    this.mgmtFocused.set(false);
  }

  expandMgmt(): void {
    if (this.mgmtLeaveTimer) {
      clearTimeout(this.mgmtLeaveTimer);
      this.mgmtLeaveTimer = null;
    }
    this.mgmtHovered.set(true);
  }

  onMgmtTransitionEnd(event: TransitionEvent): void {
    if (event.target === this.mgmtDock()?.nativeElement && event.propertyName === 'width') {
      this.repositionOpenHeaderPopups();
    }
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
    } else {
      this.party.setActiveSinger(assignment.primarySingerId);
    }
    this.pulseSelection(
      this.mergedDuetSingers()
        ? 'duet-merged'
        : (assignment.primarySingerId ?? 'anyone'),
    );
    this.songAssignMenu()?.reposition();
  }

  startEditingProfile(singer: UserProfile, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.clearEditTimer) {
      clearTimeout(this.clearEditTimer);
      this.clearEditTimer = null;
    }
    const anchor =
      this.rosterMoreButton()?.nativeElement ?? this.currentSingerButton()?.nativeElement ?? null;
    this.popups.close('player', 'party-roster-more');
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
    const songs = this.singerAssignedSongs(singer.id);
    if (songs.length === 0) {
      this.rosterListEl()
        ?.nativeElement.closest<HTMLElement>('.popup-content')
        ?.focus({ preventScroll: true });
      this.hoverGroups.disarm('party-header');
      this.confirmRemoveSinger({ singerId: singer.id, action: 'keep-songs' }, false);
      return;
    }
    const anchor =
      this.rosterMoreButton()?.nativeElement ?? this.currentSingerButton()?.nativeElement ?? null;
    this.popups.close('player', 'party-roster-more');
    setTimeout(() => {
      this.removeSingerComponent()?.open(singer, songs, event, anchor);
    }, 0);
  }

  reopenRosterPopup(): void {
    if (this.reopenRosterTimer) {
      clearTimeout(this.reopenRosterTimer);
      this.reopenRosterTimer = null;
    }
    this.reopenRosterTimer = setTimeout(() => {
      this.reopenRosterTimer = null;
      if (this.active() && this.party.roster().length > 0) {
        this.popups.open('player', 'party-roster-more');
      }
    }, 0);
  }

  makeGuestPermanent(profile: UserProfile, event?: MouseEvent): void {
    event?.stopPropagation();
    try {
      this.party.promoteGuest(profile.id);
      this.toast.notify({
        slotKey: `singer:${profile.id}`,
        category: 'party',
        kind: 'success',
        eyebrow: 'Profile saved',
        message: profile.name,
        detail: 'Saved to household singers',
        avatar: this.toToastAvatar(profile, 'saved'),
      });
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

  confirmRemoveSinger(
    { singerId, action }: RemoveSingerConfirmation,
    reopenRoster = false,
  ): void {
    const singer = this.party.roster().find((s) => s.id === singerId) ?? null;
    const songs = this.singerAssignedSongs(singerId);
    const removed = this.party.removeSinger(singerId, true);
    if (!removed) {
      this.toast.error('Could not remove singer.');
      return;
    }

    if (this.party.roster().length === 0) {
      this.popups.close('player', 'party-roster-more');
    } else if (reopenRoster) {
      this.reopenRosterPopup();
    } else {
      requestAnimationFrame(() => this.rosterMoreMenu()?.reposition());
    }

    const avatar = singer ? this.toToastAvatar(singer, 'removed') : undefined;

    if (action === 'remove-songs' && songs.length > 0) {
      for (const song of songs) {
        this.party.removeQueueAssignment(song.task_id);
        this.queue.removeKaraokeTrack(song.task_id).subscribe({
          error: () =>
            this.toast.error(`Could not remove “${song.raw_title || song.title}” from queue.`),
        });
      }
      this.toast.notify({
        slotKey: `singer:${singerId}`,
        category: 'party',
        kind: 'info',
        eyebrow: 'Removed from party',
        message: singer?.name ?? 'Singer',
        detail: `Removed with ${songs.length} assigned ${songs.length === 1 ? 'song' : 'songs'}`,
        avatar,
        icon: 'user-minus',
        accentColor: '#f27272',
      });
    } else if (songs.length > 0) {
      this.toast.notify({
        slotKey: `singer:${singerId}`,
        category: 'party',
        kind: 'info',
        eyebrow: 'Removed from party',
        message: singer?.name ?? 'Singer',
        detail: `Kept ${songs.length} unassigned ${songs.length === 1 ? 'song' : 'songs'} in queue`,
        avatar,
        icon: 'user-minus',
      });
    } else {
      this.toast.notify({
        slotKey: `singer:${singerId}`,
        category: 'party',
        kind: 'info',
        compact: true,
        message: `Removed ${singer?.name ?? 'singer'}`,
        avatar,
        icon: 'user-minus',
        durationMs: 3200,
      });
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
      return (
        globalThis.localStorage?.getItem('kanta.mic.deviceId') ||
        globalThis.localStorage?.getItem('kanta.microphoneDeviceId') ||
        ''
      );
    } catch {
      return '';
    }
  }

  private toToastAvatar(profile: UserProfile, badge?: ToastAvatar['badge']): ToastAvatar {
    return {
      name: profile.name,
      initials: this.singerInitial(profile),
      imageUrl: profile.avatar,
      accentColor: profile.accentColor,
      badge,
    };
  }
}