import { Injectable, computed, inject, signal } from '@angular/core';
import { getPaletteSync, getSwatchesSync, type Color } from 'colorthief';
import { Subject, catchError, debounceTime, EMPTY, switchMap } from 'rxjs';
import { PartySessionService } from '../party/party-session.service';
import { SettingsService, UiDefaults } from '../api/settings.service';

export type LyricsColorMode = 'white' | 'automatic' | 'custom' | 'singer';
export type AlbumColorStrategy = 'prominent' | 'focal' | 'vibrant';
export type AlbumAccentCount = 2 | 3 | 4;
export type LyricsPalette = readonly [string, string];
export type LyricsOpacities = readonly [number, number, number];

export interface AlbumColorExtractionOptions {
  strategy?: AlbumColorStrategy;
  accentCount?: AlbumAccentCount;
}

export interface AlbumLyricsColors {
  colors: LyricsPalette;
  accents: readonly string[];
  hasAccents: boolean;
  inactiveColors: LyricsPalette;
  inactiveOpacities: LyricsOpacities;
  useCustomColors: boolean;
}

interface CandidateColor {
  hex: string;
  l: number;
  c: number;
  h: number;
  population: number;
  score: number;
}

interface LyricsColorSettings {
  mode: LyricsColorMode;
  custom: LyricsPalette;
  strategy: AlbumColorStrategy;
  accentCount: AlbumAccentCount;
}

const STORAGE_KEY = 'kanta.lyricsColors';
const WHITE: LyricsPalette = ['#f8f8f8', '#f8f8f8'];
const DEFAULT_CUSTOM: LyricsPalette = ['#ff89a8', '#83baff'];
const MIN_DUET_COLOR_DISTANCE = 0.075;

let activeExtractionDefaults: Required<AlbumColorExtractionOptions> = {
  strategy: 'prominent',
  accentCount: 2,
};

