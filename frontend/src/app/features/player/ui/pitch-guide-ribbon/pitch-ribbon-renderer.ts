import type { Lyric } from '@braccato/parsers';

import type { MicPitchSample } from '../../../../core/audio/mic-pitch.util';
import {
  DecodedPitchGuide,
  TimedRibbonWord,
  computePhraseWindowBounds,
  computePitchDeltaCents,
  findContourMidiAtMs,
  findTargetNoteAtMs,
  hasVocalActivityInWindow,
  midiToNoteLabel,
  shiftedScalePitchClasses,
} from '../../../../core/audio/pitch-guide.util';

export interface RibbonRenderState {
  guide: DecodedPitchGuide | null;
  timedWords: readonly TimedRibbonWord[];
  lyrics: readonly Lyric[] | null;
  lyricsOffsetMs: number;
  mode: 'ribbon' | 'practice';
  transposeSemitones: number;
  tempo: number;
  accentColor: string;
  reducedGlass: boolean;
  reducedMotion: boolean;
  loopStartMs: number | null;
  loopEndMs: number | null;
  loopEnabled: boolean;
  countInSec: number;
}

export interface PracticeTelemetryFrame {
  noteLabel: string | null;
  targetNoteLabel: string | null;
  cents: number | null;
  locked: boolean;
}

const PLAYHEAD_RATIO = 0.28;
const LOOK_AHEAD_REAL_SEC = 3.8;
const SPRING_OMEGA = 5.5;
const LOCK_TOLERANCE_CENTS = 48;
const EXPRESSIVE_LOCK_CENTS = 65;
const WARN_TOLERANCE_CENTS = 120;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const COLOR_EMERALD = '#4ade80';
const COLOR_AMBER = '#fbbf24';
const COLOR_MUTED_TRAIL = 'rgba(255, 255, 255, 0.34)';

function parseHexRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec((hex || '').trim());
  if (!m) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

