import type { BraccatoLyricsElement } from '@braccato/core/element';
import type { Lyric } from '@braccato/parsers';

export const CUE_DURATION_SEC = 3.0;
export const CUE_FADE_IN_SEC = 0.35;
export const CUE_FADE_OUT_SEC = 0.26;
export const CUE_WAKE_WINDOW_SEC = 4.2;
const LONG_GAP_TRIGGER_SEC = 5.5;
const UNTIMED_LINE_GAP_TRIGGER_SEC = 10.0;
const INSTRUMENTAL_GAP_MIN_SEC = 3.5;
const INSTRUMENTAL_TRIM_MIN_SEC = 4.5;

const SINGABLE_CHAR_RE = /[\p{L}\p{N}]/u;
const INSTRUMENTAL_LABEL_RE =
  /^[\[\(【（]?\s*(?:instrumental|music|interlude|intro|outro|solo|guitar\s+solo|piano\s+solo|drum\s+solo|break|musical\s+break|instrumental\s+break)\s*[\]\)】）]?$/i;

interface RawLyricLike {
  startTimeMs?: number;
  startTime?: number;
  durationMs?: number;
  duration?: number;
  words?: string;
  isInstrumental?: boolean;
  isBackground?: boolean;
  role?: string;
  agent?: string;
  parts?: Array<{ startTimeMs?: number; durationMs?: number; words?: string }>;
}

interface RenderedLineLike {
  lyricElement?: HTMLElement;
  time?: number;
  startTimeMs?: number;
  startTime?: number;
  isInstrumental?: boolean;
}

export interface CueTarget {
  startSec: number;
  agent: string;
  vocalIndex: number;
}

export function hasSingableText(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return false;
  if (!SINGABLE_CHAR_RE.test(trimmed)) return false;
  if (INSTRUMENTAL_LABEL_RE.test(trimmed)) return false;
  return true;
}

export function isNonLyricLineElement(lineEl: HTMLElement): boolean {
  if (
    lineEl.classList.contains('blyrics-instrumental') ||
    lineEl.classList.contains('blyrics-background-lyric') ||
    lineEl.hasAttribute('data-instrumental')
  ) {
    return true;
  }
  const main = lineEl.querySelector<HTMLElement>('.blyrics-line-main') ?? lineEl;
  return !hasSingableText(main.textContent);
}

