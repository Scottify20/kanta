import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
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
import { PartySessionService, UserProfile } from '../../../../../shared/services/party-session.service';
import { QueueItem } from '../../../../queue/interfaces/queue.models';

export interface UpNextMorphPayload {
  sourceRect: DOMRect;
  primary: UserProfile;
  secondary: UserProfile | null;
  isDuet: boolean;
  title: string;
  artist: string;
}

export interface QueuePreviewSelectEvent {
  item: QueueItem;
  originRect: DOMRect;
}

type ExitMode = 'left' | 'right' | 'tuck';

interface ExitingTrack {
  key: string;
  item: QueueItem;
  left: number;
  top: number;
  width: number;
  height: number;
  wasUpNext: boolean;
  exitMode: ExitMode;
}

const MORPH_REVEAL_DELAY_MS = 220;
const EXIT_DURATION_MS = 240;
const FLIP_DURATION_MS = 340;
const FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

@Component({
  selector: 'app-party-queue-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: 'party-queue-preview.html',
  styleUrl: 'party-queue-preview.scss',
})
export class PartyQueuePreview {
  readonly queuePreview = input<QueueItem[]>([]);
  readonly upNextActive = input<boolean | null>(null);
  readonly playing = input(false);
  readonly currentTime = input(0);
  readonly duration = input(0);

  readonly upNextMorph = output<UpNextMorphPayload>();
  readonly trackPromotedOrigin = output<DOMRect>();
  readonly trackSelected = output<QueuePreviewSelectEvent>();

  private readonly party = inject(PartySessionService);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly navRef = viewChild<ElementRef<HTMLElement>>('navRef');
  private readonly exitingLayerRef = viewChild<ElementRef<HTMLElement>>('exitingLayerRef');

  readonly liveTracks = signal<QueueItem[]>([]);
  readonly exitingTracks = signal<ExitingTrack[]>([]);
  private readonly holdingAfterMorph = signal(false);

  private readonly liveUpNextTaskId = computed<string | null>(() => {
    const first = this.queuePreview()[0];
    if (!first) return null;
    const explicit = this.upNextActive();
    if (explicit !== null) return explicit ? first.task_id : null;
    const duration = this.duration();
    const remaining = duration - this.currentTime();
    if (!this.playing() || duration <= 0 || remaining < 0 || remaining > 18) {
      return null;
    }
    return first.task_id;
  });

  readonly upNextTaskId = computed<string | null>(() =>
    this.holdingAfterMorph() ? null : this.liveUpNextTaskId(),
  );

  readonly hasActiveUpNext = computed(() => {
    const activeId = this.upNextTaskId();
    return activeId !== null && this.liveTracks().some((t) => t.task_id === activeId);
  });

  readonly displayedTracks = computed<QueueItem[]>(() => {
    if (this.holdingAfterMorph()) return [];
    const tracks = this.liveTracks();
    const activeId = this.upNextTaskId();
    if (activeId !== null) {
      const match = tracks.find((t) => t.task_id === activeId);
      if (match) return [match];
    }
    return tracks;
  });

  private initialized = false;
  private lastUpNextId: string | null = null;
  private lastRenderedUpNextId: string | null = null;
  private lastDisplayedIds: string[] = [];
  private exitCounter = 0;
  private flipSeq = 0;
  private flipPending = false;
  private lastSelfFlipAt = 0;
  private clickedChip: { taskId: string; at: number } | null = null;
  private morphRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private chipAnimations = new WeakMap<HTMLElement, Animation>();
  private activeAnimations = new Set<Animation>();

  constructor() {
    effect(() => {
      const id = this.liveUpNextTaskId();
      if (id !== null) this.lastUpNextId = id;
    });

    effect(() => {
      const incoming = this.queuePreview();
      untracked(() => this.reconcile(incoming));
    });

    effect(() => {
      const displayed = this.displayedTracks();
      const upNextId = this.upNextTaskId();
      untracked(() => {
        if (!this.initialized) {
          this.lastDisplayedIds = displayed.map((t) => t.task_id);
          this.lastRenderedUpNextId = upNextId;
          return;
        }
        const nextIds = displayed.map((t) => t.task_id);
        const sameIds =
          nextIds.length === this.lastDisplayedIds.length &&
          nextIds.every((id, idx) => id === this.lastDisplayedIds[idx]);
        const sameUpNext = upNextId === this.lastRenderedUpNextId;
        if (sameIds && sameUpNext) return;

        if (this.flipPending || this.holdingAfterMorph()) {
          this.lastDisplayedIds = nextIds;
          this.lastRenderedUpNextId = upNextId;
          return;
        }

        const prevRects = this.captureChipRects();
        const prevIds = new Set(this.lastDisplayedIds);
        const prevUpNextId = this.lastRenderedUpNextId;
        this.lastDisplayedIds = nextIds;
        this.lastRenderedUpNextId = upNextId;

        const nextSet = new Set(nextIds);
        const hiddenItems = this.liveTracks().filter((t) => prevIds.has(t.task_id) && !nextSet.has(t.task_id));
        if (hiddenItems.length) {
          this.spawnExitingChips(hiddenItems, prevRects, prevUpNextId, 'tuck');
        }

        const expandedId = upNextId !== null && upNextId !== prevUpNextId ? upNextId : null;
        const collapsedFromUpNext = prevUpNextId !== null && upNextId === null;
        this.scheduleFlipAndEnter(
          prevRects,
          prevIds,
          collapsedFromUpNext ? 60 : 0,
          expandedId,
          collapsedFromUpNext ? 'from-right' : 'from-left',
        );
      });
    });

    this.destroyRef.onDestroy(() => {
      this.flipSeq++;
      this.clearTimers();
      this.cancelAnimations();
    });
  }

