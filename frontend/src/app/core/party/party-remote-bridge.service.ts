import {
  DestroyRef,
  Injectable,
  NgZone,
  effect,
  inject,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AudioPlayerService,
  clampSemitoneShift,
  clampVolumeBoostDb,
} from '../audio/audio-player.service';
import type { InstrumentStemId } from '../audio/audio-player.util';
import { MelodyGuideSynthService } from '../audio/melody-guide-synth.service';
import { MicPitchService } from '../audio/mic-pitch.service';
import { PitchGuideService } from '../audio/pitch-guide.service';
import { PitchScoringService } from '../audio/pitch-scoring.service';
import type { PitchGuideMode, ScoringDifficulty } from '../api/settings.models';
import { VocalPocketService } from '../audio/vocal-pocket.service';
import { VocalTimbreService } from '../audio/vocal-timbre.service';
import { VoiceFxEngineService, VoiceFxPresetId } from '../audio/voice-fx-engine.service';
import {
  SongsService,
  resolveSongMidiMelodyChannels,
  songArtist,
  songTitle,
} from '../api/songs.service';
import { songCover } from '../catalog/catalog.service';
import { LyricsColorMode, LyricsColorService } from '../playback/lyrics-color.service';
import { LyricsDisplayService } from '../playback/lyrics-display.service';
import { LyricsSizeService } from '../playback/lyrics-size.service';
import { PlaybackActions, findPlaybackStems } from '../playback/playback-actions.service';
import type { VocalTimbreMode } from '../playback/playback-settings.service';
import { PlaybackTransportService } from '../playback/playback-transport.service';
import { LayoutService } from '../shell/layout.service';
import { ToastCategory, ToastIconName, ToastService } from '../shell/toast.service';
import { PartySessionService } from './party-session.service';
import { PartyRemoteService } from './party-remote.service';
import { HostNowPlayingPayload, RemoteHostCommand, RemoteScoreRecap } from './party-remote.models';

const PROGRESS_HEARTBEAT_MS = 2500;
const DISCRETE_PUSH_COALESCE_MS = 40;
const STUDIO_GUIDE_DEFAULT_VOLUME = 0.25;
const MIDI_GUIDE_DEFAULT_VOLUME = 0.35;

function numPayload(payload: Record<string, unknown> | undefined, key: string): number | null {
  const val = payload?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
}

export interface RemoteCommandExecutorDeps {
  isPlaying: () => boolean;
  hasMedia: () => boolean;
  hasCurrentSong: () => boolean;
  durationSeconds?: () => number;
  togglePlayback: () => Promise<void>;
  playCurrentSong: () => void;
  playFirstQueued?: () => Promise<boolean>;
  hasNext?: () => boolean;
  playNext: () => Promise<void>;
  willRestartOnPrevious?: () => boolean;
  playPrevious?: () => Promise<void>;
  seek?: (seconds: number) => void;
  semitoneShift: () => number;
  setSemitoneShift: (st: number) => Promise<void>;
  canAdjustTempo?: () => boolean;
  tempo?: () => number;
  minTempo?: () => number;
  maxTempo?: () => number;
  setTempo?: (t: number) => Promise<void>;
  playbackMode: () => 'audio' | 'midi';
  canSwitchPlaybackMode?: () => boolean;
  setPlaybackMode?: (mode: 'audio' | 'midi') => Promise<void>;
  vocalsVolume: () => number;
  setVocalsVolume: (v: number) => void;
  backingVocalsVolume?: () => number;
  setBackingVocalsVolume?: (v: number) => void;
  instrumentalVolume?: () => number;
  setInstrumentalVolume?: (v: number) => void;
  setVolumeBoostDb?: (db: number) => void;
  setVocalPocketDepth?: (depth: number) => void;
  hasMidiMelodyChannel: () => boolean;
  hasGuideMelody?: () => boolean;
  melodyGuideMode: () => 'off' | 'manual' | 'auto';
  setMelodyGuideMode: (mode: 'off' | 'manual' | 'auto') => void;
  melodyGuideVolume: () => number;
  setMelodyGuideVolume: (v: number) => void;
  melodyAutoDuckFloor?: () => number;
  setMelodyAutoDuckFloor?: (floor: number) => void;
  setVocalTimbreMode?: (mode: VocalTimbreMode) => void;
  setVocalFormantSemitones?: (st: number) => void;
  micActive: () => boolean;
  micMuted: () => boolean;
  setMicMuted: (muted: boolean) => void;
  micMonitorEnabled?: () => boolean;
  setMicMonitorEnabled?: (enabled: boolean) => Promise<void> | void;
  setMicMonitorVolume?: (v: number) => void;
  voiceFxEnabled?: () => boolean;
  setVoiceFxEnabled?: (enabled: boolean) => void;
  voiceFxAutoFollow?: () => boolean;
  setVoiceFxAutoFollow?: (enabled: boolean) => void;
  setVoiceFxPreset?: (preset: VoiceFxPresetId) => void;
  setInstrumentStemVolume?: (id: InstrumentStemId, v: number) => void;
  lyricsDisplayMode?: () => 'original' | 'transliteration';
  setLyricsDisplayMode?: (mode: 'original' | 'transliteration') => void;
  lyricsColorMode?: () => LyricsColorMode;
  setLyricsColorMode?: (mode: LyricsColorMode) => void;
  lyricsScale?: () => number;
  setLyricsScale?: (scale: number) => void;
  pitchGuideMode?: () => PitchGuideMode;
  setPitchGuideMode?: (mode: PitchGuideMode) => void;
  scoringEnabled?: () => boolean;
  setScoringEnabled?: (enabled: boolean) => void;
  dismissRecap?: (advanceNext: boolean) => void;
  toggleRecapCountdownPause?: () => void;
  hostUiScale?: () => number;
  setHostUiScale?: (scale: number) => void;
  roundRobinEnabled?: () => boolean;
  setRoundRobinEnabled?: (enabled: boolean) => void;
  reorderRoundRobin?: () => Promise<void> | void;
  autoAdjustKey?: () => boolean;
  setAutoAdjustKey?: (enabled: boolean) => void;
}

export interface RemoteCommandExecutionOutcome {
  executed: boolean;
  toastText: string | null;
  toastIcon: ToastIconName;
  accentColor: string;
  slotKey?: string;
  toastCategory?: ToastCategory;
}

export function remoteCommandToastCategory(action: string): ToastCategory {
  if (
    action === 'play_pause' ||
    action === 'skip' ||
    action === 'previous' ||
    action === 'seek' ||
    action === 'playback_mode_set' ||
    action.startsWith('key_') ||
    action.startsWith('tempo_') ||
    action.startsWith('guide_') ||
    action.startsWith('melody_')
  ) {
    return 'remote-playback';
  }
  if (
    action.startsWith('lyrics_') ||
    action.startsWith('party_') ||
    action.startsWith('pitch_guide_') ||
    action.startsWith('scoring_') ||
    action.startsWith('recap_') ||
    action === 'host_ui_scale_set'
  ) {
    return 'remote-party';
  }
  return 'remote-mix';
}

