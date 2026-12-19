import '@angular/compiler';
import {
  Injector,
  NgZone,
  createEnvironmentInjector,
  runInInjectionContext,
  signal,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TEST_SCHEDULER_PROVIDER } from './_test-helpers.mjs';
import { AudioPlayerService } from '../src/app/core/audio/audio-player.service.ts';
import { MelodyGuideSynthService } from '../src/app/core/audio/melody-guide-synth.service.ts';
import { MicPitchService } from '../src/app/core/audio/mic-pitch.service.ts';
import { NativeMicMonitorService } from '../src/app/core/audio/native-mic-monitor.service.ts';
import { PitchGuideService } from '../src/app/core/audio/pitch-guide.service.ts';
import { shouldShowStemSplitHint } from '../src/app/core/audio/pitch-guide.util.ts';
import { PartySessionService } from '../src/app/core/party/party-session.service.ts';
import { PlaybackSettingsService } from '../src/app/core/playback/playback-settings.service.ts';
import { ToastService } from '../src/app/core/shell/toast.service.ts';

const injectors = [];

function createFlushingEffectScheduler() {
  const queue = new Set();
  return {
    add(handle) {
      queue.add(handle);
    },
    schedule(handle) {
      queue.add(handle);
    },
    remove(handle) {
      queue.delete(handle);
    },
    flush() {
      const pending = Array.from(queue);
      queue.clear();
      for (const handle of pending) {
        if (typeof handle?.run === 'function') handle.run();
      }
    },
  };
}

function flushEffects(scheduler) {
  if (scheduler?.flush) {
    scheduler.flush();
    scheduler.flush();
  }
  return Promise.resolve();
}