function luminance(rgb: number[]): number {
  const linear = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function rgbToHex(rgb: number[]): string {
  return `#${rgb
    .map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0'))
    .join('')}`;
}

function hexToOklab(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((index) => {
    const channel = parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function colorDistance(first: string, second: string): number {
  const a = hexToOklab(first);
  const b = hexToOklab(second);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function hueDistance(h1: number, h2: number): number {
  const diff = Math.abs(h1 - h2) % 360;
  return Math.min(diff, 360 - diff);
}

/** Samples the 4 outer edges separately so multi-tone backgrounds don't average into muddy gray. */
function borderPaletteHexes(canvas: HTMLCanvasElement): string[] {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return ['#181d24'];
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const mx = Math.max(1, Math.floor(width * 0.15));
  const my = Math.max(1, Math.floor(height * 0.15));

  const sampleBand = (x0: number, y0: number, x1: number, y1: number): string | null => {
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = (y * width + x) * 4;
        if (data[idx + 3] < 128) continue;
        r += data[idx];
        g += data[idx + 1];
        b += data[idx + 2];
        count++;
      }
    }
    return count ? rgbToHex([r / count, g / count, b / count]) : null;
  };

  const edges = [
    sampleBand(0, 0, width, my),
    sampleBand(0, height - my, width, height),
    sampleBand(0, my, mx, height - my),
    sampleBand(width - mx, my, width, height - my),
  ].filter((hex): hex is string => hex !== null);

  return edges.length ? edges : ['#181d24'];
}

function minDistanceToBorder(hex: string, borderHexes: readonly string[]): number {
  let min = Infinity;
  for (const bg of borderHexes) {
    const dist = colorDistance(hex, bg);
    if (dist < min) min = dist;
  }
  return Number.isFinite(min) ? min : 0;
}

function buildCandidates(
  canvas: HTMLCanvasElement,
  strategy: AlbumColorStrategy,
  borderHexes: readonly string[],
): CandidateColor[] {
  const map = new Map<string, CandidateColor>();

  const addColor = (color: Color, boost: number): void => {
    const oklch = color.oklch();
    if (!Number.isFinite(oklch.c) || oklch.c < 0.025) return;
    const hex = color.hex().toLowerCase();
    const pop = Math.max(1, color.population || 1);
    const borderContrast = minDistanceToBorder(hex, borderHexes);

    let score: number;
    if (strategy === 'focal') {
      // True figure-ground contrast: rewards center subject colors that stand apart from all outer edges.
      score = Math.pow(oklch.c, 1.2) * (0.25 + borderContrast * 3.1) * Math.sqrt(pop) * boost;
    } else if (strategy === 'vibrant') {
      // Maximum perceptual chroma with strong contrast against dark glass backdrops.
      score = Math.pow(oklch.c, 1.7) * (0.4 + borderContrast * 1.8) * Math.sqrt(pop) * boost;
    } else {
      score = pop * oklch.c * boost;
    }

    const existing = map.get(hex);
    if (!existing || score > existing.score) {
      map.set(hex, {
        hex,
        l: oklch.l,
        c: oklch.c,
        h: Number.isFinite(oklch.h) ? oklch.h : 0,
        population: pop,
        score,
      });
    }
  };

  const fullPalette = getPaletteSync(canvas, {
    colorCount: 16,
    quality: 1,
    colorSpace: 'oklch',
    ignoreWhite: true,
    minSaturation: 0.1,
  });
  for (const color of fullPalette ?? []) {
    addColor(color, strategy === 'focal' ? 0.48 : 1);
  }

  if (strategy === 'focal') {
    const centerPalette = getPaletteSync(canvas, {
      colorCount: 16,
      quality: 1,
      colorSpace: 'oklch',
      ignoreWhite: true,
      minSaturation: 0.1,
      region: { x: 0.16, y: 0.16, width: 0.68, height: 0.68 },
    });
    for (const color of centerPalette ?? []) {
      addColor(color, 2.0);
    }
  }

  if (strategy === 'vibrant' || strategy === 'focal') {
    try {
      const swatches = getSwatchesSync(canvas, {
        colorCount: 16,
        quality: 1,
        colorSpace: 'oklch',
        ignoreWhite: true,
      });
      if (swatches) {
        for (const [role, swatch] of Object.entries(swatches)) {
          if (!swatch?.color) continue;
          const weight = role.includes('Vibrant') ? 1.5 : 0.8;
          addColor(swatch.color, weight);
        }
      }
    } catch {
      // Fall back cleanly to OKLCH palette candidates.
    }
  }

  return [...map.values()].sort((a, b) => b.score - a.score);
}

function selectDistinctAccents(
  candidates: CandidateColor[],
  count: AlbumAccentCount,
  strategy: AlbumColorStrategy,
): CandidateColor[] {
  if (!candidates.length) return [];
  const chosen: CandidateColor[] = [candidates[0]];
  const minHueGap = strategy === 'vibrant' ? 42 : 34;

  while (chosen.length < count) {
    let best: CandidateColor | null = null;
    let bestValue = -Infinity;

    for (const cand of candidates) {
      if (chosen.some((c) => c.hex === cand.hex)) continue;
      const minDist = Math.min(...chosen.map((c) => colorDistance(c.hex, cand.hex)));
      const minHue = Math.min(...chosen.map((c) => hueDistance(c.h, cand.h)));
      if (minDist < 0.065 && minHue < minHueGap) continue;
      if (strategy === 'prominent' && cand.population < candidates[0].population * 0.08) continue;

      const value = minDist * 2.25 + (cand.score / Math.max(candidates[0].score, 1e-6)) * 0.85;
      if (value > bestValue) {
        bestValue = value;
        best = cand;
      }
    }

    if (!best) break;
    chosen.push(best);
  }

  while (chosen.length < count) {
    chosen.push(chosen[chosen.length % chosen.length] ?? candidates[0]);
  }
  return chosen;
}

export function paletteFromCanvas(
  canvas: HTMLCanvasElement,
  isDuet = false,
  options?: AlbumColorExtractionOptions,
): AlbumLyricsColors {
  const strategy = options?.strategy ?? activeExtractionDefaults.strategy;
  const accentCount = options?.accentCount ?? activeExtractionDefaults.accentCount;
  const backgrounds = albumBackgroundSamples(canvas);
  const borderHexes = borderPaletteHexes(canvas);
  const candidates = buildCandidates(canvas, strategy, borderHexes);

  const first = candidates[0];
  let useCustomColors: boolean = isDuet && !first;
  let colors: LyricsPalette = WHITE;
  let inactiveColors: LyricsPalette = WHITE;
  let inactiveOpacities: LyricsOpacities = [
    inactiveOpacity(WHITE[0], backgrounds),
    inactiveOpacity(WHITE[1], backgrounds),
    inactiveOpacity(WHITE[0], backgrounds),
  ];
  let accents: string[] = [];

  if (first) {
    const picked = selectDistinctAccents(candidates, accentCount, strategy);
    const target = albumTargetLuminance(backgrounds);
    const primary = picked[0].hex;

    const alternatives = candidates.filter((color) => {
      const dist = hueDistance(color.h, first.h);
      return dist >= 28 && (strategy !== 'prominent' || color.population >= first.population * 0.02);
    });

    const orderedSecondaries = [
      ...(picked[1] && picked[1].hex !== primary ? [picked[1].hex] : []),
      ...alternatives.map((c) => c.hex).filter((h) => h !== picked[1]?.hex),
    ];
    // For monochromatic duet covers, derive a cover-matched companion hue instead of falling back to custom pink/blue.
    if (isDuet) {
      orderedSecondaries.push(
        deriveDuetPartnerHex(primary, 135),
        deriveDuetPartnerHex(primary, 210),
      );
    }
    const secondaries = orderedSecondaries.length ? orderedSecondaries : [primary];

    for (const secondary of secondaries) {
      inactiveColors = [tuneAlbumColor(primary, target), tuneAlbumColor(secondary, target)];
      inactiveOpacities = [
        inactiveOpacity(inactiveColors[0], backgrounds),
        inactiveOpacity(inactiveColors[1], backgrounds),
        inactiveOpacity(mixLyricsColors(...inactiveColors), backgrounds),
      ];
      colors = brightenActiveColors(
        primary,
        secondary,
        target,
        inactiveColors,
        inactiveOpacities,
        backgrounds,
      );
      if (!isDuet || colorDistance(...colors) >= MIN_DUET_COLOR_DISTANCE) break;
    }

    // Only fall back to custom colors if even derived companions couldn't separate (pure grayscale cover).
    useCustomColors = isDuet && colorDistance(...colors) < MIN_DUET_COLOR_DISTANCE;

    const extraAccents = picked
      .slice(2, accentCount)
      .map((item) => tuneAlbumColor(item.hex, Math.min(0.84, target + 0.16)));
    accents = [colors[0], colors[1], ...extraAccents].slice(0, accentCount);
  }

  return {
    colors,
    accents,
    hasAccents: accents.length > 0,
    inactiveColors,
    inactiveOpacities,
    useCustomColors,
  };
}

function albumBackgroundSamples(canvas: HTMLCanvasElement): number[][] {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Canvas is unavailable');
  const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
  const regions: number[][] = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const sums = [0, 0, 0];
      let count = 0;
      for (let py = Math.floor((y * height) / 8); py < Math.floor(((y + 1) * height) / 8); py++) {
        for (let px = Math.floor((x * width) / 8); px < Math.floor(((x + 1) * width) / 8); px++) {
          const index = (py * width + px) * 4;
          const alpha = data[index + 3] / 255;
          for (let c = 0; c < 3; c++) {
            sums[c] += data[index + c] * alpha + [42, 48, 51][c] * (1 - alpha);
          }
          count++;
        }
      }
      if (!count) continue;
      const rgb = sums.map((channel) => (channel / count) * 0.65);
      const gray = 0.213 * rgb[0] + 0.715 * rgb[1] + 0.0722 * rgb[2];
      const background = rgb.map(
        (channel, i) => (gray * 0.15 + channel * 0.85) * 0.55 + [20, 24, 27][i] * 0.45,
      );
      regions.push(background);
    }
  }
  return regions;
}

function albumTargetLuminance(backgrounds: number[][]): number {
  const regions = backgrounds.map(luminance).sort((a, b) => a - b);
  const brightRegion = regions[Math.floor((regions.length - 1) * 0.9)] ?? 0;
  return Math.min(0.75, Math.max(0.42, 5 * (brightRegion + 0.05) - 0.05));
}

function inactiveOpacity(hex: string, backgrounds: number[][]): number {
  const color = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16));
  const samples = backgrounds.length ? backgrounds : [[30, 34, 36]];
  const activeLuminance = luminance(color);
  const contrastAt = (opacity: number, againstActive: boolean): number => {
    const ratios = samples
      .map((background) => {
        const blended = color.map(
          (channel, index) => channel * opacity + background[index] * (1 - opacity),
        );
        const foreground = luminance(blended);
        return againstActive
          ? (activeLuminance + 0.05) / (foreground + 0.05)
          : (foreground + 0.05) / (luminance(background) + 0.05);
      })
      .sort((a, b) => a - b);
    return ratios[Math.floor((ratios.length - 1) * 0.1)];
  };
  let low = 0.35;
  let high = 0.5;
  for (let i = 0; i < 12; i++) {
    const middle = (low + high) / 2;
    if (contrastAt(middle, false) < 3) low = middle;
    else high = middle;
  }
  const readableOpacity = high;
  low = 0.35;
  high = 0.5;
  for (let i = 0; i < 12; i++) {
    const middle = (low + high) / 2;
    if (contrastAt(middle, true) >= 1.8) low = middle;
    else high = middle;
  }
  return Math.round(Math.min(readableOpacity, low) * 1000) / 1000;
}