/**
 * Pure, unit-testable command execution router bridging permitted Remote actions to host playback/audio state.
 */
export async function executeRemotePlaybackCommand(
  cmd: RemoteHostCommand,
  deps: RemoteCommandExecutorDeps,
  state: { lastStudioGuideVolume: number },
  onImmediateToast?: (outcome: RemoteCommandExecutionOutcome) => void,
): Promise<RemoteCommandExecutionOutcome> {
  const actor = (cmd.actor_name || 'Guest').trim() || 'Guest';
  const payload = cmd.payload ?? {};
  const emitNow = (outcome: RemoteCommandExecutionOutcome): RemoteCommandExecutionOutcome => {
    if (outcome.executed && outcome.toastText && onImmediateToast) {
      onImmediateToast(outcome);
    }
    return outcome;
  };

  switch (cmd.action) {
    case 'play_pause': {
      if (deps.hasMedia()) {
        const wasPlaying = deps.isPlaying();
        const outcome: RemoteCommandExecutionOutcome = {
          executed: true,
          toastText: wasPlaying ? `${actor} paused playback` : `${actor} resumed playback`,
          toastIcon: 'disc',
          accentColor: '#6fd3e3',
          slotKey: 'party-remote-transport',
        };
        emitNow(outcome);
        await deps.togglePlayback();
        return outcome;
      }
      if (deps.hasCurrentSong()) {
        const outcome: RemoteCommandExecutionOutcome = {
          executed: true,
          toastText: `${actor} started playback`,
          toastIcon: 'disc',
          accentColor: '#6fd3e3',
          slotKey: 'party-remote-transport',
        };
        emitNow(outcome);
        deps.playCurrentSong();
        return outcome;
      }
      if (deps.playFirstQueued && (await deps.playFirstQueued())) {
        return {
          executed: true,
          toastText: `${actor} started playback`,
          toastIcon: 'disc',
          accentColor: '#6fd3e3',
          slotKey: 'party-remote-transport',
        };
      }
      return { executed: false, toastText: null, toastIcon: 'disc', accentColor: '#94a3b8' };
    }

    case 'playback_mode_set': {
      const mode = String(payload['mode'] ?? '') as 'audio' | 'midi';
      if (!deps.setPlaybackMode || (mode !== 'audio' && mode !== 'midi')) {
        return { executed: false, toastText: null, toastIcon: 'disc', accentColor: '#94a3b8' };
      }
      if (deps.canSwitchPlaybackMode && !deps.canSwitchPlaybackMode()) {
        return { executed: false, toastText: null, toastIcon: 'disc', accentColor: '#94a3b8' };
      }
      const outcome: RemoteCommandExecutionOutcome = {
        executed: true,
        toastText:
          mode === 'midi'
            ? `${actor} switched to Karaoke MIDI`
            : `${actor} switched to Original audio`,
        toastIcon: mode === 'midi' ? 'music' : 'disc',
        accentColor: mode === 'midi' ? '#f5c26b' : '#6fd3e3',
        slotKey: 'party-remote-mode',
      };
      emitNow(outcome);
      await deps.setPlaybackMode(mode);
      return outcome;
    }

    case 'skip': {
      if (deps.hasNext && !deps.hasNext()) {
        await deps.playNext();
        return {
          executed: true,
          toastText: `${actor} ended queue playback`,
          toastIcon: 'queue',
          accentColor: '#94a3b8',
          slotKey: 'party-remote-transport',
        };
      }
      const outcome: RemoteCommandExecutionOutcome = {
        executed: true,
        toastText: `${actor} skipped to next song`,
        toastIcon: 'queue',
        accentColor: '#b6a8e6',
        slotKey: 'party-remote-transport',
      };
      emitNow(outcome);
      await deps.playNext();
      return outcome;
    }

    case 'previous': {
      if (!deps.playPrevious) {
        return { executed: false, toastText: null, toastIcon: 'queue', accentColor: '#94a3b8' };
      }
      const restarting = deps.willRestartOnPrevious ? deps.willRestartOnPrevious() : false;
      const outcome: RemoteCommandExecutionOutcome = restarting
        ? {
            executed: true,
            toastText: `${actor} restarted current song`,
            toastIcon: 'refresh',
            accentColor: '#6fd3e3',
            slotKey: 'party-remote-transport',
          }
        : {
            executed: true,
            toastText: `${actor} went to previous song`,
            toastIcon: 'queue',
            accentColor: '#b6a8e6',
            slotKey: 'party-remote-transport',
          };
      emitNow(outcome);
      await deps.playPrevious();
      return outcome;
    }

    case 'seek': {
      const sec = numPayload(payload, 'seconds');
      if (sec === null || !deps.seek || !deps.hasMedia()) {
        return { executed: false, toastText: null, toastIcon: 'disc', accentColor: '#94a3b8' };
      }
      const maxDur = deps.durationSeconds ? deps.durationSeconds() : sec;
      const clamped = Math.max(0, maxDur > 0 ? Math.min(maxDur, sec) : sec);
      deps.seek(clamped);
      return {
        executed: true,
        toastText: `${actor} jumped to ${formatClock(clamped)}`,
        toastIcon: 'disc',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-seek',
      };
    }

    case 'key_up':
    case 'key_down':
    case 'key_reset':
    case 'key_set': {
      const current = deps.semitoneShift();
      let target = current;
      if (cmd.action === 'key_reset') {
        target = 0;
      } else if (cmd.action === 'key_set') {
        const raw = numPayload(payload, 'semitones');
        if (raw === null) {
          return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
        }
        target = clampSemitoneShift(Math.round(raw));
      } else {
        target = clampSemitoneShift(current + (cmd.action === 'key_up' ? 1 : -1));
      }
      const label = target === 0 ? 'original key' : `${target > 0 ? '+' : ''}${target} st`;
      const keyOutcome: RemoteCommandExecutionOutcome = {
        executed: true,
        toastText: `${actor} set key to ${label}`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-key',
      };
      emitNow(keyOutcome);
      if (target !== current) {
        await deps.setSemitoneShift(target);
      }
      return keyOutcome;
    }

    case 'tempo_set':
    case 'tempo_reset': {
      if (!deps.setTempo || (deps.canAdjustTempo && !deps.canAdjustTempo())) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const minT = deps.minTempo ? deps.minTempo() : 0.75;
      const maxT = deps.maxTempo ? deps.maxTempo() : 1.25;
      const raw = cmd.action === 'tempo_reset' ? 1 : numPayload(payload, 'tempo');
      if (raw === null) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = Math.round(Math.max(minT, Math.min(maxT, raw)) * 100) / 100;
      await deps.setTempo(clamped);
      return {
        executed: true,
        toastText:
          clamped === 1
            ? `${actor} reset tempo to 100%`
            : `${actor} set tempo to ${Math.round(clamped * 100)}%`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-tempo',
      };
    }

    case 'guide_vocal_toggle': {
      if (deps.playbackMode() === 'midi') {
        if (!deps.hasMidiMelodyChannel()) {
          return { executed: false, toastText: null, toastIcon: 'music', accentColor: '#94a3b8' };
        }
        const enabled = deps.melodyGuideMode() !== 'off' && deps.melodyGuideVolume() > 0.02;
        if (enabled) {
          deps.setMelodyGuideMode('off');
          return {
            executed: true,
            toastText: `${actor} turned guide melody off`,
            toastIcon: 'music',
            accentColor: '#94a3b8',
            slotKey: 'party-remote-guide',
          };
        }
        if (deps.melodyGuideVolume() <= 0.02) {
          deps.setMelodyGuideVolume(MIDI_GUIDE_DEFAULT_VOLUME);
        }
        deps.setMelodyGuideMode('manual');
        return {
          executed: true,
          toastText: `${actor} turned guide melody on`,
          toastIcon: 'music',
          accentColor: '#71cfa9',
          slotKey: 'party-remote-guide',
        };
      }

      const currentVol = deps.vocalsVolume();
      if (currentVol > 0.02) {
        state.lastStudioGuideVolume = currentVol;
        deps.setVocalsVolume(0);
        return {
          executed: true,
          toastText: `${actor} turned guide vocals off`,
          toastIcon: 'music',
          accentColor: '#94a3b8',
          slotKey: 'party-remote-guide',
        };
      }
      const restore =
        state.lastStudioGuideVolume > 0.02
          ? state.lastStudioGuideVolume
          : STUDIO_GUIDE_DEFAULT_VOLUME;
      deps.setVocalsVolume(restore);
      return {
        executed: true,
        toastText: `${actor} turned guide vocals on`,
        toastIcon: 'music',
        accentColor: '#71cfa9',
        slotKey: 'party-remote-guide',
      };
    }

    case 'guide_vocal_volume': {
      const vol = numPayload(payload, 'volume');
      if (vol === null) {
        return { executed: false, toastText: null, toastIcon: 'music', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(1, vol));
      if (deps.playbackMode() === 'midi') {
        if (!deps.hasMidiMelodyChannel()) {
          return { executed: false, toastText: null, toastIcon: 'music', accentColor: '#94a3b8' };
        }
        deps.setMelodyGuideVolume(clamped);
        if (clamped > 0.02 && deps.melodyGuideMode() === 'off') {
          deps.setMelodyGuideMode('manual');
        }
      } else {
        if (clamped > 0.02) state.lastStudioGuideVolume = clamped;
        deps.setVocalsVolume(clamped);
      }
      return {
        executed: true,
        toastText: `${actor} set guide vocal to ${Math.round(clamped * 100)}%`,
        toastIcon: 'music',
        accentColor: '#71cfa9',
        slotKey: 'party-remote-guide',
      };
    }

    case 'guide_auto_duck_toggle': {
      const guideAvail = deps.hasGuideMelody ? deps.hasGuideMelody() : deps.hasMidiMelodyChannel();
      if (!guideAvail) {
        return { executed: false, toastText: null, toastIcon: 'music', accentColor: '#94a3b8' };
      }
      const isAuto = deps.melodyGuideMode() === 'auto';
      deps.setMelodyGuideMode(isAuto ? 'manual' : 'auto');
      return {
        executed: true,
        toastText: isAuto ? `${actor} turned guide auto-duck off` : `${actor} enabled guide auto-duck`,
        toastIcon: 'music',
        accentColor: isAuto ? '#94a3b8' : '#71cfa9',
        slotKey: 'party-remote-guide',
      };
    }

    case 'guide_source_set': {
      const source = String(payload['source'] ?? '');
      const guideAvail = deps.hasGuideMelody ? deps.hasGuideMelody() : deps.hasMidiMelodyChannel();
      if (deps.playbackMode() !== 'audio' || !guideAvail || (source !== 'vocals' && source !== 'melody')) {
        return { executed: false, toastText: null, toastIcon: 'music', accentColor: '#94a3b8' };
      }
      if (source === 'melody') {
        const curVol = deps.vocalsVolume();
        if (curVol > 0.02) {
          state.lastStudioGuideVolume = curVol;
          deps.setVocalsVolume(0);
        }
        if (deps.melodyGuideVolume() <= 0.02) {
          deps.setMelodyGuideVolume(MIDI_GUIDE_DEFAULT_VOLUME);
        }
        if (deps.melodyGuideMode() === 'off') {
          deps.setMelodyGuideMode('manual');
        }
        return {
          executed: true,
          toastText: `${actor} switched guide to Melody`,
          toastIcon: 'music',
          accentColor: '#71cfa9',
          slotKey: 'party-remote-guide',
        };
      }
      deps.setMelodyGuideMode('off');
      const restore =
        state.lastStudioGuideVolume > 0.02
          ? state.lastStudioGuideVolume
          : STUDIO_GUIDE_DEFAULT_VOLUME;
      if (deps.vocalsVolume() <= 0.02) {
        deps.setVocalsVolume(restore);
      }
      return {
        executed: true,
        toastText: `${actor} switched guide to Vocals`,
        toastIcon: 'music',
        accentColor: '#71cfa9',
        slotKey: 'party-remote-guide',
      };
    }

    case 'melody_guide_toggle': {
      const guideAvail = deps.hasGuideMelody ? deps.hasGuideMelody() : deps.hasMidiMelodyChannel();
      if (!guideAvail) {
        return { executed: false, toastText: null, toastIcon: 'music', accentColor: '#94a3b8' };
      }
      const enabled = deps.melodyGuideMode() !== 'off' && deps.melodyGuideVolume() > 0.02;
      if (enabled) {
        deps.setMelodyGuideMode('off');
        return {
          executed: true,
          toastText: `${actor} turned guide melody off`,
          toastIcon: 'music',
          accentColor: '#94a3b8',
          slotKey: 'party-remote-melody',
        };
      }
      if (deps.melodyGuideVolume() <= 0.02) {
        deps.setMelodyGuideVolume(MIDI_GUIDE_DEFAULT_VOLUME);
      }
      deps.setMelodyGuideMode('manual');
      return {
        executed: true,
        toastText: `${actor} turned guide melody on`,
        toastIcon: 'music',
        accentColor: '#71cfa9',
        slotKey: 'party-remote-melody',
      };
    }

    case 'melody_guide_volume': {
      const vol = numPayload(payload, 'volume');
      const guideAvail = deps.hasGuideMelody ? deps.hasGuideMelody() : deps.hasMidiMelodyChannel();
      if (vol === null || !guideAvail) {
        return { executed: false, toastText: null, toastIcon: 'music', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(1, vol));
      deps.setMelodyGuideVolume(clamped);
      if (clamped > 0.02 && deps.melodyGuideMode() === 'off') {
        deps.setMelodyGuideMode('manual');
      } else if (clamped <= 0.02 && deps.melodyGuideMode() !== 'off') {
        deps.setMelodyGuideMode('off');
      }
      return {
        executed: true,
        toastText: `${actor} set guide melody to ${Math.round(clamped * 100)}%`,
        toastIcon: 'music',
        accentColor: '#71cfa9',
        slotKey: 'party-remote-melody',
      };
    }

    case 'vocal_timbre_mode': {
      const mode = String(payload['mode'] ?? '') as VocalTimbreMode;
      if (
        !deps.setVocalTimbreMode ||
        !['match', 'original', 'deeper', 'brighter'].includes(mode)
      ) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      deps.setVocalTimbreMode(mode);
      const nice = mode.charAt(0).toUpperCase() + mode.slice(1);
      return {
        executed: true,
        toastText: `${actor} set vocal timbre to ${nice}`,
        toastIcon: 'sparkles',
        accentColor: '#b6a8e6',
        slotKey: 'party-remote-timbre',
      };
    }

    case 'vocal_formant_set': {
      const st = numPayload(payload, 'semitones');
      if (st === null || !deps.setVocalFormantSemitones) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      const clamped = Math.round(Math.max(-6, Math.min(6, st)) * 2) / 2;
      deps.setVocalFormantSemitones(clamped);
      return {
        executed: true,
        toastText: `${actor} set vocal formant to ${clamped > 0 ? '+' : ''}${clamped} st`,
        toastIcon: 'sparkles',
        accentColor: '#b6a8e6',
        slotKey: 'party-remote-timbre',
      };
    }

    case 'mic_mute_toggle': {
      if (!deps.micActive()) {
        return { executed: false, toastText: null, toastIcon: 'mic-off', accentColor: '#94a3b8' };
      }
      const nextMuted = !deps.micMuted();
      deps.setMicMuted(nextMuted);
      return {
        executed: true,
        toastText: nextMuted ? `${actor} muted microphone` : `${actor} unmuted microphone`,
        toastIcon: nextMuted ? 'mic-off' : 'mic',
        accentColor: nextMuted ? '#f27272' : '#71cfa9',
        slotKey: 'party-remote-mic',
      };
    }

    case 'mic_monitor_toggle': {
      if (!deps.micActive() || !deps.micMonitorEnabled || !deps.setMicMonitorEnabled) {
        return { executed: false, toastText: null, toastIcon: 'headphones', accentColor: '#94a3b8' };
      }
      const next = !deps.micMonitorEnabled();
      await deps.setMicMonitorEnabled(next);
      return {
        executed: true,
        toastText: next ? `${actor} enabled mic monitor` : `${actor} disabled mic monitor`,
        toastIcon: 'headphones',
        accentColor: next ? '#71cfa9' : '#94a3b8',
        slotKey: 'party-remote-mic',
      };
    }

    case 'mic_monitor_volume': {
      const vol = numPayload(payload, 'volume');
      if (!deps.micActive() || vol === null || !deps.setMicMonitorVolume) {
        return { executed: false, toastText: null, toastIcon: 'headphones', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(2, vol));
      deps.setMicMonitorVolume(clamped);
      return {
        executed: true,
        toastText: `${actor} set monitor level to ${Math.round(clamped * 100)}%`,
        toastIcon: 'headphones',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-mic',
      };
    }

    case 'voice_fx_toggle': {
      if (!deps.micActive() || !deps.voiceFxEnabled || !deps.setVoiceFxEnabled) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      const next = !deps.voiceFxEnabled();
      deps.setVoiceFxEnabled(next);
      return {
        executed: true,
        toastText: next ? `${actor} enabled Voice FX` : `${actor} bypassed Voice FX`,
        toastIcon: 'sparkles',
        accentColor: next ? '#b6a8e6' : '#94a3b8',
        slotKey: 'party-remote-mic',
      };
    }

    case 'voice_fx_auto_follow_toggle': {
      if (!deps.micActive() || !deps.voiceFxAutoFollow || !deps.setVoiceFxAutoFollow) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      const next = !deps.voiceFxAutoFollow();
      deps.setVoiceFxAutoFollow(next);
      return {
        executed: true,
        toastText: next
          ? `${actor} enabled Auto-follow song FX`
          : `${actor} switched Voice FX to manual`,
        toastIcon: 'sparkles',
        accentColor: next ? '#71cfa9' : '#94a3b8',
        slotKey: 'party-remote-mic',
      };
    }

    case 'voice_fx_preset_set': {
      const preset = String(payload['preset'] ?? '') as VoiceFxPresetId;
      if (
        !deps.micActive() ||
        !deps.setVoiceFxPreset ||
        !['auto', 'studio', 'hall', 'intimate', 'dry'].includes(preset)
      ) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      deps.setVoiceFxPreset(preset);
      const label =
        preset === 'auto'
          ? 'Song Auto'
          : preset === 'hall'
            ? 'Concert'
            : preset === 'intimate'
              ? 'Warm'
              : preset === 'dry'
                ? 'Dry'
                : 'Studio';
      return {
        executed: true,
        toastText: `${actor} set Voice FX preset to ${label}`,
        toastIcon: 'sparkles',
        accentColor: preset === 'dry' ? '#94a3b8' : '#b6a8e6',
        slotKey: 'party-remote-mic',
      };
    }

    case 'mix_instrument_stem_volume': {
      const id = String(payload['stem_id'] ?? '') as InstrumentStemId;
      const vol = numPayload(payload, 'volume');
      if (
        !deps.setInstrumentStemVolume ||
        vol === null ||
        !['drums', 'bass', 'guitar', 'piano', 'other'].includes(id)
      ) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(1, vol));
      deps.setInstrumentStemVolume(id, clamped);
      const name = id.charAt(0).toUpperCase() + id.slice(1);
      return {
        executed: true,
        toastText: `${actor} set ${name} to ${Math.round(clamped * 100)}%`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-mix',
      };
    }

    case 'mix_vocals_volume': {
      const vol = numPayload(payload, 'volume');
      if (vol === null) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(1, vol));
      deps.setVocalsVolume(clamped);
      return {
        executed: true,
        toastText: `${actor} set lead vocals to ${Math.round(clamped * 100)}%`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-mix',
      };
    }

    case 'guide_backing_volume':
    case 'mix_backing_volume': {
      const vol = numPayload(payload, 'volume');
      if (vol === null || !deps.setBackingVocalsVolume) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(1, vol));
      deps.setBackingVocalsVolume(clamped);
      return {
        executed: true,
        toastText: `${actor} set backing vocals to ${Math.round(clamped * 100)}%`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-mix',
      };
    }

    case 'mix_instrumental_volume': {
      const vol = numPayload(payload, 'volume');
      if (vol === null || !deps.setInstrumentalVolume) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(1, vol));
      deps.setInstrumentalVolume(clamped);
      return {
        executed: true,
        toastText: `${actor} set instrumental to ${Math.round(clamped * 100)}%`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-mix',
      };
    }

    case 'mix_boost_db': {
      const db = numPayload(payload, 'db');
      if (db === null || !deps.setVolumeBoostDb) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = clampVolumeBoostDb(Math.round(db * 2) / 2);
      deps.setVolumeBoostDb(clamped);
      return {
        executed: true,
        toastText: `${actor} set output boost to ${clamped > 0 ? '+' : ''}${clamped.toFixed(1)} dB`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-mix',
      };
    }

    case 'mix_vocal_pocket': {
      const depth = numPayload(payload, 'depth');
      if (depth === null || !deps.setVocalPocketDepth) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = Math.max(0, Math.min(1, depth));
      deps.setVocalPocketDepth(clamped);
      return {
        executed: true,
        toastText:
          clamped <= 0.01
            ? `${actor} turned Vocal Pocket off`
            : `${actor} set Vocal Pocket to ${Math.round(clamped * 100)}%`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-mix',
      };
    }

    case 'lyrics_script_toggle': {
      if (!deps.lyricsDisplayMode || !deps.setLyricsDisplayMode) {
        return { executed: false, toastText: null, toastIcon: 'languages', accentColor: '#94a3b8' };
      }
      const next = deps.lyricsDisplayMode() === 'original' ? 'transliteration' : 'original';
      deps.setLyricsDisplayMode(next);
      return {
        executed: true,
        toastText:
          next === 'transliteration'
            ? `${actor} switched lyrics to Romanized`
            : `${actor} switched lyrics to Original`,
        toastIcon: 'languages',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-lyrics',
      };
    }

    case 'lyrics_size_step': {
      const delta = numPayload(payload, 'delta');
      if (delta === null || !deps.lyricsScale || !deps.setLyricsScale) {
        return { executed: false, toastText: null, toastIcon: 'languages', accentColor: '#94a3b8' };
      }
      const next = Math.round((deps.lyricsScale() + (delta >= 0 ? 0.1 : -0.1)) * 10) / 10;
      deps.setLyricsScale(next);
      return {
        executed: true,
        toastText: `${actor} resized lyrics to ${Math.round(deps.lyricsScale() * 100)}%`,
        toastIcon: 'languages',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-lyrics',
      };
    }

    case 'lyrics_color_mode_set': {
      const mode = String(payload['mode'] ?? '') as LyricsColorMode;
      if (
        !deps.setLyricsColorMode ||
        !['white', 'automatic', 'custom', 'singer'].includes(mode)
      ) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      deps.setLyricsColorMode(mode);
      const label =
        mode === 'automatic'
          ? 'Album'
          : mode === 'singer'
            ? 'Singer'
            : mode === 'custom'
              ? 'Custom'
              : 'White';
      return {
        executed: true,
        toastText: `${actor} set lyrics color to ${label}`,
        toastIcon: 'sparkles',
        accentColor: '#b6a8e6',
        slotKey: 'party-remote-lyrics',
      };
    }

    case 'pitch_guide_mode_set': {
      const mode = String(payload['mode'] ?? '') as PitchGuideMode;
      if (
        !deps.setPitchGuideMode ||
        !['off', 'ribbon', 'dot', 'practice'].includes(mode)
      ) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      deps.setPitchGuideMode(mode);
      const label =
        mode === 'practice'
          ? 'Practice Studio'
          : mode === 'dot'
            ? 'Pitch Dot'
            : mode === 'ribbon'
              ? 'Ribbon'
              : 'Off';
      return {
        executed: true,
        toastText: `${actor} set pitch guide to ${label}`,
        toastIcon: mode === 'off' ? 'info' : 'sparkles',
        accentColor: mode === 'off' ? '#94a3b8' : '#71cfa9',
        slotKey: 'party-remote-pitch-guide',
      };
    }

    case 'scoring_toggle': {
      if (!deps.scoringEnabled || !deps.setScoringEnabled) {
        return { executed: false, toastText: null, toastIcon: 'sparkles', accentColor: '#94a3b8' };
      }
      const next = !deps.scoringEnabled();
      deps.setScoringEnabled(next);
      return {
        executed: true,
        toastText: next ? `${actor} turned live scoring on` : `${actor} turned live scoring off`,
        toastIcon: 'sparkles',
        accentColor: next ? '#71cfa9' : '#94a3b8',
        slotKey: 'party-remote-scoring',
      };
    }

    case 'recap_dismiss': {
      if (!deps.dismissRecap) {
        return { executed: false, toastText: null, toastIcon: 'disc', accentColor: '#94a3b8' };
      }
      deps.dismissRecap(false);
      return {
        executed: true,
        toastText: `${actor} closed score recap`,
        toastIcon: 'disc',
        accentColor: '#94a3b8',
        slotKey: 'party-remote-recap',
      };
    }

    case 'recap_next': {
      if (!deps.dismissRecap) {
        return { executed: false, toastText: null, toastIcon: 'queue', accentColor: '#94a3b8' };
      }
      deps.dismissRecap(true);
      return {
        executed: true,
        toastText: `${actor} advanced from recap`,
        toastIcon: 'queue',
        accentColor: '#b6a8e6',
        slotKey: 'party-remote-recap',
      };
    }

    case 'recap_pause_timer': {
      if (!deps.toggleRecapCountdownPause) {
        return { executed: false, toastText: null, toastIcon: 'disc', accentColor: '#94a3b8' };
      }
      deps.toggleRecapCountdownPause();
      return {
        executed: true,
        toastText: `${actor} toggled recap timer`,
        toastIcon: 'disc',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-recap',
      };
    }

    case 'host_ui_scale_set': {
      const raw = numPayload(payload, 'scale');
      if (raw === null || !deps.setHostUiScale) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const clamped = Math.round(Math.max(0.8, Math.min(2.0, raw)) * 20) / 20;
      deps.setHostUiScale(clamped);
      return {
        executed: true,
        toastText: `${actor} set host UI scale to ${Math.round(clamped * 100)}%`,
        toastIcon: 'sliders',
        accentColor: '#6fd3e3',
        slotKey: 'party-remote-host-scale',
      };
    }

    case 'party_round_robin_toggle': {
      if (!deps.roundRobinEnabled || !deps.setRoundRobinEnabled) {
        return { executed: false, toastText: null, toastIcon: 'users', accentColor: '#94a3b8' };
      }
      const next = !deps.roundRobinEnabled();
      deps.setRoundRobinEnabled(next);
      if (next && deps.reorderRoundRobin) {
        await deps.reorderRoundRobin();
      }
      return {
        executed: true,
        toastText: next ? `${actor} enabled Round-Robin turns` : `${actor} disabled Round-Robin turns`,
        toastIcon: 'users',
        accentColor: next ? '#71cfa9' : '#94a3b8',
        slotKey: 'party-remote-party',
      };
    }

    case 'party_auto_key_toggle': {
      if (!deps.autoAdjustKey || !deps.setAutoAdjustKey) {
        return { executed: false, toastText: null, toastIcon: 'sliders', accentColor: '#94a3b8' };
      }
      const next = !deps.autoAdjustKey();
      deps.setAutoAdjustKey(next);
      return {
        executed: true,
        toastText: next ? `${actor} enabled Auto-Key` : `${actor} disabled Auto-Key`,
        toastIcon: 'sliders',
        accentColor: next ? '#71cfa9' : '#94a3b8',
        slotKey: 'party-remote-party',
      };
    }
  }
}

