import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  effect,
  inject,
  input,
  untracked,
  viewChild,
} from '@angular/core';

import { AudioPlayerService } from '../../../../core/audio/audio-player.service';
import { MicPitchService } from '../../../../core/audio/mic-pitch.service';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import {
  computePitchDeltaCents,
  findContourMidiAtMs,
  findTargetNoteAtMs,
} from '../../../../core/audio/pitch-guide.util';
import { isNonLyricLineElement, resolveAnchorElement } from '../lyrics-stage/lyrics-cue.util';
import { PlaybackSettingsService } from '../../../../core/playback/playback-settings.service';

const WARN_CENTS = 120;
const COLOR_EMERALD = '#4ade80';
const COLOR_AMBER = '#fbbf24';

function signedPitchErrorCents(sungMidi: number, targetMidi: number, octaveFold: boolean): number {
  const raw = computePitchDeltaCents(sungMidi, targetMidi);
  if (!octaveFold) return raw;
  return ((((raw + 600) % 1200) + 1200) % 1200) - 600;
}

function resolveDotLockCents(
  difficulty: 'casual' | 'standard' | 'studio',
  note: { start_ms: number; end_ms: number; vibrato?: boolean; glide?: boolean } | null,
): number {
  const base = difficulty === 'studio' ? 45 : difficulty === 'standard' ? 60 : 85;
  const cap = difficulty === 'studio' ? 55 : difficulty === 'standard' ? 75 : 100;
  if (!note) return base;
  const expressiveOrShort =
    Boolean(note.vibrato || note.glide) || note.end_ms - note.start_ms <= 240;
  return Math.min(cap, expressiveOrShort ? base + 15 : base);
}

