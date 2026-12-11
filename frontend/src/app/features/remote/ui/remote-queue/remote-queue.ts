import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChildren,
} from '@angular/core';
import {
  LucideArrowLeftRight,
  LucideArrowUpToLine,
  LucideCheck,
  LucideDisc3,
  LucideEllipsisVertical,
  LucideGripVertical,
  LucideListMusic,
  LucideMusic,
  LucideRefreshCw,
  LucideTrash2,
  LucideUsers,
  LucideX,
} from '@lucide/angular';

import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteHapticsService } from '../../data-access/remote-haptics.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';
import { RemoteQueueItem } from '../../data-access/remote.models';
import { formatDuration } from '../../data-access/remote-voice-fit.util';

@Component({
  selector: 'app-remote-queue',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    LucideArrowLeftRight,
    LucideArrowUpToLine,
    LucideCheck,
    LucideDisc3,
    LucideEllipsisVertical,
    LucideGripVertical,
    LucideListMusic,
    LucideMusic,
    LucideRefreshCw,
    LucideTrash2,
    LucideUsers,
    LucideX,
  ],
  template: `
    <section class="queue-view" aria-label="Karaoke queue">
      <header class="queue-header">
        <div class="header-left">
          <h2>Up Next</h2>
          <span class="count-pill tabular">{{ api.queue().length }}</span>
        </div>

        @if (api.hasPermission('party_manage')) {
          <label class="turns-toggle" [class.is-active]="api.roundRobinEnabled()">
            <svg lucideRefreshCw [size]="13" aria-hidden="true"></svg>
            <span>Turns</span>
            <input
              type="checkbox"
              class="r-switch is-sm"
              aria-label="Enable round-robin turns rotation"
              [checked]="api.roundRobinEnabled()"
              (change)="api.sendCommand('party_round_robin_toggle')"
            />
          </label>
        } @else if (api.roundRobinEnabled()) {
          <span class="turns-pill">
            <svg lucideRefreshCw [size]="12" aria-hidden="true"></svg>
            <span>Turns active</span>
          </span>
        }
      </header>

      @if (api.queueLimit() > 0 && !api.hostUnlocked()) {
        <div class="limit-note tabular">
          Limit: up to {{ api.queueLimit() }} unplayed
          {{ api.queueLimit() === 1 ? 'song' : 'songs' }} per phone
        </div>
      }

      @if (api.queue().length === 0) {
        <div class="empty-card">
          <svg lucideListMusic [size]="30" aria-hidden="true"></svg>
          <strong>Queue is empty</strong>
          <p>Head to Browse to pick your next track.</p>
        </div>
      } @else {
        <div class="queue-list" [class.is-reordering]="draggingTaskId() !== null" role="list">
          @for (item of api.queue(); track item.task_id; let idx = $index) {
            @let isRemoving = api.removingTaskIds().has(item.task_id);
            @let canDrag = item.can_reorder && !item.is_now_playing;
            @let hasMenu = item.can_reassign || item.can_reorder || item.can_remove;
            @let isDragging = draggingTaskId() === item.task_id;
            <article
              #queueRowEl
              class="queue-row"
              role="listitem"
              [attr.data-task-id]="item.task_id"
              [attr.data-index]="idx"
              [class.is-playing]="item.is_now_playing"
              [class.is-dragging]="isDragging"
              [style.transform]="rowTransform(item.task_id)"
            >
              @if (canDrag) {
                <button
                  type="button"
                  class="drag-handle"
                  [attr.aria-label]="'Drag to reorder ' + item.title"
                  (pointerdown)="onGripPointerDown($event, item, idx)"
                >
                  <svg lucideGripVertical [size]="18" aria-hidden="true"></svg>
                </button>
              } @else if (item.is_now_playing) {
                <span class="pos-col" aria-hidden="true">
                  <svg class="playing-icon" lucideDisc3 [size]="17"></svg>
                </span>
              }

              <div class="cover-wrap">
                @if (coverUrlFor(item); as cover) {
                  <img
                    class="cover-img"
                    [src]="cover"
                    alt=""
                    width="44"
                    height="44"
                    loading="lazy"
                    decoding="async"
                  />
                } @else {
                  <span class="cover-fallback" aria-hidden="true">
                    <svg lucideMusic [size]="16"></svg>
                  </span>
                }
              </div>

              <div class="item-meta">
                <strong class="item-title">{{ item.title }}</strong>
                <span class="item-sub">
                  <span class="item-artist">{{ item.artist }}</span>
                  @if (item.duration_seconds) {
                    <span class="dot" aria-hidden="true">·</span>
                    <span class="dur tabular">{{ formatDur(item.duration_seconds) }}</span>
                  }
                </span>

                <div class="singer-line">
                  @if (item.is_now_playing) {
                    <span class="now-pill">Now playing</span>
                  }
                  @if (item.primary_singer; as s1) {
                    <span class="singer-pill" [style.--singer-accent]="s1.accentColor">
                      <i class="mini-avatar" [style.background]="s1.accentColor">
                        {{ s1.initials }}
                      </i>
                      <span>
                        {{ s1.name }}
                        @if (item.secondary_singer; as s2) {
                          &amp; {{ s2.name }}
                        }
                      </span>
                    </span>
                  } @else {
                    <span class="anyone-pill">Anyone</span>
                  }
                </div>
              </div>

              @if (hasMenu) {
                <button
                  type="button"
                  class="action-btn"
                  [attr.aria-label]="'Manage ' + item.title"
                  (click)="openItemSheet(item)"
                >
                  <svg lucideEllipsisVertical [size]="18" aria-hidden="true"></svg>
                </button>
              } @else if (item.can_remove) {
                <button
                  type="button"
                  class="remove-btn"
                  [disabled]="isRemoving"
                  [attr.aria-label]="'Remove ' + item.title + ' from queue'"
                  (click)="onRemove(item)"
                >
                  <svg lucideTrash2 [size]="18" aria-hidden="true"></svg>
                </button>
              }
            </article>
          }
        </div>
      }
    </section>

    <!-- Queue Item Management / Reassign Bottom Sheet -->
    @if (activeItem(); as item) {
      <div
        class="sheet-backdrop"
        animate.enter="rsheet-enter"
        animate.leave="rsheet-leave"
        role="presentation"
        (click)="closeSheet()"
      >
        <section
          class="sheet-panel"
          role="dialog"
          aria-modal="true"
          aria-label="Manage queued song"
          (click)="$event.stopPropagation()"
        >
          <div class="sheet-handle" aria-hidden="true"></div>

          <header class="sheet-head">
            <div class="sheet-title-col">
              <h3>{{ item.title }}</h3>
              <p>{{ item.artist }}</p>
            </div>
            <button
              type="button"
              class="sheet-close"
              aria-label="Close menu"
              (click)="closeSheet()"
            >
              <svg lucideX [size]="18" aria-hidden="true"></svg>
            </button>
          </header>

          @if (item.can_reorder && !item.is_now_playing) {
            <button type="button" class="play-next-btn" (click)="movePlayNext(item)">
              <svg lucideArrowUpToLine [size]="17" aria-hidden="true"></svg>
              <span>Play next</span>
            </button>
          }

          @if (item.can_reassign) {
            <div class="reassign-section">
              <div class="slot-head">
                <span class="slot-label">
                  <svg lucideUsers [size]="13" aria-hidden="true"></svg>
                  <span>{{ item.is_duet ? 'Part 1 (Lead)' : 'Assigned singer' }}</span>
                </span>
                @if (item.is_duet) {
                  <button type="button" class="swap-btn" (click)="swapSingers()">
                    <svg lucideArrowLeftRight [size]="14" aria-hidden="true"></svg>
                    <span>Swap</span>
                  </button>
                }
              </div>

              <div class="singer-chip-grid">
                @for (s of api.allSingers(); track s.id) {
                  <button
                    type="button"
                    class="singer-pick-chip"
                    [class.is-selected]="editPrimaryId() === s.id"
                    (click)="selectPrimary(s.id)"
                  >
                    <i class="chip-dot" [style.background]="s.accentColor">{{ s.initials }}</i>
                    <span>{{ s.name }}</span>
                  </button>
                }
                <button
                  type="button"
                  class="singer-pick-chip"
                  [class.is-selected]="editPrimaryId() === null"
                  (click)="editPrimaryId.set(null)"
                >
                  <span>Anyone</span>
                </button>
              </div>

              @if (item.is_duet) {
                <span class="slot-label">Part 2 (Partner)</span>
                <div class="singer-chip-grid">
                  @for (s of api.allSingers(); track s.id) {
                    <button
                      type="button"
                      class="singer-pick-chip"
                      [class.is-selected]="editSecondaryId() === s.id"
                      [disabled]="editPrimaryId() === s.id"
                      (click)="editSecondaryId.set(s.id)"
                    >
                      <i class="chip-dot" [style.background]="s.accentColor">{{ s.initials }}</i>
                      <span>{{ s.name }}</span>
                    </button>
                  }
                  <button
                    type="button"
                    class="singer-pick-chip"
                    [class.is-selected]="editSecondaryId() === null"
                    (click)="editSecondaryId.set(null)"
                  >
                    <span>Solo / Open</span>
                  </button>
                </div>
              }

              <button
                type="button"
                class="save-assign-btn"
                [disabled]="savingAssign()"
                (click)="saveAssignment(item)"
              >
                <svg lucideCheck [size]="17" aria-hidden="true"></svg>
                <span>{{ savingAssign() ? 'Saving…' : 'Save assignment' }}</span>
              </button>
            </div>
          }

          @if (item.can_remove) {
            <button type="button" class="danger-sheet-btn" (click)="removeFromSheet(item)">
              <svg lucideTrash2 [size]="17" aria-hidden="true"></svg>
              <span>{{ item.is_now_playing ? 'Remove current song' : 'Remove from queue' }}</span>
            </button>
          }
        </section>
      </div>
    }
  `,
  styles: `
    .queue-view {
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
      padding-top: 0.9rem;
    }

    .queue-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
    }

    .header-left {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;

      h2 {
        margin: 0;
        font-size: 1.08rem;
        font-weight: 700;
        letter-spacing: -0.015em;
      }
    }

    .count-pill {
      display: inline-grid;
      place-items: center;
      min-width: 1.55rem;
      height: 1.55rem;
      padding: 0 0.45rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.12);
      font-size: 0.76rem;
      font-weight: 700;
      color: rgba(255, 255, 255, 0.9);
    }

    .turns-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.42rem;
      min-height: 2.5rem;
      padding: 0 0.55rem 0 0.75rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.78);
      font-size: 0.78rem;
      font-weight: 620;
      cursor: pointer;

      &.is-active {
        background: rgba(111, 211, 227, 0.16);
        color: #b7f3fc;
      }
    }

    .r-switch.is-sm {
      appearance: none;
      width: 2.35rem;
      height: 1.4rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.22);
      position: relative;
      cursor: pointer;

      &::after {
        content: '';
        position: absolute;
        top: 0.15rem;
        left: 0.15rem;
        width: 1.1rem;
        height: 1.1rem;
        border-radius: 50%;
        background: #fff;
        transition: transform 200ms var(--ease-spring-soft);
      }

      &:checked {
        background: #6fd3e3;

        &::after {
          transform: translate3d(0.95rem, 0, 0);
        }
      }
    }

    .turns-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.3rem 0.65rem;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.15);
      color: #a9eef8;
      font-size: 0.74rem;
      font-weight: 640;
    }

    .limit-note {
      padding: 0.5rem 0.78rem;
      border-radius: 0.82rem;
      background: rgba(255, 255, 255, 0.05);
      font-size: 0.78rem;
      color: rgba(255, 255, 255, 0.62);
    }

    .queue-list {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }

    .queue-row {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      min-height: 4.35rem;
      padding: 0.55rem 0.55rem 0.55rem 0.65rem;
      border-radius: 1rem;
      background: var(--remote-row-bg);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.055);
      contain: layout style;
      transition: transform 190ms cubic-bezier(0.22, 1, 0.36, 1), background-color 150ms ease;

      &.is-playing {
        background: rgba(111, 211, 227, 0.095);
        box-shadow:
          inset 0 1px 0 rgba(111, 211, 227, 0.28),
          inset 0 0 0 1px rgba(111, 211, 227, 0.22);
      }

      &.is-dragging {
        position: relative;
        z-index: 25;
        transition: none;
        background: rgba(34, 41, 54, 0.96);
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.3),
          0 16px 36px rgba(0, 0, 0, 0.52);
        will-change: transform;
      }
    }

    .drag-handle {
      display: grid;
      place-items: center;
      width: 2.25rem;
      height: 3.1rem;
      flex-shrink: 0;
      padding: 0;
      border: 0;
      border-radius: 0.65rem;
      background: transparent;
      color: rgba(255, 255, 255, 0.45);
      touch-action: none;
      cursor: grab;
      user-select: none;

      &:active {
        cursor: grabbing;
        color: #fff;
      }
    }

    .pos-col {
      width: 1.75rem;
      text-align: center;
      font-size: 0.82rem;
      font-weight: 700;
      color: rgba(255, 255, 255, 0.48);
      flex-shrink: 0;
    }

    .playing-icon {
      color: #6fd3e3;
    }

    .cover-wrap {
      width: 2.75rem;
      height: 2.75rem;
      aspect-ratio: 1;
      border-radius: 0.58rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.07);
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }

    .cover-img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }

    .cover-fallback {
      color: rgba(255, 255, 255, 0.36);
      display: grid;
      place-items: center;
    }

    .item-meta {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;
      gap: 0.14rem;
    }

    .item-title {
      font-size: 0.93rem;
      font-weight: 630;
      color: rgba(255, 255, 255, 0.96);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .item-sub {
      display: flex;
      align-items: center;
      gap: 0.3rem;
      font-size: 0.79rem;
      color: rgba(255, 255, 255, 0.56);
    }

    .item-artist {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .dot,
    .dur {
      flex-shrink: 0;
    }

    .singer-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-top: 0.14rem;
    }

    .now-pill {
      padding: 0.1rem 0.48rem;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.22);
      color: #b7f3fc;
      font-size: 0.69rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }

    .singer-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
      padding: 0.12rem 0.5rem 0.12rem 0.16rem;
      border-radius: 99rem;
      background: color-mix(in srgb, var(--singer-accent, #4a8f8c) 24%, rgba(255, 255, 255, 0.08));
      font-size: 0.72rem;
      font-weight: 620;
      color: rgba(255, 255, 255, 0.94);
    }

    .mini-avatar {
      display: grid;
      place-items: center;
      width: 1.15rem;
      height: 1.15rem;
      border-radius: 50%;
      font-style: normal;
      font-size: 0.58rem;
      font-weight: 750;
      color: #fff;
    }

    .anyone-pill {
      padding: 0.1rem 0.48rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      font-size: 0.7rem;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.62);
    }

    .action-btn,
    .remove-btn {
      display: grid;
      place-items: center;
      width: 3rem;
      height: 3rem;
      flex-shrink: 0;
      border: 0;
      border-radius: 0.85rem;
      cursor: pointer;
      transition: transform 140ms var(--ease-out), background-color 150ms ease;

      &:active:not(:disabled) {
        transform: scale(0.94);
      }

      &:disabled {
        opacity: 0.45;
      }
    }

    .action-btn {
      background: rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.88);
    }

    .remove-btn {
      background: rgba(242, 114, 114, 0.14);
      color: #ffadad;
    }

    .empty-card {
      display: grid;
      justify-items: center;
      gap: 0.45rem;
      padding: 2.5rem 1.25rem;
      border-radius: 1.15rem;
      background: var(--remote-card);
      text-align: center;
      color: rgba(255, 255, 255, 0.68);

      strong {
        color: #fff;
        font-size: 1rem;
      }

      p {
        margin: 0;
        font-size: 0.85rem;
        color: rgba(255, 255, 255, 0.54);
      }
    }

    /* Full-viewport fixed bottom sheet (prevents any clipping or transparency bleed) */
    .sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 95;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding: 0.75rem 0.75rem calc(0.75rem + var(--remote-safe-bottom));
      box-sizing: border-box;
      background: rgba(5, 8, 12, 0.76);
    }

    @media (min-width: 560px) {
      .sheet-backdrop {
        align-items: center;
      }
    }

    .sheet-panel {
      width: min(30rem, 100%);
      max-height: 85dvh;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      touch-action: pan-y;
      display: grid;
      gap: 0.9rem;
      padding: 0.65rem 1.1rem 1.15rem;
      border-radius: 1.45rem;
      background: rgba(20, 24, 31, 0.92);
      box-shadow: var(--liquid-glass-sheen), 0 24px 58px rgba(0, 0, 0, 0.56);
      -webkit-backdrop-filter: blur(20px) saturate(165%);
      backdrop-filter: blur(20px) saturate(165%);
    }

    .sheet-handle {
      width: 2.5rem;
      height: 0.24rem;
      margin: 0.05rem auto 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.24);
    }

    .sheet-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
    }

    .sheet-title-col {
      min-width: 0;

      h3 {
        margin: 0;
        font-size: 1.02rem;
        font-weight: 700;
      }

      p {
        margin: 0.14rem 0 0;
        font-size: 0.82rem;
        color: rgba(255, 255, 255, 0.58);
      }
    }

    .sheet-close {
      display: grid;
      place-items: center;
      width: 2.75rem;
      height: 2.75rem;
      flex-shrink: 0;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.1);
      color: #fff;
      cursor: pointer;
    }

    .play-next-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 2.95rem;
      border: 0;
      border-radius: 0.95rem;
      background: rgba(111, 211, 227, 0.15);
      box-shadow: inset 0 1px 0 rgba(111, 211, 227, 0.28);
      color: #bff4fc;
      font: inherit;
      font-size: 0.88rem;
      font-weight: 640;
      cursor: pointer;
    }

    .reassign-section {
      display: grid;
      gap: 0.6rem;
    }

    .slot-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }

    .slot-label {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 0.74rem;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.56);
    }

    .swap-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      min-height: 2.35rem;
      padding: 0 0.7rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      color: #fff;
      font: inherit;
      font-size: 0.76rem;
      font-weight: 600;
      cursor: pointer;
    }

    .singer-chip-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem;
    }

    .singer-pick-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.38rem;
      min-height: 2.75rem;
      padding: 0 0.85rem 0 0.4rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.84);
      font: inherit;
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;

      &:disabled {
        opacity: 0.38;
      }

      &.is-selected {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .chip-dot {
      display: grid;
      place-items: center;
      width: 1.65rem;
      height: 1.65rem;
      border-radius: 50%;
      font-style: normal;
      font-size: 0.68rem;
      font-weight: 750;
      color: #fff;
    }

    .save-assign-btn,
    .danger-sheet-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 3rem;
      border: 0;
      border-radius: 99rem;
      font: inherit;
      font-size: 0.9rem;
      font-weight: 650;
      cursor: pointer;

      &:disabled {
        opacity: 0.5;
      }
    }

    .save-assign-btn {
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
      color: #fff;
    }

    .danger-sheet-btn {
      background: rgba(242, 114, 114, 0.16);
      color: #ffc2c2;
    }
  `,
})
export class RemoteQueue {
  readonly api = inject(RemoteApiService);
  private readonly haptics = inject(RemoteHapticsService);
  private readonly scrollLock = inject(RemoteSheetLockService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly active = input(false);

  readonly activeItem = signal<RemoteQueueItem | null>(null);
  readonly editPrimaryId = signal<string | null>(null);
  readonly editSecondaryId = signal<string | null>(null);
  readonly savingAssign = signal(false);

  // Drag-and-drop reorder state
  readonly draggingTaskId = signal<string | null>(null);
  readonly dragDeltaY = signal(0);
  readonly shiftOffsets = signal<ReadonlyMap<string, number>>(new Map());

  private readonly queueRowEls = viewChildren<ElementRef<HTMLElement>>('queueRowEl');
  private releaseSheetLock: (() => void) | null = null;
  private dragCleanup: (() => void) | null = null;
  private lastScrolledNowTaskId: string | null = null;

  constructor() {
    effect(() => {
      const open = this.activeItem() !== null;
      untracked(() => {
        if (open && !this.releaseSheetLock) {
          this.releaseSheetLock = this.scrollLock.acquire();
        } else if (!open && this.releaseSheetLock) {
          this.releaseSheetLock();
          this.releaseSheetLock = null;
        }
      });
    });

    // Auto-scroll the queue list to the currently playing item whenever it changes or Queue becomes active.
    effect(() => {
      const isVisible = this.active();
      const nowTaskId = this.api.nowPlaying()?.task_id ?? null;
      const rows = this.queueRowEls();
      const dragging = this.draggingTaskId();
      if (!nowTaskId) {
        this.lastScrolledNowTaskId = null;
        return;
      }
      if (!isVisible || dragging || nowTaskId === this.lastScrolledNowTaskId) return;
      const targetEl = rows.find(
        (r) => r.nativeElement.getAttribute('data-task-id') === nowTaskId,
      )?.nativeElement;
      if (!targetEl) return;
      this.lastScrolledNowTaskId = nowTaskId;
      const reduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      requestAnimationFrame(() => {
        targetEl.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
      });
    });

    this.destroyRef.onDestroy(() => {
      this.releaseSheetLock?.();
      this.dragCleanup?.();
    });
  }

  coverUrlFor(item: RemoteQueueItem): string | null {
    return this.api.coverSrc(item.cover_url);
  }

  formatDur(seconds: number | null): string {
    return formatDuration(seconds);
  }

  rowTransform(taskId: string): string | null {
    if (this.draggingTaskId() === taskId) {
      return `translate3d(0, ${this.dragDeltaY()}px, 0) scale(1.015)`;
    }
    const shift = this.shiftOffsets().get(taskId);
    return shift ? `translate3d(0, ${shift}px, 0)` : null;
  }

  onGripPointerDown(event: PointerEvent, item: RemoteQueueItem, _rowIdx: number): void {
    if (event.button !== 0 || this.draggingTaskId()) return;
    const list = this.api.queue();
    const dragIdx = list.findIndex((q) => q.task_id === item.task_id);
    if (dragIdx < 0 || item.is_now_playing || !item.can_reorder) return;

    event.preventDefault();
    event.stopPropagation();

    const gripEl = event.currentTarget as HTMLElement | null;
    const activePointerId = event.pointerId;
    try {
      gripEl?.setPointerCapture?.(activePointerId);
    } catch {
      // Ignore synthetic PointerEvent in tests
    }

    const rowMap = new Map<string, HTMLElement>();
    for (const ref of this.queueRowEls()) {
      const tid = ref.nativeElement.getAttribute('data-task-id');
      if (tid) rowMap.set(tid, ref.nativeElement);
    }

    const rects = list.map((m) => {
      const r = rowMap.get(m.task_id)?.getBoundingClientRect();
      return {
        taskId: m.task_id,
        top: r?.top ?? 0,
        height: r?.height ?? 72,
        center: (r?.top ?? 0) + (r?.height ?? 72) / 2,
      };
    });

    const dragLocalIdx = dragIdx;
    const pitch =
      rects.length >= 2
        ? Math.abs(rects[1].top - rects[0].top) || rects[dragLocalIdx].height + 8
        : rects[dragLocalIdx].height + 8;

    const startY = event.clientY;
    let targetLocalIdx = dragLocalIdx;

    this.haptics.impact();
    this.draggingTaskId.set(item.task_id);
    this.dragDeltaY.set(0);
    this.shiftOffsets.set(new Map());

    this.ngZone.runOutsideAngular(() => {
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        ev.preventDefault();
        const dy = ev.clientY - startY;
        const draggedCenter = rects[dragLocalIdx].center + dy;

        let nextIdx = dragLocalIdx;
        if (dy > 0) {
          for (let i = dragLocalIdx + 1; i < rects.length; i++) {
            if (draggedCenter > rects[i].center) nextIdx = i;
          }
        } else if (dy < 0) {
          for (let i = dragLocalIdx - 1; i >= 0; i--) {
            if (draggedCenter < rects[i].center) nextIdx = i;
          }
        }

        const nextShifts = new Map<string, number>();
        if (nextIdx > dragLocalIdx) {
          for (let i = dragLocalIdx + 1; i <= nextIdx; i++) {
            nextShifts.set(rects[i].taskId, -pitch);
          }
        } else if (nextIdx < dragLocalIdx) {
          for (let i = nextIdx; i < dragLocalIdx; i++) {
            nextShifts.set(rects[i].taskId, pitch);
          }
        }
        if (nextIdx !== targetLocalIdx) {
          this.haptics.tick();
        }
        targetLocalIdx = nextIdx;

        this.ngZone.run(() => {
          this.dragDeltaY.set(dy);
          this.shiftOffsets.set(nextShifts);
        });
      };

      const finish = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        cleanup();
        this.ngZone.run(() => {
          this.draggingTaskId.set(null);
          this.dragDeltaY.set(0);
          this.shiftOffsets.set(new Map());

          if (targetLocalIdx !== dragLocalIdx) {
            this.haptics.confirm();
            const nextIds = list.map((m) => m.task_id);
            const [moved] = nextIds.splice(dragLocalIdx, 1);
            nextIds.splice(targetLocalIdx, 0, moved);
            void this.api.reorderQueue(nextIds);
          }
        });
      };

      const cleanup = () => {
        try {
          gripEl?.releasePointerCapture?.(activePointerId);
        } catch {
          // ignore
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        this.dragCleanup = null;
      };

      this.dragCleanup = cleanup;
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });
  }

