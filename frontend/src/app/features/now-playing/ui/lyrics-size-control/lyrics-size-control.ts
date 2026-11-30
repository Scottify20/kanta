import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { LucideALargeSmall, LucideMinus, LucidePlus, LucideRotateCcw } from '@lucide/angular';

import { ColorPicker } from '../../../../shared/components/color-picker/color-picker';
import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { LyricsColorService } from '../../../../shared/services/lyrics-color.service';
import { LyricsDisplayService } from '../../../../shared/services/lyrics-display.service';
import { LyricsSizeService } from '../../../../shared/services/lyrics-size.service';

const LYRIC_COLOR_PRESETS = [
  '#ff89a8',
  '#83baff',
  '#96ecd7',
  '#fcd34d',
  '#c4b5fd',
  '#fca5a5',
  '#6ee7b7',
  '#f8f8f8',
] as const;

@Component({
  selector: 'app-lyrics-size-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DecimalPipe,
    PopupPanel,
    ColorPicker,
    Tooltip,
    LucideALargeSmall,
    LucideMinus,
    LucidePlus,
    LucideRotateCcw,
  ],
  templateUrl: './lyrics-size-control.html',
  styleUrl: './lyrics-size-control.scss',
})
export class LyricsSizeControl {
  protected readonly size = inject(LyricsSizeService);
  protected readonly colors = inject(LyricsColorService);
  protected readonly lyricDisplay = inject(LyricsDisplayService);
  protected readonly lyricColorPresets = LYRIC_COLOR_PRESETS;

  update(event: Event): void {
    this.size.set(Number((event.target as HTMLInputElement).value));
  }

  nudgeScale(delta: number): void {
    const next = Math.round((this.size.scale() + delta) * 100) / 100;
    this.size.set(Math.max(this.size.min, Math.min(this.size.max, next)));
  }

  setColor(index: 0 | 1, hex: string): void {
    this.colors.setCustom(index, hex);
  }
}