function brightenActiveColors(
  primary: string,
  secondary: string,
  target: number,
  inactiveColors: LyricsPalette,
  opacities: LyricsOpacities,
  backgrounds: number[][],
): LyricsPalette {
  const samples = backgrounds.length ? backgrounds : [[30, 34, 36]];
  const inactive = [...inactiveColors, mixLyricsColors(...inactiveColors)].map((hex) =>
    [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16)),
  );
  const paletteAt = (value: number): LyricsPalette => [
    tuneAlbumColor(primary, value),
    tuneAlbumColor(secondary, value),
  ];
  const enoughContrast = (palette: LyricsPalette): boolean => {
    const active = [...palette, mixLyricsColors(...palette)].map((hex) =>
      luminance([1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16))),
    );
    return active.every((lightness, index) => {
      const ratios = samples
        .map((background) => {
          const blended = inactive[index].map(
            (channel, i) => channel * opacities[index] + background[i] * (1 - opacities[index]),
          );
          return (lightness + 0.05) / (luminance(blended) + 0.05);
        })
        .sort((a, b) => a - b);
      return ratios[Math.floor((ratios.length - 1) * 0.1)] >= 2.6;
    });
  };
  let low = target;
  let high = 0.86;
  if (!enoughContrast(paletteAt(high))) return paletteAt(high);
  for (let i = 0; i < 12; i++) {
    const middle = (low + high) / 2;
    if (enoughContrast(paletteAt(middle))) high = middle;
    else low = middle;
  }
  return paletteAt(high);
}