  onRemove(item: RemoteQueueItem): void {
    this.haptics.warning();
    void this.api.removeQueueItem(item);
  }

  openItemSheet(item: RemoteQueueItem): void {
    this.haptics.tap();
    this.editPrimaryId.set(item.primary_singer?.id ?? null);
    this.editSecondaryId.set(item.secondary_singer?.id ?? null);
    this.activeItem.set(item);
  }

  closeSheet(): void {
    this.activeItem.set(null);
  }

  selectPrimary(id: string): void {
    this.haptics.tap();
    this.editPrimaryId.set(id);
    if (this.editSecondaryId() === id) {
      this.editSecondaryId.set(null);
    }
  }

  swapSingers(): void {
    this.haptics.tap();
    const p = this.editPrimaryId();
    const s = this.editSecondaryId();
    this.editPrimaryId.set(s);
    this.editSecondaryId.set(p);
  }

  async saveAssignment(item: RemoteQueueItem): Promise<void> {
    this.savingAssign.set(true);
    const ok = await this.api.reassignQueueItem(item.task_id, {
      primary_singer_id: this.editPrimaryId(),
      secondary_singer_id: item.is_duet ? this.editSecondaryId() : null,
      priority_singer_id: item.priority_singer_id,
    });
    this.savingAssign.set(false);
    if (ok) {
      this.haptics.confirm();
      this.activeItem.set(null);
    }
  }

  async movePlayNext(item: RemoteQueueItem): Promise<void> {
    this.haptics.confirm();
    await this.api.moveQueueItem(item.task_id, 'play_next');
    this.activeItem.set(null);
  }

  async removeFromSheet(item: RemoteQueueItem): Promise<void> {
    this.haptics.warning();
    this.activeItem.set(null);
    await this.api.removeQueueItem(item);
  }
}
