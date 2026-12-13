import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  NgZone,
  afterNextRender,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  LucideCheck,
  LucideCircleAlert,
  LucideCircleCheck,
  LucideDisc3,
  LucideHeadphones,
  LucideInfo,
  LucideLanguages,
  LucideListMusic,
  LucideListPlus,
  LucideMic,
  LucideMicOff,
  LucideMusic,
  LucideRefreshCw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideTrash2,
  LucideUserMinus,
  LucideUserPlus,
  LucideUsers,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { Tooltip } from '../../directives/tooltip.directive';
import { Toast, ToastAction, ToastIconName, ToastService } from '../../../core/shell/toast.service';
import { sizedImageUrl } from '../../util/image-url';

interface LeavingToast {
  exitKey: string;
  toast: Toast;
  left: number;
  top: number | null;
  bottom: number | null;
  width: number;
  height: number;
}

const ENTER_DURATION_MS = 300;
const LEAVE_DURATION_MS = 210;
const FLIP_MORPH_DURATION_MS = 290;
const BODY_SWAP_DURATION_MS = 210;
const FLUID_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

@Component({
  selector: 'app-toast-host',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.is-bottom]': "toastService.position() === 'bottom'",
  },
  imports: [
    NgTemplateOutlet,
    Tooltip,
    LucideCheck,
    LucideCircleAlert,
    LucideCircleCheck,
    LucideDisc3,
    LucideHeadphones,
    LucideInfo,
    LucideLanguages,
    LucideListMusic,
    LucideListPlus,
    LucideMic,
    LucideMicOff,
    LucideMusic,
    LucideRefreshCw,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideTrash2,
    LucideUserMinus,
    LucideUserPlus,
    LucideUsers,
    LucideVolumeX,
    LucideX,
  ],
  templateUrl: './toast-host.html',
  styleUrl: './toast-host.scss',
})
export class ToastHost {
  readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly ngZone = inject(NgZone);
  private readonly stackEl = viewChild<ElementRef<HTMLElement>>('stackEl');

  private readonly failedImages = signal(new Set<string>());
  readonly leavingToasts = signal<LeavingToast[]>([]);

  private lastToasts: Toast[] = [];
  private lastRevisions = new Map<number, number>();
  private exitCounter = 0;
  private flipSeq = 0;
  private exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private islandAnimations = new WeakMap<HTMLElement, Animation>();
  private bodyAnimations = new WeakMap<HTMLElement, Animation>();
  private activeAnimations = new Set<Animation>();

  constructor() {
    effect(() => {
      const nextToasts = this.toastService.toasts();

      untracked(() => {
        const stack = this.stackEl()?.nativeElement;
        const prevRects = this.captureIslandRects(stack);
        const stackRect = stack?.getBoundingClientRect() ?? null;
        const isBottom = this.toastService.position() === 'bottom';
        const nextIds = new Set(nextToasts.map((t) => t.id));
        const reducedMotion = this.prefersReducedMotion();

        if (!reducedMotion && stackRect) {
          const exiting: LeavingToast[] = [];
          for (const oldToast of this.lastToasts) {
            if (nextIds.has(oldToast.id)) continue;
            const rect = prevRects.get(oldToast.id);
            if (!rect || rect.width <= 0 || rect.height <= 0) continue;
            exiting.push({
              exitKey: `toast-exit:${++this.exitCounter}:${oldToast.id}`,
              toast: oldToast,
              left: rect.left - stackRect.left,
              top: isBottom ? null : rect.top - stackRect.top,
              bottom: isBottom ? stackRect.bottom - rect.bottom : null,
              width: rect.width,
              height: rect.height,
            });
          }

          if (exiting.length) {
            this.leavingToasts.update((list) => [...list, ...exiting]);
            for (const ghost of exiting) {
              const timer = setTimeout(() => {
                this.exitTimers.delete(ghost.exitKey);
                this.leavingToasts.update((list) =>
                  list.filter((entry) => entry.exitKey !== ghost.exitKey),
                );
              }, LEAVE_DURATION_MS);
              this.exitTimers.set(ghost.exitKey, timer);
            }
          }
        }

        const prevRevisions = new Map(this.lastRevisions);
        this.lastToasts = nextToasts;
        this.lastRevisions.clear();
        for (const t of nextToasts) {
          this.lastRevisions.set(t.id, t.revision);
        }

        if (reducedMotion || !stack) return;

        const revisionById = new Map(nextToasts.map((t) => [t.id, t.revision]));
        const seq = ++this.flipSeq;

        afterNextRender(
          () => {
            if (seq !== this.flipSeq) return;
            const currentStack = this.stackEl()?.nativeElement;
            if (!currentStack) return;

            this.ngZone.runOutsideAngular(() => {
              const elements = Array.from(
                currentStack.querySelectorAll<HTMLElement>('.island[data-toast-id]'),
              );
              for (const el of elements) {
                this.islandAnimations.get(el)?.cancel();
              }

              const bottomMode = untracked(() => this.toastService.position()) === 'bottom';
              for (const el of elements) {
                const rawId = Number(el.dataset['toastId']);
                if (!Number.isFinite(rawId)) continue;
                const oldRect = prevRects.get(rawId);
                const newRect = el.getBoundingClientRect();

                if (!oldRect) {
                  const dy = bottomMode ? '18px' : '-18px';
                  this.animateTracked(
                    el,
                    this.islandAnimations,
                    [
                      { opacity: 0, transform: `translate3d(0, ${dy}, 0) scale(0.86)` },
                      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                    ],
                    { duration: ENTER_DURATION_MS, easing: FLUID_EASING },
                  );
                  continue;
                }

                const dy = oldRect.top - newRect.top;
                const dw = Math.abs(oldRect.width - newRect.width);
                const dh = Math.abs(oldRect.height - newRect.height);

                if (dw > 0.5 || dh > 0.5 || Math.abs(dy) > 0.5) {
                  const fromFrame: Keyframe = {};
                  const toFrame: Keyframe = {};
                  if (dw > 0.5) {
                    fromFrame['width'] = `${oldRect.width}px`;
                    toFrame['width'] = `${newRect.width}px`;
                  }
                  if (dh > 0.5) {
                    fromFrame['height'] = `${oldRect.height}px`;
                    toFrame['height'] = `${newRect.height}px`;
                  }
                  if (Math.abs(dy) > 0.5) {
                    fromFrame['transform'] = `translate3d(0, ${dy}px, 0)`;
                    toFrame['transform'] = 'translate3d(0, 0, 0)';
                  }
                  this.animateTracked(
                    el,
                    this.islandAnimations,
                    [fromFrame, toFrame],
                    { duration: FLIP_MORPH_DURATION_MS, easing: FLUID_EASING },
                  );
                }

                const prevRev = prevRevisions.get(rawId);
                const nextRev = revisionById.get(rawId);
                if (prevRev !== undefined && nextRev !== undefined && prevRev !== nextRev) {
                  const bodyEl = el.querySelector<HTMLElement>('.island-body');
                  if (bodyEl) {
                    this.animateTracked(
                      bodyEl,
                      this.bodyAnimations,
                      [
                        { opacity: 0.45, transform: 'translate3d(0, 3px, 0)' },
                        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                      ],
                      { duration: BODY_SWAP_DURATION_MS, easing: FLUID_EASING },
                    );
                  }
                }
              }
            });
          },
          { injector: this.injector },
        );
      });
    });

    this.destroyRef.onDestroy(() => {
      this.flipSeq++;
      for (const timer of this.exitTimers.values()) {
        clearTimeout(timer);
      }
      this.exitTimers.clear();
      for (const anim of this.activeAnimations) {
        anim.cancel();
      }
      this.activeAnimations.clear();
    });
  }

