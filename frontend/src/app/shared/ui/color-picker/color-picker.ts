import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { LucideCheck, LucidePipette } from '@lucide/angular';
import { PROFILE_COLOR_PRESETS } from '../../../core/party/party-session.models';

interface HsvColor {
  h: number;
  s: number;
  v: number;
}

function normalizeHex(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(cleaned)) return `#${cleaned.toLowerCase()}`;
  if (/^[0-9a-f]{3}$/i.test(cleaned)) {
    return `#${cleaned
      .split('')
      .map((c) => c + c)
      .join('')
      .toLowerCase()}`;
  }
  return null;
}

function hexToHsv(hex: string): HsvColor {
  const valid = normalizeHex(hex) ?? '#4a8f8c';
  const r = parseInt(valid.slice(1, 3), 16) / 255;
  const g = parseInt(valid.slice(3, 5), 16) / 255;
  const b = parseInt(valid.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;

  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;

  return {
    h: Math.round(h),
    s: max === 0 ? 0 : d / max,
    v: max,
  };
}

function hsvToHex(h: number, s: number, v: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const val = Math.max(0, Math.min(1, v));
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;

  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hue < 60) [r1, g1, b1] = [c, x, 0];
  else if (hue < 120) [r1, g1, b1] = [x, c, 0];
  else if (hue < 180) [r1, g1, b1] = [0, c, x];
  else if (hue < 240) [r1, g1, b1] = [0, x, c];
  else if (hue < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];

  const toHex = (n: number) =>
    Math.round((n + m) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}

@Component({
  selector: 'app-color-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideCheck, LucidePipette],
  templateUrl: './color-picker.html',
  styleUrl: './color-picker.scss',
})
export class ColorPicker {
  readonly label = input('Accent color');
  readonly value = input('#4a8f8c');
  readonly presets = input<readonly string[]>(PROFILE_COLOR_PRESETS);
  readonly compact = input(false);
  readonly valueChange = output<string>();

  private readonly svPadRef = viewChild<ElementRef<HTMLElement>>('svPad');
  private readonly hueTrackRef = viewChild<ElementRef<HTMLElement>>('hueTrack');

  readonly customOpen = signal(false);
  readonly hue = signal(177);
  readonly saturation = signal(0.48);
  readonly brightness = signal(0.56);
  readonly hexDraft = signal('#4A8F8C');

  private lastEmittedHex: string | null = null;
  private activeDrag: 'sv' | 'hue' | null = null;

  readonly hueCssColor = computed(() => `hsl(${this.hue()}, 100%, 50%)`);
  readonly svAriaText = computed(
    () =>
      `Saturation ${Math.round(this.saturation() * 100)}%, Brightness ${Math.round(this.brightness() * 100)}%`,
  );
  readonly isCustom = computed(
    () => !this.presets().some((c) => c.toLowerCase() === this.value().toLowerCase()),
  );

  constructor() {
    effect(() => {
      const incoming = normalizeHex(this.value()) ?? '#4a8f8c';
      untracked(() => {
        this.hexDraft.set(incoming.toUpperCase());
        if (incoming === this.lastEmittedHex) return;
        const parsed = hexToHsv(incoming);
        // Preserve current hue when external color is achromatic (white/black/gray).
        if (parsed.s > 0.01 && parsed.v > 0.01) {
          this.hue.set(parsed.h);
        }
        this.saturation.set(parsed.s);
        this.brightness.set(parsed.v);
      });
    });
  }

  isSelected(color: string): boolean {
    return color.toLowerCase() === this.value().toLowerCase();
  }

  pickPreset(color: string): void {
    const normalized = normalizeHex(color) ?? color.toLowerCase();
    const parsed = hexToHsv(normalized);
    this.hue.set(parsed.h);
    this.saturation.set(parsed.s);
    this.brightness.set(parsed.v);
    this.emitHex(normalized);
  }

  toggleCustom(): void {
    this.customOpen.update((open) => !open);
  }

  startSvDrag(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.activeDrag = 'sv';
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.updateSvFromEvent(event);
  }

  moveSvDrag(event: PointerEvent): void {
    if (this.activeDrag !== 'sv') return;
    this.updateSvFromEvent(event);
  }

  onSvKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 0.08 : 0.02;
    let s = this.saturation();
    let v = this.brightness();
    if (event.key === 'ArrowLeft') s = Math.max(0, s - step);
    else if (event.key === 'ArrowRight') s = Math.min(1, s + step);
    else if (event.key === 'ArrowUp') v = Math.min(1, v + step);
    else if (event.key === 'ArrowDown') v = Math.max(0, v - step);
    else return;

    event.preventDefault();
    event.stopPropagation();
    this.saturation.set(s);
    this.brightness.set(v);
    this.emitHex(hsvToHex(this.hue(), s, v));
  }

  startHueDrag(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.activeDrag = 'hue';
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.updateHueFromEvent(event);
  }

  moveHueDrag(event: PointerEvent): void {
    if (this.activeDrag !== 'hue') return;
    this.updateHueFromEvent(event);
  }

  onHueKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 15 : 3;
    let h = this.hue();
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') h = Math.max(0, h - step);
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') h = Math.min(359, h + step);
    else if (event.key === 'Home') h = 0;
    else if (event.key === 'End') h = 359;
    else return;

    event.preventDefault();
    event.stopPropagation();
    this.hue.set(h);
    this.emitHex(hsvToHex(h, this.saturation(), this.brightness()));
  }

  endDrag(event: PointerEvent): void {
    if (!this.activeDrag) return;
    const el = event.currentTarget as HTMLElement;
    if (el.hasPointerCapture(event.pointerId)) {
      el.releasePointerCapture(event.pointerId);
    }
    this.activeDrag = null;
  }

  onHexInput(event: Event): void {
    const raw = (event.target as HTMLInputElement).value;
    this.hexDraft.set(raw.toUpperCase());
    const normalized = normalizeHex(raw);
    if (!normalized) return;
    const parsed = hexToHsv(normalized);
    if (parsed.s > 0.01 && parsed.v > 0.01) this.hue.set(parsed.h);
    this.saturation.set(parsed.s);
    this.brightness.set(parsed.v);
    this.emitHex(normalized);
  }

  onHexKeydown(event: KeyboardEvent): void {
    // Allow Tab and Escape to bubble so parent popups / modals keep normal focus flow.
    if (event.key === 'Tab' || event.key === 'Escape') return;
    event.stopPropagation();
  }

  onHexBlur(): void {
    const normalized = normalizeHex(this.hexDraft());
    this.hexDraft.set((normalized ?? this.value()).toUpperCase());
  }

  private updateSvFromEvent(event: PointerEvent): void {
    const pad = this.svPadRef()?.nativeElement;
    if (!pad) return;
    const rect = pad.getBoundingClientRect();
    const s = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const v = Math.max(0, Math.min(1, 1 - (event.clientY - rect.top) / rect.height));
    this.saturation.set(s);
    this.brightness.set(v);
    this.emitHex(hsvToHex(this.hue(), s, v));
  }

  private updateHueFromEvent(event: PointerEvent): void {
    const track = this.hueTrackRef()?.nativeElement;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const h = Math.round(ratio * 359);
    this.hue.set(h);
    this.emitHex(hsvToHex(h, this.saturation(), this.brightness()));
  }

  private emitHex(hex: string): void {
    this.lastEmittedHex = hex;
    this.hexDraft.set(hex.toUpperCase());
    this.valueChange.emit(hex);
  }
}