export function tuneAlbumColor(hex: string, target: number): string {
  const rgb = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255);
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  const chroma = max - min;
  if (!chroma) return hex;
  const saturation = chroma / (1 - Math.abs(max + min - 1));
  const tunedSaturation = Math.max(0.55, Math.min(0.85, saturation * 1.15));
  const hueChannels = rgb.map((channel) => (channel - min) / chroma);
  const atLightness = (lightness: number): number[] => {
    const tunedChroma = (1 - Math.abs(2 * lightness - 1)) * tunedSaturation;
    return hueChannels.map((channel) => (lightness + (channel - 0.5) * tunedChroma) * 255);
  };
  let low = 0;
  let high = 1;
  for (let i = 0; i < 16; i++) {
    const middle = (low + high) / 2;
    if (luminance(atLightness(middle)) < target) low = middle;
    else high = middle;
  }
  return rgbToHex(atLightness((low + high) / 2));
}

/** Derives a harmonious secondary hue directly from a monochromatic cover's primary color. */
function deriveDuetPartnerHex(primaryHex: string, hueShiftDeg = 135): string {
  const r = parseInt(primaryHex.slice(1, 3), 16) / 255;
  const g = parseInt(primaryHex.slice(3, 5), 16) / 255;
  const b = parseInt(primaryHex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return primaryHex;

  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  const l = (max + min) / 2;
  const s = d / (1 - Math.abs(2 * l - 1));

  const shiftedH = (h + hueShiftDeg / 360) % 1;
  const nextS = Math.max(0.58, Math.min(0.84, s));
  const nextL = Math.max(0.5, Math.min(0.72, l));
  const hue2rgb = (p: number, q: number, t: number): number => {
    const tt = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = nextL < 0.5 ? nextL * (1 + nextS) : nextL + nextS - nextL * nextS;
  const p = 2 * nextL - q;
  return rgbToHex([
    hue2rgb(p, q, shiftedH + 1 / 3) * 255,
    hue2rgb(p, q, shiftedH) * 255,
    hue2rgb(p, q, shiftedH - 1 / 3) * 255,
  ]);
}

export function tuneSingerColor(hex: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));

  const nextS = s > 0.06 ? Math.max(0.58, Math.min(0.88, s * 1.25)) : s;
  const nextL = Math.max(0.58, Math.min(0.7, l < 0.58 ? 0.58 + l * 0.14 : l));

  const hue2rgb = (p: number, q: number, t: number): number => {
    const tt = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = nextL < 0.5 ? nextL * (1 + nextS) : nextL + nextS - nextL * nextS;
  const p = 2 * nextL - q;
  return rgbToHex([
    hue2rgb(p, q, h + 1 / 3) * 255,
    hue2rgb(p, q, h) * 255,
    hue2rgb(p, q, h - 1 / 3) * 255,
  ]);
}

export function mixLyricsColors(first: string, second: string): string {
  const channels = [1, 3, 5].map(
    (index) =>
      (parseInt(first.slice(index, index + 2), 16) + parseInt(second.slice(index, index + 2), 16)) /
      2,
  );
  return rgbToHex(channels);
}

@Injectable({ providedIn: 'root' })
export class LyricsColorService {
  private readonly party = inject(PartySessionService);
  private readonly settings = inject(SettingsService);
  private readonly stored = this.load();

  readonly mode = signal<LyricsColorMode>(this.stored.mode);
  readonly custom = signal<LyricsPalette>(this.stored.custom);
  readonly strategy = signal<AlbumColorStrategy>(this.stored.strategy);
  readonly accentCount = signal<AlbumAccentCount>(this.stored.accentCount);

  readonly automatic = signal<LyricsPalette>(WHITE);
  readonly automaticAccents = signal<readonly string[]>([]);
  readonly hasAlbumAccents = computed(() => this.automaticAccents().length > 0);
  readonly automaticUsesCustom = signal(false);
  readonly automaticInactiveColors = signal<LyricsPalette>(WHITE);
  readonly automaticInactiveCombined = computed(() =>
    mixLyricsColors(...this.automaticInactiveColors()),
  );
  readonly automaticInactiveOpacities = signal<LyricsOpacities>([0.4, 0.4, 0.4]);

  private cachedCanvas: HTMLCanvasElement | null = null;
  private cachedIsDuet = false;
  private pendingUiPatch: UiDefaults = {};
  private readonly syncRequests = new Subject<void>();

  constructor() {
    activeExtractionDefaults = {
      strategy: this.stored.strategy,
      accentCount: this.stored.accentCount,
    };

    this.syncRequests
      .pipe(
        debounceTime(350),
        switchMap(() => {
          const patch = { ...this.pendingUiPatch };
          this.pendingUiPatch = {};
          if (!Object.keys(patch).length) return EMPTY;
          return this.settings.patchUiSettings(patch).pipe(catchError(() => EMPTY));
        }),
      )
      .subscribe();
  }

  readonly automaticUsesSingers = computed(() => {
    if (this.mode() !== 'automatic') return false;
    const primary = this.party.currentSinger();
    const secondary = this.party.currentDuetSinger();
    return Boolean(primary && secondary);
  });

  readonly singerColors = computed<LyricsPalette>(() => {
    const primary = this.party.currentSinger();
    if (!primary) return this.custom();
    const secondary =
      this.party.currentDuetSinger() ??
      this.party.roster().find((singer) => singer.id !== primary.id);
    const first = tuneSingerColor(primary.accentColor);
    const second = secondary ? tuneSingerColor(secondary.accentColor) : this.custom()[1];
    return [first, second];
  });

  readonly colors = computed<LyricsPalette>(() => {
    if (this.mode() === 'white') return WHITE;
    if (this.mode() === 'automatic') {
      if (this.automaticUsesSingers()) return this.singerColors();
      return this.automaticUsesCustom() ? this.custom() : this.automatic();
    }
    if (this.mode() === 'singer') return this.singerColors();
    return this.custom();
  });

  readonly combined = computed(() => mixLyricsColors(...this.colors()));

  /**
   * Copies into a 64x64 `willReadFrequently` canvas first so all downstream getImageData()
   * readbacks (border contrast, background luminance, ColorThief) avoid GPU readback warnings.
   */
  extractFromCanvas(canvas: HTMLCanvasElement, isDuet = false): AlbumLyricsColors {
    this.cacheSmallCanvas(canvas, isDuet);
    const source = this.cachedCanvas ?? canvas;
    const result = paletteFromCanvas(source, isDuet, {
      strategy: this.strategy(),
      accentCount: this.accentCount(),
    });
    this.applyExtraction(result);
    return result;
  }

  applyExtraction(result: AlbumLyricsColors): void {
    this.automatic.set(result.colors);
    this.automaticAccents.set(result.accents);
    this.automaticUsesCustom.set(result.useCustomColors);
    this.automaticInactiveColors.set(result.inactiveColors);
    this.automaticInactiveOpacities.set(result.inactiveOpacities);
  }

  clearAlbumAccents(): void {
    this.cachedCanvas = null;
    this.cachedIsDuet = false;
    this.automatic.set(WHITE);
    this.automaticAccents.set([]);
    this.automaticUsesCustom.set(false);
    this.automaticInactiveColors.set(WHITE);
    this.automaticInactiveOpacities.set([0.4, 0.4, 0.4]);
  }

  hydrateFromBackend(ui?: UiDefaults | null): void {
    if (!ui) return;
    if (
      ui.lyrics_color_mode === 'white' ||
      ui.lyrics_color_mode === 'automatic' ||
      ui.lyrics_color_mode === 'custom' ||
      ui.lyrics_color_mode === 'singer'
    ) {
      this.mode.set(ui.lyrics_color_mode);
    }
    if (
      Array.isArray(ui.lyrics_custom_colors) &&
      ui.lyrics_custom_colors.length === 2 &&
      ui.lyrics_custom_colors.every((c) => /^#[0-9a-f]{6}$/i.test(c))
    ) {
      this.custom.set([ui.lyrics_custom_colors[0], ui.lyrics_custom_colors[1]]);
    }
    this.saveLocal();
  }

  setMode(mode: LyricsColorMode): void {
    this.mode.set(mode);
    this.saveLocal();
    this.queueUiSync({ lyrics_color_mode: mode });
  }

  setCustom(index: 0 | 1, value: string): void {
    if (!/^#[0-9a-f]{6}$/i.test(value)) return;
    const colors: [string, string] = [...this.custom()];
    colors[index] = value;
    this.custom.set(colors);
    this.saveLocal();
    this.queueUiSync({ lyrics_custom_colors: colors });
  }

  setStrategy(strategy: AlbumColorStrategy): void {
    if (this.strategy() === strategy) return;
    this.strategy.set(strategy);
    activeExtractionDefaults = { ...activeExtractionDefaults, strategy };
    this.saveLocal();
    this.reextractCached();
  }

  setAccentCount(count: AlbumAccentCount): void {
    if (this.accentCount() === count) return;
    this.accentCount.set(count);
    activeExtractionDefaults = { ...activeExtractionDefaults, accentCount: count };
    this.saveLocal();
    this.reextractCached();
  }

  private reextractCached(): void {
    if (!this.cachedCanvas) return;
    try {
      const result = paletteFromCanvas(this.cachedCanvas, this.cachedIsDuet, {
        strategy: this.strategy(),
        accentCount: this.accentCount(),
      });
      this.applyExtraction(result);
    } catch {
      // Ignore transient canvas errors.
    }
  }

  private cacheSmallCanvas(source: HTMLCanvasElement, isDuet: boolean): void {
    if (typeof document === 'undefined') return;
    const copy = document.createElement('canvas');
    copy.width = 64;
    copy.height = 64;
    const ctx = copy.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.drawImage(source, 0, 0, 64, 64);
    this.cachedCanvas = copy;
    this.cachedIsDuet = isDuet;
  }

  private queueUiSync(patch: UiDefaults): void {
    this.pendingUiPatch = { ...this.pendingUiPatch, ...patch };
    this.syncRequests.next();
  }

  private load(): LyricsColorSettings {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const value = JSON.parse(raw) as Partial<{
          mode: LyricsColorMode;
          custom: string[];
          strategy: AlbumColorStrategy;
          accentCount: AlbumAccentCount;
        }>;
        const mode: LyricsColorMode =
          value.mode === 'white' ||
          value.mode === 'automatic' ||
          value.mode === 'custom' ||
          value.mode === 'singer'
            ? value.mode
            : 'white';
        const custom: LyricsPalette =
          Array.isArray(value.custom) &&
          value.custom.length === 2 &&
          value.custom.every((c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c))
            ? [value.custom[0], value.custom[1]]
            : DEFAULT_CUSTOM;
        const strategy: AlbumColorStrategy =
          value.strategy === 'focal' || value.strategy === 'vibrant'
            ? value.strategy
            : 'prominent';
        const accentCount: AlbumAccentCount =
          value.accentCount === 3 || value.accentCount === 4 ? value.accentCount : 2;
        return { mode, custom, strategy, accentCount };
      }
    } catch (error) {
      console.warn('Could not load lyric colors:', error);
    }
    return { mode: 'white', custom: DEFAULT_CUSTOM, strategy: 'prominent', accentCount: 2 };
  }

  private saveLocal(): void {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          version: 4,
          mode: this.mode(),
          custom: this.custom(),
          strategy: this.strategy(),
          accentCount: this.accentCount(),
        }),
      );
    } catch (error) {
      console.warn('Could not save lyric colors:', error);
    }
  }
}