  private captureIslandRects(stack?: HTMLElement): Map<number, DOMRect> {
    const rects = new Map<number, DOMRect>();
    if (!stack) return rects;
    stack.querySelectorAll<HTMLElement>('.island[data-toast-id]').forEach((el) => {
      const id = Number(el.dataset['toastId']);
      if (Number.isFinite(id)) {
        rects.set(id, el.getBoundingClientRect());
      }
    });
    return rects;
  }

  private animateTracked(
    el: HTMLElement,
    store: WeakMap<HTMLElement, Animation>,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ): void {
    store.get(el)?.cancel();
    const anim = el.animate(keyframes, options);
    store.set(el, anim);
    this.activeAnimations.add(anim);
    anim.finished
      .catch(() => undefined)
      .finally(() => {
        this.activeAnimations.delete(anim);
        if (store.get(el) === anim) {
          store.delete(el);
        }
      });
  }

  private prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    );
  }

  visibleCovers(toast: Toast): string[] {
    const raw = toast.covers;
    if (!raw?.length) return [];
    const failed = this.failedImages();
    return raw.filter((c) => !failed.has(c));
  }

  hasFailedAvatar(url: string | null | undefined): boolean {
    return Boolean(url && this.failedImages().has(url));
  }

  onImageError(url: string | null | undefined): void {
    const clean = (url || '').trim();
    if (!clean) return;
    this.failedImages.update((prev) => {
      if (prev.has(clean)) return prev;
      const next = new Set(prev);
      next.add(clean);
      return next;
    });
  }

  resolvedIcon(toast: Toast): ToastIconName {
    if (toast.icon) return toast.icon;
    if (toast.kind === 'success') return 'check';
    if (toast.kind === 'error' || toast.kind === 'warning') return 'alert';
    return 'info';
  }

  islandAccent(toast: Toast): string {
    if (toast.accentColor) return toast.accentColor;
    if (toast.avatar?.accentColor) return toast.avatar.accentColor;
    switch (toast.kind) {
      case 'success':
        return '#71cfa9';
      case 'error':
        return '#f27272';
      case 'warning':
        return '#f5c26b';
      default:
        return '#7cc4ff';
    }
  }

  thumbUrl(url: string | null | undefined): string | null {
    return sizedImageUrl(url, 128);
  }

  isInlineAction(toast: Toast): boolean {
    return Boolean(toast.actions?.length === 1 && !toast.detail && toast.actions[0].label.length <= 12);
  }

  onActionClick(toast: Toast, action: ToastAction, event: MouseEvent): void {
    event.stopPropagation();
    action.onClick();
    if (action.dismissOnClick) {
      this.toastService.dismiss(toast.id, false);
    }
  }
}