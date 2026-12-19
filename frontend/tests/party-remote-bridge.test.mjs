import '@angular/compiler';
import { createEnvironmentInjector, Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { of } from 'rxjs';
import { TEST_SCHEDULER_PROVIDER } from './_test-helpers.mjs';
import { AudioPlayerService } from '../src/app/core/audio/audio-player.service.ts';
import { SettingsService } from '../src/app/core/api/settings.service.ts';
import { SongsService } from '../src/app/core/api/songs.service.ts';
import {
  executeRemotePlaybackCommand,
  remoteCommandToastCategory,
} from '../src/app/core/party/party-remote-bridge.service.ts';
import { PartySessionService } from '../src/app/core/party/party-session.service.ts';

function makeDeps(overrides = {}) {
  let playing = true;
  let shift = 0;
  let vocals = 0;
  let melodyMode = 'off';
  let melodyVol = 0;
  let micMuted = false;

  const deps = {
    isPlaying: () => playing,
    hasMedia: () => true,
    hasCurrentSong: () => true,
    togglePlayback: vi.fn(async () => {
      playing = !playing;
    }),
    playCurrentSong: vi.fn(),
    playNext: vi.fn(async () => undefined),
    semitoneShift: () => shift,
    setSemitoneShift: vi.fn(async (st) => {
      shift = st;
    }),
    playbackMode: () => 'audio',
    vocalsVolume: () => vocals,
    setVocalsVolume: vi.fn((v) => {
      vocals = v;
    }),
    hasMidiMelodyChannel: () => true,
    melodyGuideMode: () => melodyMode,
    setMelodyGuideMode: vi.fn((m) => {
      melodyMode = m;
    }),
    melodyGuideVolume: () => melodyVol,
    setMelodyGuideVolume: vi.fn((v) => {
      melodyVol = v;
    }),
    micActive: () => true,
    micMuted: () => micMuted,
    setMicMuted: vi.fn((m) => {
      micMuted = m;
    }),
    ...overrides,
  };

  return {
    deps,
    getState: () => ({ playing, shift, vocals, melodyMode, melodyVol, micMuted }),
  };
}

describe('executeRemotePlaybackCommand', () => {
  it('handles play/pause, skip, and clamped key shifts cleanly', async () => {
    const { deps, getState } = makeDeps();
    const state = { lastStudioGuideVolume: 0.25 };

    const pauseRes = await executeRemotePlaybackCommand(
      { id: '1', action: 'play_pause', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(pauseRes.executed).toBe(true);
    expect(pauseRes.toastText).toContain('paused');
    expect(getState().playing).toBe(false);

    await executeRemotePlaybackCommand(
      { id: '2', action: 'skip', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(deps.playNext).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 8; i++) {
      await executeRemotePlaybackCommand(
        { id: `k${i}`, action: 'key_up', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
        deps,
        state,
      );
    }
    expect(getState().shift).toBe(6);

    await executeRemotePlaybackCommand(
      { id: 'kr', action: 'key_reset', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(getState().shift).toBe(0);
  });

  it('toggles guide vocals in studio audio mode and guide melody in MIDI mode', async () => {
    const studio = makeDeps({ playbackMode: () => 'audio' });
    const guideState = { lastStudioGuideVolume: 0.25 };

    await executeRemotePlaybackCommand(
      { id: 'g1', action: 'guide_vocal_toggle', payload: {}, client_id: 'c1', actor_name: 'Mia', ts_ms: 0 },
      studio.deps,
      guideState,
    );
    expect(studio.getState().vocals).toBe(0.25);

    await executeRemotePlaybackCommand(
      { id: 'g2', action: 'guide_vocal_toggle', payload: {}, client_id: 'c1', actor_name: 'Mia', ts_ms: 0 },
      studio.deps,
      guideState,
    );
    expect(studio.getState().vocals).toBe(0);

    const midi = makeDeps({ playbackMode: () => 'midi' });
    await executeRemotePlaybackCommand(
      { id: 'm1', action: 'guide_vocal_toggle', payload: {}, client_id: 'c1', actor_name: 'Mia', ts_ms: 0 },
      midi.deps,
      guideState,
    );
    expect(midi.getState().melodyMode).toBe('manual');
    expect(midi.getState().melodyVol).toBe(0.35);

    await executeRemotePlaybackCommand(
      { id: 'm2', action: 'guide_vocal_toggle', payload: {}, client_id: 'c1', actor_name: 'Mia', ts_ms: 0 },
      midi.deps,
      guideState,
    );
    expect(midi.getState().melodyMode).toBe('off');
  });

  it('only toggles mic mute when host microphone is active', async () => {
    const inactive = makeDeps({ micActive: () => false });
    const resInactive = await executeRemotePlaybackCommand(
      { id: 'mic1', action: 'mic_mute_toggle', payload: {}, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      inactive.deps,
      { lastStudioGuideVolume: 0.25 },
    );
    expect(resInactive.executed).toBe(false);
    expect(inactive.deps.setMicMuted).not.toHaveBeenCalled();

    const active = makeDeps({ micActive: () => true });
    const resActive = await executeRemotePlaybackCommand(
      { id: 'mic2', action: 'mic_mute_toggle', payload: {}, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      active.deps,
      { lastStudioGuideVolume: 0.25 },
    );
    expect(resActive.executed).toBe(true);
    expect(active.getState().micMuted).toBe(true);
  });

  it('handles granular seek, tempo, timbre, mix, monitor, lyrics, and party commands', async () => {
    let seekTo = null;
    let tempoVal = 1;
    let timbreMode = 'match';
    let backingVol = 1;
    let boostDb = 0;
    let pocketDepth = 0;
    let monEnabled = false;
    let fxEnabled = true;
    let lyricsMode = 'original';
    let lyricsScale = 1;
    let roundRobin = false;
    let autoKey = true;

    const { deps, getState } = makeDeps({
      durationSeconds: () => 180,
      seek: vi.fn((s) => {
        seekTo = s;
      }),
      canAdjustTempo: () => true,
      tempo: () => tempoVal,
      minTempo: () => 0.75,
      maxTempo: () => 1.25,
      setTempo: vi.fn(async (t) => {
        tempoVal = t;
      }),
      setVocalTimbreMode: vi.fn((m) => {
        timbreMode = m;
      }),
      setBackingVocalsVolume: vi.fn((v) => {
        backingVol = v;
      }),
      setVolumeBoostDb: vi.fn((db) => {
        boostDb = db;
      }),
      setVocalPocketDepth: vi.fn((d) => {
        pocketDepth = d;
      }),
      micMonitorEnabled: () => monEnabled,
      setMicMonitorEnabled: vi.fn(async (en) => {
        monEnabled = en;
      }),
      voiceFxEnabled: () => fxEnabled,
      setVoiceFxEnabled: vi.fn((en) => {
        fxEnabled = en;
      }),
      lyricsDisplayMode: () => lyricsMode,
      setLyricsDisplayMode: vi.fn((m) => {
        lyricsMode = m;
      }),
      lyricsScale: () => lyricsScale,
      setLyricsScale: vi.fn((s) => {
        lyricsScale = s;
      }),
      roundRobinEnabled: () => roundRobin,
      setRoundRobinEnabled: vi.fn((en) => {
        roundRobin = en;
      }),
      reorderRoundRobin: vi.fn(async () => undefined),
      autoAdjustKey: () => autoKey,
      setAutoAdjustKey: vi.fn((en) => {
        autoKey = en;
      }),
    });
    const state = { lastStudioGuideVolume: 0.25 };

    await executeRemotePlaybackCommand(
      { id: 's1', action: 'seek', payload: { seconds: 95 }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(seekTo).toBe(95);

    await executeRemotePlaybackCommand(
      { id: 't1', action: 'tempo_set', payload: { tempo: 1.15 }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(tempoVal).toBe(1.15);

    await executeRemotePlaybackCommand(
      { id: 't2', action: 'tempo_reset', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(tempoVal).toBe(1);

    await executeRemotePlaybackCommand(
      { id: 'vt1', action: 'vocal_timbre_mode', payload: { mode: 'deeper' }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(timbreMode).toBe('deeper');

    await executeRemotePlaybackCommand(
      { id: 'mv1', action: 'mix_vocals_volume', payload: { volume: 0.45 }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(getState().vocals).toBe(0.45);

    await executeRemotePlaybackCommand(
      { id: 'mb1', action: 'mix_backing_volume', payload: { volume: 0.6 }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(backingVol).toBe(0.6);

    await executeRemotePlaybackCommand(
      { id: 'mbd', action: 'mix_boost_db', payload: { db: 3 }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(boostDb).toBe(3);

    await executeRemotePlaybackCommand(
      { id: 'mvp', action: 'mix_vocal_pocket', payload: { depth: 0.65 }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(pocketDepth).toBe(0.65);

    await executeRemotePlaybackCommand(
      { id: 'mm1', action: 'mic_monitor_toggle', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(monEnabled).toBe(true);

    await executeRemotePlaybackCommand(
      { id: 'fx1', action: 'voice_fx_toggle', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(fxEnabled).toBe(false);

    await executeRemotePlaybackCommand(
      { id: 'ls1', action: 'lyrics_script_toggle', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(lyricsMode).toBe('transliteration');

    await executeRemotePlaybackCommand(
      { id: 'lsz', action: 'lyrics_size_step', payload: { delta: 0.1 }, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(lyricsScale).toBe(1.1);

    await executeRemotePlaybackCommand(
      { id: 'prr', action: 'party_round_robin_toggle', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(roundRobin).toBe(true);
    expect(deps.reorderRoundRobin).toHaveBeenCalledTimes(1);

    await executeRemotePlaybackCommand(
      { id: 'pak', action: 'party_auto_key_toggle', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 0 },
      deps,
      state,
    );
    expect(autoKey).toBe(false);
  });

  it('starts first queued song when idle, switches playback mode, and controls hybrid guide melody', async () => {
    const playFirstQueued = vi.fn(async () => true);
    const setPlaybackMode = vi.fn(async () => undefined);
    let allowModeSwitch = true;

    const idleBridge = makeDeps({
      hasMedia: () => false,
      hasCurrentSong: () => false,
      playFirstQueued,
      playbackMode: () => 'audio',
      hasGuideMelody: () => true,
      hasMidiMelodyChannel: () => false,
      canSwitchPlaybackMode: () => allowModeSwitch,
      setPlaybackMode,
    });

    const state = { lastStudioGuideVolume: 0.25 };

    const startRes = await executeRemotePlaybackCommand(
      { id: 'pfq1', action: 'play_pause', payload: {}, client_id: 'c1', actor_name: 'Dana', ts_ms: 0 },
      idleBridge.deps,
      state,
    );
    expect(startRes.executed).toBe(true);
    expect(playFirstQueued).toHaveBeenCalledTimes(1);

    const modeRes = await executeRemotePlaybackCommand(
      { id: 'pm1', action: 'playback_mode_set', payload: { mode: 'midi' }, client_id: 'c1', actor_name: 'Dana', ts_ms: 0 },
      idleBridge.deps,
      state,
    );
    expect(modeRes.executed).toBe(true);
    expect(setPlaybackMode).toHaveBeenCalledWith('midi');

    allowModeSwitch = false;
    const blockedMode = await executeRemotePlaybackCommand(
      { id: 'pm2', action: 'playback_mode_set', payload: { mode: 'audio' }, client_id: 'c1', actor_name: 'Dana', ts_ms: 0 },
      idleBridge.deps,
      state,
    );
    expect(blockedMode.executed).toBe(false);
    expect(setPlaybackMode).toHaveBeenCalledTimes(1);

    await executeRemotePlaybackCommand(
      { id: 'mg1', action: 'melody_guide_toggle', payload: {}, client_id: 'c1', actor_name: 'Dana', ts_ms: 0 },
      idleBridge.deps,
      state,
    );
    expect(idleBridge.getState().melodyMode).toBe('manual');
    expect(idleBridge.getState().melodyVol).toBe(0.35);

    await executeRemotePlaybackCommand(
      { id: 'mg2', action: 'melody_guide_volume', payload: { volume: 0.7 }, client_id: 'c1', actor_name: 'Dana', ts_ms: 0 },
      idleBridge.deps,
      state,
    );
    expect(idleBridge.getState().melodyVol).toBe(0.7);

    await executeRemotePlaybackCommand(
      { id: 'gad1', action: 'guide_auto_duck_toggle', payload: {}, client_id: 'c1', actor_name: 'Dana', ts_ms: 0 },
      idleBridge.deps,
      state,
    );
    expect(idleBridge.getState().melodyMode).toBe('auto');

    await executeRemotePlaybackCommand(
      { id: 'gad2', action: 'guide_auto_duck_toggle', payload: {}, client_id: 'c1', actor_name: 'Dana', ts_ms: 0 },
      idleBridge.deps,
      state,
    );
    expect(idleBridge.getState().melodyMode).toBe('manual');
  });

  it('handles voice_fx_auto_follow_toggle, voice_fx_preset_set, mix_instrument_stem_volume, and 0..6 dB boost cap', async () => {
    let autoFollow = false;
    let presetSelected = null;
    let boostDb = 0;
    const stemVols = {};

    const bridge = makeDeps({
      voiceFxAutoFollow: () => autoFollow,
      setVoiceFxAutoFollow: (v) => {
        autoFollow = v;
      },
      setVoiceFxPreset: (p) => {
        presetSelected = p;
      },
      setVolumeBoostDb: (db) => {
        boostDb = db;
      },
      setInstrumentStemVolume: (id, vol) => {
        stemVols[id] = vol;
      },
    });
    const state = { lastStudioGuideVolume: 0.25 };

    await executeRemotePlaybackCommand(
      { id: 'vfx1', action: 'voice_fx_auto_follow_toggle', payload: {}, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(autoFollow).toBe(true);

    await executeRemotePlaybackCommand(
      { id: 'vfx2', action: 'voice_fx_preset_set', payload: { preset: 'hall' }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(presetSelected).toBe('hall');

    await executeRemotePlaybackCommand(
      { id: 'ist1', action: 'mix_instrument_stem_volume', payload: { stem_id: 'guitar', volume: 0.45 }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(stemVols.guitar).toBe(0.45);

    await executeRemotePlaybackCommand(
      { id: 'bst1', action: 'mix_boost_db', payload: { db: 12 }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(boostDb).toBe(6);

    await executeRemotePlaybackCommand(
      { id: 'bst2', action: 'mix_boost_db', payload: { db: -4 }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(boostDb).toBe(0);
  });

  it('switches hybrid guide source atomically, updates lyrics color mode, scales host UI, and guards FX when mic is off', async () => {
    let colorMode = 'automatic';
    let micOn = true;
    let backingVol = 1;
    let hostScale = 1;
    const bridge = makeDeps({
      playbackMode: () => 'audio',
      hasGuideMelody: () => true,
      micActive: () => micOn,
      lyricsColorMode: () => colorMode,
      setLyricsColorMode: (m) => {
        colorMode = m;
      },
      setBackingVocalsVolume: (v) => {
        backingVol = v;
      },
      setHostUiScale: (s) => {
        hostScale = Math.round(Math.max(0.8, Math.min(2.0, s)) * 20) / 20;
      },
      setVoiceFxEnabled: vi.fn(),
    });
    const state = { lastStudioGuideVolume: 0.25 };

    await executeRemotePlaybackCommand(
      { id: 'gs0', action: 'guide_vocal_volume', payload: { volume: 0.4 }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(bridge.getState().vocals).toBe(0.4);

    await executeRemotePlaybackCommand(
      { id: 'gs1', action: 'guide_source_set', payload: { source: 'melody' }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(bridge.getState().vocals).toBe(0);
    expect(bridge.getState().melodyMode).toBe('manual');
    expect(bridge.getState().melodyVol).toBe(0.35);

    await executeRemotePlaybackCommand(
      { id: 'gs2', action: 'guide_source_set', payload: { source: 'vocals' }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(bridge.getState().melodyMode).toBe('off');
    expect(bridge.getState().vocals).toBe(0.4);

    await executeRemotePlaybackCommand(
      { id: 'lcm1', action: 'lyrics_color_mode_set', payload: { mode: 'singer' }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(colorMode).toBe('singer');

    micOn = false;
    const blockedFx = await executeRemotePlaybackCommand(
      { id: 'vfx-off', action: 'voice_fx_toggle', payload: {}, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(blockedFx.executed).toBe(false);
    expect(bridge.deps.setVoiceFxEnabled).not.toHaveBeenCalled();

    await executeRemotePlaybackCommand(
      { id: 'gbv1', action: 'guide_backing_volume', payload: { volume: 0.35 }, client_id: 'c1', actor_name: 'Sam', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(backingVol).toBe(0.35);

    const scaleRes = await executeRemotePlaybackCommand(
      { id: 'hs1', action: 'host_ui_scale_set', payload: { scale: 1.35 }, client_id: 'c1', actor_name: 'Host', ts_ms: 0 },
      bridge.deps,
      state,
    );
    expect(scaleRes.executed).toBe(true);
    expect(hostScale).toBe(1.35);
    expect(scaleRes.toastText).toContain('135%');
  });

  it('emits transport toasts immediately before async prep resolves, distinguishes restart vs previous, and maps toast categories', async () => {
    let resolveNext = () => {};
    let restarting = true;
    const prevSpy = vi.fn().mockResolvedValue(undefined);
    const immediateMessages = [];

    const slowBridge = makeDeps({
      playNext: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveNext = resolve;
          }),
      ),
      playPrevious: prevSpy,
      willRestartOnPrevious: () => restarting,
      hasNext: () => true,
    });
    const state = { lastStudioGuideVolume: 0.25 };

    const skipPromise = executeRemotePlaybackCommand(
      { id: 'sk1', action: 'skip', payload: {}, client_id: 'c1', actor_name: 'Maya', ts_ms: 0 },
      slowBridge.deps,
      state,
      (out) => {
        if (out.toastText) immediateMessages.push(out.toastText);
      },
    );
    // Toast fired synchronously before playNext() resolved
    expect(immediateMessages).toEqual(['Maya skipped to next song']);
    resolveNext();
    await skipPromise;

    const restartOut = await executeRemotePlaybackCommand(
      { id: 'pr1', action: 'previous', payload: {}, client_id: 'c1', actor_name: 'Maya', ts_ms: 0 },
      slowBridge.deps,
      state,
    );
    expect(restartOut.toastText).toBe('Maya restarted current song');

    restarting = false;
    const prevOut = await executeRemotePlaybackCommand(
      { id: 'pr2', action: 'previous', payload: {}, client_id: 'c1', actor_name: 'Maya', ts_ms: 0 },
      slowBridge.deps,
      state,
    );
    expect(prevOut.toastText).toBe('Maya went to previous song');
    expect(prevSpy).toHaveBeenCalledTimes(2);

    expect(remoteCommandToastCategory('skip')).toBe('remote-playback');
    expect(remoteCommandToastCategory('previous')).toBe('remote-playback');
    expect(remoteCommandToastCategory('mix_vocals_volume')).toBe('remote-mix');
    expect(remoteCommandToastCategory('voice_fx_preset_set')).toBe('remote-mix');
    expect(remoteCommandToastCategory('party_round_robin_toggle')).toBe('remote-party');
    expect(remoteCommandToastCategory('host_ui_scale_set')).toBe('remote-party');
    expect(remoteCommandToastCategory('pitch_guide_mode_set')).toBe('remote-party');
    expect(remoteCommandToastCategory('scoring_toggle')).toBe('remote-party');
    expect(remoteCommandToastCategory('recap_next')).toBe('remote-party');
  });

  it('executes pitch guide, scoring toggle, and recap commands cleanly', async () => {
    const modeSpy = vi.fn();
    let scoringVal = false;
    const scoringSpy = vi.fn((v) => {
      scoringVal = v;
    });
    const dismissSpy = vi.fn();
    const pauseSpy = vi.fn();

    const deps = {
      isPlaying: () => true,
      hasMedia: () => true,
      hasCurrentSong: () => true,
      togglePlayback: vi.fn(),
      playCurrentSong: vi.fn(),
      playNext: vi.fn(),
      semitoneShift: () => 0,
      setSemitoneShift: vi.fn(),
      playbackMode: () => 'audio',
      vocalsVolume: () => 0,
      setVocalsVolume: vi.fn(),
      hasMidiMelodyChannel: () => false,
      melodyGuideMode: () => 'off',
      setMelodyGuideMode: vi.fn(),
      melodyGuideVolume: () => 0,
      setMelodyGuideVolume: vi.fn(),
      micActive: () => true,
      micMuted: () => false,
      setMicMuted: vi.fn(),
      setPitchGuideMode: modeSpy,
      scoringEnabled: () => scoringVal,
      setScoringEnabled: scoringSpy,
      dismissRecap: dismissSpy,
      toggleRecapCountdownPause: pauseSpy,
    };
    const state = { lastStudioGuideVolume: 0.25 };

    const pg = await executeRemotePlaybackCommand(
      { id: '1', action: 'pitch_guide_mode_set', payload: { mode: 'practice' }, client_id: 'c1', actor_name: 'Alex', ts_ms: 1 },
      deps,
      state,
    );
    expect(pg.executed).toBe(true);
    expect(modeSpy).toHaveBeenCalledWith('practice');

    const sc = await executeRemotePlaybackCommand(
      { id: '2', action: 'scoring_toggle', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 2 },
      deps,
      state,
    );
    expect(sc.executed).toBe(true);
    expect(scoringSpy).toHaveBeenCalledWith(true);

    const rd = await executeRemotePlaybackCommand(
      { id: '3', action: 'recap_dismiss', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 3 },
      deps,
      state,
    );
    expect(rd.executed).toBe(true);
    expect(dismissSpy).toHaveBeenCalledWith(false);

    const rn = await executeRemotePlaybackCommand(
      { id: '4', action: 'recap_next', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 4 },
      deps,
      state,
    );
    expect(rn.executed).toBe(true);
    expect(dismissSpy).toHaveBeenCalledWith(true);

    const rp = await executeRemotePlaybackCommand(
      { id: '5', action: 'recap_pause_timer', payload: {}, client_id: 'c1', actor_name: 'Alex', ts_ms: 5 },
      deps,
      state,
    );
    expect(rp.executed).toBe(true);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
  });
});

describe('PartySessionService.applyRemotePartySync', () => {
  it('merges newly joined remote guests and queue assignments without losing local roster', () => {
    const mem = new Map();
    const storage = {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);

    const injector = createEnvironmentInjector(
      [
        TEST_SCHEDULER_PROVIDER,
        {
          provide: SongsService,
          useValue: { currentSong: signal(null), currentQueueTaskId: signal(null) },
        },
        {
          provide: AudioPlayerService,
          useValue: { hasMedia: false, setSemitoneShift: vi.fn().mockResolvedValue(undefined) },
        },
        {
          provide: SettingsService,
          useValue: {
            getProfiles: vi.fn(() => of([])),
            saveProfile: vi.fn(() => of(null)),
            deleteProfile: vi.fn(() => of(null)),
            syncProfiles: vi.fn((p) => of(p)),
            patchUiSettings: vi.fn(() => of({})),
          },
        },
      ],
      Injector.NULL,
    );

    const party = runInInjectionContext(injector, () => new PartySessionService());
    const localGuest = party.quickAddGuest('Host');

    party.applyRemotePartySync({
      roster: [
        localGuest,
        {
          id: 'guest-remote-1',
          name: 'Taylor',
          initials: 'T',
          avatar: null,
          accentColor: '#9b6aa0',
          voiceType: 'Alto',
          minHz: 174.6,
          maxHz: 698.4,
          minNote: 'F3',
          maxNote: 'F5',
          tessituraMinHz: 220,
          tessituraMaxHz: 523.25,
          isGuest: true,
        },
      ],
      queue_assignments: {
        'task-abc': {
          primarySingerId: 'guest-remote-1',
          secondarySingerId: null,
          prioritySingerId: null,
        },
      },
    });

    expect(party.roster().map((s) => s.name)).toEqual(['Host', 'Taylor']);
    expect(party.queueSinger('task-abc')?.name).toBe('Taylor');

    // Verify tessitura & note range updates sync back cleanly onto existing roster entries
    party.applyRemotePartySync({
      roster: [
        localGuest,
        {
          id: 'guest-remote-1',
          name: 'Taylor',
          initials: 'T',
          avatar: null,
          accentColor: '#9b6aa0',
          voiceType: 'Mezzo-Soprano',
          minHz: 196,
          maxHz: 784,
          minNote: 'G3',
          maxNote: 'G5',
          tessituraMinHz: 246.94,
          tessituraMaxHz: 587.33,
          isGuest: true,
        },
      ],
    });
    const syncedTaylor = party.roster().find((s) => s.id === 'guest-remote-1');
    expect(syncedTaylor?.minNote).toBe('G3');
    expect(syncedTaylor?.tessituraMaxHz).toBeCloseTo(587.33, 2);
    injector.destroy();
  });
});
