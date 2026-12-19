import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import {
  LucideMusic,
  LucidePause,
  LucidePlay,
  LucideSkipForward,
  LucideSparkles,
  LucideTrophy,
  LucideX,
} from '@lucide/angular';

import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteHapticsService } from '../../data-access/remote-haptics.service';

@Component({
  selector: 'app-remote-recap-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    LucideMusic,
    LucidePause,
    LucidePlay,
    LucideSkipForward,
    LucideSparkles,
    LucideTrophy,
    LucideX,
  ],
  template: `
    @if (api.visibleRecap(); as r) {
      <div class="recap-backdrop" (click)="closeLocal()">
        <section
          class="recap-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="Performance scorecard"
          [style.--rank-color]="rankColor()"
          (click)="$event.stopPropagation()"
        >
          <header class="r-head">
            <div class="r-art">
              @if (r.cover_url) {
                <img [src]="r.cover_url" alt="" width="44" height="44" decoding="async" />
              } @else {
                <svg lucideMusic [size]="18" aria-hidden="true"></svg>
              }
            </div>
            <div class="r-copy">
              <strong>{{ r.display_title || 'Song finished' }}</strong>
              <small>
                {{ r.display_artist || '' }}
                @if (r.singer_name) {
                  <span> · {{ r.singer_name }}</span>
                }
              </small>
            </div>
            <button type="button" class="r-close" aria-label="Close scorecard" (click)="closeLocal()">
              <svg lucideX [size]="16" aria-hidden="true"></svg>
            </button>
          </header>

          @if (r.scorable && r.score !== null) {
            <div class="r-hero">
              <div class="r-score-num tabular">{{ r.score }}</div>
              <div class="r-rank-col">
                <span class="r-rank-pill">
                  <b>{{ r.rank }}</b>
                  <span>{{ r.rank_label }}</span>
                </span>
                @if (r.is_new_best) {
                  <span class="r-best">
                    <svg lucideTrophy [size]="12" aria-hidden="true"></svg>
                    <span>New Best</span>
                  </span>
                }
              </div>
            </div>

            <div class="r-metrics">
              @for (m of metrics(); track m.label) {
                <div class="r-metric">
                  <div class="r-m-head">
                    <span>{{ m.label }}</span>
                    <b class="tabular">{{ m.value }}</b>
                  </div>
                  <div class="r-m-track"><i [style.width.%]="m.value" [style.background]="m.color"></i></div>
                </div>
              }
            </div>

            @if (r.takeaway) {
              <p class="r-tip">
                <svg lucideSparkles [size]="14" aria-hidden="true"></svg>
                <span>{{ r.takeaway }}</span>
              </p>
            }
          } @else {
            <div class="r-free">
              <svg lucideSparkles [size]="26" aria-hidden="true"></svg>
              <strong>Free Sing Complete</strong>
              <small>No numerical score for this track.</small>
            </div>
          }

          <footer class="r-actions">
            @if (api.hasPermission('playback_play_pause') && r.auto_dismiss_sec > 0) {
              <button
                type="button"
                class="r-btn is-icon"
                [attr.aria-label]="r.countdown_paused ? 'Resume auto-advance timer' : 'Pause auto-advance timer'"
                (click)="togglePause()"
              >
                @if (r.countdown_paused) {
                  <svg lucidePlay [size]="16" aria-hidden="true"></svg>
                } @else {
                  <svg lucidePause [size]="16" aria-hidden="true"></svg>
                }
              </button>
            }

            @if (api.hasPermission('playback_play_pause')) {
              <button type="button" class="r-btn" (click)="dismissHost()">Dismiss</button>
            } @else {
              <button type="button" class="r-btn" (click)="closeLocal()">Close</button>
            }

            @if (api.hasPermission('playback_skip') && r.has_next) {
              <button type="button" class="r-btn is-primary" (click)="nextSong()">
                <svg lucideSkipForward [size]="15" aria-hidden="true"></svg>
                <span>Next song</span>
              </button>
            }
          </footer>
        </section>
      </div>
    }
  `,
  styles: `
    .recap-backdrop {
      position: fixed;
      inset: 0;
      z-index: 90;
      display: grid;
      align-items: end;
      padding: 0.9rem;
      padding-bottom: max(1rem, env(safe-area-inset-bottom));
      background: rgba(4, 6, 10, 0.62);
    }

    .recap-sheet {
      display: grid;
      gap: 0.95rem;
      padding: 1.1rem;
      border-radius: 1.35rem;
      color: #fff;
      background: rgba(24, 30, 40, 0.92);
      backdrop-filter: blur(22px) saturate(165%);
      -webkit-backdrop-filter: blur(22px) saturate(165%);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.22),
        0 20px 44px rgba(0, 0, 0, 0.5);
    }

    .r-head {
      display: flex;
      align-items: center;
      gap: 0.68rem;
      min-width: 0;
    }

    .r-art {
      display: grid;
      place-items: center;
      width: 2.75rem;
      height: 2.75rem;
      flex: 0 0 auto;
      border-radius: 0.68rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.08);
      img { width: 100%; height: 100%; object-fit: cover; display: block; }
    }

    .r-copy {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;
      gap: 0.1rem;
      strong, small { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      strong { font-size: 0.94rem; }
      small { font-size: 0.75rem; color: rgba(255, 255, 255, 0.65); }
    }

    .r-close {
      display: grid;
      place-items: center;
      width: 2rem;
      height: 2rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      color: #fff;
      flex: 0 0 auto;
    }

    .r-hero {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 1.1rem;
    }

    .r-score-num {
      font-size: 2.8rem;
      font-weight: 800;
      line-height: 1;
      color: var(--rank-color, #71cfa9);
    }

    .r-rank-col { display: grid; gap: 0.3rem; justify-items: start; }

    .r-rank-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.42rem;
      padding: 0.28rem 0.66rem 0.28rem 0.34rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      font-size: 0.78rem;
      font-weight: 680;
      b {
        display: grid;
        place-items: center;
        width: 1.38rem;
        height: 1.38rem;
        border-radius: 99rem;
        background: var(--rank-color, #71cfa9);
        color: #0e131b;
        font-size: 0.78rem;
      }
    }

    .r-best {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      font-size: 0.7rem;
      font-weight: 700;
      color: #fde68a;
    }

    .r-metrics {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.6rem 0.85rem;
      padding: 0.78rem;
      border-radius: 0.92rem;
      background: rgba(255, 255, 255, 0.06);
    }

    .r-metric { display: grid; gap: 0.26rem; }
    .r-m-head { display: flex; justify-content: space-between; font-size: 0.7rem; color: rgba(255, 255, 255, 0.72); b { color: #fff; } }
    .r-m-track { height: 0.3rem; border-radius: 99rem; background: rgba(255, 255, 255, 0.12); overflow: hidden; i { display: block; height: 100%; border-radius: 99rem; } }

    .r-tip {
      margin: 0;
      display: flex;
      align-items: flex-start;
      gap: 0.45rem;
      padding: 0.6rem 0.74rem;
      border-radius: 0.8rem;
      background: rgba(111, 211, 227, 0.12);
      font-size: 0.75rem;
      line-height: 1.35;
      color: rgba(255, 255, 255, 0.92);
      svg { flex: 0 0 auto; color: #6fd3e3; margin-top: 0.1rem; }
    }

    .r-free {
      display: grid;
      justify-items: center;
      gap: 0.32rem;
      padding: 1.15rem;
      border-radius: 0.92rem;
      background: rgba(255, 255, 255, 0.06);
      color: rgba(255, 255, 255, 0.86);
      svg { color: #6fd3e3; }
      small { font-size: 0.74rem; color: rgba(255, 255, 255, 0.6); }
    }

    .r-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 0.48rem;
    }

    .r-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.34rem;
      height: 2.5rem;
      padding: 0 0.95rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
      font: inherit;
      font-size: 0.8rem;
      font-weight: 660;
      &.is-icon { width: 2.5rem; padding: 0; }
      &.is-primary { background: #fff; color: #0e131b; }
    }

    .tabular { font-variant-numeric: tabular-nums; }
  `,
})
export class RemoteRecapSheet {
  readonly api = inject(RemoteApiService);
  private readonly haptics = inject(RemoteHapticsService);

