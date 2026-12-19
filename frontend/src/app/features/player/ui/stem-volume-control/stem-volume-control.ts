import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import {
  LucideChevronDown,
  LucideGuitar,
  LucideMic,
  LucideMicVocal,
  LucideMusic,
  LucideRotateCcw,
  LucideSlidersHorizontal,
  LucideUsers,
  LucideVolumeX,
} from '@lucide/angular';

import { PopupPanel } from '../../../../shared/ui/popup-panel/popup-panel';
import { StemSplitHintPill } from '../../../../shared/ui/stem-split-hint-pill/stem-split-hint-pill';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import {
  AudioPlayerService,
  MAX_VOLUME_BOOST_DB,
  PlaybackSourceMode,
} from '../../../../core/audio/audio-player.service';
import type { InstrumentStemId } from '../../../../core/audio/audio-player.util';
import { MelodyGuideSynthService } from '../../../../core/audio/melody-guide-synth.service';
import { MicPitchService } from '../../../../core/audio/mic-pitch.service';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import {
  MIDI_GUIDE_PROGRAM_OPTIONS,
  MidiKaraokePlayerService,
} from '../../../../core/audio/midi-karaoke-player.service';
import { resolveSongMidiMelodyChannels } from '../../../../core/api/songs.service';
import { SongEditorTasksService } from '../../../../core/catalog/song-editor-tasks.service';
import { PlayerControllerService } from '../../data-access/player-controller.service';

export type MixPreset = 'karaoke' | 'guide' | 'original';
type SliderChannel =
  | 'vocals'
  | 'backing'
  | 'instrumental'
  | 'melody'
  | 'boost'
  | InstrumentStemId;

const PRESET_ORDER: readonly MixPreset[] = ['karaoke', 'guide', 'original'];

@Component({
  selector: 'app-stem-volume-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    StemSplitHintPill,
    Tooltip,
    LucideChevronDown,
    LucideGuitar,
    LucideMic,
    LucideMicVocal,
    LucideMusic,
    LucideRotateCcw,
    LucideSlidersHorizontal,
    LucideUsers,
    LucideVolumeX,
  ],
  templateUrl: './stem-volume-control.html',
  styleUrl: './stem-volume-control.scss',
})
export class StemVolumeControl {
  readonly audioPlayer = inject(AudioPlayerService);
  readonly melodyGuide = inject(MelodyGuideSynthService);
  readonly midiPlayer = inject(MidiKaraokePlayerService);
  readonly micPitch = inject(MicPitchService);
  readonly pitchGuide = inject(PitchGuideService);
  private readonly songTasks = inject(SongEditorTasksService);
  private readonly controller = inject(PlayerControllerService, { optional: true });

  readonly maxBoostDb = MAX_VOLUME_BOOST_DB;
  readonly soundFontInstruments = this.melodyGuide.instruments;
  readonly midiProgramOptions = MIDI_GUIDE_PROGRAM_OPTIONS;

  private lastVocals = 1;
  private lastBacking = 1;
  private lastInstrumental = 1;
  private preferredMelodyMode: 'manual' | 'auto' =
    this.melodyGuide.mode() === 'auto' ? 'auto' : 'manual';

  readonly draggingChannel = signal<SliderChannel | null>(null);
  readonly instrumentDrawerOpen = signal(false);
  readonly instrumentsDrawerOpen = signal(false);

  private readonly lastInstrumentStemVols = new Map<InstrumentStemId, number>();

  readonly isMidiMode = computed(
    () => (this.controller?.playbackMode() ?? this.audioPlayer.playbackMode()) === 'midi',
  );
  readonly canSwitchSource = computed(() => this.controller?.canSwitchPlaybackMode() ?? false);
  readonly switchingSource = computed(
    () => (this.controller?.switchingMode() ?? false) || this.audioPlayer.midiLoading(),
  );
  readonly switchingToMode = computed(() => this.controller?.switchingToMode() ?? null);
  readonly hasBacking = computed(() => !this.isMidiMode() && this.audioPlayer.hasBackingVocals());
  readonly showStemSplitHint = computed(
    () =>
      this.hasBacking() &&
      this.pitchGuide.showStemSplitHint() &&
      Boolean(this.controller?.currentSong()),
  );
  readonly swappingVocalStems = computed(() =>
    this.songTasks.isTaskRunning(this.controller?.currentSong(), 'swap-vocals'),
  );
  readonly instrumentStems = computed(() =>
    this.isMidiMode() ? [] : this.audioPlayer.availableInstrumentStems(),
  );
  readonly instrumentStemCustomized = computed(() => {
    const vols = this.audioPlayer.instrumentStemVolumes();
    return this.instrumentStems().some((s) => (vols[s.id] ?? 1) < 0.99);
  });
  readonly hasPlayableMelodyGuide = computed(
    () => !this.isMidiMode() && this.melodyGuide.hasGuide(),
  );
  readonly midiMelodyChannels = computed(() =>
    resolveSongMidiMelodyChannels(this.controller?.currentSong()),
  );
  readonly hasMidiMelodyChannel = computed(() => this.midiMelodyChannels().length > 0);
  readonly hasGuideMelody = computed(() =>
    this.isMidiMode() ? this.hasMidiMelodyChannel() : this.hasPlayableMelodyGuide(),
  );
  readonly showPresets = computed(() => !this.isMidiMode() || this.hasMidiMelodyChannel());

