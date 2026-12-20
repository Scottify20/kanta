import type { ScoringDifficulty } from '../api/settings.models';
import type { PerformanceSemitoneBinPayload } from '../api/performances.service';
import type {
  DecodedPitchContour,
  DecodedPitchGuide,
  PitchGuideNote,
  PitchGuideTier,
} from './pitch-guide.util';
import { midiToNoteLabel } from './pitch-guide.util';

export type ScoringRank = 'S' | 'A' | 'B' | 'C' | 'D';

export type FreeSingReason =
  | 'key_only_track'
  | 'insufficient_reference'
  | 'no_singing_detected';

export interface ScoringConfig {
  difficulty: ScoringDifficulty;
  targetBandCents: number;
  outerZeroCents: number;
  octaveFold: boolean;
  onsetGraceMs: number;
  offsetGraceMs: number;
  timingToleranceMs: number;
  weights: {
    pitch: number;
    tone: number;
    timing: number;
    dynamics: number;
  };
}

export interface NotePolicy {
  scorable: boolean;
  weight: number;
  toleranceBonusCents: number;
  highReliability: boolean;
}

export interface ScoringFrameInput {
  songTimeMs: number;
  midi: number | null;
  clarity: number;
  rmsDb: number;
  isSinging: boolean;
  /** Immediate bleed-gated voicing flag (not delayed by UI/ducking attackMs). */
  voiced?: boolean;
  bleedRejected: boolean;
}

export interface ScoringSubMetrics {
  pitchAccuracy: number;
  toneStability: number;
  timingPhrasing: number;
  dynamicsRange: number;
}

export interface HardestPhraseInfo {
  startMs: number;
  endMs: number;
  score: number;
  avgCentsBias: number;
  minNoteLabel: string;
  maxNoteLabel: string;
  noteCount: number;
}

export interface SemitoneAccuracyBin {
  midi: number;
  ms: number;
  acc: number;
  stab: number;
  confidence: number;
  high_confidence: true;
}

export interface LiveScoringTelemetry {
  scorable: boolean;
  liveScore: number | null;
  pitchAccuracy: number | null;
  evaluatedNotes: number;
}

export interface PerformanceRecapMeta {
  id: string;
  songKey: string;
  displayTitle: string;
  displayArtist: string;
  coverUrl: string | null;
  singerId: string | null;
  singerName: string | null;
  singerColor: string;
  keyShift: number;
  hasNext: boolean;
  isPracticeMode: boolean;
  autoDismissSec: number;
  createdAtMs: number;
}

export interface PerformanceRecap {
  id: string;
  songKey: string;
  displayTitle: string;
  displayArtist: string;
  coverUrl: string | null;
  singerId: string | null;
  singerName: string | null;
  singerColor: string;
  keyShift: number;
  difficulty: ScoringDifficulty;
  strictUnison: boolean;
  referenceTier: PitchGuideTier;
  scorableMs: number;
  scorable: boolean;
  freeSingReason: FreeSingReason | null;
  score: number | null;
  rank: ScoringRank | null;
  rankLabel: string | null;
  subMetrics: ScoringSubMetrics | null;
  hardestPhrase: HardestPhraseInfo | null;
  takeaway: string | null;
  semitoneBins: PerformanceSemitoneBinPayload[];
  hasNext: boolean;
  isPracticeMode: boolean;
  autoDismissSec: number;
  isNewBest: boolean;
  bestScore: number | null;
  createdAtMs: number;
}

const MIN_SCORABLE_WEIGHTED_MS = 10_000;
const MIN_SCORABLE_NOTES = 5;
const MIN_SUNG_MS_FOR_SCORE = 1_500;
const PHRASE_GAP_MS = 900;
const PHRASE_MAX_DURATION_MS = 12_000;
const HIGH_CONF_THRESHOLD = 0.75;
const MEDIUM_CONF_THRESHOLD = 0.7;
const MIN_CONF_THRESHOLD = 0.35;
const FUSED_TOLERANCE_BONUS_CENTS = 20;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function resolveScoringConfig(
  difficulty: ScoringDifficulty,
  strictUnison: boolean,
): ScoringConfig {
  switch (difficulty) {
    case 'studio':
      return {
        difficulty: 'studio',
        targetBandCents: 25,
        outerZeroCents: 120,
        octaveFold: false,
        onsetGraceMs: 80,
        offsetGraceMs: 60,
        timingToleranceMs: 110,
        weights: { pitch: 0.48, tone: 0.2, timing: 0.22, dynamics: 0.1 },
      };
    case 'standard':
      return {
        difficulty: 'standard',
        targetBandCents: 55,
        outerZeroCents: 185,
        octaveFold: !strictUnison,
        onsetGraceMs: 100,
        offsetGraceMs: 60,
        timingToleranceMs: 180,
        weights: { pitch: 0.52, tone: 0.2, timing: 0.18, dynamics: 0.1 },
      };
    case 'casual':
    default:
      return {
        difficulty: 'casual',
        targetBandCents: 105,
        outerZeroCents: 260,
        octaveFold: true,
        onsetGraceMs: 120,
        offsetGraceMs: 60,
        timingToleranceMs: 280,
        weights: { pitch: 0.55, tone: 0.18, timing: 0.15, dynamics: 0.12 },
      };
  }
}