function measureAnchorInLine(
  lineEl: HTMLElement,
  anchorEl: HTMLElement,
): { left: number; centerY: number } {
  let left = 0;
  let top = 0;
  let node: HTMLElement | null = anchorEl;
  while (node && node !== lineEl) {
    left += node.offsetLeft;
    top += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  if (node !== lineEl) {
    return { left: 0, centerY: Math.min(lineEl.offsetHeight * 0.45, 28) };
  }
  const h = anchorEl.offsetHeight || lineEl.offsetHeight;
  return { left, centerY: top + h * 0.5 };
}

@Component({
  selector: 'app-pitch-guide-dot',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div #dotShell class="pitch-dot-track" aria-hidden="true">
      <span class="pitch-dot-center-tick"></span>
      <span #dotOrb class="pitch-dot-orb"></span>
    </div>
  `,
  styles: `
    :host {
      position: absolute;
      width: 0;
      height: 0;
      overflow: hidden;
      pointer-events: none;
    }

    .pitch-dot-track {
      --dot-color: #4ade80;
      position: absolute !important;
      top: 0;
      left: 0;
      z-index: 4;
      display: grid;
      place-items: center;
      width: clamp(0.95rem, 0.28em, 1.85rem);
      height: clamp(3.15rem, 0.96em, 6.2rem);
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      backdrop-filter: var(--glass-blur-override, blur(14px) saturate(150%));
      -webkit-backdrop-filter: var(--glass-blur-override, blur(14px) saturate(150%));
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.28),
        inset 0 -1px 0 rgba(0, 0, 0, 0.2),
        0 6px 18px rgba(0, 0, 0, 0.26);
      opacity: 0;
      pointer-events: none;
      user-select: none;
      will-change: transform, opacity;
      transition: opacity 200ms var(--ease-out);
    }

    :host-context([data-reduced-glass='true']) .pitch-dot-track {
      background: rgba(20, 25, 34, 0.92);
    }

    .pitch-dot-center-tick {
      position: absolute;
      left: 16%;
      right: 16%;
      top: 50%;
      height: 2px;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.42);
      transform: translateY(-50%);
    }

    .pitch-dot-orb {
      position: absolute;
      top: 50%;
      left: 50%;
      width: clamp(0.72rem, 0.21em, 1.38rem);
      height: clamp(0.72rem, 0.21em, 1.38rem);
      border-radius: 50%;
      background: var(--dot-color);
      box-shadow: 0 0 12px var(--dot-color);
      transform: translate(-50%, -50%);
      will-change: transform, opacity;
      opacity: 0.32;
    }

    @media (prefers-reduced-motion: reduce) {
      .pitch-dot-track {
        transition: none;
      }
    }
  `,
})
export class PitchGuideDot {
  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly micPitch = inject(MicPitchService);
  private readonly pitchGuide = inject(PitchGuideService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly dotShellRef = viewChild<ElementRef<HTMLElement>>('dotShell');
  private readonly dotOrbRef = viewChild<ElementRef<HTMLElement>>('dotOrb');

  readonly lyricsEl = input<HTMLElement | null>(null);
  readonly active = input(false);
  readonly playing = input(false);
  readonly songKey = input('');
  readonly tempo = input(1);
  readonly effectiveSemitones = input(0);
  readonly accentColor = input('#4ade80');

  private rafId: number | null = null;
  private attachedLineEl: HTMLElement | null = null;
  private anchorOffset = { left: 0, centerY: 0 };
  private smoothNormOffset = 0;
  private cachedTrackW = 16;
  private cachedTrackH = 54;
  private cachedOrbPx = 12;
  private lastPerfMs = 0;
  private lastDotColor = '';
  private cachedRootPx = 16;
  private reducedMotion = false;
  private reducedMotionMql: MediaQueryList | null = null;

  private readonly onReducedMotionChange = (event: MediaQueryListEvent): void => {
    this.reducedMotion = event.matches;
  };

  private readonly onWindowResize = (): void => {
    this.refreshRootPx();
    const shell = this.dotShellRef()?.nativeElement;
    const orb = this.dotOrbRef()?.nativeElement;
    if (shell && orb && this.attachedLineEl) {
      this.measureTrackMetrics(shell, orb);
    }
  };

  constructor() {
    this.refreshRootPx();
    if (typeof window !== 'undefined') {
      if (typeof window.matchMedia === 'function') {
        this.reducedMotionMql = window.matchMedia('(prefers-reduced-motion: reduce)');
        this.reducedMotion = Boolean(this.reducedMotionMql.matches);
        this.reducedMotionMql.addEventListener?.('change', this.onReducedMotionChange);
      }
      this.ngZone.runOutsideAngular(() => {
        window.addEventListener('resize', this.onWindowResize, { passive: true });
      });
    }

    this.destroyRef.onDestroy(() => {
      this.stopLoop();
      this.detachFromLine();
      this.reducedMotionMql?.removeEventListener?.('change', this.onReducedMotionChange);
      this.reducedMotionMql = null;
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', this.onWindowResize);
      }
    });

    effect(() => {
      this.songKey();
      untracked(() => {
        this.smoothNormOffset = 0;
        this.detachFromLine();
      });
    });

    effect(() => {
      const isActive = this.active();
      const isPlaying = this.playing();
      this.lyricsEl();
      untracked(() => {
        if (!isActive) {
          this.stopLoop();
          this.hideDot();
          return;
        }
        this.ngZone.runOutsideAngular(() => this.renderFrame(performance.now()));
        if (isPlaying) {
          this.startLoop();
        } else {
          this.stopLoop();
        }
      });
    });
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    this.ngZone.runOutsideAngular(() => {
      const tick = (nowMs: number): void => {
        this.rafId = null;
        if (!this.active()) {
          this.hideDot();
          return;
        }
        this.renderFrame(nowMs);
        if (this.playing() && this.active()) {
          this.rafId = requestAnimationFrame(tick);
        }
      };
      this.rafId = requestAnimationFrame(tick);
    });
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private findActiveLine(lyricsEl: HTMLElement): HTMLElement | null {
    const root: ParentNode = lyricsEl.shadowRoot ?? lyricsEl;
    const candidates = root.querySelectorAll<HTMLElement>('.blyrics--line.blyrics--active');
    for (let i = 0; i < candidates.length; i++) {
      if (!isNonLyricLineElement(candidates[i])) return candidates[i];
    }
    return null;
  }

  private refreshRootPx(): void {
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return;
    this.cachedRootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  }

  private measureTrackMetrics(shell: HTMLElement, orb: HTMLElement): void {
    const w = shell.offsetWidth;
    const h = shell.offsetHeight;
    const o = orb.offsetHeight || orb.offsetWidth;
    if (w > 0) this.cachedTrackW = w;
    if (h > 0) this.cachedTrackH = h;
    if (o > 0) this.cachedOrbPx = o;
  }

  private attachToLine(lineEl: HTMLElement, shell: HTMLElement, orb: HTMLElement): void {
    if (this.attachedLineEl === lineEl && shell.parentElement === lineEl) return;
    this.detachFromLine();
    lineEl.classList.add('kanta-cue-host');
    lineEl.appendChild(shell);
    this.attachedLineEl = lineEl;
    this.refreshRootPx();
    this.measureTrackMetrics(shell, orb);
    const anchor = resolveAnchorElement(lineEl);
    this.anchorOffset = measureAnchorInLine(lineEl, anchor);
  }

  private detachFromLine(): void {
    if (this.attachedLineEl) {
      this.attachedLineEl.classList.remove('kanta-cue-host');
      this.attachedLineEl = null;
    }
    const shell = this.dotShellRef()?.nativeElement;
    const host = this.hostRef.nativeElement;
    if (shell && shell.parentElement !== host) {
      host.appendChild(shell);
    }
  }

  private hideDot(): void {
    const shell = this.dotShellRef()?.nativeElement;
    if (shell) shell.style.opacity = '0';
    this.detachFromLine();
  }

  private renderFrame(nowPerfMs: number): void {
    const shell = this.dotShellRef()?.nativeElement;
    const orb = this.dotOrbRef()?.nativeElement;
    const lyricsEl = this.lyricsEl();
    if (!shell || !orb || !lyricsEl?.isConnected || !this.active()) {
      this.hideDot();
      return;
    }

    const activeLine = this.findActiveLine(lyricsEl);
    if (!activeLine) {
      shell.style.opacity = '0';
      return;
    }

    this.attachToLine(activeLine, shell, orb);

    const dt =
      this.lastPerfMs > 0 ? Math.max(0.001, Math.min(0.05, (nowPerfMs - this.lastPerfMs) / 1000)) : 1 / 60;
    this.lastPerfMs = nowPerfMs;

    const rootPx = this.cachedRootPx;
    const maxOffsetPx = Math.max(12, (this.cachedTrackH - this.cachedOrbPx) * 0.42);
    const gapPx = Math.round(this.cachedTrackW * 0.9 + rootPx * 0.85);
    const x = this.anchorOffset.left - gapPx;
    shell.style.transform = `translate3d(${x.toFixed(1)}px, ${this.anchorOffset.centerY.toFixed(1)}px, 0) translate(-50%, -50%)`;
    shell.style.opacity = '1';

    const sample = this.micPitch.getLatestPitchSample();
    const isFresh =
      sample !== null && sample.midi !== null && nowPerfMs - sample.capturedPerfMs <= 260;

    let targetNormOffset = 0;
    let orbOpacity = 0.28;
    let dotColor = this.accentColor() || COLOR_EMERALD;

    if (isFresh && sample?.midi !== null) {
      const guide = this.pitchGuide.guide();
      const transpose = this.effectiveSemitones();
      const difficulty = this.playbackSettings.scoringDifficulty();
      const octaveFold =
        difficulty === 'casual' ||
        (difficulty === 'standard' && !this.playbackSettings.scoringStrictUnison());
      const songMs = Math.max(0, sample.songTimeMs || this.audioPlayer.getLiveCurrentTime() * 1000);
      const targetNote = guide ? findTargetNoteAtMs(guide.notes, songMs, transpose) : null;
      const targetContour = guide ? findContourMidiAtMs(guide.contour, songMs, transpose) : null;
      const noteRef = targetNote && !targetNote.note.spoken ? targetNote.targetMidi : null;
      const contourRef = targetContour?.midi ?? null;

      let cents: number | null = null;
      if (noteRef !== null && contourRef !== null) {
        const noteErr = signedPitchErrorCents(sample.midi, noteRef, octaveFold);
        const contourErr = signedPitchErrorCents(sample.midi, contourRef, octaveFold);
        cents = Math.abs(noteErr) <= Math.abs(contourErr) ? noteErr : contourErr;
      } else if (noteRef !== null || contourRef !== null) {
        cents = signedPitchErrorCents(sample.midi, noteRef ?? contourRef!, octaveFold);
      }

      if (cents !== null) {
        const tol = resolveDotLockCents(difficulty, targetNote?.note ?? null);
        // Sharp nudges UP (negative Y); flat nudges DOWN (positive Y)
        targetNormOffset = -Math.max(-1, Math.min(1, cents / 100));
        if (Math.abs(cents) <= tol) {
          orbOpacity = 0.98;
          dotColor = this.accentColor() || COLOR_EMERALD;
        } else if (Math.abs(cents) <= Math.max(WARN_CENTS, tol + 40)) {
          orbOpacity = 0.92;
          dotColor = COLOR_AMBER;
        } else {
          orbOpacity = 0.72;
          dotColor = '#f87171';
        }
      } else {
        orbOpacity = 0.52;
        dotColor = this.accentColor() || COLOR_EMERALD;
      }
    }

    if (this.reducedMotion) {
      this.smoothNormOffset = targetNormOffset;
    } else {
      this.smoothNormOffset += (targetNormOffset - this.smoothNormOffset) * Math.min(1, dt * 16);
    }

    if (dotColor !== this.lastDotColor) {
      this.lastDotColor = dotColor;
      shell.style.setProperty('--dot-color', dotColor);
    }

    const offsetPx = this.smoothNormOffset * maxOffsetPx;
    orb.style.transform = `translate(-50%, calc(-50% + ${offsetPx.toFixed(1)}px))`;
    orb.style.opacity = orbOpacity.toFixed(2);
  }
}