export function readElementTimeSec(el: HTMLElement): number | null {
  const raw =
    el.getAttribute('data-time') ??
    el.getAttribute('time') ??
    el.getAttribute('data-timestamp') ??
    el.getAttribute('data-start');
  if (raw === null) return null;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function readRenderedLineTimeSec(line: RenderedLineLike): number | null {
  if (typeof line.time === 'number' && Number.isFinite(line.time)) return Math.max(0, line.time);
  if (typeof line.startTimeMs === 'number' && Number.isFinite(line.startTimeMs)) {
    return Math.max(0, line.startTimeMs / 1000);
  }
  if (typeof line.startTime === 'number' && Number.isFinite(line.startTime)) {
    return Math.max(0, line.startTime);
  }
  return line.lyricElement ? readElementTimeSec(line.lyricElement) : null;
}

function getRendererLines(lyricsEl: HTMLElement): RenderedLineLike[] {
  const braccato = lyricsEl as Partial<BraccatoLyricsElement>;
  const lines = braccato.renderer?.lines;
  return Array.isArray(lines) ? (lines as unknown as RenderedLineLike[]) : [];
}

function readLyricStartSec(rec: RawLyricLike): number | null {
  if (typeof rec.startTimeMs === 'number' && Number.isFinite(rec.startTimeMs)) {
    return Math.max(0, rec.startTimeMs / 1000);
  }
  if (
    typeof rec.parts?.[0]?.startTimeMs === 'number' &&
    Number.isFinite(rec.parts[0].startTimeMs)
  ) {
    return Math.max(0, rec.parts[0].startTimeMs / 1000);
  }
  if (typeof rec.startTime === 'number' && Number.isFinite(rec.startTime)) {
    return Math.max(0, rec.startTime);
  }
  return null;
}

/** Returns an explicit end timestamp when present, or null for untimed line-synced entries. */
function readExplicitEndSec(rec: RawLyricLike, startSec: number): number | null {
  if (rec.parts?.length) {
    let maxEnd = startSec;
    for (const p of rec.parts) {
      if (typeof p.startTimeMs === 'number' && Number.isFinite(p.startTimeMs)) {
        const partEnd = (p.startTimeMs + Math.max(0, p.durationMs ?? 0)) / 1000;
        if (partEnd > maxEnd) maxEnd = partEnd;
      }
    }
    if (maxEnd > startSec) return maxEnd;
  }
  if (typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs > 0) {
    return startSec + rec.durationMs / 1000;
  }
  if (typeof rec.duration === 'number' && Number.isFinite(rec.duration) && rec.duration > 0) {
    return startSec + rec.duration;
  }
  return null;
}

function combinedLyricText(rec: RawLyricLike): string {
  if (typeof rec.words === 'string' && rec.words.trim().length > 0) return rec.words;
  if (rec.parts?.length) return rec.parts.map((p) => p.words ?? '').join('');
  return '';
}

function isInstrumentalEntry(rec: RawLyricLike): boolean {
  if (rec.isInstrumental) return true;
  return !hasSingableText(combinedLyricText(rec));
}

export function computeCueTargets(lyrics: Lyric[] | null): CueTarget[] {
  if (!lyrics?.length) return [];

  interface VocalEntry {
    startSec: number;
    endSec: number | null;
    agent: string;
    afterInstrumental: boolean;
    instrumentalStartSec: number | null;
  }

  const entries: VocalEntry[] = [];
  let sawInstrumental = false;
  let instrumentalStartSec: number | null = null;

  for (const raw of lyrics) {
    const rec = raw as unknown as RawLyricLike;
    if (isInstrumentalEntry(rec)) {
      if (!sawInstrumental) {
        instrumentalStartSec = readLyricStartSec(rec);
      }
      sawInstrumental = true;
      continue;
    }
    if (rec.isBackground || rec.role === 'x-bg') continue;

    const startSec = readLyricStartSec(rec);
    if (startSec === null) continue;
    const endSec = readExplicitEndSec(rec, startSec);
    entries.push({
      startSec,
      endSec,
      agent: rec.agent || 'v1',
      afterInstrumental: sawInstrumental,
      instrumentalStartSec,
    });
    sawInstrumental = false;
    instrumentalStartSec = null;
  }

  if (!entries.length) return [];

  const targets: CueTarget[] = [];

  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i];
    let shouldCue = false;

    if (i === 0) {
      // Always cue the opening vocal line.
      shouldCue = true;
    } else if (cur.afterInstrumental) {
      // Explicit instrumental break: cue if the instrumental span is at least 3.5s.
      const prev = entries[i - 1];
      const breakStart = cur.instrumentalStartSec ?? prev.endSec ?? prev.startSec;
      const breakSpan = cur.startSec - breakStart;
      if (breakSpan >= INSTRUMENTAL_GAP_MIN_SEC) {
        shouldCue = true;
      }
    } else {
      const prev = entries[i - 1];
      if (prev.endSec !== null) {
        // Known sung duration (TTML / timed LRC): only cue genuine silent gaps >= 5.5s.
        const clampedEnd = Math.min(prev.endSec, cur.startSec);
        const gap = cur.startSec - clampedEnd;
        if (gap >= LONG_GAP_TRIGGER_SEC) {
          shouldCue = true;
        }
      } else {
        // Untimed LRC with no durationMs: only cue unmistakable long breaks >= 10s.
        if (cur.startSec - prev.startSec >= UNTIMED_LINE_GAP_TRIGGER_SEC) {
          shouldCue = true;
        }
      }
    }

    if (shouldCue) {
      targets.push({ startSec: cur.startSec, agent: cur.agent, vocalIndex: i });
    }
  }

  return targets;
}

/** Shortens explicit instrumental entries by 3s when long enough (>= 4.5s) before a cued line. */
export function shortenInstrumentalsForCues(
  lyrics: Lyric[] | null,
  targets: CueTarget[],
): Lyric[] | null {
  if (!lyrics?.length || !targets.length) return lyrics;
  let mutated = false;

  const result = lyrics.map((item, idx) => {
    const rec = item as unknown as RawLyricLike;
    if (!isInstrumentalEntry(rec)) return item;
    const startSec = readLyricStartSec(rec);
    if (startSec === null) return item;

    let nextVocalStart: number | null = null;
    for (let j = idx + 1; j < lyrics.length; j++) {
      const nextRec = lyrics[j] as unknown as RawLyricLike;
      if (isInstrumentalEntry(nextRec) || nextRec.isBackground || nextRec.role === 'x-bg') continue;
      nextVocalStart = readLyricStartSec(nextRec);
      break;
    }
    if (nextVocalStart === null) return item;

    const hasCue = targets.some((t) => Math.abs(t.startSec - nextVocalStart!) < 0.15);
    if (!hasCue) return item;

    const endSec = readExplicitEndSec(rec, startSec) ?? nextVocalStart;
    if (endSec - startSec < INSTRUMENTAL_TRIM_MIN_SEC) return item;

    const trimmedEnd = nextVocalStart - CUE_DURATION_SEC;
    if (endSec <= trimmedEnd || trimmedEnd - startSec < 1.2) return item;

    mutated = true;
    const nextDurationMs = Math.round((trimmedEnd - startSec) * 1000);
    return { ...item, durationMs: nextDurationMs } as Lyric;
  });

  return mutated ? result : lyrics;
}