export function evaluateNotePolicy(note: PitchGuideNote, tier: PitchGuideTier): NotePolicy {
  if (tier === 4 || note.spoken === true) {
    return { scorable: false, weight: 0, toleranceBonusCents: 0, highReliability: false };
  }
  const hasExplicitConf = typeof note.confidence === 'number' && Number.isFinite(note.confidence);
  if (hasExplicitConf && note.confidence < MIN_CONF_THRESHOLD) {
    return { scorable: false, weight: 0, toleranceBonusCents: 0, highReliability: false };
  }
  const rawConf = hasExplicitConf ? note.confidence : tier === 1 ? 0.95 : 0;
  const conf = tier === 1 ? Math.max(0.85, clamp(rawConf, 0, 1)) : clamp(rawConf, 0, 1);

  if (tier !== 1 && conf < MIN_CONF_THRESHOLD) {
    return { scorable: false, weight: 0, toleranceBonusCents: 0, highReliability: false };
  }

  const isFusedOrRecovered = Boolean(note.recovered || note.fused || note.harmony);
  if (tier === 1) {
    return {
      scorable: true,
      weight: 1.0,
      toleranceBonusCents: 0,
      highReliability: true,
    };
  }

  if (conf < MEDIUM_CONF_THRESHOLD || isFusedOrRecovered) {
    return {
      scorable: true,
      weight: conf < MEDIUM_CONF_THRESHOLD ? conf : 1.0,
      toleranceBonusCents: FUSED_TOLERANCE_BONUS_CENTS,
      highReliability: false,
    };
  }

  return {
    scorable: true,
    weight: 1.0,
    toleranceBonusCents: 0,
    highReliability: conf >= HIGH_CONF_THRESHOLD,
  };
}

export function computeGraceWindow(
  note: Pick<PitchGuideNote, 'start_ms' | 'end_ms' | 'glide'>,
  config: Pick<ScoringConfig, 'onsetGraceMs' | 'offsetGraceMs'>,
): { coreStartMs: number; coreEndMs: number; coreDurMs: number } {
  const dur = Math.max(0, note.end_ms - note.start_ms);
  let onset = config.onsetGraceMs + (note.glide ? 30 : 0);
  let offset = config.offsetGraceMs;
  if (dur < onset + offset + 40) {
    onset = Math.min(onset, dur * 0.22);
    offset = Math.min(offset, dur * 0.18);
  }
  const coreStartMs = note.start_ms + onset;
  const coreEndMs = Math.max(coreStartMs, note.end_ms - offset);
  return { coreStartMs, coreEndMs, coreDurMs: Math.max(0, coreEndMs - coreStartMs) };
}

export function computeSignedErrorCents(
  sungMidi: number,
  targetMidi: number,
  octaveFold: boolean,
): number {
  const raw = (sungMidi - targetMidi) * 100;
  if (!octaveFold) return raw;
  const mod = (((raw + 600) % 1200) + 1200) % 1200 - 600;
  return mod;
}

export function scoreErrorCents(
  absCents: number,
  bandCents: number,
  outerZeroCents: number,
): number {
  const safeAbs = Math.max(0, Math.abs(absCents));
  const safeBand = Math.max(1, bandCents);
  const safeOuter = Math.max(safeBand + 10, outerZeroCents);
  const dz = safeBand * 0.25;
  if (safeAbs <= dz) {
    return 100;
  }
  if (safeAbs <= safeBand) {
    const r = (safeAbs - dz) / Math.max(1, safeBand - dz);
    return 100 - 10 * r * r;
  }
  if (safeAbs < safeOuter) {
    const t = (safeAbs - safeBand) / (safeOuter - safeBand);
    return 90 * Math.pow(1 - t, 1.6);
  }
  return 0;
}

export function computeScoringRank(score: number): { rank: ScoringRank; label: string } {
  if (score >= 92) return { rank: 'S', label: 'Headliner' };
  if (score >= 82) return { rank: 'A', label: 'Showstopper' };
  if (score >= 70) return { rank: 'B', label: 'Crowd Pleaser' };
  if (score >= 55) return { rank: 'C', label: 'Rising Voice' };
  return { rank: 'D', label: 'Warmup' };
}

interface NoteAcc {
  note: PitchGuideNote;
  policy: NotePolicy;
  targetMidi: number;
  coreStartMs: number;
  coreEndMs: number;
  coreDurMs: number;
  durMs: number;
  isPhraseStart: boolean;
  firstSungMs: number | null;
  lastSungMs: number | null;
  coveredMs: number;
  coreFrameCount: number;
  signedCentsSum: number;
  signedCentsSqSum: number;
  framePitchScoreSum: number;
  rawMidiSum: number;
  claritySum: number;
  rmsDbSum: number;
  rmsCount: number;
  lockedFrameCount: number;
  curlCreditSum: number;
  // Short-note (<= 240 ms) fallback accumulators for voiced frames inside [start_ms, end_ms]
  // when none landed inside the shrunk core window.
  graceFrameCount: number;
  graceCoveredMs: number;
  graceSignedCentsSum: number;
  graceSignedCentsSqSum: number;
  graceFramePitchScoreSum: number;
  graceRawMidiSum: number;
  graceClaritySum: number;
  noteWeightedConfidence: number;
  isFusedOrRecovered: boolean;
}

interface EvaluatedNoteResult {
  acc: NoteAcc;
  pitchScore: number;
  toneScore: number;
  timingScore: number;
  combinedScore: number;
  meanSignedCents: number;
  meanSungMidi: number;
  sung: boolean;
}

function buildFreeSingRecap(
  meta: PerformanceRecapMeta,
  tier: PitchGuideTier,
  difficulty: ScoringDifficulty,
  strictUnison: boolean,
  scorableMs: number,
  reason: FreeSingReason,
): PerformanceRecap {
  return {
    id: meta.id,
    songKey: meta.songKey,
    displayTitle: meta.displayTitle,
    displayArtist: meta.displayArtist,
    coverUrl: meta.coverUrl,
    singerId: meta.singerId,
    singerName: meta.singerName,
    singerColor: meta.singerColor,
    keyShift: meta.keyShift,
    difficulty,
    strictUnison,
    referenceTier: tier,
    scorableMs: Math.round(scorableMs),
    scorable: false,
    freeSingReason: reason,
    score: null,
    rank: null,
    rankLabel: null,
    subMetrics: null,
    hardestPhrase: null,
    takeaway: null,
    semitoneBins: [],
    hasNext: meta.hasNext,
    isPracticeMode: meta.isPracticeMode,
    autoDismissSec: meta.autoDismissSec,
    isNewBest: false,
    bestScore: null,
    createdAtMs: meta.createdAtMs,
  };
}

