import { Injectable, computed, effect, inject, untracked } from '@angular/core';

import { AudioPlayerService } from './audio-player.service';
import { MicPitchService } from './mic-pitch.service';
import { PartySessionService, ProfileVoiceType, UserProfile } from '../party/party-session.service';

export type VocalPocketPresetId = 'off' | 'light' | 'clear' | 'stage';

export interface VocalPocketPreset {
  id: VocalPocketPresetId;
  label: string;
  depth: number;
  tip: string;
}

export const VOCAL_POCKET_PRESETS: readonly VocalPocketPreset[] = [
  { id: 'off', label: 'Off', depth: 0, tip: 'Leave accompaniment untouched' },
  { id: 'light', label: 'Subtle', depth: 0.35, tip: 'Light vocal pocket for acoustic tracks' },
  { id: 'clear', label: 'Clear', depth: 0.65, tip: 'Balanced vocal carve for dense pop & rock mixes' },
  { id: 'stage', label: 'Stage', depth: 1.0, tip: 'Maximum vocal clarity for loud speaker setups' },
];

const DEFAULT_BODY_POCKET_HZ = 340;

const VOICE_TYPE_POCKET_HZ: Record<ProfileVoiceType, number | null> = {
  Bass: 245,
  Baritone: 290,
  Tenor: 375,
  Alto: 415,
  'Mezzo-Soprano': 485,
  Soprano: 560,
  Uncalibrated: null,
};

function computeSingerBodyPocketHz(singer: UserProfile | null): number | null {
  if (!singer) return null;
  if (
    typeof singer.tessituraMinHz === 'number' &&
    typeof singer.tessituraMaxHz === 'number' &&
    singer.tessituraMinHz > 50 &&
    singer.tessituraMaxHz > singer.tessituraMinHz
  ) {
    const geo = Math.sqrt(singer.tessituraMinHz * singer.tessituraMaxHz);
    return Math.round(Math.max(220, Math.min(620, geo * 1.65)));
  }
  if (
    typeof singer.minHz === 'number' &&
    typeof singer.maxHz === 'number' &&
    singer.minHz > 50 &&
    singer.maxHz > singer.minHz
  ) {
    const geo = Math.sqrt(singer.minHz * singer.maxHz);
    return Math.round(Math.max(220, Math.min(620, geo * 1.55)));
  }
  return VOICE_TYPE_POCKET_HZ[singer.voiceType] ?? null;
}

/**
 * Coordinates the Range-Aware Dynamic Vocal Pocket across AudioPlayerService,
 * MicPitchService, and PartySessionService without introducing circular DI.
 */
@Injectable({ providedIn: 'root' })
export class VocalPocketService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly micPitch = inject(MicPitchService);
  private readonly party = inject(PartySessionService);

  readonly presets = VOCAL_POCKET_PRESETS;
  readonly depth = this.audioPlayer.vocalPocketDepth;
  readonly dynamic = this.audioPlayer.vocalPocketDynamic;
  readonly engaged = this.audioPlayer.vocalPocketEngaged;

  readonly depthPercent = computed(() => Math.round(this.depth() * 100));

  readonly targetInfo = computed<{ centerHz: number; label: string }>(() => {
    const primary = this.party.currentSinger();
    const duet = this.party.currentDuetSinger();
    const hzA = computeSingerBodyPocketHz(primary);
    const hzB = computeSingerBodyPocketHz(duet);

    if (hzA !== null && hzB !== null) {
      const mid = Math.round(Math.sqrt(hzA * hzB));
      return { centerHz: mid, label: `Duet · ${mid} Hz + 2.8 kHz` };
    }
    if (hzA !== null && primary) {
      const voiceTag =
        primary.voiceType !== 'Uncalibrated' ? primary.voiceType : primary.name;
      return { centerHz: hzA, label: `${voiceTag} · ${hzA} Hz + 2.8 kHz` };
    }
    return {
      centerHz: DEFAULT_BODY_POCKET_HZ,
      label: `Universal · ${DEFAULT_BODY_POCKET_HZ} Hz + 2.8 kHz`,
    };
  });

  readonly centerHz = computed(() => this.targetInfo().centerHz);

  readonly statusText = computed(() => {
    if (this.depth() <= 0.005) return 'Off';
    const micReady = this.micPitch.active() && !this.micPitch.muted();
    const base = this.targetInfo().label;
    if (!this.dynamic()) return `Always on · ${base}`;
    if (!micReady) return `Steady (mic off) · ${base}`;
    return this.micPitch.isSinging() ? `Carving live · ${base}` : `Dynamic standby · ${base}`;
  });

  readonly activePreset = computed<VocalPocketPresetId | null>(() => {
    const d = this.depth();
    if (d <= 0.01) return 'off';
    if (Math.abs(d - 0.35) <= 0.04) return 'light';
    if (Math.abs(d - 0.65) <= 0.04) return 'clear';
    if (d >= 0.96) return 'stage';
    return null;
  });

  constructor() {
    effect(() => {
      const centerHz = this.targetInfo().centerHz;
      const micReady = this.micPitch.active() && !this.micPitch.muted();
      const singing = micReady && this.micPitch.isSinging();

      untracked(() => {
        this.audioPlayer.setVocalPocketTarget(centerHz, singing, micReady);
      });
    });
  }

  setDepth(depth: number): void {
    this.audioPlayer.setVocalPocketDepth(depth);
  }

  setDynamic(enabled: boolean): void {
    this.audioPlayer.setVocalPocketDynamic(enabled);
  }

  applyPreset(id: VocalPocketPresetId): void {
    const preset = VOCAL_POCKET_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    this.audioPlayer.setVocalPocketDepth(preset.depth);
  }
}