/**
 * Mirrors throttled Now Playing telemetry from the host player to the backend PartyStateHub
 * and executes backend-authorized remote playback/stage commands cleanly through root services.
 */
@Injectable({ providedIn: 'root' })
export class PartyRemoteBridgeService {
  private readonly partyRemote = inject(PartyRemoteService);
  private readonly songs = inject(SongsService);
  private readonly transport = inject(PlaybackTransportService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly melodyGuide = inject(MelodyGuideSynthService);
  private readonly pitchGuide = inject(PitchGuideService);
  private readonly pitchScoring = inject(PitchScoringService);
  private readonly vocalPocket = inject(VocalPocketService);
  private readonly vocalTimbre = inject(VocalTimbreService);
  private readonly micPitch = inject(MicPitchService);
  private readonly voiceFx = inject(VoiceFxEngineService);
  private readonly lyricsColor = inject(LyricsColorService);
  private readonly lyricsDisplay = inject(LyricsDisplayService);
  private readonly lyricsSize = inject(LyricsSizeService);
  private readonly layout = inject(LayoutService);
  private readonly playbackActions = inject(PlaybackActions);
  private readonly partySession = inject(PartySessionService);
  private readonly toast = inject(ToastService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly guideState = { lastStudioGuideVolume: STUDIO_GUIDE_DEFAULT_VOLUME };
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private lastDiscreteKey = '';

  constructor() {
    this.partyRemote.command$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((cmd) => {
        void this.handleCommand(cmd);
      });

    effect(() => {
      const enabled = this.partyRemote.enabled();
      const song = this.songs.currentSong();
      const taskId = this.songs.currentQueueTaskId();
      const isPlaying = this.transport.isPlaying();
      const hasNext = this.transport.hasNext();
      const hasPrev = this.transport.hasPrevious();
      const duration = this.transport.durationSeconds();
      const semitoneShift = this.audioPlayer.effectiveSemitones();
      const tempo = this.audioPlayer.tempo();
      const canTempo = this.audioPlayer.canAdjustTempo();
      const playbackMode = this.audioPlayer.playbackMode();
      const vocalsVolume = this.audioPlayer.vocalsVolume();
      const backingVolume = this.audioPlayer.backingVocalsVolume();
      const instVolume = this.audioPlayer.instrumentalVolume();
      const hasBacking = this.audioPlayer.hasBackingVocals();
      const boostDb = this.audioPlayer.volumeBoostDb();
      const pocketDepth = this.vocalPocket.depth();
      const timbreMode = this.vocalTimbre.mode();
      const formantSt = this.vocalTimbre.sliderValue();
      const melodyMode = this.melodyGuide.mode();
      const melodyVol = this.melodyGuide.volume();
      const melodyAvail = this.melodyGuide.hasGuide();
      const micActive = this.micPitch.active();
      const micMuted = this.micPitch.muted();
      const micMon = this.micPitch.monitorEnabled();
      const micMonVol = this.micPitch.monitorVolume();
      const fxEnabled = this.voiceFx.masterEnabled();
      const fxAutoFollow = this.voiceFx.autoFollowSong();
      const fxHasProfile = this.voiceFx.hasSongProfile();
      const fxPreset = this.voiceFx.activePreset();
      const instStems = this.audioPlayer.availableInstrumentStems();
      const instStemVols = this.audioPlayer.instrumentStemVolumes();
      const lyricsMode = this.lyricsDisplay.mode();
      const lyricsColorMode = this.lyricsColor.mode();
      const lyricsScale = this.lyricsSize.scale();
      const pitchGuideMode = this.pitchGuide.mode();
      const scoringEnabled = this.pitchScoring.scoringEnabled();
      const scoringDifficulty = this.pitchScoring.difficulty();
      const hostUiScale = this.layout.uiScale();
      const primary = this.partySession.currentSinger();
      const secondary = this.partySession.currentDuetSinger();

      if (!enabled) {
        untracked(() => {
          this.stopProgressHeartbeat();
          this.lastDiscreteKey = '';
        });
        return;
      }

      const discreteKey = [
        taskId ?? '',
        song?.artist ?? '',
        song?.album ?? '',
        song?.title ?? '',
        song?.cover_url ?? '',
        isPlaying ? 1 : 0,
        hasNext ? 1 : 0,
        hasPrev ? 1 : 0,
        Math.round(duration),
        semitoneShift,
        Math.round(tempo * 100),
        canTempo ? 1 : 0,
        playbackMode,
        Math.round(vocalsVolume * 100),
        Math.round(backingVolume * 100),
        Math.round(instVolume * 100),
        hasBacking ? 1 : 0,
        Math.round(boostDb * 10),
        Math.round(pocketDepth * 100),
        timbreMode,
        Math.round(formantSt * 10),
        melodyMode,
        Math.round(melodyVol * 100),
        melodyAvail ? 1 : 0,
        micActive ? 1 : 0,
        micMuted ? 1 : 0,
        micMon ? 1 : 0,
        Math.round(micMonVol * 100),
        fxEnabled ? 1 : 0,
        fxAutoFollow ? 1 : 0,
        fxHasProfile ? 1 : 0,
        fxPreset ?? '',
        instStems.map((s) => `${s.id}:${Math.round((instStemVols[s.id] ?? 1) * 100)}`).join(','),
        lyricsMode,
        lyricsColorMode,
        Math.round(lyricsScale * 100),
        pitchGuideMode,
        scoringEnabled ? 1 : 0,
        scoringDifficulty,
        Math.round(hostUiScale * 100),
        primary?.id ?? '',
        secondary?.id ?? '',
      ].join('|');

      untracked(() => {
        if (discreteKey !== this.lastDiscreteKey) {
          this.lastDiscreteKey = discreteKey;
          this.scheduleNowPlayingPush();
        }
        if (isPlaying) {
          this.startProgressHeartbeat();
        } else {
          this.stopProgressHeartbeat();
        }
      });
    });

    this.destroyRef.onDestroy(() => {
      this.stopProgressHeartbeat();
      if (this.coalesceTimer) {
        clearTimeout(this.coalesceTimer);
        this.coalesceTimer = null;
      }
    });

    // Mirror active end-of-song score recap card cleanly to PartyStateHub for mobile scorecards.
    effect(() => {
      const enabled = this.partyRemote.enabled();
      const recap = this.pitchScoring.activeRecap();
      const paused = this.pitchScoring.recapCountdownPaused();
      if (!enabled) return;
      untracked(() => {
        if (!recap) {
          this.partyRemote.pushActiveRecap(null);
          return;
        }
        const compact: RemoteScoreRecap = {
          id: recap.id,
          song_key: recap.songKey,
          display_title: recap.displayTitle,
          display_artist: recap.displayArtist,
          cover_url: recap.coverUrl,
          singer_id: recap.singerId,
          singer_name: recap.singerName,
          singer_color: recap.singerColor,
          scorable: recap.scorable,
          free_sing_reason: recap.freeSingReason,
          score: recap.score,
          rank: recap.rank,
          rank_label: recap.rankLabel,
          pitch_accuracy: recap.subMetrics?.pitchAccuracy ?? null,
          tone_stability: recap.subMetrics?.toneStability ?? null,
          timing_phrasing: recap.subMetrics?.timingPhrasing ?? null,
          dynamics_range: recap.subMetrics?.dynamicsRange ?? null,
          difficulty: recap.difficulty as ScoringDifficulty,
          is_new_best: recap.isNewBest,
          best_score: recap.bestScore,
          takeaway: recap.takeaway,
          has_next: recap.hasNext,
          auto_dismiss_sec: recap.autoDismissSec,
          countdown_paused: paused,
          created_at_ms: recap.createdAtMs,
        };
        this.partyRemote.pushActiveRecap(compact);
      });
    });
  }

  private buildNowPlayingPayload(): HostNowPlayingPayload {
    const song = this.songs.currentSong();
    const taskId = this.songs.currentQueueTaskId();
    const playbackMode = this.audioPlayer.playbackMode();
    const isMidi = playbackMode === 'midi';
    const hasAudio = Boolean(song && findPlaybackStems(song.stems));
    const hasMidi = Boolean(song && song.has_midi_karaoke && song.midi_url);
    const hasMidiMelody = resolveSongMidiMelodyChannels(song).length > 0;
    const melodyGuideAvailable = Boolean(
      song && (isMidi ? hasMidiMelody : this.melodyGuide.hasGuide()),
    );
    const melodyGuideActive =
      melodyGuideAvailable && this.melodyGuide.mode() !== 'off' && this.melodyGuide.volume() > 0.02;
    const guideVocalAvailable = song ? (isMidi ? hasMidiMelody : hasAudio) : false;
    const guideVocalActive = isMidi
      ? melodyGuideActive
      : this.audioPlayer.vocalsVolume() > 0.02;

    const singerNames: string[] = [];
    const primary = this.partySession.currentSinger();
    const secondary = this.partySession.currentDuetSinger();
    if (primary?.name) singerNames.push(primary.name);
    if (secondary?.name && secondary.id !== primary?.id) singerNames.push(secondary.name);

    return {
      task_id: taskId,
      artist: song?.artist ?? null,
      album: song?.album ?? null,
      title: song?.title ?? null,
      display_title: song ? songTitle(song) : null,
      display_artist: song ? songArtist(song) : null,
      cover_url: song ? (songCover(song) ?? null) : null,
      is_duet: song?.is_duet === true,
      is_playing: this.transport.isPlaying(),
      current_seconds: this.transport.currentSeconds(),
      duration_seconds: this.transport.durationSeconds() || song?.duration_seconds || 0,
      semitone_shift: this.audioPlayer.effectiveSemitones(),
      tempo: this.audioPlayer.tempo(),
      can_adjust_tempo: this.audioPlayer.canAdjustTempo(),
      min_tempo: this.audioPlayer.minTempo(),
      max_tempo: this.audioPlayer.maxTempo(),
      guide_vocal_active: guideVocalActive,
      guide_vocal_available: guideVocalAvailable,
      guide_vocal_volume: isMidi ? this.melodyGuide.volume() : this.audioPlayer.vocalsVolume(),
      guide_auto_duck: melodyGuideAvailable && this.melodyGuide.mode() === 'auto',
      melody_guide_available: melodyGuideAvailable,
      melody_guide_active: melodyGuideActive,
      melody_guide_volume: this.melodyGuide.volume(),
      vocals_volume: this.audioPlayer.vocalsVolume(),
      backing_volume: this.audioPlayer.backingVocalsVolume(),
      instrumental_volume: this.audioPlayer.instrumentalVolume(),
      has_backing_vocals: this.audioPlayer.hasBackingVocals(),
      has_audio: hasAudio,
      has_midi: hasMidi,
      can_switch_playback_mode: hasAudio && hasMidi,
      volume_boost_db: this.audioPlayer.volumeBoostDb(),
      vocal_pocket_depth: this.vocalPocket.depth(),
      vocal_timbre_mode: this.vocalTimbre.mode(),
      vocal_formant_semitones: this.vocalTimbre.sliderValue(),
      mic_muted: this.micPitch.muted(),
      mic_active: this.micPitch.active(),
      mic_monitor_enabled: this.micPitch.monitorEnabled(),
      mic_monitor_volume: this.micPitch.monitorVolume(),
      voice_fx_enabled: this.voiceFx.masterEnabled(),
      voice_fx_auto_follow: this.voiceFx.autoFollowSong(),
      voice_fx_has_song_profile: this.voiceFx.hasSongProfile(),
      voice_fx_preset: this.voiceFx.activePreset(),
      instrument_stems: isMidi
        ? []
        : this.audioPlayer.availableInstrumentStems().map((s) => ({
            id: s.id,
            label: s.label,
            volume: this.audioPlayer.instrumentStemVolumes()[s.id] ?? 1,
          })),
      lyrics_display_mode: this.lyricsDisplay.mode(),
      lyrics_color_mode: this.lyricsColor.mode(),
      lyrics_scale: this.lyricsSize.scale(),
      pitch_guide_mode: this.pitchGuide.mode(),
      scoring_enabled: this.pitchScoring.scoringEnabled(),
      scoring_difficulty: this.pitchScoring.difficulty(),
      host_ui_scale: this.layout.uiScale(),
      has_next: this.transport.hasNext(),
      has_previous: this.transport.hasPrevious(),
      playback_mode: playbackMode,
      singer_names: singerNames,
      primary_singer_id: primary?.id ?? null,
      secondary_singer_id: secondary?.id ?? null,
    };
  }

  private scheduleNowPlayingPush(): void {
    if (this.coalesceTimer) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      if (!this.partyRemote.enabled()) return;
      this.partyRemote.pushNowPlaying(this.buildNowPlayingPayload());
    }, DISCRETE_PUSH_COALESCE_MS);
  }