export class PitchScoringSession {
  readonly tier: PitchGuideTier;
  readonly config: ScoringConfig;
  readonly strictUnison: boolean;
  readonly weightedScorableMs: number;
  private readonly notes: NoteAcc[];
  private readonly contour: DecodedPitchContour | null;
  private readonly hasArtistContour: boolean;
  private readonly baseScalePcs: readonly number[];
  private scaleBitmask = 0;
  private prevSampleSongMs: number | null = null;
  private transposeSemitones: number;
  private latestSongMs = 0;

  constructor(
    guide: DecodedPitchGuide,
    transposeSemitones: number,
    difficulty: ScoringDifficulty,
    strictUnison: boolean,
  ) {
    this.tier = guide.payload.tier;
    this.contour = guide.contour ?? null;
    this.hasArtistContour = Boolean(
      this.contour &&
        this.contour.frames > 0 &&
        (this.tier !== 1 || guide.payload.flags?.artist_contour_fused),
    );
    this.strictUnison = difficulty === 'studio' ? true : difficulty === 'casual' ? false : strictUnison;
    this.config = resolveScoringConfig(difficulty, this.strictUnison);
    this.transposeSemitones = Number.isFinite(transposeSemitones) ? transposeSemitones : 0;
    this.baseScalePcs = Array.isArray(guide.payload.scale_pitch_classes)
      ? guide.payload.scale_pitch_classes.filter((p) => Number.isFinite(p))
      : [];
    this.rebuildScaleMask();

    const list: NoteAcc[] = [];
    let weightedMs = 0;
    let prevEndMs = -Infinity;

    for (const note of guide.notes) {
      const policy = evaluateNotePolicy(note, this.tier);
      const durMs = Math.max(0, note.end_ms - note.start_ms);
      if (!policy.scorable || durMs <= 0) continue;

      const grace = computeGraceWindow(note, this.config);
      const isPhraseStart = list.length === 0 || note.start_ms - prevEndMs > PHRASE_GAP_MS;
      const rawConf = typeof note.confidence === 'number' && Number.isFinite(note.confidence)
        ? clamp(note.confidence, 0, 1)
        : this.tier === 1
          ? 0.95
          : 0.7;

      list.push({
        note,
        policy,
        targetMidi: note.midi_exact + this.transposeSemitones,
        coreStartMs: grace.coreStartMs,
        coreEndMs: grace.coreEndMs,
        coreDurMs: grace.coreDurMs,
        durMs,
        isPhraseStart,
        firstSungMs: null,
        lastSungMs: null,
        coveredMs: 0,
        coreFrameCount: 0,
        signedCentsSum: 0,
        signedCentsSqSum: 0,
        framePitchScoreSum: 0,
        rawMidiSum: 0,
        claritySum: 0,
        rmsDbSum: 0,
        rmsCount: 0,
        lockedFrameCount: 0,
        curlCreditSum: 0,
        graceFrameCount: 0,
        graceCoveredMs: 0,
        graceSignedCentsSum: 0,
        graceSignedCentsSqSum: 0,
        graceFramePitchScoreSum: 0,
        graceRawMidiSum: 0,
        graceClaritySum: 0,
        noteWeightedConfidence: this.tier === 1 ? Math.max(0.85, rawConf) : rawConf,
        isFusedOrRecovered: Boolean(note.recovered || note.fused || note.harmony),
      });
      weightedMs += durMs * policy.weight;
      prevEndMs = note.end_ms;
    }

    this.notes = list;
    this.weightedScorableMs = weightedMs;
  }

  get scorable(): boolean {
    return (
      this.tier !== 4 &&
      this.weightedScorableMs >= MIN_SCORABLE_WEIGHTED_MS &&
      this.notes.length >= MIN_SCORABLE_NOTES
    );
  }

  private rebuildScaleMask(): void {
    let mask = 0;
    const shift = Math.round(this.transposeSemitones);
    for (const pc of this.baseScalePcs) {
      const shifted = (((Math.round(pc) + shift) % 12) + 12) % 12;
      mask |= 1 << shifted;
    }
    this.scaleBitmask = mask;
  }

  private isInKeyPitch(midi: number): boolean {
    if (this.scaleBitmask === 0) return false;
    const pc = ((Math.round(midi) % 12) + 12) % 12;
    return (this.scaleBitmask & (1 << pc)) !== 0;
  }

  updateTranspose(transposeSemitones: number): void {
    const next = Number.isFinite(transposeSemitones) ? transposeSemitones : 0;
    if (next === this.transposeSemitones) return;
    this.transposeSemitones = next;
    this.rebuildScaleMask();
    for (const acc of this.notes) {
      acc.targetMidi = acc.note.midi_exact + next;
    }
  }

  private findBestContourErrorCents(songTimeMs: number, sungMidi: number): number | null {
    if (
      !this.hasArtistContour ||
      !this.contour ||
      this.contour.frames <= 0 ||
      this.config.difficulty === 'studio'
    ) {
      return null;
    }
    const c = this.contour;
    const hopMs = Math.max(1, c.hopMs);
    const winMs = this.config.difficulty === 'casual' ? 65 : 35;
    const i0 = Math.max(0, Math.floor((songTimeMs - winMs - c.startMs) / hopMs));
    const i1 = Math.min(c.frames - 1, Math.ceil((songTimeMs + winMs - c.startMs) / hopMs));
    let bestErr: number | null = null;
    let bestAbs = Infinity;
    for (let k = i0; k <= i1; k++) {
      const st = c.states[k];
      if (st !== 1 && st !== 2) continue;
      const m = c.midi[k];
      if (!Number.isFinite(m)) continue;
      const err = computeSignedErrorCents(
        sungMidi,
        m + this.transposeSemitones,
        this.config.octaveFold,
      );
      const a = Math.abs(err);
      if (a < bestAbs) {
        bestAbs = a;
        bestErr = err;
      }
    }
    return bestErr;
  }