  selectTrack(item: QueueItem, event: MouseEvent): void {
    event.stopPropagation();
    const originRect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    this.clickedChip = { taskId: item.task_id, at: performance.now() };
    this.trackSelected.emit({ item, originRect });
  }

  captureChipRects(): Map<string, DOMRect> {
    const map = new Map<string, DOMRect>();
    const nav = this.navRef()?.nativeElement;
    if (!nav) return map;
    nav.querySelectorAll<HTMLElement>('.next-track[data-task-id]').forEach((el) => {
      const id = el.dataset['taskId'];
      if (id) map.set(id, el.getBoundingClientRect());
    });
    return map;
  }

  /** Called by PartyHeaderStrip only when singer pills resize without a queue-preview update. */
  flipFromRects(prevRects: ReadonlyMap<string, DOMRect>, duration = FLIP_DURATION_MS): void {
    if (
      this.prefersReducedMotion() ||
      this.flipPending ||
      performance.now() - this.lastSelfFlipAt < 80 ||
      !prevRects.size
    ) {
      return;
    }
    const nav = this.navRef()?.nativeElement;
    if (!nav) return;

    const chips = Array.from(nav.querySelectorAll<HTMLElement>('.next-track[data-task-id]'));
    for (const el of chips) {
      const id = el.dataset['taskId'];
      if (!id) continue;
      const oldRect = prevRects.get(id);
      if (!oldRect) continue;
      const newRect = el.getBoundingClientRect();
      const dx = oldRect.right - newRect.right;
      if (Math.abs(dx) > 0.5) {
        this.animateElement(
          el,
          [
            { transform: `translate3d(${dx}px, 0, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration, easing: FLIP_EASING },
        );
      }
    }
  }

  private reconcile(incoming: QueueItem[]): void {
    if (!this.initialized) {
      this.initialized = true;
      this.liveTracks.set(incoming);
      this.lastDisplayedIds = this.displayedTracks().map((t) => t.task_id);
      this.lastRenderedUpNextId = this.upNextTaskId();
      return;
    }

    const current = this.liveTracks();
    const sameOrder =
      current.length === incoming.length &&
      current.every((t, i) => t.task_id === incoming[i].task_id);

    if (sameOrder) {
      this.liveTracks.set(incoming);
      return;
    }

    const prevDisplayed = this.displayedTracks();
    const prevRects = this.captureChipRects();
    const prevDisplayedIds = new Set(prevDisplayed.map((t) => t.task_id));

    const incomingIds = new Set(incoming.map((i) => i.task_id));
    const activeUpNext = this.liveUpNextTaskId() ?? this.lastUpNextId;

    const recentClick =
      this.clickedChip && performance.now() - this.clickedChip.at < 400
        ? this.clickedChip
        : null;
    this.clickedChip = null;

    let morphedUpNext = false;
    const leavingNormal: QueueItem[] = [];

    for (const item of prevDisplayed) {
      if (incomingIds.has(item.task_id)) continue;
      const wasUpNext = item.task_id === activeUpNext;
      const rect = prevRects.get(item.task_id);
      const primary = this.primarySingerFor(item);

      if (wasUpNext && !recentClick && rect && primary && !this.prefersReducedMotion()) {
        morphedUpNext = true;
        this.upNextMorph.emit({
          sourceRect: rect,
          primary,
          secondary: this.secondarySingerFor(item),
          isDuet: this.isDuetTrack(item),
          title: item.raw_title || item.title,
          artist: item.raw_artist || item.artist,
        });
      } else {
        leavingNormal.push(item);
      }
    }

    if (this.morphRevealTimer) {
      clearTimeout(this.morphRevealTimer);
      this.morphRevealTimer = null;
    }

    if (morphedUpNext) {
      this.holdingAfterMorph.set(true);
      this.liveTracks.set(incoming);
      this.lastDisplayedIds = [];
      this.lastRenderedUpNextId = null;
      this.lastUpNextId = null;

      this.morphRevealTimer = setTimeout(() => {
        this.morphRevealTimer = null;
        this.holdingAfterMorph.set(false);
        this.lastDisplayedIds = this.displayedTracks().map((t) => t.task_id);
        this.lastRenderedUpNextId = this.upNextTaskId();
        this.scheduleFlipAndEnter(new Map(), new Set(), 0, null, 'from-left');
      }, MORPH_REVEAL_DELAY_MS);
      return;
    }

    this.holdingAfterMorph.set(false);

    const survivingCount = prevDisplayed.filter((t) => incomingIds.has(t.task_id)).length;
    if (leavingNormal.length) {
      const headNaturallyPromoted =
        !recentClick &&
        survivingCount > 0 &&
        leavingNormal.length === 1 &&
        leavingNormal[0].task_id === prevDisplayed[0]?.task_id;

      if (headNaturallyPromoted) {
        const headRect = prevRects.get(leavingNormal[0].task_id);
        if (headRect && headRect.width > 0) {
          this.trackPromotedOrigin.emit(headRect);
        }
      }

      // Use clean in-place tuck on manual jumps / multi-chip replacements so ghosts never collide into the singer pill.
      const exitMode: ExitMode = headNaturallyPromoted ? 'right' : 'tuck';
      this.spawnExitingChips(leavingNormal, prevRects, activeUpNext, exitMode);
    }

    this.liveTracks.set(incoming);
    this.lastDisplayedIds = this.displayedTracks().map((t) => t.task_id);
    this.lastRenderedUpNextId = this.upNextTaskId();

    if (this.liveUpNextTaskId() === null) {
      this.lastUpNextId = null;
    }

    this.scheduleFlipAndEnter(
      prevRects,
      prevDisplayedIds,
      leavingNormal.length ? 30 : 0,
      null,
      'from-left',
    );
  }

  private spawnExitingChips(
    items: QueueItem[],
    prevRects: Map<string, DOMRect>,
    activeUpNext: string | null,
    exitMode: ExitMode,
  ): void {
    if (this.prefersReducedMotion()) return;
    const layer = this.exitingLayerRef()?.nativeElement;
    if (!layer) return;
    const layerRect = layer.getBoundingClientRect();

    const spawned: ExitingTrack[] = [];
    for (const item of items) {
      const rect = prevRects.get(item.task_id);
      if (!rect || rect.width === 0) continue;
      const key = `exit:${++this.exitCounter}:${item.task_id}`;
      spawned.push({
        key,
        item,
        left: rect.left - layerRect.left,
        top: rect.top - layerRect.top,
        width: rect.width,
        height: rect.height,
        wasUpNext: item.task_id === activeUpNext,
        exitMode,
      });
    }
    if (!spawned.length) return;

    this.exitingTracks.update((list) => [...list, ...spawned]);
    for (const entry of spawned) {
      const timer = setTimeout(() => {
        this.exitTimers.delete(entry.key);
        this.exitingTracks.update((list) => list.filter((e) => e.key !== entry.key));
      }, EXIT_DURATION_MS);
      this.exitTimers.set(entry.key, timer);
    }
  }

  /** Uses afterNextRender so Angular always flushes the new DOM before measuring & animating. */
  private scheduleFlipAndEnter(
    prevRects: Map<string, DOMRect>,
    prevDisplayedIds: ReadonlySet<string>,
    enterBaseDelayMs: number,
    expandedUpNextId: string | null,
    enterDirection: 'from-left' | 'from-right',
  ): void {
    if (this.prefersReducedMotion()) return;
    const seq = ++this.flipSeq;
    this.flipPending = true;

    afterNextRender(
      () => {
        if (seq !== this.flipSeq) return;
        this.flipPending = false;
        this.lastSelfFlipAt = performance.now();

        const nav = this.navRef()?.nativeElement;
        if (!nav) return;

        const chips = Array.from(nav.querySelectorAll<HTMLElement>('.next-track[data-task-id]'));
        // Batch all DOM reads before any WAAPI writes to prevent layout thrashing.
        const measured = chips.map((el) => {
          const id = el.dataset['taskId'] ?? '';
          const badge =
            id === expandedUpNextId
              ? el.querySelector<HTMLElement>('.singer-badge-morph')
              : null;
          return {
            el,
            id,
            newRect: el.getBoundingClientRect(),
            badge,
            badgeRect: badge?.getBoundingClientRect() ?? null,
          };
        });

        let enterOrder = 0;
        for (const { el, id, newRect, badge, badgeRect } of measured) {
          if (!id) continue;
          const oldRect = prevRects.get(id);

          if (oldRect && prevDisplayedIds.has(id)) {
            const dx = oldRect.right - newRect.right;

            if (id === expandedUpNextId && Math.abs(oldRect.width - newRect.width) > 1) {
              // Animate width directly instead of clip-path so ::before's outer glow is never clipped.
              this.animateElement(
                el,
                [
                  {
                    transform: `translate3d(${dx}px, 0, 0)`,
                    width: `${Math.round(oldRect.width)}px`,
                  },
                  {
                    transform: 'translate3d(0, 0, 0)',
                    width: `${Math.round(newRect.width)}px`,
                  },
                ],
                { duration: FLIP_DURATION_MS, easing: FLIP_EASING },
              );

              if (badge && badgeRect && badgeRect.width > 0) {
                const isNeutral = badge.classList.contains('is-neutral');
                const startSize = isNeutral ? '0px' : '0.56rem';
                this.animateElement(
                  badge,
                  [
                    {
                      width: startSize,
                      height: isNeutral ? '1.25rem' : startSize,
                      paddingLeft: '0px',
                      paddingRight: '0px',
                      opacity: isNeutral ? 0 : 1,
                    },
                    {
                      width: `${Math.round(badgeRect.width)}px`,
                      height: `${Math.round(badgeRect.height)}px`,
                      paddingLeft: '0.8rem',
                      paddingRight: '0.8rem',
                      opacity: 1,
                    },
                  ],
                  { duration: FLIP_DURATION_MS, easing: FLIP_EASING },
                );
              }

              const pillContent = el.querySelector<HTMLElement>('.morph-pill-content');
              if (pillContent) {
                this.animateElement(
                  pillContent,
                  [
                    { opacity: 0, transform: 'translate3d(-6px, 0, 0)' },
                    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                  ],
                  { duration: 220, delay: 90, easing: FLIP_EASING, fill: 'backwards' },
                );
              }
            } else if (Math.abs(dx) > 0.5) {
              this.animateElement(
                el,
                [
                  { transform: `translate3d(${dx}px, 0, 0)` },
                  { transform: 'translate3d(0, 0, 0)' },
                ],
                { duration: FLIP_DURATION_MS, easing: FLIP_EASING },
              );
            }
          } else {
            const offset = enterDirection === 'from-right' ? '14px' : '-16px';
            const delay = enterBaseDelayMs + enterOrder++ * 38;
            this.animateElement(
              el,
              [
                { opacity: 0, transform: `translate3d(${offset}, 0, 0) scale(0.96)` },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
              ],
              {
                duration: 300,
                delay,
                easing: FLIP_EASING,
                fill: 'backwards',
              },
            );
          }
        }
      },
      { injector: this.injector },
    );
  }

  private animateElement(
    el: HTMLElement,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ): void {
    this.chipAnimations.get(el)?.cancel();
    const anim = el.animate(keyframes, options);
    this.chipAnimations.set(el, anim);
    this.activeAnimations.add(anim);
    anim.finished
      .catch(() => undefined)
      .finally(() => {
        this.activeAnimations.delete(anim);
        if (this.chipAnimations.get(el) === anim) {
          this.chipAnimations.delete(el);
        }
      });
  }

  private cancelAnimations(): void {
    this.flipPending = false;
    for (const anim of this.activeAnimations) {
      anim.cancel();
    }
    this.activeAnimations.clear();
  }

  private clearTimers(): void {
    if (this.morphRevealTimer) clearTimeout(this.morphRevealTimer);
    for (const timer of this.exitTimers.values()) clearTimeout(timer);
    this.exitTimers.clear();
  }

  private prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }

  primarySingerFor(item: QueueItem): UserProfile | null {
    return this.party.queueSinger(item.task_id, 'primary') ?? this.party.activeSinger();
  }

  secondarySingerFor(item: QueueItem): UserProfile | null {
    return this.party.queueSinger(item.task_id, 'secondary');
  }

  isDuetTrack(item: QueueItem): boolean {
    return item.is_duet === true || this.secondarySingerFor(item) !== null;
  }

  upNextSingersLabel(item: QueueItem): string {
    const s1 = this.primarySingerFor(item);
    const s2 = this.secondarySingerFor(item);
    if (s1 && s2) return `${s1.name} & ${s2.name}`;
    return s1?.name ?? '';
  }

  chipTitle(item: QueueItem, activeUpNext: boolean): string {
    const title = item.raw_title || item.title;
    const singers = this.upNextSingersLabel(item);
    if (activeUpNext) {
      return singers
        ? `Up next: ${singers} — ${title} · Click to play now`
        : `Up next: ${title} · Click to play now`;
    }
    return `Play “${title}” now`;
  }

  isUpNext(item: QueueItem): boolean {
    return this.upNextTaskId() === item.task_id;
  }
}