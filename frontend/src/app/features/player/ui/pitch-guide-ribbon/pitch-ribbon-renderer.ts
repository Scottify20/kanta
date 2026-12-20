import type { Lyric } from '@braccato/parsers';

import type { MicPitchSample } from '../../../../core/audio/mic-pitch.util';
import {
  DecodedPitchGuide,
  PitchGuideNote,
  TimedRibbonWord,
  computePhraseWindowBounds,
  computePitchDeltaCents,
  findContourMidiAtMs,
  findTargetNoteAtMs,
  findVisibleNoteRange,
  findVisibleWordRange,
  hasVocalActivityInWindow,
  midiToNoteLabel,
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
  showWords: boolean;
  expanded: boolean;
  isPlaying?: boolean;
  difficulty?: 'casual' | 'standard' | 'studio';
  octaveFold?: boolean;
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
const LOCK_TOLERANCE_CENTS = 55;
const EXPRESSIVE_LOCK_CENTS = 75;
const WARN_TOLERANCE_CENTS = 120;
const TELEMETRY_INTERVAL_MS = 90;
const MAX_WORD_WIDTH_CACHE = 512;
const INITIAL_TRAIL_CAPACITY = 256;
const INITIAL_CAP_CAPACITY = 256;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const COLOR_EMERALD = '#4ade80';
const COLOR_AMBER = '#fbbf24';
const COLOR_MUTED_TRAIL = 'rgba(255, 255, 255, 0.34)';
const COLOR_MUTED_TRAIL_SOFT = 'rgba(255, 255, 255, 0.14)';
const COLOR_AMBER_SOFT = 'rgba(251, 191, 36, 0.22)';
const COLOR_FALLBACK_ACCENT_SOFT = 'rgba(74, 222, 128, 0.22)';

function signedPitchErrorCents(sungMidi: number, targetMidi: number, octaveFold: boolean): number {
  const raw = computePitchDeltaCents(sungMidi, targetMidi);
  if (!octaveFold) return raw;
  return ((((raw + 600) % 1200) + 1200) % 1200) - 600;
}

function absPitchErrorCents(sungMidi: number, targetMidi: number, octaveFold: boolean): number {
  return Math.abs(signedPitchErrorCents(sungMidi, targetMidi, octaveFold));
}

function resolveVisualLockCents(
  difficulty: 'casual' | 'standard' | 'studio',
  note: Pick<PitchGuideNote, 'start_ms' | 'end_ms' | 'vibrato' | 'glide'> | null,
): number {
  const base = difficulty === 'studio' ? 45 : difficulty === 'standard' ? 60 : 85;
  const cap = difficulty === 'studio' ? 55 : difficulty === 'standard' ? 75 : 100;
  if (!note) return base;
  const isExpressiveOrShort =
    Boolean(note.vibrato || note.glide) || note.end_ms - note.start_ms <= 240;
  return Math.min(cap, isExpressiveOrShort ? base + 15 : base);
}

// Trail color slot indices (pre-allocated flat arrays, zero object allocations per frame)
const COL_MUTED = 0;
const COL_ACCENT = 1;
const COL_AMBER = 2;
const COL_ACCENT_DIM = 3;
const COL_COUNT = 4;

// Taper bands (0 = oldest tail, 1 = mid, 2 = freshest near playhead)
const BAND_COUNT = 3;
const BAND_CORE_WIDTHS: readonly number[] = [1.5, 2.3, 3.2];
const BAND_GLOW_WIDTHS: readonly number[] = [4.0, 5.4, 7.0];
const BAND_CORE_ALPHAS: readonly number[] = [0.36, 0.68, 0.96];
const BAND_GLOW_ALPHAS: readonly number[] = [0.16, 0.24, 0.32];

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
  private halfSpan = 10;
  private halfSpanVel = 0;
  private framedCenterMidi = 60;
  private framedHalfSpan = 10;
  private framedGuideRef: DecodedPitchGuide | null | undefined = undefined;
  private framedTranspose = NaN;
  private framedExpanded = false;
  private framingInitialized = false;

  private lastSongMs = -1;
  private lastPerfMs = 0;
  private interludeAlpha = 1;
  private lastAppliedAlpha = -1;

  private lastGuideRef: DecodedPitchGuide | null = null;
  private lastWordsRef: readonly TimedRibbonWord[] | null = null;
  private lastScaleGuideRef: DecodedPitchGuide | null | undefined = undefined;
  private lastScaleTranspose = NaN;
  private scaleBitmask = 0;
  private tonicPc = -1;

  private noteHitFill = new Map<number, number>();
  private lastHitProcessedPerfMs = -Infinity;
  private smoothedOrbMidi: number | null = null;
  private lastValidOrbMidi: number | null = null;
  private lastValidOrbPerfMs = -Infinity;
  private orbAlpha = 0;
  private lastTelemetryPerfMs = 0;
  private readonly telemetryOut: PracticeTelemetryFrame = {
    noteLabel: null,
    targetNoteLabel: null,
    cents: null,
    locked: false,
  };

  // Advancing windowed lookup cursors
  private noteCursor = 0;
  private wordCursor = 0;
  private trailNoteCursor = 0;

  // Cached fonts & word width measurements
  private wordFontPx = 12;
  private wordFont = '600 12px Inter, sans-serif';
  private scaleLabelFont = '600 10px Inter, sans-serif';
  private capsuleNoteFont = '650 9px Inter, sans-serif';
  private readonly wordWidthCache = new Map<string, number>();

  // Cached gradients
  private playheadGrad: CanvasGradient | null = null;
  private playheadGradTop = -1;
  private playheadGradH = -1;

  // Cached accent color strings (zero template allocations in rAF)
  private cachedAccentHex = '';
  private accentSolid = COLOR_EMERALD;
  private accentDim = 'rgba(255,255,255,0.68)';
  private accentSoft = COLOR_FALLBACK_ACCENT_SOFT;
  private accentTonicBandTier4 = 'rgba(255,255,255,0.14)';
  private accentTonicBandPractice = 'rgba(255,255,255,0.08)';
  private accentTonicLine = 'rgba(255,255,255,0.16)';
  private accentLoopFill = 'rgba(113, 207, 169, 0.08)';
  private accentLoopStroke = 'rgba(113, 207, 169, 0.55)';
  private accentHitActive = 'rgba(74, 222, 128, 0.82)';
  private accentHitPast = 'rgba(74, 222, 128, 0.58)';
  private accentCapsuleStrokeActive = 'rgba(255,255,255,0.52)';
  private trailCoreColors: string[] = [
    COLOR_MUTED_TRAIL,
    COLOR_EMERALD,
    COLOR_AMBER,
    'rgba(255,255,255,0.68)',
  ];
  private trailGlowColors: string[] = [
    COLOR_MUTED_TRAIL_SOFT,
    COLOR_FALLBACK_ACCENT_SOFT,
    COLOR_AMBER_SOFT,
    COLOR_FALLBACK_ACCENT_SOFT,
  ];

  // Pre-allocated flat scratch buffers for visible capsules (O(W+C) word alignment)
  private capStartMs = new Float64Array(INITIAL_CAP_CAPACITY);
  private capEndMs = new Float64Array(INITIAL_CAP_CAPACITY);
  private capBottomY = new Float32Array(INITIAL_CAP_CAPACITY);
  private capCount = 0;

  // Pre-allocated flat scratch buffers for live pitch trail
  private trailX = new Float32Array(INITIAL_TRAIL_CAPACITY);
  private trailY = new Float32Array(INITIAL_TRAIL_CAPACITY);
  private trailMidi = new Float32Array(INITIAL_TRAIL_CAPACITY);
  private trailSongMs = new Float64Array(INITIAL_TRAIL_CAPACITY);
  private trailColorIdx = new Uint8Array(INITIAL_TRAIL_CAPACITY);
  private trailBreak = new Uint8Array(INITIAL_TRAIL_CAPACITY);
  private trailCount = 0;

  // Reusable bucket arrays for batched Bezier segment indices (band * COL_COUNT + colorIdx)
  private readonly segBuckets: number[][] = Array.from({ length: BAND_COUNT * COL_COUNT }, () => []);

  constructor(private readonly canvas: HTMLCanvasElement, softwareFallback = false) {
    this.ctx = canvas.getContext(
      '2d',
      softwareFallback ? { alpha: true, willReadFrequently: true } : { alpha: true },
    );
  }

  isContextLost(): boolean {
    return (
      !this.ctx ||
      (typeof this.ctx.isContextLost === 'function' && this.ctx.isContextLost())
    );
  }

  resize(cssWidth: number, cssHeight: number, rootFontPx = 16): void {
    const w = Math.max(1, Math.round(cssWidth));
    const h = Math.max(1, Math.round(cssHeight));
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 1.5);
    const nextRootPx = Math.max(12, Math.min(34, rootFontPx || 16));
    const nextWordFontPx = Math.max(13, Math.min(24, Math.round(nextRootPx * 0.94 + (h >= 190 ? 3 : 0))));

    if (nextWordFontPx !== this.wordFontPx) {
      this.wordFontPx = nextWordFontPx;
      this.wordFont = `600 ${nextWordFontPx}px Inter, sans-serif`;
      this.wordWidthCache.clear();
    }
    this.rootFontPx = nextRootPx;
    this.scaleLabelFont = `600 ${Math.max(10, Math.round(nextRootPx * 0.64))}px Inter, sans-serif`;
    this.capsuleNoteFont = `650 ${Math.max(10, Math.round(nextRootPx * 0.66))}px Inter, sans-serif`;

    if (w === this.width && h === this.height && dpr === this.dpr) return;
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.min(4096, Math.round(w * dpr));
    this.canvas.height = Math.min(2048, Math.round(h * dpr));
    this.playheadGrad = null;
  }

  reset(): void {
    this.noteHitFill.clear();
    this.lastHitProcessedPerfMs = -Infinity;
    this.smoothedOrbMidi = null;
    this.lastValidOrbMidi = null;
    this.lastValidOrbPerfMs = -Infinity;
    this.orbAlpha = 0;
    this.framingInitialized = false;
    this.framedGuideRef = undefined;
    this.framedTranspose = NaN;
    this.framedExpanded = false;
    this.lastSongMs = -1;
    this.lastPerfMs = 0;
    this.lastAppliedAlpha = -1;
    this.interludeAlpha = 1;
    this.lastGuideRef = null;
    this.lastWordsRef = null;
    this.lastScaleGuideRef = undefined;
    this.lastScaleTranspose = NaN;
    this.noteCursor = 0;
    this.wordCursor = 0;
    this.trailNoteCursor = 0;
    this.lastTelemetryPerfMs = 0;
    if (this.ctx && !this.ctx.isContextLost?.() && this.width > 0 && this.height > 0) {
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.ctx.globalCompositeOperation = 'source-over';
      this.ctx.clearRect(0, 0, this.width, this.height);
    }
  }

  dispose(): void {
    this.reset();
    this.wordWidthCache.clear();
    for (let b = 0; b < this.segBuckets.length; b++) {
      this.segBuckets[b].length = 0;
    }
    this.playheadGrad = null;
    this.ctx = null;
    this.width = 0;
    this.height = 0;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }

  render(
    nowPerfMs: number,
    nowSongMs: number,
    state: RibbonRenderState,
    samples: readonly MicPitchSample[],
    alphaTargetEl: HTMLElement | null,
    onPracticeTelemetry?: (frame: PracticeTelemetryFrame) => void,
  ): boolean {
    if (this.isContextLost()) return false;
    const ctx = this.ctx!;
    if (this.width <= 1 || this.height <= 1) return true;

    if (state.guide !== this.lastGuideRef) {
      this.lastGuideRef = state.guide;
      this.noteHitFill.clear();
      this.lastHitProcessedPerfMs = -Infinity;
      this.smoothedOrbMidi = null;
      this.lastValidOrbMidi = null;
      this.lastValidOrbPerfMs = -Infinity;
      this.orbAlpha = 0;
      this.framingInitialized = false;
      this.noteCursor = 0;
      this.trailNoteCursor = 0;
    }

    if (state.timedWords !== this.lastWordsRef) {
      this.lastWordsRef = state.timedWords;
      this.wordCursor = 0;
    }

    if (state.accentColor !== this.cachedAccentHex) {
      this.updateAccentCache(state.accentColor);
    }

    if (state.guide !== this.lastScaleGuideRef || state.transposeSemitones !== this.lastScaleTranspose) {
      this.updateScaleCache(state.guide, state.transposeSemitones);
    }

    const dt =
      this.lastPerfMs > 0 ? Math.max(0.001, Math.min(0.05, (nowPerfMs - this.lastPerfMs) / 1000)) : 1 / 60;
    this.lastPerfMs = nowPerfMs;

    const jumped = this.lastSongMs >= 0 && Math.abs(nowSongMs - this.lastSongMs) > 800;
    if (jumped) {
      this.noteHitFill.clear();
      this.lastHitProcessedPerfMs = -Infinity;
      this.smoothedOrbMidi = null;
      this.lastValidOrbMidi = null;
      this.lastValidOrbPerfMs = -Infinity;
      this.orbAlpha = 0;
      this.noteCursor = 0;
      this.wordCursor = 0;
      this.trailNoteCursor = 0;
    }
    this.lastSongMs = nowSongMs;

    const w = this.width;
    const h = this.height;
    const playheadX = w * PLAYHEAD_RATIO;
    const pxPerRealSec = (w * (1 - PLAYHEAD_RATIO)) / LOOK_AHEAD_REAL_SEC;
    const tempo = Math.max(0.5, state.tempo || 1);
    const invSongMsScale = pxPerRealSec / (1000 * tempo);
    const lookAheadSongMs = LOOK_AHEAD_REAL_SEC * 1000 * tempo;
    const lookBehindRealSec = LOOK_AHEAD_REAL_SEC * (PLAYHEAD_RATIO / (1 - PLAYHEAD_RATIO));
    const lookBehindSongMs = lookBehindRealSec * 1000 * tempo;
    const winStartMs = nowSongMs - lookBehindSongMs;
    const winEndMs = nowSongMs + lookAheadSongMs;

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

    // Reserve clean bottom lane for timed words when real word/syllable timings exist and enabled.
    const hasTimedWords = state.showWords && state.timedWords.length > 0;
    const wordFontPx = this.wordFontPx;
    const wordLaneH = hasTimedWords ? Math.round(wordFontPx + 9) : 0;
    const topPad = state.mode === 'practice' ? 10 : 8;
    const bottomPad = hasTimedWords ? wordLaneH + 6 : 8;
    const plotTop = topPad;
    const plotH = Math.max(32, h - topPad - bottomPad);

    // Steadier spring-damped Y-axis auto-framing (20 st split / 24 st expanded).
    // Songs whose full vocal range fits cleanly stay locked with zero vertical pumping.
    const guide = state.guide;
    const targetSpan = state.expanded ? 24 : 20;
    const defaultHalf = targetSpan / 2;
    const frameContextChanged =
      guide !== this.framedGuideRef ||
      state.transposeSemitones !== this.framedTranspose ||
      state.expanded !== this.framedExpanded;

    if (guide && guide.notes.length > 0 && guide.maxMidi - guide.minMidi <= targetSpan - 3) {
      this.framedCenterMidi = (guide.minMidi + guide.maxMidi) / 2 + state.transposeSemitones;
      this.framedHalfSpan = defaultHalf;
      this.framedGuideRef = guide;
      this.framedTranspose = state.transposeSemitones;
      this.framedExpanded = state.expanded;
    } else if (frameContextChanged || !this.framingInitialized || jumped) {
      const bounds = computePhraseWindowBounds(
        guide,
        nowSongMs,
        state.transposeSemitones,
        lookBehindSongMs,
        Math.max(lookAheadSongMs, 8000 * tempo),
        targetSpan,
      );
      this.framedCenterMidi = bounds.centerMidi;
      this.framedHalfSpan = bounds.halfSpan;
      this.framedGuideRef = guide;
      this.framedTranspose = state.transposeSemitones;
      this.framedExpanded = state.expanded;
    } else {
      const bounds = computePhraseWindowBounds(
        guide,
        nowSongMs,
        state.transposeSemitones,
        lookBehindSongMs,
        Math.max(lookAheadSongMs, 8000 * tempo),
        targetSpan,
      );
      const curMin = this.framedCenterMidi - this.framedHalfSpan;
      const curMax = this.framedCenterMidi + this.framedHalfSpan;
      const noteHalf = Math.max(0, bounds.halfSpan - 2.5);
      const incomingMin = bounds.centerMidi - noteHalf;
      const incomingMax = bounds.centerMidi + noteHalf;
      if (
        incomingMin < curMin + 2.2 ||
        incomingMax > curMax - 2.2 ||
        Math.abs(bounds.centerMidi - this.framedCenterMidi) > 3.5 ||
        bounds.halfSpan > this.framedHalfSpan + 0.5
      ) {
        this.framedCenterMidi = bounds.centerMidi;
        this.framedHalfSpan = bounds.halfSpan;
      }
    }

    if (!this.framingInitialized || jumped || state.reducedMotion) {
      this.centerMidi = this.framedCenterMidi;
      this.halfSpan = this.framedHalfSpan;
      this.centerVel = 0;
      this.halfSpanVel = 0;
      this.framingInitialized = true;
    } else {
      const k = SPRING_OMEGA * SPRING_OMEGA;
      const c = 2 * SPRING_OMEGA;
      this.centerVel += ((this.framedCenterMidi - this.centerMidi) * k - this.centerVel * c) * dt;
      this.centerMidi += this.centerVel * dt;
      this.halfSpanVel += ((this.framedHalfSpan - this.halfSpan) * k - this.halfSpanVel * c) * dt;
      this.halfSpan += this.halfSpanVel * dt;
    }

    const minMidi = this.centerMidi - this.halfSpan;
    const maxMidi = this.centerMidi + this.halfSpan;
    const midiSpan = Math.max(1, maxMidi - minMidi);
    const invMidiSpanPlotH = plotH / midiSpan;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.clearRect(0, 0, w, h);

    // 1. Key-aware scale lanes (batched paths for minimal draw calls)
    const isTier4 = !guide || guide.payload.tier === 4 || guide.notes.length === 0;
    const scaleMask = this.scaleBitmask;
    const tonicPc = this.tonicPc;

    if (scaleMask !== 0) {
      const firstNote = Math.floor(minMidi);
      const lastNote = Math.ceil(maxMidi);
      if (isTier4 || state.mode === 'practice') {
        const bandH = Math.max(2, invMidiSpanPlotH);
        const drawH = bandH * 0.84;
        const halfDrawH = bandH * 0.42;
        ctx.fillStyle = `rgba(255,255,255,${isTier4 ? 0.045 : 0.022})`;
        for (let m = firstNote; m <= lastNote; m++) {
          const pc = ((m % 12) + 12) % 12;
          if ((scaleMask & (1 << pc)) === 0 || pc === tonicPc) continue;
          const y = plotTop + (maxMidi - m) * invMidiSpanPlotH;
          if (y < plotTop - 4 || y > plotTop + plotH + 4) continue;
          ctx.fillRect(0, y - halfDrawH, w, drawH);
        }
        if (tonicPc >= 0) {
          ctx.fillStyle = isTier4 ? this.accentTonicBandTier4 : this.accentTonicBandPractice;
          for (let m = firstNote; m <= lastNote; m++) {
            const pc = ((m % 12) + 12) % 12;
            if (pc !== tonicPc) continue;
            const y = plotTop + (maxMidi - m) * invMidiSpanPlotH;
            if (y < plotTop - 4 || y > plotTop + plotH + 4) continue;
            ctx.fillRect(0, y - halfDrawH, w, drawH);
          }
        }
      } else {
        let tonicY = -1;
        ctx.strokeStyle = 'rgba(255,255,255,0.06)';
        ctx.lineWidth = 0.75;
        ctx.beginPath();
        for (let m = firstNote; m <= lastNote; m++) {
          const pc = ((m % 12) + 12) % 12;
          if ((scaleMask & (1 << pc)) === 0) continue;
          const y = plotTop + (maxMidi - m) * invMidiSpanPlotH;
          if (y < plotTop - 4 || y > plotTop + plotH + 4) continue;
          if (pc === tonicPc) {
            tonicY = y;
            continue;
          }
          ctx.moveTo(0, y);
          ctx.lineTo(w, y);
        }
        ctx.stroke();

        ctx.strokeStyle = this.accentTonicLine;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let m = firstNote; m <= lastNote; m++) {
          const pc = ((m % 12) + 12) % 12;
          if (pc !== tonicPc) continue;
          const y = plotTop + (maxMidi - m) * invMidiSpanPlotH;
          if (y < plotTop - 4 || y > plotTop + plotH + 4) continue;
          ctx.moveTo(0, y);
          ctx.lineTo(w, y);
        }
        if (tonicY >= 0 || tonicPc >= 0) ctx.stroke();
      }

      // Faint left-edge pitch note labels in Practice mode or Tier 4
      if (state.mode === 'practice' || isTier4) {
        ctx.font = this.scaleLabelFont;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const step = midiSpan > 16 ? 4 : 3;
        const labelStart = Math.ceil(minMidi / step) * step;
        for (let m = labelStart; m <= Math.floor(maxMidi); m += step) {
          const y = plotTop + (maxMidi - m) * invMidiSpanPlotH;
          if (y < plotTop + 6 || y > plotTop + plotH - 6) continue;
          const pc = ((m % 12) + 12) % 12;
          const name = NOTE_NAMES[pc];
          const oct = Math.floor(m / 12) - 1;
          ctx.fillStyle = pc === tonicPc ? 'rgba(255,255,255,0.68)' : 'rgba(255,255,255,0.34)';
          ctx.fillText(`${name}${oct}`, 6, y);
        }
      }
    } else {
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      for (let f = 1; f <= 3; f++) {
        const y = plotTop + plotH * (f * 0.25);
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
      }
      ctx.stroke();
    }

    // 2. Practice A–B loop shading on canvas
    if (
      state.mode === 'practice' &&
      state.loopEnabled &&
      state.loopStartMs !== null &&
      state.loopEndMs !== null &&
      state.loopEndMs > state.loopStartMs
    ) {
      const lx0 = playheadX + (state.loopStartMs - nowSongMs) * invSongMsScale;
      const lx1 = playheadX + (state.loopEndMs - nowSongMs) * invSongMsScale;
      if (lx1 >= 0 && lx0 <= w) {
        const cx0 = Math.max(0, lx0);
        const cx1 = Math.min(w, lx1);
        ctx.fillStyle = this.accentLoopFill;
        ctx.fillRect(cx0, plotTop, Math.max(0, cx1 - cx0), plotH);
        ctx.strokeStyle = this.accentLoopStroke;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        if (lx0 >= 0 && lx0 <= w) {
          ctx.moveTo(lx0, plotTop);
          ctx.lineTo(lx0, plotTop + plotH);
        }
        if (lx1 >= 0 && lx1 <= w) {
          ctx.moveTo(lx1, plotTop);
          ctx.lineTo(lx1, plotTop + plotH);
        }
        ctx.stroke();
      }
    }

    // Current live pitch sample (latency-compensated)
    const latestSample = samples.length > 0 ? samples[samples.length - 1] : null;
    const isFreshLive =
      latestSample !== null &&
      latestSample.midi !== null &&
      nowPerfMs - latestSample.capturedPerfMs <= 260;
    const liveMidi = isFreshLive ? latestSample!.midi! : null;
    const refQueryMs =
      isFreshLive && state.isPlaying && Number.isFinite(latestSample!.songTimeMs)
        ? latestSample!.songTimeMs
        : nowSongMs;

    // 3. Target note capsules (Tiers 1–3) + progressive hit fill (zero ctx.clip())
    const activeTarget = guide
      ? findTargetNoteAtMs(guide.notes, refQueryMs, state.transposeSemitones)
      : null;
    const activeContour = guide
      ? findContourMidiAtMs(guide.contour, refQueryMs, state.transposeSemitones)
      : null;
    const activeRefMidi =
      activeTarget && !activeTarget.note.spoken
        ? activeContour?.midi ?? activeTarget.targetMidi
        : activeContour?.midi ?? null;

    const difficulty = state.difficulty ?? 'standard';
    const octaveFold = Boolean(state.octaveFold);

    let liveCents: number | null = null;
    let liveLocked = false;
    if (liveMidi !== null && activeRefMidi !== null) {
      const noteRef =
        activeTarget && !activeTarget.note.spoken ? activeTarget.targetMidi : null;
      const contourRef = activeContour?.midi ?? null;
      if (noteRef !== null && contourRef !== null) {
        const noteErr = signedPitchErrorCents(liveMidi, noteRef, octaveFold);
        const contourErr = signedPitchErrorCents(liveMidi, contourRef, octaveFold);
        liveCents = Math.abs(noteErr) <= Math.abs(contourErr) ? noteErr : contourErr;
      } else {
        liveCents = signedPitchErrorCents(liveMidi, noteRef ?? contourRef ?? activeRefMidi, octaveFold);
      }
      const tol = resolveVisualLockCents(difficulty, activeTarget?.note ?? null);
      liveLocked = Math.abs(liveCents) <= tol;
    } else if (liveMidi !== null && isTier4 && scaleMask !== 0) {
      const pc = ((Math.round(liveMidi) % 12) + 12) % 12;
      liveLocked = (scaleMask & (1 << pc)) !== 0;
      liveCents = computePitchDeltaCents(liveMidi, Math.round(liveMidi));
    }

    const capsuleH = Math.max(
      11,
      Math.min(state.expanded ? 28 : state.mode === 'practice' ? 24 : 20, invMidiSpanPlotH * 1.32),
    );
    const halfCapH = capsuleH * 0.5;
    let capCount = 0;

    if (guide?.notes?.length) {
      const notes = guide.notes;
      const range = findVisibleNoteRange(notes, winStartMs, winEndMs, this.noteCursor);
      this.noteCursor = range.start;
      const visCount = range.end - range.start;
      if (visCount > this.capStartMs.length) {
        this.growCapBuffers(visCount);
      }

      let dashActive = false;
      const practiceMode = state.mode === 'practice';
      if (practiceMode) {
        ctx.font = this.capsuleNoteFont;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
      }

      for (let i = range.start; i < range.end; i++) {
        const n = notes[i];
        const x0 = playheadX + (n.start_ms - nowSongMs) * invSongMsScale;
        const x1 = playheadX + (n.end_ms - nowSongMs) * invSongMsScale;
        const nw = Math.max(5, x1 - x0);
        const drawX0 = Math.max(-24, x0);
        const drawX1 = Math.min(w + 24, x0 + nw);
        if (drawX1 <= -24 || drawX0 >= w + 24) continue;
        const drawW = Math.max(5, drawX1 - drawX0);
        const cy = n.spoken
          ? plotTop + plotH * 0.5
          : Math.max(
              plotTop + halfCapH,
              Math.min(
                plotTop + plotH - halfCapH,
                plotTop + (maxMidi - (n.midi_exact + state.transposeSemitones)) * invMidiSpanPlotH,
              ),
            );
        const ry = cy - (n.spoken ? 3 : halfCapH);
        const rh = n.spoken ? 6 : capsuleH;

        this.capStartMs[capCount] = n.start_ms;
        this.capEndMs[capCount] = n.end_ms;
        this.capBottomY[capCount] = ry + rh;
        capCount++;

        const isActive = nowSongMs >= n.start_ms && nowSongMs <= n.end_ms;
        const isPast = nowSongMs > n.end_ms;

        if (n.spoken) {
          if (dashActive) {
            ctx.setLineDash([]);
            dashActive = false;
          }
          ctx.fillStyle = isPast
            ? 'rgba(255,255,255,0.08)'
            : isActive
              ? 'rgba(255,255,255,0.22)'
              : 'rgba(255,255,255,0.13)';
          drawRoundedRect(ctx, drawX0, ry, drawW, rh, 3);
          ctx.fill();
          continue;
        }

        const isHarmony = Boolean(n.harmony);
        const baseAlpha = isHarmony ? (isPast ? 0.05 : 0.08) : isPast ? 0.1 : isActive ? 0.24 : 0.15;
        const r = rh * 0.5;
        drawRoundedRect(ctx, drawX0, ry, drawW, rh, r);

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

        // Capsule outline
        if (isHarmony) {
          if (!dashActive) {
            ctx.setLineDash([4, 3]);
            dashActive = true;
          }
          ctx.strokeStyle = 'rgba(255,255,255,0.26)';
          ctx.lineWidth = 1;
        } else {
          if (dashActive) {
            ctx.setLineDash([]);
            dashActive = false;
          }
          ctx.strokeStyle = isActive
            ? this.accentCapsuleStrokeActive
            : `rgba(255,255,255,${isPast ? 0.14 : 0.28})`;
          ctx.lineWidth = isActive ? 1.25 : 0.9;
        }
        ctx.stroke();

        // Progressive left-to-right hit fill drawn directly as a rounded rect (no ctx.clip stencil!)
        const fillRatio = this.noteHitFill.get(i) ?? 0;
        if (fillRatio > 0.01) {
          const fillEndRaw = x0 + Math.min(nw, Math.max(5, nw * fillRatio));
          const fillX0 = drawX0;
          const fillX1 = Math.min(drawX1, fillEndRaw);
          const fillW = fillX1 - fillX0;
          if (fillW > 0.5) {
            ctx.fillStyle = isActive ? this.accentHitActive : this.accentHitPast;
            drawRoundedRect(ctx, fillX0, ry, fillW, rh, Math.min(r, fillW * 0.5));
            ctx.fill();
          }
        }

        // Top glass sheen highlight
        if (!isHarmony && rh >= 8 && drawW > rh * 0.8 + 1) {
          ctx.fillStyle = 'rgba(255,255,255,0.22)';
          ctx.fillRect(drawX0 + rh * 0.4, ry + 1, drawW - rh * 0.8, 1);
        }

        // Musical note label inside/beside capsules in Practice Studio mode
        if (practiceMode && nw >= 18) {
          const label = midiToNoteLabel(n.midi_exact + state.transposeSemitones);
          const textX = nw >= 34 ? drawX0 + 6 : drawX0 + drawW + 4;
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
      if (dashActive) {
        ctx.setLineDash([]);
      }
    }
    this.capCount = capCount;

    // 4. Optional faint continuous reference contour line (Practice mode)
    if (guide?.contour && guide.contour.frames > 0 && state.mode === 'practice') {
      const c = guide.contour;
      const startIdx = Math.max(0, Math.floor((winStartMs - c.startMs) / c.hopMs));
      const endIdx = Math.min(c.frames - 1, Math.ceil((winEndMs - c.startMs) / c.hopMs));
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
        const x = playheadX + (c.startMs + i * c.hopMs - nowSongMs) * invSongMsScale;
        const y = plotTop + (maxMidi - (m + state.transposeSemitones)) * invMidiSpanPlotH;
        if (!open) {
          ctx.moveTo(x, y);
          open = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    // 5. Data-tier aware timed words with cached measureText widths & O(W+C) alignment
    if (hasTimedWords) {
      const words = state.timedWords;
      const wRange = findVisibleWordRange(words, winStartMs, winEndMs, this.wordCursor);
      this.wordCursor = wRange.start;

      ctx.font = this.wordFont;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      let lastRightEdge = -Infinity;
      const baselineY = h - 4;
      const minWordY = plotTop + plotH + wordFontPx - 2;
      let capIdx = 0;

      for (let i = wRange.start; i < wRange.end; i++) {
        const wd = words[i];
        const x = playheadX + (wd.startMs - nowSongMs) * invSongMsScale;
        if (x < -40 || x > w + 20) continue;
        const drawX = Math.max(x, lastRightEdge + 6);
        if (drawX > w - 8) break;

        const isActiveWord = nowSongMs >= wd.startMs && nowSongMs <= wd.endMs;
        const isPastWord = nowSongMs > wd.endMs;
        let tw = this.wordWidthCache.get(wd.text);
        if (tw === undefined) {
          if (this.wordWidthCache.size >= MAX_WORD_WIDTH_CACHE) {
            this.wordWidthCache.clear();
          }
          tw = ctx.measureText(wd.text).width;
          this.wordWidthCache.set(wd.text, tw);
        }

        // Single advancing capsule scan (O(W+C) instead of O(W*C))
        while (capIdx < this.capCount && this.capEndMs[capIdx] < wd.startMs) {
          capIdx++;
        }
        let wordY = baselineY;
        if (capIdx < this.capCount && this.capStartMs[capIdx] <= wd.endMs) {
          wordY = Math.min(baselineY, Math.max(minWordY, this.capBottomY[capIdx] + wordFontPx + 3));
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

    // 6. Soft vertical playhead hairline at 28% (cached gradient)
    if (!this.playheadGrad || this.playheadGradTop !== plotTop || this.playheadGradH !== plotH) {
      this.playheadGradTop = plotTop;
      this.playheadGradH = plotH;
      const g = ctx.createLinearGradient(0, plotTop, 0, plotTop + plotH);
      g.addColorStop(0, 'rgba(255, 255, 255, 0.08)');
      g.addColorStop(0.5, 'rgba(255, 255, 255, 0.56)');
      g.addColorStop(1, 'rgba(255, 255, 255, 0.14)');
      this.playheadGrad = g;
    }
    ctx.strokeStyle = this.playheadGrad;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playheadX, plotTop);
    ctx.lineTo(playheadX, plotTop + plotH);
    ctx.stroke();

    // 7. Batched tapering cubic Bezier live pitch trail (zero object allocs, zero shadowBlur)
    if (samples.length > 0) {
      const sampleCount = samples.length;
      if (sampleCount > this.trailX.length) {
        this.growTrailBuffers(sampleCount);
      }
      const maxAgeSec = lookBehindRealSec + 0.15;
      const notes = guide?.notes ?? null;
      const noteLen = notes ? notes.length : 0;
      let tc = this.trailNoteCursor;
      if (tc >= noteLen) tc = 0;
      let maxSeenPerf = this.lastHitProcessedPerfMs;
      const useSongX = Boolean(state.isPlaying);

      let count = 0;
      let needBreak = true;

      for (let i = 0; i < sampleCount; i++) {
        const s = samples[i];
        if (s.midi === null || !Number.isFinite(s.midi)) {
          needBreak = true;
          continue;
        }
        let x: number;
        if (useSongX && Number.isFinite(s.songTimeMs)) {
          if (s.songTimeMs < winStartMs - 150 || s.songTimeMs > nowSongMs + 150) {
            needBreak = true;
            continue;
          }
          x = playheadX + (s.songTimeMs - nowSongMs) * invSongMsScale;
        } else {
          const ageRealSec = (nowPerfMs - s.capturedPerfMs) / 1000;
          if (ageRealSec > maxAgeSec || ageRealSec < -0.25) {
            needBreak = true;
            continue;
          }
          x = playheadX - ageRealSec * pxPerRealSec;
        }
        const y = Math.max(
          plotTop + 2,
          Math.min(plotTop + plotH - 2, plotTop + (maxMidi - s.midi) * invMidiSpanPlotH),
        );

        if (
          !needBreak &&
          count > 0 &&
          (Math.abs(s.midi - this.trailMidi[count - 1]) > 7 ||
            s.songTimeMs - this.trailSongMs[count - 1] > 180)
        ) {
          needBreak = true;
        }

        // Advancing cursor lookup for sample's target note (O(1) amortized)
        let targetNoteIdx = -1;
        if (notes && noteLen > 0) {
          if (tc > 0 && notes[tc - 1].end_ms >= s.songTimeMs) {
            // Rare backward jump in sample timestamps — binary search once
            const hit = findTargetNoteAtMs(notes, s.songTimeMs, state.transposeSemitones);
            if (hit) {
              targetNoteIdx = hit.index;
              tc = hit.index;
            }
          } else {
            while (tc < noteLen && notes[tc].end_ms < s.songTimeMs) {
              tc++;
            }
            if (tc < noteLen && notes[tc].start_ms <= s.songTimeMs) {
              targetNoteIdx = tc;
            }
          }
        }
        let targetNote = targetNoteIdx >= 0 && notes ? notes[targetNoteIdx] : null;
        const contourAtSample = guide
          ? findContourMidiAtMs(guide.contour, s.songTimeMs, state.transposeSemitones)
          : null;
        const snapScale = difficulty === 'studio' ? 0.5 : 1.0;

        let lockTol = resolveVisualLockCents(difficulty, targetNote);
        let bestErr = Infinity;
        if (targetNote && !targetNote.spoken) {
          const noteErr = absPitchErrorCents(
            s.midi,
            targetNote.midi_exact + state.transposeSemitones,
            octaveFold,
          );
          const contourErr =
            contourAtSample !== null
              ? absPitchErrorCents(s.midi, contourAtSample.midi, octaveFold)
              : Infinity;
          bestErr = Math.min(noteErr, contourErr);
        } else if (contourAtSample !== null) {
          bestErr = absPitchErrorCents(s.midi, contourAtSample.midi, octaveFold);
        }

        // Boundary / gap neighbor snap so fast-changing and short bars fill cleanly under rubato or residual latency.
        if (notes && noteLen > 0 && (targetNoteIdx < 0 || bestErr > lockTol + 35)) {
          let snapIdx = -1;
          let snapErr = Infinity;
          let snapTol = lockTol;
          const tryCandidate = (candIdx: number, edgeDistMs: number): void => {
            if (candIdx < 0 || candIdx >= noteLen) return;
            const cand = notes[candIdx];
            if (cand.spoken) return;
            const candDur = cand.end_ms - cand.start_ms;
            const maxSnapMs = (candDur <= 240 ? 65 : 35) * snapScale;
            if (edgeDistMs > maxSnapMs) return;
            const candTol = resolveVisualLockCents(difficulty, cand);
            const candErr = absPitchErrorCents(
              s.midi!,
              cand.midi_exact + state.transposeSemitones,
              octaveFold,
            );
            if (candErr <= candTol && candErr < bestErr && candErr < snapErr) {
              snapIdx = candIdx;
              snapErr = candErr;
              snapTol = candTol;
            }
          };

          if (targetNoteIdx >= 0 && targetNote) {
            tryCandidate(targetNoteIdx - 1, Math.max(0, s.songTimeMs - notes[Math.max(0, targetNoteIdx - 1)].end_ms));
            tryCandidate(targetNoteIdx + 1, Math.max(0, notes[Math.min(noteLen - 1, targetNoteIdx + 1)].start_ms - s.songTimeMs));
          } else {
            // tc is the first note whose end_ms >= s.songTimeMs (or noteLen)
            if (tc > 0) {
              tryCandidate(tc - 1, Math.max(0, s.songTimeMs - notes[tc - 1].end_ms));
            }
            if (tc < noteLen) {
              tryCandidate(tc, Math.max(0, notes[tc].start_ms - s.songTimeMs));
            }
          }

          if (snapIdx >= 0) {
            targetNoteIdx = snapIdx;
            targetNote = notes[snapIdx];
            bestErr = snapErr;
            lockTol = snapTol;
          }
        }

        const hasRef =
          (targetNote !== null && !targetNote.spoken) || contourAtSample !== null;

        let colorIdx = COL_MUTED;
        if (hasRef && Number.isFinite(bestErr)) {
          if (bestErr <= lockTol) colorIdx = COL_ACCENT;
          else if (bestErr <= Math.max(WARN_TOLERANCE_CENTS, lockTol + 40)) colorIdx = COL_AMBER;
          else colorIdx = COL_MUTED;
        } else if (isTier4 && scaleMask !== 0) {
          const pc = ((Math.round(s.midi) % 12) + 12) % 12;
          colorIdx = (scaleMask & (1 << pc)) !== 0 ? COL_ACCENT : COL_AMBER;
        } else {
          colorIdx = COL_ACCENT_DIM;
        }

        // Fill capsules strictly against the sample's own latency-compensated songTimeMs
        // so short capsules fill reliably even if a frame arrives after nowSongMs moved past.
        if (
          colorIdx === COL_ACCENT &&
          targetNoteIdx >= 0 &&
          targetNote &&
          !targetNote.spoken &&
          s.capturedPerfMs >= this.lastHitProcessedPerfMs - 1
        ) {
          const dur = Math.max(1, targetNote.end_ms - targetNote.start_ms);
          const rawProg = Math.max(0, Math.min(1, (s.songTimeMs - targetNote.start_ms) / dur));
          const prevFill = this.noteHitFill.get(targetNoteIdx) ?? 0;
          const prog =
            dur <= 240
              ? prevFill >= 0.6 || rawProg >= 0.35
                ? 1
                : Math.min(1, Math.max(rawProg + 0.45, 0.65))
              : Math.min(1, rawProg + 0.08);
          if (prog > prevFill) {
            this.noteHitFill.set(targetNoteIdx, prog);
          }
          if (s.capturedPerfMs > maxSeenPerf) {
            maxSeenPerf = s.capturedPerfMs;
          }
        }

        // Collapse near-duplicate X vertices so paused/staircase timestamps never fold Bezier loops.
        if (!needBreak && count > 0 && Math.abs(x - this.trailX[count - 1]) < 0.75) {
          this.trailY[count - 1] = y;
          this.trailMidi[count - 1] = s.midi;
          this.trailSongMs[count - 1] = s.songTimeMs;
          this.trailColorIdx[count - 1] = colorIdx;
          continue;
        }

        this.trailX[count] = x;
        this.trailY[count] = y;
        this.trailMidi[count] = s.midi;
        this.trailSongMs[count] = s.songTimeMs;
        this.trailColorIdx[count] = colorIdx;
        this.trailBreak[count] = needBreak ? 1 : 0;
        needBreak = false;
        count++;
      }
      this.trailNoteCursor = tc;
      this.trailCount = count;
      this.lastHitProcessedPerfMs = maxSeenPerf;

      if (count >= 2) {
        this.strokeBatchedBezierTrail(ctx);
      }

      // Luminous live pitch cursor orb at playhead (damped + brief dropout hold for smooth motion)
      if (liveMidi !== null) {
        this.lastValidOrbMidi = liveMidi;
        this.lastValidOrbPerfMs = nowPerfMs;
        if (this.smoothedOrbMidi === null || state.reducedMotion || jumped) {
          this.smoothedOrbMidi = liveMidi;
        } else {
          const orbJump = Math.abs(liveMidi - this.smoothedOrbMidi);
          const tau = orbJump > 3.0 ? 0.010 : orbJump > 1.2 ? 0.016 : 0.022;
          const alpha = 1 - Math.exp(-dt / tau);
          this.smoothedOrbMidi += (liveMidi - this.smoothedOrbMidi) * alpha;
        }
        this.orbAlpha = state.reducedMotion ? 1 : Math.min(1, this.orbAlpha + dt * 18);
      } else if (
        this.lastValidOrbMidi !== null &&
        nowPerfMs - this.lastValidOrbPerfMs <= 140
      ) {
        const fadeOut = 1 - (nowPerfMs - this.lastValidOrbPerfMs) / 140;
        this.orbAlpha = state.reducedMotion ? 0 : Math.min(this.orbAlpha, fadeOut);
      } else {
        this.orbAlpha = 0;
        this.smoothedOrbMidi = null;
      }

      if (this.smoothedOrbMidi !== null && this.orbAlpha > 0.02) {
        const orbY = Math.max(
          plotTop + 4,
          Math.min(
            plotTop + plotH - 4,
            plotTop + (maxMidi - this.smoothedOrbMidi) * invMidiSpanPlotH,
          ),
        );
        const orbColor =
          liveCents === null
            ? this.accentSolid
            : liveLocked
              ? this.accentSolid
              : Math.abs(liveCents) <= WARN_TOLERANCE_CENTS
                ? COLOR_AMBER
                : 'rgba(255,255,255,0.78)';

        ctx.fillStyle = orbColor;
        ctx.globalAlpha = 0.22 * this.orbAlpha;
        ctx.beginPath();
        ctx.arc(playheadX, orbY, 11.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 0.45 * this.orbAlpha;
        ctx.beginPath();
        ctx.arc(playheadX, orbY, 6.8, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = this.orbAlpha;
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(playheadX, orbY, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }

    // 8. Soft edge fade without destination-out readback (avoids D3D11/ANGLE GPU pipeline stalls at 60 fps).
    // Grid lines and capsules already clip naturally to the rounded ribbon shell.

    // 9. Throttled zero-CD live telemetry push for Practice Studio note/cents HUD
    if (
      onPracticeTelemetry &&
      state.mode === 'practice' &&
      nowPerfMs - this.lastTelemetryPerfMs >= TELEMETRY_INTERVAL_MS
    ) {
      this.lastTelemetryPerfMs = nowPerfMs;
      this.telemetryOut.noteLabel = liveMidi !== null ? midiToNoteLabel(liveMidi) : null;
      this.telemetryOut.targetNoteLabel =
        activeRefMidi !== null ? midiToNoteLabel(activeRefMidi) : null;
      this.telemetryOut.cents = liveCents !== null ? Math.round(liveCents) : null;
      this.telemetryOut.locked = liveLocked;
      onPracticeTelemetry(this.telemetryOut);
    }
    return true;
  }

  private strokeBatchedBezierTrail(ctx: CanvasRenderingContext2D): void {
    const count = this.trailCount;
    const tx = this.trailX;
    const ty = this.trailY;
    const tc = this.trailColorIdx;
    const tb = this.trailBreak;
    const buckets = this.segBuckets;

    for (let b = 0; b < buckets.length; b++) {
      buckets[b].length = 0;
    }

    // Group contiguous segments into (taperBand, colorIdx) buckets.
    let runStart = 0;
    for (let i = 1; i <= count; i++) {
      const isRunEnd = i === count || tb[i] === 1;
      if (!isRunEnd) continue;
      const runLen = i - runStart;
      if (runLen >= 2) {
        const denom = Math.max(1, runLen - 1);
        for (let k = runStart; k < i - 1; k++) {
          const t = (k - runStart) / denom;
          const band = t < 0.34 ? 0 : t < 0.67 ? 1 : 2;
          const colorIdx = tc[k + 1];
          buckets[band * COL_COUNT + colorIdx].push(k, runStart, i - 1);
        }
      }
      runStart = i;
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 2-pass liquid-glass glow: soft wide translucent stroke + crisp core stroke (no shadowBlur!)
    for (let band = 0; band < BAND_COUNT; band++) {
      for (let colorIdx = 0; colorIdx < COL_COUNT; colorIdx++) {
        const segs = buckets[band * COL_COUNT + colorIdx];
        if (segs.length === 0) continue;

        ctx.beginPath();
        for (let j = 0; j < segs.length; j += 3) {
          const k = segs[j];
          const rStart = segs[j + 1];
          const rEnd = segs[j + 2];
          const i0 = k > rStart ? k - 1 : k;
          const i1 = k;
          const i2 = k + 1;
          const i3 = k + 2 <= rEnd ? k + 2 : k + 1;

          const p1x = tx[i1];
          const p1y = ty[i1];
          const p2x = tx[i2];
          const p2y = ty[i2];
          const cp1x = p1x + (p2x - tx[i0]) / 6;
          const cp1y = p1y + (p2y - ty[i0]) / 6;
          const cp2x = p2x - (tx[i3] - p1x) / 6;
          const cp2y = p2y - (ty[i3] - p1y) / 6;

          ctx.moveTo(p1x, p1y);
          ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2x, p2y);
        }

        // Glow pass
        ctx.strokeStyle = this.trailGlowColors[colorIdx];
        ctx.lineWidth = BAND_GLOW_WIDTHS[band];
        ctx.globalAlpha = BAND_GLOW_ALPHAS[band];
        ctx.stroke();

        // Core pass
        ctx.strokeStyle = this.trailCoreColors[colorIdx];
        ctx.lineWidth = BAND_CORE_WIDTHS[band];
        ctx.globalAlpha = BAND_CORE_ALPHAS[band];
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  private updateAccentCache(accentHex: string): void {
    this.cachedAccentHex = accentHex;
    const rgb = parseHexRgb(accentHex);
    this.accentSolid = rgb ? rgbaStr(rgb, 0.94, COLOR_EMERALD) : COLOR_EMERALD;
    this.accentDim = rgbaStr(rgb, 0.72, 'rgba(255,255,255,0.68)');
    this.accentSoft = rgbaStr(rgb, 0.28, COLOR_FALLBACK_ACCENT_SOFT);
    this.accentTonicBandTier4 = rgbaStr(rgb, 0.14, 'rgba(255,255,255,0.08)');
    this.accentTonicBandPractice = rgbaStr(rgb, 0.08, 'rgba(255,255,255,0.08)');
    this.accentTonicLine = rgbaStr(rgb, 0.22, 'rgba(255,255,255,0.16)');
    this.accentLoopFill = rgbaStr(rgb, 0.08, 'rgba(113, 207, 169, 0.08)');
    this.accentLoopStroke = rgbaStr(rgb, 0.55, 'rgba(113, 207, 169, 0.55)');
    this.accentHitActive = rgb ? rgbaStr(rgb, 0.85, COLOR_EMERALD) : 'rgba(74, 222, 128, 0.82)';
    this.accentHitPast = rgb ? rgbaStr(rgb, 0.65, COLOR_EMERALD) : 'rgba(74, 222, 128, 0.58)';
    this.accentCapsuleStrokeActive = rgbaStr(rgb, 0.72, 'rgba(255,255,255,0.52)');
    this.trailCoreColors[COL_ACCENT] = this.accentSolid;
    this.trailCoreColors[COL_ACCENT_DIM] = this.accentDim;
    this.trailGlowColors[COL_ACCENT] = this.accentSoft;
    this.trailGlowColors[COL_ACCENT_DIM] = this.accentSoft;
  }

  private updateScaleCache(guide: DecodedPitchGuide | null, transposeSemitones: number): void {
    this.lastScaleGuideRef = guide;
    this.lastScaleTranspose = transposeSemitones;
    const rawPcs = guide?.payload.scale_pitch_classes;
    if (!Array.isArray(rawPcs) || rawPcs.length === 0) {
      this.scaleBitmask = 0;
      this.tonicPc = -1;
      return;
    }
    const shift = Math.round(transposeSemitones);
    let mask = 0;
    let tonic = -1;
    for (let i = 0; i < rawPcs.length; i++) {
      const pc = (((Math.trunc(rawPcs[i]) + shift) % 12) + 12) % 12;
      if (i === 0) tonic = pc;
      mask |= 1 << pc;
    }
    this.scaleBitmask = mask;
    this.tonicPc = tonic;
  }

  private growCapBuffers(needed: number): void {
    const nextCap = Math.max(needed, this.capStartMs.length * 2);
    this.capStartMs = new Float64Array(nextCap);
    this.capEndMs = new Float64Array(nextCap);
    this.capBottomY = new Float32Array(nextCap);
  }

  private growTrailBuffers(needed: number): void {
    const nextCap = Math.max(needed, this.trailX.length * 2);
    this.trailX = new Float32Array(nextCap);
    this.trailY = new Float32Array(nextCap);
    this.trailMidi = new Float32Array(nextCap);
    this.trailSongMs = new Float64Array(nextCap);
    this.trailColorIdx = new Uint8Array(nextCap);
    this.trailBreak = new Uint8Array(nextCap);
  }
}