  private findMatchingNoteIndex(
    songTimeMs: number,
    sungMidi: number | null = null,
  ): { index: number; snapped: boolean } {
    const n = this.notes.length;
    if (n === 0) return { index: -1, snapped: false };

    let idx = -1;
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const item = this.notes[mid];
      if (songTimeMs < item.note.start_ms) {
        hi = mid - 1;
      } else if (songTimeMs > item.note.end_ms) {
        lo = mid + 1;
      } else {
        idx = mid;
        break;
      }
    }

    // Quantized-MIDI rubato / legato boundary snap (Casual ±160 ms, Standard ±90 ms, Studio ±40 ms).
    // Checks ±1 neighbors always and ±2 when the candidate is a short bar (<= 240 ms).
    const snapMs =
      this.config.difficulty === 'casual' ? 160 : this.config.difficulty === 'standard' ? 90 : 40;
    if (snapMs > 0 && sungMidi !== null && Number.isFinite(sungMidi)) {
      const snapAcceptErr =
        (this.config.difficulty === 'casual' ? 85 : this.config.difficulty === 'standard' ? 55 : 35) +
        0.001;
      const edgeDist = (cand: NoteAcc): number =>
        Math.max(0, cand.note.start_ms - songTimeMs, songTimeMs - cand.note.end_ms);

      if (idx >= 0) {
        const cur = this.notes[idx];
        const curErr = Math.abs(
          computeSignedErrorCents(sungMidi, cur.targetMidi, this.config.octaveFold),
        );
        if (curErr > 110) {
          let bestIdx = idx;
          let bestErr = snapAcceptErr;
          for (const offset of [-2, -1, 1, 2]) {
            const candIdx = idx + offset;
            if (candIdx < 0 || candIdx >= n) continue;
            const cand = this.notes[candIdx];
            if (Math.abs(offset) === 2 && cand.durMs > 240) continue;
            if (edgeDist(cand) > snapMs) continue;
            const cErr = Math.abs(
              computeSignedErrorCents(sungMidi, cand.targetMidi, this.config.octaveFold),
            );
            if (cErr < bestErr) {
              bestErr = cErr;
              bestIdx = candIdx;
            }
          }
          return { index: bestIdx, snapped: bestIdx !== idx };
        }
        return { index: idx, snapped: false };
      }

      // Check gap edges on either side within snapMs (±2 restricted to short bars <= 240 ms).
      let bestGapIdx = -1;
      let bestGapErr = snapAcceptErr;
      for (const offset of [-2, -1, 0, 1]) {
        const candIdx = lo + offset;
        if (candIdx < 0 || candIdx >= n) continue;
        const cand = this.notes[candIdx];
        if ((offset === -2 || offset === 1) && cand.durMs > 240) continue;
        if (edgeDist(cand) > snapMs) continue;
        const cErr = Math.abs(
          computeSignedErrorCents(sungMidi, cand.targetMidi, this.config.octaveFold),
        );
        if (cErr < bestGapErr) {
          bestGapErr = cErr;
          bestGapIdx = candIdx;
        }
      }
      if (bestGapIdx >= 0) return { index: bestGapIdx, snapped: true };
    }

    if (idx >= 0) return { index: idx, snapped: false };