function makeNativeMonitorMock() {
  const listeners = new Set();
  return {
    isTauriRuntime: true,
    supported: signal(true),
    preferNative: signal(true),
    running: signal(false),
    status: signal({ supported: true, running: false, estimatedRoundtripMs: 12 }),
    error: signal(''),
    pitchTelemetryActive: signal(false),
    disconnected: new Subject(),
    canUseNative: signal(true),
    inputChannels: signal(1),
    latencyBadgeText: signal(''),
    healthSummary: signal(''),
    onPitchFrame: vi.fn((cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    setPitchTelemetry: vi.fn().mockResolvedValue(true),
    start: vi.fn().mockResolvedValue(true),
    stop: vi.fn().mockResolvedValue(undefined),
    hardMuteImmediate: vi.fn(),
    pushParams: vi.fn(),
    refreshStatus: vi.fn().mockResolvedValue(null),
    probeSupport: vi.fn().mockResolvedValue(true),
    emitFrame(frame) {
      for (const cb of listeners) cb(frame);
    },
  };
}

function makeMicPitchInjector(nativeMock) {
  const audioMock = {
    playbackMixMatchDb: signal(0),
    playbackMixMatchReason: signal(''),
    outputDeviceId: signal(''),
    isPlaying: signal(false),
    hasMedia: false,
    tempo: signal(1),
    getPlaybackBleedGainScale: () => 0,
    getStemOutputLatencySeconds: () => 0,
    getLiveCurrentTime: () => 12,
    pause: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
  };
  const effectScheduler = createFlushingEffectScheduler();
  const injector = createEnvironmentInjector(
    [
      { provide: ɵChangeDetectionScheduler, useValue: { notify() {}, runningTick: false } },
      { provide: ɵEffectScheduler, useValue: effectScheduler },
      { provide: NgZone, useValue: { run: (fn) => fn(), runOutsideAngular: (fn) => fn() } },
      { provide: AudioPlayerService, useValue: audioMock },
      { provide: NativeMicMonitorService, useValue: nativeMock },
      {
        provide: ToastService,
        useValue: {
          notify: vi.fn(),
          dismissSlot: vi.fn(),
          error: vi.fn(),
          toggle: vi.fn(),
        },
      },
    ],
    Injector.NULL,
  );
  injectors.push(injector);
  const service = runInInjectionContext(injector, () => new MicPitchService());
  effectScheduler.flush();
  return { service, injector, effectScheduler, audioMock };
}

afterEach(() => {
  injectors.splice(0).forEach((inj) => inj.destroy());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    globalThis.localStorage?.clear?.();
  } catch {
    // ignore
  }
});

describe('MicPitchService native WASAPI vs Web Audio Worklet handoff', () => {
  it('prefers native 50 Hz telemetry with native latency and ignores worklet frames when active', async () => {
    const nativeMock = makeNativeMonitorMock();
    const { service, effectScheduler } = makeMicPitchInjector(nativeMock);
    const samples = [];
    service.onPitchSample((s) => samples.push(s));

    // Demand is initially false -> native pitch telemetry is not active.
    expect(service.pitchTelemetryNeeded()).toBe(false);
    expect(service.useNativePitchTelemetry()).toBe(false);

    service.active.set(true);
    nativeMock.running.set(true);
    service.setPitchTelemetryDemand('pitch-guide', true);
    await flushEffects(effectScheduler);

    expect(service.useNativePitchTelemetry()).toBe(true);
    expect(service.activePitchSource()).toBe('native');
    expect(nativeMock.setPitchTelemetry).toHaveBeenCalledWith(true, null, null);

    // Emit native voiced A4 (440 Hz) with 27 ms capture latency.
    nativeMock.emitFrame({
      seq: 1,
      timestampMs: 1000,
      captureLatencyMs: 27,
      f0Hz: 440,
      midiNote: 69,
      clarity: 0.94,
      rmsDb: -18,
      peak: 0.25,
      hnrDb: 18,
      vocalBandRatio: 0.92,
      voiced: true,
    });

    expect(samples).toHaveLength(1);
    expect(samples[0].hz).toBeCloseTo(440, 1);
    expect(service.getMonitoringInputLatencyMs()).toBe(27);

    // Stale duplicate seq and Worklet frames are both ignored (zero duplicate callbacks).
    nativeMock.emitFrame({
      seq: 1,
      timestampMs: 1000,
      captureLatencyMs: 27,
      f0Hz: 440,
      midiNote: 69,
      clarity: 0.94,
      rmsDb: -18,
      peak: 0.25,
      hnrDb: 18,
      vocalBandRatio: 0.92,
      voiced: true,
    });
    service.handleWorkletFrame({
      rms: 0.2,
      rmsDb: -14,
      peak: 0.4,
      hz: 330,
      clarity: 0.95,
      voiced: true,
    });
    expect(samples).toHaveLength(1);
  });

  it('falls back to Worklet while Web Audio analysis holder is active or native monitor stops', async () => {
    const nativeMock = makeNativeMonitorMock();
    const { service, effectScheduler } = makeMicPitchInjector(nativeMock);
    const samples = [];
    service.onPitchSample((s) => samples.push(s));

    service.active.set(true);
    nativeMock.running.set(true);
    service.setPitchTelemetryDemand('pitch-guide', true);
    await flushEffects(effectScheduler);
    expect(service.useNativePitchTelemetry()).toBe(true);

    // Acquiring Web Audio analysis (formant / calibration modal) pauses native telemetry.
    const release = service.acquireWebAudioAnalysis();
    await flushEffects(effectScheduler);
    expect(service.webAudioAnalysisRequired()).toBe(true);
    expect(service.useNativePitchTelemetry()).toBe(false);
    expect(service.activePitchSource()).toBe('worklet');
    expect(nativeMock.setPitchTelemetry).toHaveBeenLastCalledWith(false, null, null);

    service.handleWorkletFrame({
      rms: 0.2,
      rmsDb: -14,
      peak: 0.4,
      hz: 330,
      clarity: 0.95,
      voiced: true,
    });
    expect(samples).toHaveLength(1);
    expect(samples[0].hz).toBeCloseTo(330, 1);

    // Releasing Web Audio analysis restores native primary mode.
    release();
    await flushEffects(effectScheduler);
    expect(service.useNativePitchTelemetry()).toBe(true);
    expect(nativeMock.setPitchTelemetry).toHaveBeenLastCalledWith(true, null, null);

    // Stopping native monitor seamlessly falls back to Worklet.
    nativeMock.running.set(false);
    await flushEffects(effectScheduler);
    expect(service.useNativePitchTelemetry()).toBe(false);
    expect(service.activePitchSource()).toBe('worklet');

    // Disabling demand clears telemetry demand cleanly.
    service.setPitchTelemetryDemand('pitch-guide', false);
    await flushEffects(effectScheduler);
    expect(service.pitchTelemetryNeeded()).toBe(false);
  });
});

describe('Stem-split health hint visibility, dismissal, and actions', () => {
  function setupPitchGuide(payload) {
    const modeSig = signal('ribbon');
    const scoringSig = signal(false);
    const setBackingSpy = vi.fn();
    const demandSpy = vi.fn();
    const resetSpy = vi.fn();
    const fetchSpy = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: async () => payload,
    });
    vi.stubGlobal('fetch', fetchSpy);

    const injector = createEnvironmentInjector(
      [
        TEST_SCHEDULER_PROVIDER,
        {
          provide: AudioPlayerService,
          useValue: {
            isPlaying: signal(false),
            setBackingVocalsVolume: setBackingSpy,
          },
        },
        {
          provide: MicPitchService,
          useValue: {
            active: signal(false),
            starting: signal(false),
            permissionState: signal('unknown'),
            monitorEnabled: signal(false),
            start: vi.fn().mockResolvedValue(true),
            stop: vi.fn(),
            setSingerRangePrior: vi.fn(),
            setPitchTelemetryDemand: demandSpy,
            resetPitchTrackingState: resetSpy,
          },
        },
        { provide: PartySessionService, useValue: { currentSinger: signal(null) } },
        {
          provide: PlaybackSettingsService,
          useValue: {
            pitchGuideMode: modeSig,
            scoringEnabled: scoringSig,
            setPitchGuideMode: vi.fn((m) => modeSig.set(m)),
            cyclePitchGuideMode: vi.fn(() => modeSig()),
          },
        },
        { provide: MelodyGuideSynthService, useValue: { mode: signal('off') } },
      ],
      Injector.NULL,
    );
    injectors.push(injector);
    const service = runInInjectionContext(injector, () => new PitchGuideService());
    return { service, fetchSpy, setBackingSpy, demandSpy, resetSpy };
  }

  it('shows hint only for inverted_or_wide and respects dismissal', () => {
    const dismissed = new Set(['Artist\u0000Album\u0000Other']);
    expect(shouldShowStemSplitHint('clean', 'A\u0000B\u0000C', dismissed)).toBe(false);
    expect(shouldShowStemSplitHint('partial_dropouts', 'A\u0000B\u0000C', dismissed)).toBe(false);
    expect(shouldShowStemSplitHint('inverted_or_wide', 'A\u0000B\u0000C', dismissed)).toBe(true);
    expect(shouldShowStemSplitHint('inverted_or_wide', 'Artist\u0000Album\u0000Other', dismissed)).toBe(
      false,
    );
  });

  it('supports Keep Backing Unmuted, dismissal, and invalidateSong refresh', async () => {
    const invertedPayload = {
      schema: 'kanta.pitch_guide',
      version: 2,
      tier: 3,
      source: 'combined_vocals_f0',
      status: 'ready',
      duration_ms: 4000,
      key_tonic: 'C',
      key_mode: 'major',
      scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
      stem_split_health: 'inverted_or_wide',
      lead_coverage_ratio: 0.15,
      backing_dominance_ratio: 0.88,
      notes: [],
      contour: null,
    };
    const song = { artist: 'Artist', album: 'Album', title: 'Track' };
    const { service, fetchSpy, setBackingSpy } = setupPitchGuide(invertedPayload);

    await service.loadForSong(song);
    expect(service.activeStemSplitHealth()).toBe('inverted_or_wide');
    expect(service.showStemSplitHint()).toBe(true);
    expect(service.isStemSplitHintVisibleForSong(song)).toBe(true);

    service.keepBackingUnmutedForSong(song);
    expect(setBackingSpy).toHaveBeenCalledWith(1);
    expect(service.showStemSplitHint()).toBe(false);

    // Invalidating clears dismissal and refetches with ?refresh=true.
    fetchSpy.mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: async () => ({
        ...invertedPayload,
        tier: 2,
        source: 'lead_vocals_f0',
        stem_split_health: 'clean',
        lead_coverage_ratio: 0.94,
        backing_dominance_ratio: 0.08,
      }),
    });

    service.invalidateSong(song, true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[1][0])).toContain('?refresh=true');
    expect(service.activeStemSplitHealth()).toBe('clean');
    expect(service.showStemSplitHint()).toBe(false);
  });
});