  // Studio Audio stem percentages
  readonly vocalsPercent = computed(() => Math.round(this.audioPlayer.vocalsVolume() * 100));
  readonly backingPercent = computed(() => Math.round(this.audioPlayer.backingVocalsVolume() * 100));
  readonly instrumentalPercent = computed(() =>
    Math.round(this.audioPlayer.instrumentalVolume() * 100),
  );

  // Unified Guide Melody state (single switch + Auto-duck pill)
  readonly melodyMode = this.melodyGuide.mode;
  readonly melodyEnabled = computed(() => this.melodyMode() !== 'off');
  readonly autoDuckEnabled = computed(() => this.melodyMode() === 'auto');
  readonly melodySliderValue = computed(() =>
    this.melodyEnabled() ? this.melodyGuide.volume() : 0,
  );
  readonly melodyMuted = computed(
    () => !this.melodyEnabled() || this.melodyGuide.volume() <= 0.005,
  );
  readonly melodyPercent = computed(() =>
    this.melodyEnabled() ? Math.round(this.melodyGuide.volume() * 100) : 0,
  );

  readonly melodyStatusLabel = computed(() => {
    if (!this.melodyEnabled()) return 'Off';
    if (this.melodyGuide.isDuckedBySinger()) return 'Ducked';
    return `${this.melodyPercent()}%`;
  });

  readonly autoDuckTooltip = computed(() => {
    const delay = this.melodyGuide.autoResumeDelaySec().toFixed(1);
    if (!this.autoDuckEnabled()) {
      return `Automatically ducks guide melody while you sing and fades back in after ${delay}s of silence`;
    }
    if (this.micPitch.starting()) return 'Starting microphone for Auto-duck…';
    if (this.micPitch.error()) return 'Microphone unavailable — check Mic & Voice FX';
    if (!this.micPitch.active()) return 'Auto-duck enabled · Click to start microphone';
    if (this.melodyGuide.isDuckedBySinger()) return `Ducking while singing · ${delay}s silence hold`;
    return `Auto-duck listening · ${delay}s silence hold`;
  });

  readonly needsMicStart = computed(
    () => this.autoDuckEnabled() && !this.micPitch.active() && !this.micPitch.starting(),
  );

  readonly primaryMeterFill = computed(() =>
    this.isMidiMode() ? this.melodyGuide.effectiveVolume() : this.audioPlayer.vocalsVolume(),
  );

  readonly melodyActive = computed(() => this.hasGuideMelody() && !this.melodyMuted());

  readonly instrumentOptions = computed(() =>
    this.isMidiMode() ? this.midiProgramOptions : this.soundFontInstruments,
  );

  readonly activeInstrumentLabel = computed(() => {
    if (this.isMidiMode()) {
      const prog = this.midiPlayer.melodyProgramOverride();
      return MIDI_GUIDE_PROGRAM_OPTIONS.find((opt) => opt.program === prog)?.label ?? 'Auto';
    }
    return this.melodyGuide.activeInstrumentLabel();
  });

  readonly boostRatio = computed(() =>
    Math.max(0, Math.min(1, this.audioPlayer.volumeBoostDb() / this.maxBoostDb)),
  );

  readonly activePreset = computed<MixPreset | null>(() => {
    const i = this.audioPlayer.instrumentalVolume();
    if (i < 0.95) return null;

    if (this.isMidiMode()) {
      if (!this.hasMidiMelodyChannel()) return null;
      const m = this.melodyEnabled() ? this.melodyGuide.volume() : 0;
      if (m <= 0.02) return 'karaoke';
      if (Math.abs(m - 0.35) <= 0.06) return 'guide';
      if (m >= 0.95) return 'original';
      return null;
    }

    const v = this.audioPlayer.vocalsVolume();
    const b = this.audioPlayer.backingVocalsVolume();
    const backingFull = !this.hasBacking() || b >= 0.95;
    if (!backingFull) return null;
    if (v <= 0.02) return 'karaoke';
    if (Math.abs(v - 0.25) <= 0.06) return 'guide';
    if (v >= 0.95) return 'original';
    return null;
  });