function rgbaStr(rgb: readonly [number, number, number] | null, alpha: number, fallback: string): string {
  if (!rgb) return fallback;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(3)})`;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export class PitchRibbonRenderer {
  private ctx: CanvasRenderingContext2D | null = null;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private rootFontPx = 16;

  private centerMidi = 60;
  private centerVel = 0;
  private halfSpan = 7.5;
  private halfSpanVel = 0;
  private framingInitialized = false;

  private lastSongMs = -1;
  private lastPerfMs = 0;
  private interludeAlpha = 1;
  private lastAppliedAlpha = -1;

  private lastGuideRef: DecodedPitchGuide | null = null;
  private noteHitFill = new Map<number, number>();
  private lastTelemetryPerfMs = 0;

  private cachedAccentHex = '';
  private cachedAccentRgb: [number, number, number] | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: true });
  }

  resize(cssWidth: number, cssHeight: number, rootFontPx = 16): void {
    const w = Math.max(1, Math.round(cssWidth));
    const h = Math.max(1, Math.round(cssHeight));
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
    this.rootFontPx = Math.max(12, Math.min(34, rootFontPx || 16));
    if (w === this.width && h === this.height && dpr === this.dpr) return;
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
  }

  reset(): void {
    this.noteHitFill.clear();
    this.framingInitialized = false;
    this.lastSongMs = -1;
    this.lastPerfMs = 0;
    this.lastAppliedAlpha = -1;
    this.interludeAlpha = 1;
    this.lastGuideRef = null;
    if (this.ctx && this.width > 0 && this.height > 0) {
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.ctx.clearRect(0, 0, this.width, this.height);
    }
  }

  render(
    nowPerfMs: number,
    nowSongMs: number,
    state: RibbonRenderState,
    samples: readonly MicPitchSample[],
    alphaTargetEl: HTMLElement | null,
    onPracticeTelemetry?: (frame: PracticeTelemetryFrame) => void,
  ): void {
    const ctx = this.ctx;
    if (!ctx || this.width <= 1 || this.height <= 1) return;

    if (state.guide !== this.lastGuideRef) {
      this.lastGuideRef = state.guide;
      this.noteHitFill.clear();
      this.framingInitialized = false;
    }

    if (state.accentColor !== this.cachedAccentHex) {
      this.cachedAccentHex = state.accentColor;
      this.cachedAccentRgb = parseHexRgb(state.accentColor);
    }

    const dt =
      this.lastPerfMs > 0 ? Math.max(0.001, Math.min(0.05, (nowPerfMs - this.lastPerfMs) / 1000)) : 1 / 60;
    this.lastPerfMs = nowPerfMs;

    const jumped = this.lastSongMs >= 0 && Math.abs(nowSongMs - this.lastSongMs) > 800;
    if (jumped) {
      this.noteHitFill.clear();
    }
    this.lastSongMs = nowSongMs;

    const w = this.width;
    const h = this.height;
    const playheadX = w * PLAYHEAD_RATIO;
    const pxPerRealSec = (w * (1 - PLAYHEAD_RATIO)) / LOOK_AHEAD_REAL_SEC;
    const tempo = Math.max(0.5, state.tempo || 1);
    const lookAheadSongMs = LOOK_AHEAD_REAL_SEC * 1000 * tempo;
    const lookBehindSongMs = (LOOK_AHEAD_REAL_SEC * (PLAYHEAD_RATIO / (1 - PLAYHEAD_RATIO))) * 1000 * tempo;
    const winStartMs = nowSongMs - lookBehindSongMs;
    const winEndMs = nowSongMs + lookAheadSongMs;

    const xForSongMs = (songMs: number): number =>
      playheadX + ((songMs - nowSongMs) / (1000 * tempo)) * pxPerRealSec;

    // Interlude dimming (~0.35 when quiet, fades smoothly to 1.0 before vocal entry)
    const hasActivity = hasVocalActivityInWindow(
      state.guide,
      state.lyrics,
      nowSongMs,
      state.lyricsOffsetMs,
      700 * tempo,
      lookAheadSongMs,
    );
    const targetAlpha = hasActivity ? 1.0 : 0.35;
    if (state.reducedMotion) {
      this.interludeAlpha = targetAlpha;
    } else {
      const rate = targetAlpha > this.interludeAlpha ? 4.8 : 2.1;
      this.interludeAlpha += (targetAlpha - this.interludeAlpha) * Math.min(1, dt * rate);
    }
    if (alphaTargetEl && Math.abs(this.interludeAlpha - this.lastAppliedAlpha) >= 0.01) {
      this.lastAppliedAlpha = this.interludeAlpha;
      alphaTargetEl.style.opacity = this.interludeAlpha.toFixed(3);
    }

    // Reserve clean bottom lane for timed words when real word/syllable timings exist.
    const hasTimedWords = state.timedWords.length > 0;
    const wordFontPx = Math.max(10, Math.min(16, Math.round(this.rootFontPx * 0.72)));
    const wordLaneH = hasTimedWords ? Math.round(wordFontPx + 7) : 0;
    const topPad = state.mode === 'practice' ? 8 : 6;
    const bottomPad = hasTimedWords ? wordLaneH + 4 : 6;
    const plotTop = topPad;
    const plotH = Math.max(24, h - topPad - bottomPad);

    // Spring-damped Y-axis auto-framing (~14–16 semitone window)
    const bounds = computePhraseWindowBounds(
      state.guide,
      nowSongMs,
      state.transposeSemitones,
      lookBehindSongMs,
      lookAheadSongMs + 700 * tempo,
      15,
    );
    if (!this.framingInitialized || jumped || state.reducedMotion) {
      this.centerMidi = bounds.centerMidi;
      this.halfSpan = bounds.halfSpan;
      this.centerVel = 0;
      this.halfSpanVel = 0;
      this.framingInitialized = true;
    } else {
      const k = SPRING_OMEGA * SPRING_OMEGA;
      const c = 2 * SPRING_OMEGA;
      this.centerVel += ((bounds.centerMidi - this.centerMidi) * k - this.centerVel * c) * dt;
      this.centerMidi += this.centerVel * dt;
      this.halfSpanVel += ((bounds.halfSpan - this.halfSpan) * k - this.halfSpanVel * c) * dt;
      this.halfSpan += this.halfSpanVel * dt;
    }

    const minMidi = this.centerMidi - this.halfSpan;
    const maxMidi = this.centerMidi + this.halfSpan;
    const midiSpan = Math.max(1, maxMidi - minMidi);
    const yForMidi = (midi: number): number =>
      plotTop + ((maxMidi - midi) / midiSpan) * plotH;

    const accentRgb = this.cachedAccentRgb;
    const accentSolid = accentRgb ? rgbaStr(accentRgb, 0.94, COLOR_EMERALD) : COLOR_EMERALD;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // 1. Key-aware scale lanes (subtle in Tiers 1–3, prominent clean guides in Tier 4)
    const guide = state.guide;
    const isTier4 = !guide || guide.payload.tier === 4 || guide.notes.length === 0;
    const scalePcs = shiftedScalePitchClasses(
      guide?.payload.scale_pitch_classes,
      state.transposeSemitones,
    );
    const tonicPc = scalePcs.length > 0 ? scalePcs[0] : -1;
    const scaleSet = scalePcs.length > 0 ? new Set(scalePcs) : null;

    if (scaleSet) {
      const firstNote = Math.floor(minMidi);
      const lastNote = Math.ceil(maxMidi);
      for (let m = firstNote; m <= lastNote; m++) {
        const pc = ((m % 12) + 12) % 12;
        if (!scaleSet.has(pc)) continue;
        const y = yForMidi(m);
        if (y < plotTop - 4 || y > plotTop + plotH + 4) continue;
        const isTonic = pc === tonicPc;
        if (isTier4 || state.mode === 'practice') {
          ctx.fillStyle = isTonic
            ? rgbaStr(accentRgb, isTier4 ? 0.14 : 0.08, 'rgba(255,255,255,0.08)')
            : `rgba(255,255,255,${isTier4 ? 0.045 : 0.022})`;
          const bandH = Math.max(2, plotH / midiSpan);
          ctx.fillRect(0, y - bandH * 0.42, w, bandH * 0.84);
        } else {
          ctx.strokeStyle = isTonic
            ? rgbaStr(accentRgb, 0.22, 'rgba(255,255,255,0.16)')
            : 'rgba(255,255,255,0.06)';
          ctx.lineWidth = isTonic ? 1 : 0.75;
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(w, y);
          ctx.stroke();
        }
      }

      // Faint left-edge pitch note labels in Practice mode or Tier 4
      if (state.mode === 'practice' || isTier4) {
        ctx.font = `600 ${Math.max(9, Math.round(this.rootFontPx * 0.6))}px Inter, sans-serif`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const step = midiSpan > 16 ? 4 : 3;
        const labelStart = Math.ceil(minMidi / step) * step;
        for (let m = labelStart; m <= Math.floor(maxMidi); m += step) {
          const y = yForMidi(m);
          if (y < plotTop + 6 || y > plotTop + plotH - 6) continue;
          const pc = ((m % 12) + 12) % 12;
          const name = NOTE_NAMES[pc];
          const oct = Math.floor(m / 12) - 1;
          ctx.fillStyle =
            pc === tonicPc ? 'rgba(255,255,255,0.68)' : 'rgba(255,255,255,0.34)';
          ctx.fillText(`${name}${oct}`, 6, y);
        }
      }
    } else {
      // Neutral minimal center reference lines when song key is unknown
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.lineWidth = 0.75;
      for (const frac of [0.25, 0.5, 0.75]) {
        const y = plotTop + plotH * frac;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
    }

    // 2. Practice A–B loop shading on canvas
    if (
      state.mode === 'practice' &&
      state.loopEnabled &&
      state.loopStartMs !== null &&
      state.loopEndMs !== null &&
      state.loopEndMs > state.loopStartMs
    ) {
      const lx0 = xForSongMs(state.loopStartMs);
      const lx1 = xForSongMs(state.loopEndMs);
      if (lx1 >= 0 && lx0 <= w) {
        const cx0 = Math.max(0, lx0);
        const cx1 = Math.min(w, lx1);
        ctx.fillStyle = rgbaStr(accentRgb, 0.08, 'rgba(113, 207, 169, 0.08)');
        ctx.fillRect(cx0, plotTop, Math.max(0, cx1 - cx0), plotH);
        ctx.strokeStyle = rgbaStr(accentRgb, 0.55, 'rgba(113, 207, 169, 0.55)');
        ctx.lineWidth = 1.5;
        if (lx0 >= 0 && lx0 <= w) {
          ctx.beginPath();
          ctx.moveTo(lx0, plotTop);
          ctx.lineTo(lx0, plotTop + plotH);
          ctx.stroke();
        }
        if (lx1 >= 0 && lx1 <= w) {
          ctx.beginPath();
          ctx.moveTo(lx1, plotTop);
          ctx.lineTo(lx1, plotTop + plotH);
          ctx.stroke();
        }
      }
    }

    // Current live pitch sample (latency-compensated)
    const latestSample = samples.length > 0 ? samples[samples.length - 1] : null;
    const isFreshLive =
      latestSample !== null &&
      latestSample.midi !== null &&
      nowPerfMs - latestSample.capturedPerfMs <= 260;
    const liveMidi = isFreshLive ? latestSample!.midi! : null;

    // 3. Target note capsules (Tiers 1–3) + progressive hit fill
    const activeTarget = guide
      ? findTargetNoteAtMs(guide.notes, nowSongMs, state.transposeSemitones)
      : null;
    const activeContour = guide
      ? findContourMidiAtMs(guide.contour, nowSongMs, state.transposeSemitones)
      : null;
    const activeRefMidi =
      activeTarget && !activeTarget.note.spoken
        ? activeContour?.midi ?? activeTarget.targetMidi
        : activeContour?.midi ?? null;

    let liveCents: number | null = null;
    let liveLocked = false;
    if (liveMidi !== null && activeRefMidi !== null) {
      liveCents = computePitchDeltaCents(liveMidi, activeRefMidi);
      const tol =
        activeTarget?.note.vibrato || activeTarget?.note.glide
          ? EXPRESSIVE_LOCK_CENTS
          : LOCK_TOLERANCE_CENTS;
      liveLocked = Math.abs(liveCents) <= tol;
    } else if (liveMidi !== null && isTier4 && scaleSet) {
      const pc = ((Math.round(liveMidi) % 12) + 12) % 12;
      liveLocked = scaleSet.has(pc);
      const nearestMidi = Math.round(liveMidi);
      liveCents = computePitchDeltaCents(liveMidi, nearestMidi);
    }

    if (activeTarget && !activeTarget.note.spoken && liveLocked) {
      const dur = Math.max(1, activeTarget.note.end_ms - activeTarget.note.start_ms);
      const prog = Math.max(0, Math.min(1, (nowSongMs - activeTarget.note.start_ms) / dur));
      const prev = this.noteHitFill.get(activeTarget.index) ?? 0;
      if (prog > prev) {
        this.noteHitFill.set(activeTarget.index, prog);
      }
    }

    const capsuleH = Math.max(8, Math.min(state.mode === 'practice' ? 18 : 13, (plotH / midiSpan) * 1.15));
    const visibleCapsules: { x: number; w: number; y: number; startMs: number; endMs: number }[] = [];

    if (guide?.notes?.length) {
      const notes = guide.notes;
      let lo = 0;
      let hi = notes.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (notes[mid].end_ms < winStartMs) lo = mid + 1;
        else hi = mid;
      }

      for (let i = lo; i < notes.length; i++) {
        const n = notes[i];
        if (n.start_ms > winEndMs) break;

        const x0 = xForSongMs(n.start_ms);
        const x1 = xForSongMs(n.end_ms);
        const nw = Math.max(5, x1 - x0);
        const cy = n.spoken
          ? plotTop + plotH * 0.5
          : Math.max(
              plotTop + capsuleH * 0.5,
              Math.min(plotTop + plotH - capsuleH * 0.5, yForMidi(n.midi_exact + state.transposeSemitones)),
            );
        const ry = cy - (n.spoken ? 3 : capsuleH * 0.5);
        const rh = n.spoken ? 6 : capsuleH;

        visibleCapsules.push({ x: x0, w: nw, y: ry + rh, startMs: n.start_ms, endMs: n.end_ms });

        const isActive = nowSongMs >= n.start_ms && nowSongMs <= n.end_ms;
        const isPast = nowSongMs > n.end_ms;

        if (n.spoken) {
          // Subtle neutral rhythm marker for unscored spoken passages
          ctx.fillStyle = isPast
            ? 'rgba(255,255,255,0.08)'
            : isActive
              ? 'rgba(255,255,255,0.22)'
              : 'rgba(255,255,255,0.13)';
          drawRoundedRect(ctx, x0, ry, nw, rh, 3);
          ctx.fill();
          continue;
        }

        const isHarmony = Boolean(n.harmony);
        const baseAlpha = isHarmony ? (isPast ? 0.05 : 0.08) : isPast ? 0.1 : isActive ? 0.24 : 0.15;
        ctx.save();
        drawRoundedRect(ctx, x0, ry, nw, rh, rh / 2);

        if (state.reducedGlass) {
          ctx.fillStyle = isHarmony
            ? 'rgba(255,255,255,0.09)'
            : isActive
              ? 'rgba(255,255,255,0.28)'
              : 'rgba(255,255,255,0.18)';
        } else {
          ctx.fillStyle = `rgba(255,255,255,${baseAlpha})`;
        }
        ctx.fill();

        // Progressive left-to-right hit fill inside the capsule
        const fillRatio = this.noteHitFill.get(i) ?? 0;
        if (fillRatio > 0.01) {
          ctx.save();
          ctx.clip();
          const fillW = Math.max(4, nw * fillRatio);
          ctx.fillStyle = accentRgb
            ? rgbaStr(accentRgb, isActive ? 0.85 : 0.65, COLOR_EMERALD)
            : isActive
              ? 'rgba(74, 222, 128, 0.82)'
              : 'rgba(74, 222, 128, 0.58)';
          ctx.fillRect(x0, ry, fillW, rh);
          ctx.restore();
        }

        // Top glass sheen highlight
        if (!isHarmony && rh >= 8) {
          ctx.fillStyle = 'rgba(255,255,255,0.22)';
          ctx.fillRect(x0 + rh * 0.4, ry + 1, Math.max(0, nw - rh * 0.8), 1);
        }

        // Capsule outline (dashed for low-confidence Tier 3 harmony segments)
        if (isHarmony) {
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = 'rgba(255,255,255,0.26)';
          ctx.lineWidth = 1;
        } else {
          ctx.strokeStyle = isActive
            ? rgbaStr(accentRgb, 0.72, 'rgba(255,255,255,0.52)')
            : `rgba(255,255,255,${isPast ? 0.14 : 0.28})`;
          ctx.lineWidth = isActive ? 1.25 : 0.9;
        }
        ctx.stroke();
        ctx.restore();

        // Musical note label inside/beside capsules in Practice Studio mode
        if (state.mode === 'practice' && nw >= 18) {
          const label = midiToNoteLabel(n.midi_exact + state.transposeSemitones);
          ctx.font = `650 ${Math.max(9, Math.round(this.rootFontPx * 0.58))}px Inter, sans-serif`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const textX = nw >= 34 ? x0 + 6 : x0 + nw + 4;
          const textY = nw >= 34 ? cy : cy - 1;
          ctx.fillStyle =
            fillRatio > 0.35 && nw >= 34
              ? 'rgba(12, 16, 22, 0.88)'
              : isActive
                ? 'rgba(255, 255, 255, 0.95)'
                : 'rgba(255, 255, 255, 0.68)';
          ctx.fillText(label, textX, textY);
        }
      }
    }

    // 4. Optional faint continuous reference contour line (Tiers 1–3)
    if (guide?.contour && guide.contour.frames > 0 && state.mode === 'practice') {
      const c = guide.contour;
      const startIdx = Math.max(0, Math.floor((winStartMs - c.startMs) / c.hopMs));
      const endIdx = Math.min(c.frames - 1, Math.ceil((winEndMs - c.startMs) / c.hopMs));
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.lineWidth = 1.2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      let open = false;
      ctx.beginPath();
      for (let i = startIdx; i <= endIdx; i++) {
        const st = c.states[i];
        const m = c.midi[i];
        if ((st !== 1 && st !== 2) || !Number.isFinite(m)) {
          open = false;
          continue;
        }
        const x = xForSongMs(c.startMs + i * c.hopMs);
        const y = yForMidi(m + state.transposeSemitones);
        if (!open) {
          ctx.moveTo(x, y);
          open = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // 5. Data-tier aware timed words rendered strictly from real word/syllable timings
    if (hasTimedWords) {
      const words = state.timedWords;
      let lo = 0;
      let hi = words.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (words[mid].endMs < winStartMs) lo = mid + 1;
        else hi = mid;
      }

      ctx.font = `600 ${wordFontPx}px Inter, sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      let lastRightEdge = -Infinity;
      const baselineY = h - 4;

      for (let i = lo; i < words.length; i++) {
        const wd = words[i];
        if (wd.startMs > winEndMs) break;
        const x = xForSongMs(wd.startMs);
        if (x < -40 || x > w + 20) continue;
        const drawX = Math.max(x, lastRightEdge + 6);
        if (drawX > w - 8) break;

        const isActiveWord = nowSongMs >= wd.startMs && nowSongMs <= wd.endMs;
        const isPastWord = nowSongMs > wd.endMs;
        const tw = ctx.measureText(wd.text).width;

        // Place directly beneath corresponding note capsule bottom when close, else word lane floor.
        let wordY = baselineY;
        for (let cIdx = 0; cIdx < visibleCapsules.length; cIdx++) {
          const cap = visibleCapsules[cIdx];
          if (cap.endMs >= wd.startMs && cap.startMs <= wd.endMs) {
            wordY = Math.min(baselineY, Math.max(plotTop + plotH + wordFontPx - 2, cap.y + wordFontPx + 3));
            break;
          }
        }

        ctx.fillStyle = isActiveWord
          ? 'rgba(255, 255, 255, 0.96)'
          : isPastWord
            ? 'rgba(255, 255, 255, 0.34)'
            : 'rgba(255, 255, 255, 0.64)';
        ctx.fillText(wd.text, drawX, wordY);
        lastRightEdge = drawX + tw;
      }
    }

    // 6. Soft vertical playhead hairline at 28%
    const phGrad = ctx.createLinearGradient(0, plotTop, 0, plotTop + plotH);
    phGrad.addColorStop(0, 'rgba(255, 255, 255, 0.08)');
    phGrad.addColorStop(0.5, 'rgba(255, 255, 255, 0.56)');
    phGrad.addColorStop(1, 'rgba(255, 255, 255, 0.14)');
    ctx.strokeStyle = phGrad;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playheadX, plotTop);
    ctx.lineTo(playheadX, plotTop + plotH);
    ctx.stroke();

    // 7. Tapering cubic Bezier live pitch trail (latency-compensated)
    if (samples.length > 0) {
      const trailPoints: { x: number; y: number; midi: number; songMs: number; color: string }[] = [];
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        if (s.midi === null) {
          if (trailPoints.length >= 2) this.strokeBezierTrail(ctx, trailPoints);
          trailPoints.length = 0;
          continue;
        }
        const ageRealSec = (nowPerfMs - s.capturedPerfMs) / 1000;
        if (ageRealSec > LOOK_AHEAD_REAL_SEC * (PLAYHEAD_RATIO / (1 - PLAYHEAD_RATIO)) + 0.15) continue;
        if (ageRealSec < -0.25) continue;

        const x = playheadX - ageRealSec * pxPerRealSec;
        const y = Math.max(plotTop + 2, Math.min(plotTop + plotH - 2, yForMidi(s.midi)));

        const prev = trailPoints.length > 0 ? trailPoints[trailPoints.length - 1] : null;
        if (prev && (Math.abs(s.midi - prev.midi) > 7 || s.songTimeMs - prev.songMs > 180)) {
          if (trailPoints.length >= 2) this.strokeBezierTrail(ctx, trailPoints);
          trailPoints.length = 0;
        }

        let color = COLOR_MUTED_TRAIL;
        const targetAtSample = guide
          ? findTargetNoteAtMs(guide.notes, s.songTimeMs, state.transposeSemitones)
          : null;
        const contourAtSample = guide
          ? findContourMidiAtMs(guide.contour, s.songTimeMs, state.transposeSemitones)
          : null;
        const refMidi =
          targetAtSample && !targetAtSample.note.spoken
            ? contourAtSample?.midi ?? targetAtSample.targetMidi
            : contourAtSample?.midi ?? null;

        if (refMidi !== null) {
          const absCents = Math.abs(computePitchDeltaCents(s.midi, refMidi));
          const lockTol =
            targetAtSample?.note.vibrato || targetAtSample?.note.glide
              ? EXPRESSIVE_LOCK_CENTS
              : LOCK_TOLERANCE_CENTS;
          if (absCents <= lockTol) color = accentSolid;
          else if (absCents <= WARN_TOLERANCE_CENTS) color = COLOR_AMBER;
          else color = COLOR_MUTED_TRAIL;
        } else if (isTier4 && scaleSet) {
          const pc = ((Math.round(s.midi) % 12) + 12) % 12;
          color = scaleSet.has(pc) ? accentSolid : COLOR_AMBER;
        } else {
          color = rgbaStr(accentRgb, 0.72, 'rgba(255,255,255,0.68)');
        }

        trailPoints.push({ x, y, midi: s.midi, songMs: s.songTimeMs, color });
      }
      if (trailPoints.length >= 2) {
        this.strokeBezierTrail(ctx, trailPoints);
      }

      // Luminous live pitch cursor orb at playhead
      if (liveMidi !== null) {
        const orbY = Math.max(plotTop + 4, Math.min(plotTop + plotH - 4, yForMidi(liveMidi)));
        const orbColor =
          liveCents === null
            ? accentSolid
            : liveLocked
              ? accentSolid
              : Math.abs(liveCents) <= WARN_TOLERANCE_CENTS
                ? COLOR_AMBER
                : 'rgba(255,255,255,0.78)';

        ctx.save();
        const halo = ctx.createRadialGradient(playheadX, orbY, 1, playheadX, orbY, 11);
        halo.addColorStop(0, orbColor);
        halo.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = halo;
        ctx.globalAlpha = 0.65;
        ctx.beginPath();
        ctx.arc(playheadX, orbY, 11, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 1;
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(playheadX, orbY, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // Throttled zero-CD live telemetry push for Practice Studio note/cents HUD
    if (onPracticeTelemetry && state.mode === 'practice' && nowPerfMs - this.lastTelemetryPerfMs >= 65) {
      this.lastTelemetryPerfMs = nowPerfMs;
      onPracticeTelemetry({
        noteLabel: liveMidi !== null ? midiToNoteLabel(liveMidi) : null,
        targetNoteLabel:
          activeRefMidi !== null ? midiToNoteLabel(activeRefMidi) : null,
        cents: liveCents !== null ? Math.round(liveCents) : null,
        locked: liveLocked,
      });
    }
  }

  private strokeBezierTrail(
    ctx: CanvasRenderingContext2D,
    pts: readonly { x: number; y: number; color: string }[],
  ): void {
    const n = pts.length;
    if (n < 2) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(n - 1, i + 2)];

      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = p1.y + (p2.y - p0.y) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = p2.y - (p3.y - p1.y) / 6;

      const t = i / Math.max(1, n - 2);
      ctx.lineWidth = 1.4 + t * 2.0;
      ctx.globalAlpha = 0.28 + t * 0.72;
      ctx.strokeStyle = p2.color;
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
      ctx.stroke();
    }
    ctx.restore();
  }
}