  private startProgressHeartbeat(): void {
    if (this.progressTimer) return;
    this.ngZone.runOutsideAngular(() => {
      this.progressTimer = setInterval(() => {
        if (!untracked(() => this.partyRemote.enabled() && this.transport.isPlaying())) {
          this.stopProgressHeartbeat();
          return;
        }
        this.partyRemote.pushNowPlaying(untracked(() => this.buildNowPlayingPayload()));
      }, PROGRESS_HEARTBEAT_MS);
    });
  }

  private stopProgressHeartbeat(): void {
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  private async handleCommand(cmd: RemoteHostCommand): Promise<void> {
    // Backend LAN gateway enforces granular per-user & Host PIN permissions before emitting host_command.
    if (!this.partyRemote.enabled()) {
      return;
    }
    try {
      let immediateShown = false;
      const category = remoteCommandToastCategory(cmd.action);
      const showOutcomeToast = (out: RemoteCommandExecutionOutcome): void => {
        if (!out.toastText) return;
        this.toast.toggle(out.slotKey ?? 'party-remote-cmd', out.toastText, {
          category: out.toastCategory ?? category,
          icon: out.toastIcon,
          accentColor: out.accentColor,
          source: 'remote',
        });
      };

      const outcome = await executeRemotePlaybackCommand(
        cmd,
        {
          isPlaying: () => this.transport.isPlaying(),
          hasMedia: () => this.audioPlayer.hasMedia,
          hasCurrentSong: () => Boolean(this.songs.currentSong()),
          durationSeconds: () => this.transport.durationSeconds(),
          togglePlayback: () => this.transport.togglePlayback(),
          playCurrentSong: () => {
            const song = this.songs.currentSong();
            if (song) {
              this.songs.selectSong(song, true, this.songs.currentQueueTaskId());
            }
          },
          playFirstQueued: () => this.transport.playFirstQueued(),
          hasNext: () => this.transport.hasNext(),
          playNext: () => this.transport.playNext(),
          willRestartOnPrevious: () => this.transport.willRestartOnPrevious(),
          playPrevious: () => this.transport.playPrevious(),
          seek: (sec) => this.audioPlayer.seek(sec),
          semitoneShift: () => this.audioPlayer.effectiveSemitones(),
          setSemitoneShift: (st) => this.audioPlayer.setSemitoneShift(st),
          canAdjustTempo: () => this.audioPlayer.canAdjustTempo(),
          tempo: () => this.audioPlayer.tempo(),
          minTempo: () => this.audioPlayer.minTempo(),
          maxTempo: () => this.audioPlayer.maxTempo(),
          setTempo: (t) => this.audioPlayer.setTempo(t),
          playbackMode: () => this.audioPlayer.playbackMode(),
          canSwitchPlaybackMode: () => {
            const song = this.songs.currentSong();
            return Boolean(song && findPlaybackStems(song.stems) && song.has_midi_karaoke && song.midi_url);
          },
          setPlaybackMode: (mode) => this.transport.setPlaybackMode(mode),
          vocalsVolume: () => this.audioPlayer.vocalsVolume(),
          setVocalsVolume: (v) => this.audioPlayer.setVocalsVolume(v),
          backingVocalsVolume: () => this.audioPlayer.backingVocalsVolume(),
          setBackingVocalsVolume: (v) => this.audioPlayer.setBackingVocalsVolume(v),
          instrumentalVolume: () => this.audioPlayer.instrumentalVolume(),
          setInstrumentalVolume: (v) => this.audioPlayer.setInstrumentalVolume(v),
          setVolumeBoostDb: (db) => this.audioPlayer.setVolumeBoostDb(db),
          setVocalPocketDepth: (d) => this.vocalPocket.setDepth(d),
          hasMidiMelodyChannel: () =>
            resolveSongMidiMelodyChannels(this.songs.currentSong()).length > 0,
          hasGuideMelody: () =>
            this.audioPlayer.playbackMode() === 'midi'
              ? resolveSongMidiMelodyChannels(this.songs.currentSong()).length > 0
              : this.melodyGuide.hasGuide(),
          melodyGuideMode: () => this.melodyGuide.mode(),
          setMelodyGuideMode: (m) => this.melodyGuide.setMode(m),
          melodyGuideVolume: () => this.melodyGuide.volume(),
          setMelodyGuideVolume: (v) => this.melodyGuide.setVolume(v),
          melodyAutoDuckFloor: () => this.melodyGuide.autoDuckFloor(),
          setMelodyAutoDuckFloor: (f) => this.melodyGuide.setAutoDuckFloor(f),
          setVocalTimbreMode: (m) => this.vocalTimbre.setMode(m),
          setVocalFormantSemitones: (st) => this.vocalTimbre.setCustomSemitones(st),
          micActive: () => this.micPitch.active(),
          micMuted: () => this.micPitch.muted(),
          setMicMuted: (muted) => this.micPitch.setMuted(muted),
          micMonitorEnabled: () => this.micPitch.monitorEnabled(),
          setMicMonitorEnabled: (en) => this.micPitch.setMonitorEnabled(en),
          setMicMonitorVolume: (v) => this.micPitch.setMonitorVolume(v),
          voiceFxEnabled: () => this.voiceFx.masterEnabled(),
          setVoiceFxEnabled: (en) => this.voiceFx.setMasterEnabled(en),
          voiceFxAutoFollow: () => this.voiceFx.autoFollowSong(),
          setVoiceFxAutoFollow: (en) => this.voiceFx.setAutoFollowSong(en),
          setVoiceFxPreset: (preset) => this.voiceFx.applyPreset(preset),
          setInstrumentStemVolume: (id, vol) => this.audioPlayer.setInstrumentStemVolume(id, vol),
          lyricsDisplayMode: () => this.lyricsDisplay.mode(),
          setLyricsDisplayMode: (m) => this.lyricsDisplay.setMode(m),
          lyricsColorMode: () => this.lyricsColor.mode(),
          setLyricsColorMode: (m) => this.lyricsColor.setMode(m),
          lyricsScale: () => this.lyricsSize.scale(),
          setLyricsScale: (s) => this.lyricsSize.set(s),
          pitchGuideMode: () => this.pitchGuide.mode(),
          setPitchGuideMode: (m) => this.pitchGuide.setMode(m),
          scoringEnabled: () => this.pitchScoring.scoringEnabled(),
          setScoringEnabled: (en) => this.pitchScoring.setScoringEnabled(en),
          dismissRecap: (advanceNext) => this.pitchScoring.dismissRecap(advanceNext),
          toggleRecapCountdownPause: () => this.pitchScoring.toggleRecapCountdownPause(),
          hostUiScale: () => this.layout.uiScale(),
          setHostUiScale: (s) => this.layout.setUiScale(s),
          roundRobinEnabled: () => this.partySession.roundRobinEnabled(),
          setRoundRobinEnabled: (en) => this.partySession.setRoundRobinEnabled(en),
          reorderRoundRobin: () => this.playbackActions.reorderQueueRoundRobin(),
          autoAdjustKey: () => this.partySession.autoAdjustKey(),
          setAutoAdjustKey: (en) => this.partySession.setAutoAdjustKey(en),
        },
        this.guideState,
        (out) => {
          immediateShown = true;
          showOutcomeToast(out);
        },
      );

      if (outcome.executed) {
        this.scheduleNowPlayingPush();
      }
      if (!immediateShown && outcome.toastText) {
        showOutcomeToast(outcome);
      }
    } catch (error) {
      console.error('Could not execute Party Remote command:', cmd.action, error);
    }
  }
}