  readonly activePresetIndex = computed(() => {
    const active = this.activePreset();
    return active ? PRESET_ORDER.indexOf(active) : -1;
  });

  readonly triggerTooltip = computed(() => {
    if (this.isMidiMode()) {
      const modeTag =
        this.autoDuckEnabled()
          ? this.melodyGuide.isDuckedBySinger()
            ? ' (Auto · Ducked)'
            : ' (Auto)'
          : '';
      const chCount = this.midiMelodyChannels().length;
      const layerTag = chCount > 1 ? ` (${chCount} ch)` : '';
      const melLabel =
        chCount > 0 ? `Melody${layerTag} ${this.melodyPercent()}%${modeTag} · ` : '';
      return `MIDI mix · ${melLabel}Backing ${this.instrumentalPercent()}%`;
    }
    const parts: string[] = ['Audio mix'];
    if (this.hasBacking()) {
      parts.push(`Lead ${this.vocalsPercent()}%`, `Backing ${this.backingPercent()}%`);
    } else {
      parts.push(`Vocals ${this.vocalsPercent()}%`);
    }
    if (this.hasPlayableMelodyGuide() && !this.melodyMuted()) {
      const modeTag =
        this.autoDuckEnabled()
          ? this.melodyGuide.isDuckedBySinger()
            ? ' Auto · Ducked'
            : ' Auto'
          : '';
      parts.push(`Guide ${this.melodyPercent()}%${modeTag}`);
    }
    return parts.join(' · ');
  });

  selectSourceMode(mode: PlaybackSourceMode): void {
    if (!this.controller || this.switchingSource()) return;
    void this.controller.setPlaybackMode(mode);
  }

  setMelodyEnabled(enabled: boolean): void {
    this.draggingChannel.set(null);
    if (enabled) {
      if (this.melodyGuide.volume() <= 0.02) {
        this.melodyGuide.setVolume(0.75);
      }
      this.melodyGuide.setMode(this.preferredMelodyMode);
    } else {
      const cur = this.melodyMode();
      if (cur === 'auto' || cur === 'manual') {
        this.preferredMelodyMode = cur;
      }
      this.instrumentDrawerOpen.set(false);
      this.melodyGuide.setMode('off');
    }
  }

  toggleAutoDuck(): void {
    this.draggingChannel.set(null);
    if (this.autoDuckEnabled()) {
      if (this.needsMicStart()) {
        void this.micPitch.start();
        return;
      }
      this.preferredMelodyMode = 'manual';
      this.melodyGuide.setMode('manual');
    } else {
      this.preferredMelodyMode = 'auto';
      this.melodyGuide.setMode('auto');
      if (!this.micPitch.active() && !this.micPitch.starting()) {
        void this.micPitch.start();
      }
    }
  }

  toggleInstrumentDrawer(): void {
    this.instrumentDrawerOpen.update((open) => !open);
  }

  isInstrumentSelected(program: number | null): boolean {
    return this.isMidiMode()
      ? this.midiPlayer.melodyProgramOverride() === program
      : this.melodyGuide.program() === program;
  }

  selectMelodyInstrument(program: number | null): void {
    if (this.isMidiMode()) {
      this.midiPlayer.setMelodyProgramOverride(program);
    } else {
      this.melodyGuide.setProgram(program);
    }
  }

  applyPreset(preset: MixPreset): void {
    this.draggingChannel.set(null);
    if (this.isMidiMode()) {
      this.audioPlayer.setInstrumentalVolume(1);
      if (!this.hasMidiMelodyChannel()) return;
      if (preset === 'karaoke') {
        this.setMelodyEnabled(false);
      } else if (preset === 'guide') {
        this.melodyGuide.setVolume(0.35);
        if (!this.melodyEnabled()) this.melodyGuide.setMode(this.preferredMelodyMode);
      } else {
        this.melodyGuide.setVolume(1);
        if (!this.melodyEnabled()) this.melodyGuide.setMode('manual');
      }
      return;
    }

    if (preset === 'karaoke') {
      this.audioPlayer.setVocalsVolume(0);
    } else if (preset === 'guide') {
      this.audioPlayer.setVocalsVolume(0.25);
    } else {
      this.audioPlayer.setVocalsVolume(1);
    }
    if (this.hasBacking()) this.audioPlayer.setBackingVocalsVolume(1);
    this.audioPlayer.setInstrumentalVolume(1);
  }