  readonly rankColor = computed(() => {
    const r = this.api.visibleRecap()?.rank;
    if (r === 'S') return '#f5c26b';
    if (r === 'A') return '#71cfa9';
    if (r === 'B') return '#6fd3e3';
    if (r === 'C') return '#b6a8e6';
    return '#94a3b8';
  });

  readonly metrics = computed(() => {
    const r = this.api.visibleRecap();
    if (!r) return [];
    return [
      { label: 'Pitch', value: Math.round(r.pitch_accuracy ?? 0), color: '#71cfa9' },
      { label: 'Tone', value: Math.round(r.tone_stability ?? 0), color: '#6fd3e3' },
      { label: 'Timing', value: Math.round(r.timing_phrasing ?? 0), color: '#b6a8e6' },
      { label: 'Dynamics', value: Math.round(r.dynamics_range ?? 0), color: '#f5c26b' },
    ];
  });

  closeLocal(): void {
    this.api.dismissRecapLocally();
  }

  dismissHost(): void {
    this.haptics.tap();
    this.api.dismissRecapLocally();
    void this.api.sendCommand('recap_dismiss');
  }

  nextSong(): void {
    this.haptics.tap();
    this.api.dismissRecapLocally();
    void this.api.sendCommand('recap_next');
  }

  togglePause(): void {
    this.haptics.tap();
    void this.api.sendCommand('recap_pause_timer');
  }
}
