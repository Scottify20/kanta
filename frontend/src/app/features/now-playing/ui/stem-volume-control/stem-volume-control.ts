import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import {
  LucideChevronDown,
  LucideGuitar,
  LucideMicVocal,
  LucideMusic,
  LucideSlidersHorizontal,
  LucideUsers,
  LucideVolumeX,
} from '@lucide/angular';

import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import {
  AudioPlayerService,
  MAX_VOLUME_BOOST_DB,
  PlaybackSourceMode,
} from '../../../../shared/services/audio-player.service';
import {
  MelodyGuideMode,
  MelodyGuideSynthService,
} from '../../../../shared/services/melody-guide-synth.service';
import { MicPitchService } from '../../../../shared/services/mic-pitch.service';
import {
  MIDI_GUIDE_PROGRAM_OPTIONS,
  MidiKaraokePlayerService,
} from '../../../../shared/services/midi-karaoke-player.service';
import { resolveSongMidiMelodyChannels } from '../../../../shared/services/songs.service';
import { NowPlayingControllerService } from '../../data-access/now-playing-controller.service';

export type MixPreset = 'karaoke' | 'guide' | 'original';
type SliderChannel = 'vocals' | 'backing' | 'instrumental' | 'melody' | 'boost';

const PRESET_ORDER: readonly MixPreset[] = ['karaoke', 'guide', 'original'];

const MELODY_MODE_OPTIONS: readonly { id: MelodyGuideMode; label: string; tip: string }[] = [
  { id: 'off', label: 'Off', tip: 'Mute guide melody' },
  { id: 'manual', label: 'Manual', tip: 'Always play guide melody at slider volume' },
  {
    id: 'auto',
    label: 'Auto',
    tip: 'Smoothly ducks guide melody while singing and returns after silence hold',
  },
];