    // Small onset lookahead (140 ms) strictly for measuring early phrase entrances without penalty.
    const nextIdx = lo;
    if (nextIdx >= 0 && nextIdx < n) {
      const nxt = this.notes[nextIdx];
      if (nxt.note.start_ms - songTimeMs <= 140) {
        return { index: nextIdx, snapped: false };
      }
    }
    return { index: -1, snapped: false };
  }

  ingestSample(sample: ScoringFrameInput): void {
    const activeVoice = sample.voiced ?? sample.isSinging;
    if (
      !this.scorable ||
      !activeVoice ||
      sample.bleedRejected ||
      sample.midi === null ||
      !Number.isFinite(sample.midi)
    ) {
      if (Number.isFinite(sample.songTimeMs) && sample.songTimeMs > this.latestSongMs) {
        this.latestSongMs = sample.songTimeMs;
      }
      return;
    }

    const tMs = sample.songTimeMs;
    if (!Number.isFinite(tMs) || tMs < 0) return;
    if (tMs > this.latestSongMs) this.latestSongMs = tMs;

    const { index: idx, snapped } = this.findMatchingNoteIndex(tMs, sample.midi);
    if (idx < 0) {
      this.prevSampleSongMs = tMs;
      return;
    }

    const acc = this.notes[idx];
    const dt =
      this.prevSampleSongMs !== null && tMs > this.prevSampleSongMs
        ? clamp(tMs - this.prevSampleSongMs, 5, 80)
        : 25;
    this.prevSampleSongMs = tMs;

    if (acc.firstSungMs === null || tMs < acc.firstSungMs) {
      acc.firstSungMs = tMs;
    }
    if (acc.lastSungMs === null || tMs > acc.lastSungMs) {
      acc.lastSungMs = tMs;
    }

    const noteSignedCents = computeSignedErrorCents(
      sample.midi,
      acc.targetMidi,
      this.config.octaveFold,
    );
    const contourSignedCents = this.findBestContourErrorCents(tMs, sample.midi);
    const signedCents =
      contourSignedCents !== null && Math.abs(contourSignedCents) < Math.abs(noteSignedCents)
        ? contourSignedCents
        : noteSignedCents;
    const band = this.config.targetBandCents + acc.policy.toleranceBonusCents;
    const outer = this.config.outerZeroCents + acc.policy.toleranceBonusCents * 1.5;

    // Consonant/onset & offset grace windows are strictly excluded from pitch accuracy penalties,
    // except explicitly boundary-snapped frames or short notes (<= 240 ms) that miss the tiny core window.
    if (!snapped && (tMs < acc.coreStartMs || tMs > acc.coreEndMs)) {
      if (acc.durMs <= 240 && tMs >= acc.note.start_ms && tMs <= acc.note.end_ms) {
        const frameScore = scoreErrorCents(Math.abs(signedCents), band, outer);
        acc.graceFrameCount += 1;
        acc.graceCoveredMs = Math.min(Math.max(acc.durMs, 40), acc.graceCoveredMs + dt);
        acc.graceSignedCentsSum += signedCents;
        acc.graceSignedCentsSqSum += signedCents * signedCents;
        acc.graceFramePitchScoreSum += frameScore;
        acc.graceRawMidiSum += sample.midi;
        acc.graceClaritySum += clamp(sample.clarity ?? 0.75, 0, 1);
        if (Number.isFinite(sample.rmsDb) && sample.rmsDb > -90) {
          acc.rmsDbSum += sample.rmsDb;
          acc.rmsCount += 1;
        }
      }
      return;
    }

    const absCents = Math.abs(signedCents);
    const frameScore = scoreErrorCents(absCents, band, outer);

    if (absCents <= band) {
      acc.lockedFrameCount += 1;
    }
    let curlScore = frameScore;
    if (
      this.config.difficulty !== 'studio' &&
      absCents > band &&
      absCents <= 320 &&
      this.isInKeyPitch(sample.midi)
    ) {
      const curlFloor = this.config.difficulty === 'casual' ? 82 : 55;
      curlScore = Math.max(frameScore, curlFloor);
    }

    acc.coreFrameCount += 1;
    acc.coveredMs = Math.min(Math.max(acc.coreDurMs, 40), acc.coveredMs + dt);
    acc.signedCentsSum += signedCents;
    acc.signedCentsSqSum += signedCents * signedCents;
    acc.framePitchScoreSum += frameScore;
    acc.curlCreditSum += curlScore;
    acc.rawMidiSum += sample.midi;
    acc.claritySum += clamp(sample.clarity ?? 0.75, 0, 1);
    if (Number.isFinite(sample.rmsDb) && sample.rmsDb > -90) {
      acc.rmsDbSum += sample.rmsDb;
      acc.rmsCount += 1;
    }
  }

  private evaluateNote(acc: NoteAcc): EvaluatedNoteResult {
    const useGraceFallback = acc.coreFrameCount === 0 && acc.graceFrameCount > 0;
    const sung = acc.coreFrameCount > 0 || useGraceFallback;
    if (!sung) {
      return {
        acc,
        pitchScore: 0,
        toneScore: 0,
        timingScore: 0,
        combinedScore: 0,
        meanSignedCents: 0,
        meanSungMidi: acc.targetMidi,
        sung: false,
      };
    }

    const n = useGraceFallback ? acc.graceFrameCount : acc.coreFrameCount;
    const signedCentsSum = useGraceFallback ? acc.graceSignedCentsSum : acc.signedCentsSum;
    const signedCentsSqSum = useGraceFallback ? acc.graceSignedCentsSqSum : acc.signedCentsSqSum;
    const framePitchScoreSum = useGraceFallback
      ? acc.graceFramePitchScoreSum
      : acc.framePitchScoreSum;
    const rawMidiSum = useGraceFallback ? acc.graceRawMidiSum : acc.rawMidiSum;
    const claritySum = useGraceFallback ? acc.graceClaritySum : acc.claritySum;
    const coveredMs = useGraceFallback ? acc.graceCoveredMs : acc.coveredMs;
    const refDurMs = useGraceFallback ? acc.durMs : acc.coreDurMs;

    const meanSignedCents = signedCentsSum / n;
    const meanSungMidi = rawMidiSum / n;
    const band = this.config.targetBandCents + acc.policy.toleranceBonusCents;
    const outer = this.config.outerZeroCents + acc.policy.toleranceBonusCents * 1.5;

    // In-key vocal curl / melisma grace: only credited if the singer actually locked onto
    // the target note for >= 28% of frames (prevents rewarding wrong notes that happen to be in-key).
    const useCurlCredit =
      !useGraceFallback &&
      this.config.difficulty !== 'studio' &&
      acc.lockedFrameCount / n >= 0.28;
    const effectiveFrameSum = useCurlCredit ? acc.curlCreditSum : framePitchScoreSum;
    const rawFrameAvg = effectiveFrameSum / n;
    const centerPitchScore = scoreErrorCents(Math.abs(meanSignedCents), band, outer);

    // Vibrato-flagged notes evaluate against center pitch; Casual blends center pitch so 1-2 scoop
    // frames don't harshly drag down an otherwise solid note.
    const pitchScore = acc.note.vibrato
      ? centerPitchScore
      : this.config.difficulty === 'casual'
        ? Math.max(rawFrameAvg, 0.5 * rawFrameAvg + 0.5 * centerPitchScore)
        : rawFrameAvg;

    // Tone & Stability: variance around center pitch (vibrato-aware free std) + worklet voicing clarity.
    const variance = Math.max(0, signedCentsSqSum / n - meanSignedCents * meanSignedCents);
    const stdCents = Math.sqrt(variance);
    const freeStd =
      this.config.difficulty === 'casual'
        ? 85
        : this.config.difficulty === 'standard'
          ? acc.note.vibrato
            ? 65
            : 48
          : acc.note.vibrato
            ? 65
            : 28;
    const maxStd =
      this.config.difficulty === 'casual'
        ? 200
        : this.config.difficulty === 'standard'
          ? 150
          : acc.note.vibrato
            ? 150
            : 110;
    const stabilityPart =
      stdCents <= freeStd
        ? 100
        : clamp(100 * (1 - (stdCents - freeStd) / (maxStd - freeStd)), 0, 100);
    const meanClarity = claritySum / n;
    const clarityPart = clamp((meanClarity - 0.32) / 0.4, 0, 1) * 100;
    const toneScore = 0.65 * stabilityPart + 0.35 * clarityPart;

    // Timing & Phrasing: sustain completeness with breath-hold caps on long notes in Casual/Standard.
    const expectedSustainMs =
      this.config.difficulty === 'casual'
        ? Math.min(refDurMs * 0.4, 900)
        : this.config.difficulty === 'standard'
          ? Math.min(refDurMs * 0.58, 1350)
          : refDurMs * 0.72;
    const sustainPart = expectedSustainMs <= 0 ? 100 : clamp((coveredMs / expectedSustainMs) * 100, 0, 100);
    let onsetPart = 100;
    if (acc.isPhraseStart && acc.firstSungMs !== null) {
      const onsetErr = Math.abs(acc.firstSungMs - acc.note.start_ms);
      const tol = this.config.timingToleranceMs;
      if (onsetErr > tol) {
        onsetPart = clamp(100 * (1 - (onsetErr - tol) / (tol * 2.2)), 0, 100);
      }
    }
    const timingScore = acc.isPhraseStart
      ? 0.55 * sustainPart + 0.45 * onsetPart
      : sustainPart;

    const w = this.config.weights;
    const nonDynSum = w.pitch + w.tone + w.timing;
    const combinedScore =
      (pitchScore * w.pitch + toneScore * w.tone + timingScore * w.timing) / nonDynSum;

    return {
      acc,
      pitchScore,
      toneScore,
      timingScore,
      combinedScore,
      meanSignedCents,
      meanSungMidi,
      sung: true,
    };
  }

  getLiveTelemetry(): LiveScoringTelemetry {
    if (!this.scorable) {
      return { scorable: false, liveScore: null, pitchAccuracy: null, evaluatedNotes: 0 };
    }

    let wSum = 0;
    let pitchWSum = 0;
    let toneWSum = 0;
    let timingWSum = 0;
    let evaluatedNotes = 0;
    let passedCount = 0;
    const passedItems: Array<{ acc: NoteAcc; ev: EvaluatedNoteResult | null }> = [];

    for (const acc of this.notes) {
      const hasFrames = acc.coreFrameCount > 0 || acc.graceFrameCount > 0;
      if (!hasFrames && acc.note.start_ms > this.latestSongMs) break;
      const passedOrSung = hasFrames || acc.note.end_ms < this.latestSongMs - 120;
      if (!passedOrSung) continue;
      passedCount++;
      if (!hasFrames) {
        passedItems.push({ acc, ev: null });
        continue;
      }
      const ev = this.evaluateNote(acc);
      passedItems.push({ acc, ev });
      evaluatedNotes++;
    }

    if (evaluatedNotes === 0) {
      return { scorable: true, liveScore: null, pitchAccuracy: null, evaluatedNotes: 0 };
    }

    const sungRatio = passedCount > 0 ? evaluatedNotes / passedCount : 0;
    for (const item of passedItems) {
      const baseW = item.acc.durMs * item.acc.policy.weight;
      if (!item.ev) {
        const missFactor =
          item.acc.durMs <= 750 && sungRatio >= 0.65
            ? this.config.difficulty === 'casual'
              ? 0.15
              : this.config.difficulty === 'standard'
                ? 0.5
                : 1.0
            : 1.0;
        wSum += baseW * missFactor;
        continue;
      }
      wSum += baseW;
      pitchWSum += item.ev.pitchScore * baseW;
      toneWSum += item.ev.toneScore * baseW;
      timingWSum += item.ev.timingScore * baseW;
    }

    if (wSum <= 0) {
      return { scorable: true, liveScore: null, pitchAccuracy: null, evaluatedNotes: 0 };
    }

    const pitchAcc = clamp(pitchWSum / wSum, 0, 100);
    const tone = clamp(toneWSum / wSum, 0, 100);
    const timing = clamp(timingWSum / wSum, 0, 100);
    const wt = this.config.weights;
    const norm = wt.pitch + wt.tone + wt.timing;
    const pitchGate = clamp(0.3 + 0.7 * (pitchAcc / 65), 0.3, 1.0);
    const liveScore = Math.round(
      clamp((pitchAcc * wt.pitch + (tone * wt.tone + timing * wt.timing) * pitchGate) / norm, 0, 100),
    );
    return {
      scorable: true,
      liveScore,
      pitchAccuracy: Math.round(pitchAcc),
      evaluatedNotes,
    };
  }

  private computeDynamicsRange(results: EvaluatedNoteResult[]): number {
    let minSungMidi = Infinity;
    let maxSungMidi = -Infinity;
    let minRefMidi = Infinity;
    let maxRefMidi = -Infinity;
    const noteDbs: number[] = [];

    for (const r of results) {
      const refM = r.acc.targetMidi;
      if (refM < minRefMidi) minRefMidi = refM;
      if (refM > maxRefMidi) maxRefMidi = refM;
      if (!r.sung) continue;
      if (r.meanSungMidi < minSungMidi) minSungMidi = r.meanSungMidi;
      if (r.meanSungMidi > maxSungMidi) maxSungMidi = r.meanSungMidi;
      if (r.acc.rmsCount > 0) {
        noteDbs.push(r.acc.rmsDbSum / r.acc.rmsCount);
      }
    }

    let rangeScore = 70;
    if (Number.isFinite(minSungMidi) && Number.isFinite(maxRefMidi)) {
      const refSpan = Math.max(4, maxRefMidi - minRefMidi);
      const sungSpan = Math.max(0, maxSungMidi - minSungMidi);
      const rawRatio = this.config.octaveFold
        ? Math.min(1, sungSpan / Math.min(refSpan, 12))
        : Math.min(1, sungSpan / refSpan);
      rangeScore = clamp(45 + rawRatio * 55, 0, 100);
    }

    let dynScore = 80;
    if (noteDbs.length >= 3) {
      const meanDb = noteDbs.reduce((s, d) => s + d, 0) / noteDbs.length;
      const stdDb = Math.sqrt(
        noteDbs.reduce((s, d) => s + (d - meanDb) * (d - meanDb), 0) / noteDbs.length,
      );
      if (stdDb >= 1.5 && stdDb <= 12.0) {
        dynScore = 100;
      } else if (stdDb < 1.5) {
        dynScore = clamp(72 + (stdDb / 1.5) * 28, 72, 100);
      } else {
        dynScore = clamp(100 - (stdDb - 12.0) * 3.5, 55, 100);
      }
    }

    const blended = clamp(0.55 * rangeScore + 0.45 * dynScore, 0, 100);
    return this.config.difficulty === 'casual' && noteDbs.length >= 3
      ? Math.max(80, blended)
      : blended;
  }

  private analyzePracticeDiagnostics(
    results: EvaluatedNoteResult[],
  ): { hardestPhrase: HardestPhraseInfo | null; takeaway: string | null } {
    if (results.length === 0) {
      return { hardestPhrase: null, takeaway: null };
    }

    // Group scorable notes into phrases split on silence gap > 900ms or duration > 12s.
    const phrases: EvaluatedNoteResult[][] = [];
    let current: EvaluatedNoteResult[] = [];
    for (const r of results) {
      if (current.length === 0) {
        current.push(r);
        continue;
      }
      const prev = current[current.length - 1];
      const gap = r.acc.note.start_ms - prev.acc.note.end_ms;
      const span = r.acc.note.end_ms - current[0].acc.note.start_ms;
      if (gap > PHRASE_GAP_MS || span > PHRASE_MAX_DURATION_MS) {
        phrases.push(current);
        current = [r];
      } else {
        current.push(r);
      }
    }
    if (current.length > 0) phrases.push(current);

    let worst: HardestPhraseInfo | null = null;
    for (const ph of phrases) {
      if (ph.length < 3) continue;
      const startMs = ph[0].acc.note.start_ms;
      const endMs = ph[ph.length - 1].acc.note.end_ms;
      const phraseDurMs = endMs - startMs;
      if (phraseDurMs < 1500) continue;

      let totalDur = 0;
      let confWeighted = 0;
      let fusedDur = 0;
      let sungCount = 0;
      let scoreWSum = 0;
      let scoreWTotal = 0;
      let centsWSum = 0;
      let centsWTotal = 0;
      let minMidi = Infinity;
      let maxMidi = -Infinity;

      for (const r of ph) {
        const d = Math.max(1, r.acc.durMs);
        totalDur += d;
        confWeighted += r.acc.noteWeightedConfidence * d;
        if (r.acc.isFusedOrRecovered) fusedDur += d;
        if (r.acc.targetMidi < minMidi) minMidi = r.acc.targetMidi;
        if (r.acc.targetMidi > maxMidi) maxMidi = r.acc.targetMidi;
        if (r.sung) {
          sungCount++;
          const w = d * r.acc.policy.weight;
          scoreWSum += r.combinedScore * w;
          scoreWTotal += w;
          centsWSum += r.meanSignedCents * w;
          centsWTotal += w;
        }
      }

      if (sungCount === 0 || totalDur <= 0 || scoreWTotal <= 0) continue;
      const avgConf = confWeighted / totalDur;
      const fusedRatio = fusedDur / totalDur;
      const isReliable =
        this.tier === 1 || (avgConf >= HIGH_CONF_THRESHOLD && fusedRatio <= 0.3);
      if (!isReliable) continue;

      const phraseScore = scoreWSum / scoreWTotal;
      const avgBias = centsWTotal > 0 ? centsWSum / centsWTotal : 0;

      const candidate: HardestPhraseInfo = {
        startMs,
        endMs,
        score: Math.round(clamp(phraseScore, 0, 100)),
        avgCentsBias: Math.round(avgBias),
        minNoteLabel: midiToNoteLabel(minMidi),
        maxNoteLabel: midiToNoteLabel(maxMidi),
        noteCount: ph.length,
      };
      if (worst === null || candidate.score < worst.score) {
        worst = candidate;
      }
    }

    if (!worst) {
      return { hardestPhrase: null, takeaway: null };
    }

    const spanLabel =
      worst.minNoteLabel === worst.maxNoteLabel
        ? worst.minNoteLabel
        : `${worst.minNoteLabel}–${worst.maxNoteLabel}`;
    const absBias = Math.abs(worst.avgCentsBias);
    let takeaway: string;
    if (absBias >= 15) {
      const dir = worst.avgCentsBias < 0 ? 'flat' : 'sharp';
      takeaway = `Trended ~${absBias}¢ ${dir} on phrase notes (${spanLabel})`;
    } else if (worst.score < 70) {
      takeaway = `Tighten pitch & timing on phrase notes (${spanLabel})`;
    } else {
      takeaway = `Strong control — polish steadiness around ${spanLabel}`;
    }

    return { hardestPhrase: worst, takeaway };
  }

  private buildCleanSemitoneBins(results: EvaluatedNoteResult[]): PerformanceSemitoneBinPayload[] {
    if (this.tier === 4) return [];

    // Aggregate strictly from high-reliability notes (Tier 1 MIDI or confidence >= 0.75, non-fused, non-harmony).
    const buckets = new Map<
      number,
      { ms: number; accSum: number; stabSum: number; confSum: number }
    >();

    for (const r of results) {
      if (!r.sung || !r.acc.policy.highReliability) continue;
      if (r.pitchScore < 50) continue;
      const sungMidi = Math.round(r.meanSungMidi);
      if (sungMidi < 33 || sungMidi > 96) continue;
      const ms = Math.max(1, Math.round(r.acc.coveredMs));
      const existing = buckets.get(sungMidi);
      if (existing) {
        existing.ms += ms;
        existing.accSum += r.pitchScore * ms;
        existing.stabSum += r.toneScore * ms;
        existing.confSum += r.acc.noteWeightedConfidence * ms;
      } else {
        buckets.set(sungMidi, {
          ms,
          accSum: r.pitchScore * ms,
          stabSum: r.toneScore * ms,
          confSum: r.acc.noteWeightedConfidence * ms,
        });
      }
    }

    const bins: PerformanceSemitoneBinPayload[] = [];
    for (const midi of Array.from(buckets.keys()).sort((a, b) => a - b)) {
      const b = buckets.get(midi)!;
      if (b.ms <= 0) continue;
      bins.push({
        midi,
        ms: b.ms,
        acc: Math.round((b.accSum / b.ms) * 10) / 10,
        stab: Math.round((b.stabSum / b.ms) * 10) / 10,
        confidence: Math.round((b.confSum / b.ms) * 100) / 100,
        high_confidence: true,
      });
    }
    return bins;
  }

  finalize(meta: PerformanceRecapMeta): PerformanceRecap {
    if (this.tier === 4) {
      return buildFreeSingRecap(
        meta,
        this.tier,
        this.config.difficulty,
        this.strictUnison,
        0,
        'key_only_track',
      );
    }

    if (!this.scorable) {
      return buildFreeSingRecap(
        meta,
        this.tier,
        this.config.difficulty,
        this.strictUnison,
        this.weightedScorableMs,
        'insufficient_reference',
      );
    }

    const results = this.notes.map((acc) => this.evaluateNote(acc));
    const sungNoteRatio = results.length
      ? results.filter((r) => r.sung).length / results.length
      : 0;
    let totalSungMs = 0;
    let totalW = 0;
    let pitchWSum = 0;
    let toneWSum = 0;
    let timingWSum = 0;

    for (const r of results) {
      const baseW = r.acc.durMs * r.acc.policy.weight;
      if (r.sung) {
        totalW += baseW;
        totalSungMs += r.acc.coreFrameCount > 0 ? r.acc.coveredMs : r.acc.graceCoveredMs;
        pitchWSum += r.pitchScore * baseW;
        toneWSum += r.toneScore * baseW;
        timingWSum += r.timingScore * baseW;
      } else {
        // Forgive brief passing/breath skips (<= 750 ms) on Casual/Standard when actively singing.
        const missFactor =
          r.acc.durMs <= 750 && sungNoteRatio >= 0.65
            ? this.config.difficulty === 'casual'
              ? 0.15
              : this.config.difficulty === 'standard'
                ? 0.5
                : 1.0
            : 1.0;
        totalW += baseW * missFactor;
      }
    }

    if (totalSungMs < MIN_SUNG_MS_FOR_SCORE || totalW <= 0) {
      return buildFreeSingRecap(
        meta,
        this.tier,
        this.config.difficulty,
        this.strictUnison,
        this.weightedScorableMs,
        'no_singing_detected',
      );
    }

    const pitchAccuracy = Math.round(clamp(pitchWSum / totalW, 0, 100) * 10) / 10;
    const toneStability = Math.round(clamp(toneWSum / totalW, 0, 100) * 10) / 10;
    const timingPhrasing = Math.round(clamp(timingWSum / totalW, 0, 100) * 10) / 10;
    const dynamicsRange = Math.round(this.computeDynamicsRange(results) * 10) / 10;

    const wt = this.config.weights;
    const pitchGate = clamp(0.3 + 0.7 * (pitchAccuracy / 65), 0.3, 1.0);
    const overallRaw =
      pitchAccuracy * wt.pitch +
      (toneStability * wt.tone + timingPhrasing * wt.timing + dynamicsRange * wt.dynamics) *
        pitchGate;
    const score = Math.round(clamp(overallRaw, 0, 100));
    const { rank, label } = computeScoringRank(score);
    const { hardestPhrase, takeaway } = this.analyzePracticeDiagnostics(results);
    const semitoneBins = this.buildCleanSemitoneBins(results);

    return {
      id: meta.id,
      songKey: meta.songKey,
      displayTitle: meta.displayTitle,
      displayArtist: meta.displayArtist,
      coverUrl: meta.coverUrl,
      singerId: meta.singerId,
      singerName: meta.singerName,
      singerColor: meta.singerColor,
      keyShift: meta.keyShift,
      difficulty: this.config.difficulty,
      strictUnison: this.strictUnison,
      referenceTier: this.tier,
      scorableMs: Math.round(this.weightedScorableMs),
      scorable: true,
      freeSingReason: null,
      score,
      rank,
      rankLabel: label,
      subMetrics: {
        pitchAccuracy,
        toneStability,
        timingPhrasing,
        dynamicsRange,
      },
      hardestPhrase,
      takeaway,
      semitoneBins,
      hasNext: meta.hasNext,
      isPracticeMode: meta.isPracticeMode,
      autoDismissSec: meta.autoDismissSec,
      isNewBest: false,
      bestScore: null,
      createdAtMs: meta.createdAtMs,
    };
  }
}