export function findTargetLineElement(
  lyricsEl: HTMLElement,
  target: CueTarget,
): HTMLElement | null {
  const rendered = getRendererLines(lyricsEl);
  if (rendered.length) {
    let best: HTMLElement | null = null;
    let bestDiff = 0.25;
    const singable: HTMLElement[] = [];

    for (let i = 0; i < rendered.length; i++) {
      const item = rendered[i];
      const el = item.lyricElement;
      if (!el?.isConnected || item.isInstrumental || isNonLyricLineElement(el)) continue;
      singable.push(el);
      const t = readRenderedLineTimeSec(item);
      if (t === null) continue;
      const diff = Math.min(Math.abs(t - target.startSec), Math.abs(t / 1000 - target.startSec));
      if (diff < bestDiff) {
        bestDiff = diff;
        best = el;
      }
    }
    if (best) return best;
    if (target.vocalIndex >= 0 && singable[target.vocalIndex]) return singable[target.vocalIndex];
  }

  const root: ParentNode = lyricsEl.shadowRoot ?? lyricsEl;
  const allLines = root.querySelectorAll<HTMLElement>('.blyrics--line');
  if (!allLines.length) return null;

  const singableLines: HTMLElement[] = [];
  let best: HTMLElement | null = null;
  let bestDiff = 0.25;

  for (let i = 0; i < allLines.length; i++) {
    const el = allLines[i];
    if (isNonLyricLineElement(el)) continue;
    singableLines.push(el);
    const t = readElementTimeSec(el);
    if (t === null) continue;
    const diff = Math.min(Math.abs(t - target.startSec), Math.abs(t / 1000 - target.startSec));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = el;
    }
  }

  return best ?? (target.vocalIndex >= 0 ? singableLines[target.vocalIndex] : null) ?? null;
}

export function resolveAnchorElement(lineEl: HTMLElement): HTMLElement {
  const main = lineEl.querySelector<HTMLElement>('.blyrics-line-main') ?? lineEl;
  const words = main.querySelectorAll<HTMLElement>('.blyrics--word');
  for (let i = 0; i < words.length; i++) {
    if (!words[i].closest('.blyrics-sweep-clone')) return words[i];
  }
  return main;
}

/** Trims auto-generated Braccato instrumental duration CSS vars by 3s before cued lines. */
export function trimAutoGeneratedInstrumentals(
  lyricsEl: HTMLElement,
  targets: CueTarget[],
): void {
  if (!targets.length) return;
  const root: ParentNode = lyricsEl.shadowRoot ?? lyricsEl;
  const instrumentals = root.querySelectorAll<HTMLElement>('.blyrics-instrumental');
  if (!instrumentals.length) return;

  for (let i = 0; i < instrumentals.length; i++) {
    const inst = instrumentals[i];
    if (inst.dataset['kantaTrimmed'] === '1') continue;

    let nextEl = inst.nextElementSibling as HTMLElement | null;
    while (nextEl && isNonLyricLineElement(nextEl)) {
      nextEl = nextEl.nextElementSibling as HTMLElement | null;
    }
    const nextTime = nextEl ? readElementTimeSec(nextEl) : null;
    if (nextTime === null) continue;
    const isCued = targets.some(
      (t) => Math.abs(t.startSec - nextTime) < 0.2 || Math.abs(t.startSec - nextTime / 1000) < 0.2,
    );
    if (!isCued) continue;

    const rawDur = inst.style.getPropertyValue('--blyrics-duration').trim();
    const match = rawDur.match(/^([\d.]+)(ms|s)$/);
    if (match) {
      const val = parseFloat(match[1]);
      const sec = match[2] === 'ms' ? val / 1000 : val;
      if (sec >= INSTRUMENTAL_TRIM_MIN_SEC) {
        const nextSec = sec - CUE_DURATION_SEC;
        inst.style.setProperty(
          '--blyrics-duration',
          match[2] === 'ms' ? `${Math.round(nextSec * 1000)}ms` : `${nextSec.toFixed(2)}s`,
        );
        inst.dataset['kantaTrimmed'] = '1';
      }
    }
  }
}