@Component({
  selector: 'app-stem-volume-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    Tooltip,
    LucideChevronDown,
    LucideGuitar,
    LucideMicVocal,
    LucideMusic,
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
  private readonly controller = inject(NowPlayingControllerService, { optional: true });

  readonly maxBoostDb = MAX_VOLUME_BOOST_DB;
  readonly melodyModes = MELODY_MODE_OPTIONS;
  readonly soundFontInstruments = this.melodyGuide.instruments;
  readonly midiProgramOptions = MIDI_GUIDE_PROGRAM_OPTIONS;

  private lastVocals = 1;
  private lastBacking = 1;
  private lastInstrumental = 1;

  readonly draggingChannel = signal<SliderChannel | null>(null);
  readonly melodyOptionsOpen = signal(false);
  readonly midiOptionsOpen = signal(false);

  readonly isMidiMode = computed(
    () => (this.controller?.playbackMode() ?? this.audioPlayer.playbackMode()) === 'midi',
  );
  readonly canSwitchSource = computed(() => this.controller?.canSwitchPlaybackMode() ?? false);
  readonly switchingSource = computed(
    () => (this.controller?.switchingMode() ?? false) || this.audioPlayer.midiLoading(),
  );
  readonly switchingToMode = computed(() => this.controller?.switchingToMode() ?? null);
  readonly hasBacking = computed(() => !this.isMidiMode() && this.audioPlayer.hasBackingVocals());
  readonly hasPlayableMelodyGuide = computed(
    () => !this.isMidiMode() && this.melodyGuide.hasGuide(),
  );
  readonly midiMelodyChannels = computed(() =>
    resolveSongMidiMelodyChannels(this.controller?.currentSong()),
  );
  readonly hasMidiMelodyChannel = computed(() => this.midiMelodyChannels().length > 0);
  readonly showPresets = computed(() => !this.isMidiMode() || this.hasMidiMelodyChannel());

  // Studio Audio stem percentages
  readonly vocalsPercent = computed(() => Math.round(this.audioPlayer.vocalsVolume() * 100));
  readonly backingPercent = computed(() => Math.round(this.audioPlayer.backingVocalsVolume() * 100));
  readonly instrumentalPercent = computed(() =>
    Math.round(this.audioPlayer.instrumentalVolume() * 100),
  );

  // Unified Guide Melody state synced across both Studio Audio & Karaoke MIDI
  readonly melodyMode = this.melodyGuide.mode;
  readonly melodySliderValue = computed(() =>
    this.melodyMode() === 'off' ? 0 : this.melodyGuide.volume(),
  );
  readonly melodyMuted = computed(
    () => this.melodyMode() === 'off' || this.melodyGuide.volume() <= 0.005,
  );
  readonly melodyPercent = computed(() =>
    this.melodyMode() === 'off' ? 0 : Math.round(this.melodyGuide.volume() * 100),
  );
  readonly activeMelodyModeIndex = computed(() => {
    const idx = MELODY_MODE_OPTIONS.findIndex((item) => item.id === this.melodyMode());
    return idx >= 0 ? idx : 0;
  });

  readonly autoGuideHint = computed(() => {
    const delay = this.melodyGuide.autoResumeDelaySec().toFixed(1);
    if (this.micPitch.starting()) return 'Starting mic…';
    if (this.micPitch.error()) return 'Mic unavailable — configure in Mic & FX';
    if (!this.micPitch.active()) return 'Mic paused — configure in Mic & FX';
    if (this.melodyGuide.isDuckedBySinger()) return `Ducked while singing · ${delay}s hold`;
    return `Listening · ${delay}s silence hold`;
  });

  readonly primaryMeterFill = computed(() =>
    this.isMidiMode() ? this.melodyGuide.effectiveVolume() : this.audioPlayer.vocalsVolume(),
  );

  readonly melodyActive = computed(
    () =>
      (this.hasPlayableMelodyGuide() && !this.melodyMuted()) ||
      (this.isMidiMode() && this.hasMidiMelodyChannel() && !this.melodyMuted()),
  );

  readonly activeMidiInstrumentLabel = computed(() => {
    const prog = this.midiPlayer.melodyProgramOverride();
    return MIDI_GUIDE_PROGRAM_OPTIONS.find((opt) => opt.program === prog)?.label ?? 'Auto (MIDI)';
  });

  readonly boostRatio = computed(() =>
    Math.max(0, Math.min(1, this.audioPlayer.volumeBoostDb() / this.maxBoostDb)),
  );

  readonly activePreset = computed<MixPreset | null>(() => {
    const i = this.audioPlayer.instrumentalVolume();
    if (i < 0.95) return null;

    if (this.isMidiMode()) {
      if (!this.hasMidiMelodyChannel()) return null;
      const m = this.melodyMode() === 'off' ? 0 : this.melodyGuide.volume();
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
        this.melodyMode() === 'auto'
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
        this.melodyMode() === 'auto'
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

  setMelodyMode(mode: MelodyGuideMode): void {
    this.draggingChannel.set(null);
    this.melodyGuide.setMode(mode);
  }

  enableAutoMic(): void {
    if (!this.micPitch.active() && !this.micPitch.starting()) {
      void this.micPitch.start();
    }
  }

  setStudioMelodyInstrument(program: number): void {
    this.melodyGuide.setProgram(program);
  }

  setMidiMelodyInstrument(program: number | null): void {
    this.midiPlayer.setMelodyProgramOverride(program);
  }

  applyPreset(preset: MixPreset): void {
    this.draggingChannel.set(null);
    if (this.isMidiMode()) {
      this.audioPlayer.setInstrumentalVolume(1);
      if (!this.hasMidiMelodyChannel()) return;
      if (preset === 'karaoke') {
        this.melodyGuide.setMode('off');
      } else if (preset === 'guide') {
        this.melodyGuide.setVolume(0.35);
        if (this.melodyMode() === 'off') this.melodyGuide.setMode('manual');
      } else {
        this.melodyGuide.setVolume(1);
        if (this.melodyMode() === 'off') this.melodyGuide.setMode('manual');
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

  toggleMelodyOptions(): void {
    this.melodyOptionsOpen.update((open) => !open);
  }

  toggleMidiOptions(): void {
    this.midiOptionsOpen.update((open) => !open);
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

  toggleMelodyMute(): void {
    this.draggingChannel.set(null);
    this.melodyGuide.toggleMute();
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

  setMelodyVolume(event: Event): void {
    this.melodyGuide.setVolume(Number((event.target as HTMLInputElement).value));
  }

  setVolumeBoost(event: Event): void {
    this.audioPlayer.setVolumeBoostDb(Number((event.target as HTMLInputElement).value));
  }

  resetBoost(): void {
    this.draggingChannel.set(null);
    this.audioPlayer.setVolumeBoostDb(0);
  }
}