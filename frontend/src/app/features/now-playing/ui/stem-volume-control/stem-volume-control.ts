import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { LucideGuitar, LucideMicVocal, LucideVolumeX } from '@lucide/angular';

import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';

export type MixPreset = 'karaoke' | 'guide' | 'original';

@Component({
  selector: 'app-stem-volume-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PopupPanel, Tooltip, LucideGuitar, LucideMicVocal, LucideVolumeX],
  templateUrl: './stem-volume-control.html',
  styleUrl: './stem-volume-control.scss',
})
export class StemVolumeControl {
  readonly audioPlayer = inject(AudioPlayerService);

  private lastVocals = 1;
  private lastInstrumental = 1;

  readonly vocalsPercent = computed(() => Math.round(this.audioPlayer.vocalsVolume() * 100));
  readonly instrumentalPercent = computed(() => Math.round(this.audioPlayer.instrumentalVolume() * 100));

  readonly activePreset = computed<MixPreset | null>(() => {
    const v = this.audioPlayer.vocalsVolume();
    const i = this.audioPlayer.instrumentalVolume();
    if (i >= 0.95 && v <= 0.02) return 'karaoke';
    if (i >= 0.95 && Math.abs(v - 0.25) <= 0.05) return 'guide';
    if (i >= 0.95 && v >= 0.95) return 'original';
    return null;
  });

  applyPreset(preset: MixPreset): void {
    if (preset === 'karaoke') {
      this.audioPlayer.setVocalsVolume(0);
      this.audioPlayer.setInstrumentalVolume(1);
    } else if (preset === 'guide') {
      this.audioPlayer.setVocalsVolume(0.25);
      this.audioPlayer.setInstrumentalVolume(1);
    } else {
      this.audioPlayer.setVocalsVolume(1);
      this.audioPlayer.setInstrumentalVolume(1);
    }
  }

  toggleVocalsMute(): void {
    const current = this.audioPlayer.vocalsVolume();
    if (current > 0.01) {
      this.lastVocals = current;
      this.audioPlayer.setVocalsVolume(0);
    } else {
      this.audioPlayer.setVocalsVolume(this.lastVocals > 0.01 ? this.lastVocals : 1);
    }
  }

  toggleInstrumentalMute(): void {
    const current = this.audioPlayer.instrumentalVolume();
    if (current > 0.01) {
      this.lastInstrumental = current;
      this.audioPlayer.setInstrumentalVolume(0);
    } else {
      this.audioPlayer.setInstrumentalVolume(this.lastInstrumental > 0.01 ? this.lastInstrumental : 1);
    }
  }

  setVocalsVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (value > 0.01) this.lastVocals = value;
    this.audioPlayer.setVocalsVolume(value);
  }

  setInstrumentalVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (value > 0.01) this.lastInstrumental = value;
    this.audioPlayer.setInstrumentalVolume(value);
  }

  setVolumeBoost(event: Event): void {
    this.audioPlayer.setVolumeBoostDb(Number((event.target as HTMLInputElement).value));
  }
}