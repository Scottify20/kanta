import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import {
  LucideAudioWaveform,
  LucideCircleDot,
  LucideEyeOff,
  LucideMic,
  LucideMicOff,
  LucideMinus,
  LucidePlus,
  LucideRepeat,
  LucideTarget,
} from '@lucide/angular';

import type { PitchGuideMode, ScoringDifficulty } from '../../../../core/api/settings.models';
import { AudioPlayerService } from '../../../../core/audio/audio-player.service';
import { MicPitchService } from '../../../../core/audio/mic-pitch.service';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import { PitchScoringService } from '../../../../core/audio/pitch-scoring.service';
import { shiftedKeyLabel } from '../../../../core/audio/pitch-guide.util';
import { PracticeLoopService } from '../../../../core/playback/practice-loop.service';
import { ShortcutsService } from '../../../../core/shell/shortcuts.service';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { PopupPanel } from '../../../../shared/ui/popup-panel/popup-panel';

interface PitchGuideModeOption {
  id: PitchGuideMode;
  label: string;
  shortLabel: string;
  description: string;
}

const MODE_OPTIONS: readonly PitchGuideModeOption[] = [
  {
    id: 'ribbon',
    label: 'Ribbon',
    shortLabel: 'Ribbon',
    description: 'Docked glass pitch lane with timed words',
  },
  {
    id: 'dot',
    label: 'Pitch Dot',
    shortLabel: 'Dot',
    description: 'Minimal tuning dot beside active line',
  },
  {
    id: 'practice',
    label: 'Practice Studio',
    shortLabel: 'Practice',
    description: 'Note labels, cents drift & A–B looping',
  },
  {
    id: 'off',
    label: 'Off',
    shortLabel: 'Off',
    description: 'Lyrics only with zero overhead',
  },
];

const DIFFICULTY_OPTIONS: readonly {
  id: ScoringDifficulty;
  label: string;
  hint: string;
}[] = [
  { id: 'casual', label: 'Casual', hint: '±1.0 st · Octave OK' },
  { id: 'standard', label: 'Standard', hint: '±0.5 st · Balanced' },
  { id: 'studio', label: 'Studio', hint: '±0.25 st · Strict unison' },
];

@Component({
  selector: 'app-pitch-guide-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    Tooltip,
    LucideAudioWaveform,
    LucideCircleDot,
    LucideEyeOff,
    LucideMic,
    LucideMicOff,
    LucideMinus,
    LucidePlus,
    LucideRepeat,
    LucideTarget,
  ],
  templateUrl: './pitch-guide-control.html',
  styleUrl: './pitch-guide-control.scss',
})
export class PitchGuideControl {
  readonly pitchGuide = inject(PitchGuideService);
  readonly pitchScoring = inject(PitchScoringService);
  readonly practiceLoop = inject(PracticeLoopService);
  readonly micPitch = inject(MicPitchService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly shortcuts = inject(ShortcutsService);

  readonly options = MODE_OPTIONS;
  readonly difficultyOptions = DIFFICULTY_OPTIONS;

  readonly activeDifficultyHint = computed(
    () =>
      DIFFICULTY_OPTIONS.find((opt) => opt.id === this.pitchScoring.difficulty())?.hint ??
      DIFFICULTY_OPTIONS[0].hint,
  );

  readonly shortcutLabel = computed(() => this.shortcuts.labelFor('cycle-pitch-guide') || 'P');

  readonly activeOption = computed(
    () => MODE_OPTIONS.find((opt) => opt.id === this.pitchGuide.mode()) ?? MODE_OPTIONS[0],
  );

  readonly triggerTooltip = computed(
    () => `Pitch guide: ${this.activeOption().label} (${this.shortcutLabel()})`,
  );

  readonly tierBadge = computed(() => {
    const g = this.pitchGuide.guide();
    if (!g) {
      if (this.pitchGuide.status() === 'deferred') return 'Deferred';
      if (this.pitchGuide.status() === 'loading') return 'Loading…';
      return null;
    }
    const tier = g.payload.tier;
    if (tier === 1) return 'MIDI ref';
    if (tier === 2) return 'Lead vocal';
    if (tier === 3) return 'Vocal mix';
    return 'Key guide';
  });

  readonly keyLabel = computed(() => {
    const g = this.pitchGuide.guide();
    if (!g) return null;
    return shiftedKeyLabel(
      g.payload.key_tonic,
      g.payload.key_mode,
      this.audioPlayer.effectiveSemitones(),
    );
  });

  readonly micStatusText = computed(() => {
    if (!this.micPitch.active()) return 'Mic off';
    if (this.micPitch.muted()) return 'Mic muted';
    const ms = this.micPitch.getMonitoringInputLatencyMs();
    return `Aligned · ${ms} ms`;
  });

  readonly ribbonScalePct = computed(() => Math.round(this.pitchGuide.ribbonScale() * 100));

  readonly syncOffsetLabel = computed(() => {
    const ms = this.micPitch.pitchSyncOffsetMs();
    return ms > 0 ? `+${ms} ms` : `${ms} ms`;
  });

  onSyncOffsetInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.micPitch.setPitchSyncOffsetMs(value);
  }

  nudgeSyncOffset(delta: number): void {
    this.micPitch.setPitchSyncOffsetMs(this.micPitch.pitchSyncOffsetMs() + delta);
  }

  resetSyncOffset(): void {
    this.micPitch.setPitchSyncOffsetMs(0);
  }

  selectMode(mode: PitchGuideMode): void {
    this.pitchGuide.setMode(mode);
  }

  onRibbonScaleInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.pitchGuide.setRibbonScale(value);
  }

  nudgeRibbonScale(delta: number): void {
    this.pitchGuide.setRibbonScale(this.pitchGuide.ribbonScale() + delta);
  }

  resetRibbonScale(): void {
    this.pitchGuide.setRibbonScale(1);
  }

  setShowRibbonWords(show: boolean): void {
    this.pitchGuide.setShowRibbonWords(show);
  }

  setFocusMode(focus: boolean): void {
    this.pitchGuide.setFocusMode(focus);
  }

  toggleMic(): void {
    this.micPitch.toggleMute(false);
  }

  toggleLoop(): void {
    this.practiceLoop.toggleLoop(
      this.audioPlayer.getLiveCurrentTime(),
      this.audioPlayer.duration(),
    );
  }

  cycleCountIn(): void {
    this.practiceLoop.cycleCountIn();
  }

  setScoringEnabled(enabled: boolean): void {
    this.pitchScoring.setScoringEnabled(enabled);
  }

  setDifficulty(diff: ScoringDifficulty): void {
    this.pitchScoring.setDifficulty(diff);
  }

  setStrictUnison(strict: boolean): void {
    this.pitchScoring.setStrictUnison(strict);
  }
}