  startDrag(channel: SliderChannel): void {
    this.draggingChannel.set(channel);
  }

  endDrag(channel: SliderChannel): void {
    if (this.draggingChannel() === channel) {
      this.draggingChannel.set(null);
    }
  }

  toggleVocalsMute(): void {
    this.draggingChannel.set(null);
    const current = this.audioPlayer.vocalsVolume();
    if (current > 0.01) {
      this.lastVocals = current;
      this.audioPlayer.setVocalsVolume(0);
    } else {
      this.audioPlayer.setVocalsVolume(this.lastVocals > 0.01 ? this.lastVocals : 1);
    }
  }

  toggleBackingMute(): void {
    this.draggingChannel.set(null);
    const current = this.audioPlayer.backingVocalsVolume();
    if (current > 0.01) {
      this.lastBacking = current;
      this.audioPlayer.setBackingVocalsVolume(0);
    } else {
      this.audioPlayer.setBackingVocalsVolume(this.lastBacking > 0.01 ? this.lastBacking : 1);
    }
  }

  toggleInstrumentalMute(): void {
    this.draggingChannel.set(null);
    const current = this.audioPlayer.instrumentalVolume();
    if (current > 0.01) {
      this.lastInstrumental = current;
      this.audioPlayer.setInstrumentalVolume(0);
    } else {
      this.audioPlayer.setInstrumentalVolume(
        this.lastInstrumental > 0.01 ? this.lastInstrumental : 1,
      );
    }
  }

  setVocalsVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (value > 0.01) this.lastVocals = value;
    this.audioPlayer.setVocalsVolume(value);
  }

  setBackingVocalsVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (value > 0.01) this.lastBacking = value;
    this.audioPlayer.setBackingVocalsVolume(value);
  }

  setInstrumentalVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (value > 0.01) this.lastInstrumental = value;
    this.audioPlayer.setInstrumentalVolume(value);
  }

  toggleInstrumentsDrawer(): void {
    this.instrumentsDrawerOpen.update((open) => !open);
  }

  instrumentStemVolume(id: InstrumentStemId): number {
    return this.audioPlayer.instrumentStemVolumes()[id] ?? 1;
  }

  instrumentStemPercent(id: InstrumentStemId): number {
    return Math.round(this.instrumentStemVolume(id) * 100);
  }

  toggleInstrumentStemMute(id: InstrumentStemId): void {
    this.draggingChannel.set(null);
    const cur = this.instrumentStemVolume(id);
    if (cur > 0.01) {
      this.lastInstrumentStemVols.set(id, cur);
      this.audioPlayer.setInstrumentStemVolume(id, 0);
    } else {
      const prev = this.lastInstrumentStemVols.get(id) ?? 1;
      this.audioPlayer.setInstrumentStemVolume(id, prev > 0.01 ? prev : 1);
    }
  }

  setInstrumentStemVolume(id: InstrumentStemId, event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (value > 0.01) this.lastInstrumentStemVols.set(id, value);
    this.audioPlayer.setInstrumentStemVolume(id, value);
  }

  resetInstrumentStems(): void {
    this.draggingChannel.set(null);
    this.audioPlayer.resetInstrumentStems();
  }

  setMelodyVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.melodyGuide.setVolume(value);
    if (value > 0.01 && !this.melodyEnabled()) {
      this.melodyGuide.setMode(this.preferredMelodyMode);
    }
  }

  setVolumeBoost(event: Event): void {
    this.audioPlayer.setVolumeBoostDb(Number((event.target as HTMLInputElement).value));
  }

  resetBoost(): void {
    this.draggingChannel.set(null);
    this.audioPlayer.setVolumeBoostDb(0);
  }

  swapVocalStemsFromHint(): void {
    const song = this.controller?.currentSong();
    if (!song || this.swappingVocalStems()) return;
    void this.songTasks.swapVocalStems(song);
  }

  keepBackingUnmutedFromHint(): void {
    const song = this.controller?.currentSong();
    if (!song) return;
    this.pitchGuide.keepBackingUnmutedForSong(song);
  }

  dismissStemSplitHint(): void {
    const song = this.controller?.currentSong();
    if (!song) return;
    this.pitchGuide.dismissStemSplitHint(song);
  }
}