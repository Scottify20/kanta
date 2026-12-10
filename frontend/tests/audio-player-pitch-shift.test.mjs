import '@angular/compiler';
import { createEnvironmentInjector, Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { of, Subject } from 'rxjs';
import { TEST_SCHEDULER_PROVIDER } from './_test-helpers.mjs';

vi.mock('signalsmith-stretch', () => ({ default: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: vi.fn((path) => `asset://${path}`),
  isTauri: vi.fn(() => false),
}));

import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
import SignalsmithStretch from 'signalsmith-stretch';
import {
  AudioPlayerService,
  clampSemitoneShift,
  clampVolumeBoostDb,
} from '../src/app/core/audio/audio-player.service.ts';
import { MidiKaraokePlayerService } from '../src/app/core/audio/midi-karaoke-player.service.ts';
import { PlaybackSettingsService } from '../src/app/core/playback/playback-settings.service.ts';
import { SettingsService } from '../src/app/core/api/settings.service.ts';

class FakeAudioNode {
  connections = [];
  disconnect = vi.fn();
  listeners = new Map();

  connect(node) {
    this.connections.push(node);
    return node;
  }

  addEventListener(name, callback) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(callback);
    this.listeners.set(name, listeners);
  }

  dispatch(name) {
    for (const listener of this.listeners.get(name) ?? []) listener();
  }
}

class FakeAudioParam {
  constructor(value = 1) {
    this.value = value;
    this.cancelScheduledValues = vi.fn();
    this.cancelAndHoldAtTime = vi.fn();
    this.setValueAtTime = vi.fn();
    this.linearRampToValueAtTime = vi.fn();
    this.setTargetAtTime = vi.fn();
  }
}

class FakeAudio {
  constructor(src) {
    this.src = src;
    this.preload = '';
    this.crossOrigin = '';
    this.readyState = 1;
    this.duration = 100;
    this.currentTime = 0;
    this.playbackRate = 1;
    this.preservesPitch = true;
    this.error = null;
    this.listeners = new Map();
    this.play = vi.fn().mockResolvedValue(undefined);
    this.pause = vi.fn();
    this.load = vi.fn();
    this.removeAttribute = vi.fn();
    this.remove = vi.fn();
    this.setSinkId = vi.fn().mockResolvedValue(undefined);
  }

  getAttribute(name) {
    return name === 'src' ? this.src : null;
  }

  addEventListener(name, callback) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(callback);
    this.listeners.set(name, listeners);
  }

  dispatch(name) {
    for (const listener of this.listeners.get(name) ?? []) listener();
  }
}

const makeStretchNode = () => {
  const node = new FakeAudioNode();
  node.port = { close: vi.fn() };
  node.latency = vi.fn().mockResolvedValue(0.025);
  node.schedule = vi.fn().mockResolvedValue(undefined);
  node.stop = vi.fn().mockResolvedValue(undefined);
  return node;
};

const createAudioContext = () => {
  const gains = [];
  const context = {
    currentTime: 20,
    state: 'running',
    destination: new FakeAudioNode(),
    resume: vi.fn().mockResolvedValue(undefined),
    setSinkId: vi.fn().mockResolvedValue(undefined),
    createMediaElementSource: vi.fn(() => new FakeAudioNode()),
    createGain: vi.fn(() => {
      const gain = new FakeAudioNode();
      gain.gain = new FakeAudioParam();
      gains.push(gain);
      return gain;
    }),
    createBiquadFilter: vi.fn(() => {
      const filter = new FakeAudioNode();
      filter.type = 'peaking';
      filter.frequency = new FakeAudioParam(340);
      filter.Q = new FakeAudioParam(1);
      filter.gain = new FakeAudioParam(0);
      return filter;
    }),
    createAnalyser: vi.fn(() => {
      const analyser = new FakeAudioNode();
      analyser.fftSize = 2048;
      analyser.getFloatTimeDomainData = vi.fn();
      return analyser;
    }),
    createDynamicsCompressor: vi.fn(() => {
      const limiter = new FakeAudioNode();
      limiter.threshold = new FakeAudioParam(-24);
      limiter.knee = new FakeAudioParam(30);
      limiter.ratio = new FakeAudioParam(12);
      limiter.attack = new FakeAudioParam(0.003);
      limiter.release = new FakeAudioParam(0.25);
      return limiter;
    }),
  };
  return { context, gains };
};

function makeAudioPlayer() {
  const midiPlayer = {
    isLoading: signal(false),
    currentTime: signal(0),
    duration: signal(0),
    timeUpdated: new Subject(),
    durationUpdated: new Subject(),
    trackEnded: new Subject(),
    setAutoLevelEnabled: vi.fn(),
    setTempo: vi.fn(),
    setSemitoneShift: vi.fn(),
    setVocalsVolume: vi.fn(),
    setBackingVocalsVolume: vi.fn(),
    setInstrumentalVolume: vi.fn(),
    release: vi.fn(),
    unload: vi.fn(),
    pause: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
    seek: vi.fn(),
    hasLoadedMidi: false,
  };
  const injector = createEnvironmentInjector(
    [
      TEST_SCHEDULER_PROVIDER,
      {
        provide: PlaybackSettingsService,
        useValue: {
          registerUiDefaultsApplier: vi.fn(),
          syncUiDefaults: vi.fn(),
          midiAutoLevelEnabled: signal(true),
        },
      },
      {
        provide: SettingsService,
        useValue: {
          updateUiSettings: vi.fn(() => of({})),
        },
      },
      {
        provide: MidiKaraokePlayerService,
        useValue: midiPlayer,
      },
    ],
    Injector.NULL,
  );
  const service = runInInjectionContext(injector, () => new AudioPlayerService());
  return { service, injector };
}

describe('audio player pitch shifting and volume boost', () => {
  let audio;
  let injector;
  let context;
  let worklets;
  let audioElements;

  beforeEach(() => {
    worklets = [];
    audioElements = [];
    isTauri.mockReturnValue(false);
    convertFileSrc.mockClear();
    ({ context } = createAudioContext());
    vi.stubGlobal('AudioContext', class { constructor() { return context; } });
    vi.stubGlobal('Audio', class extends FakeAudio {
      constructor(src) {
        super(src);
        audioElements.push(this);
      }
    });
    vi.stubGlobal('HTMLMediaElement', { HAVE_METADATA: 1 });
    vi.stubGlobal('navigator', {});
    SignalsmithStretch.mockImplementation(async () => {
      const node = makeStretchNode();
      worklets.push(node);
      return node;
    });
    ({ service: audio, injector } = makeAudioPlayer());
  });

  afterEach(() => {
    audio?.release();
    injector?.destroy();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clamps semitone shifts and volume boost to supported ranges', () => {
    expect(clampSemitoneShift(-9)).toBe(-6);
    expect(clampSemitoneShift(3.5)).toBe(3.5);
    expect(clampSemitoneShift(9)).toBe(6);
    expect(clampSemitoneShift(Number.NaN)).toBe(0);
    expect(clampVolumeBoostDb(-2)).toBe(0);
    expect(clampVolumeBoostDb(3.25)).toBe(3.25);
    expect(clampVolumeBoostDb(10)).toBe(6);
    expect(clampVolumeBoostDb(Number.NaN)).toBe(0);
  });

  it('loads stems, preserves dialed semitone shift when toggled, and resets state on release', async () => {
    await audio.loadStems({
      vocals: '/vocals.ogg',
      instrumental: '/instrumental.ogg',
      master: '/master.ogg',
    });

    expect(audio.isKeyShiftEnabled()).toBe(true);
    expect(audio.effectiveSemitones()).toBe(0);
    expect(audio.hasLoadedSources({
      vocals: '/vocals.ogg',
      instrumental: '/instrumental.ogg',
      master: '/master.ogg',
    })).toBe(true);
    expect(audio.hasLoadedSources({
      vocals: '/vocals.ogg',
      instrumental: '/instrumental.ogg',
    })).toBe(false);

    await audio.setSemitoneShift(3);
    expect(audio.semitoneShift()).toBe(3);
    expect(audio.effectiveSemitones()).toBe(3);

    await audio.setKeyShiftEnabled(false);
    expect(audio.semitoneShift()).toBe(3);
    expect(audio.effectiveSemitones()).toBe(0);

    await audio.setKeyShiftEnabled(true);
    expect(audio.effectiveSemitones()).toBe(3);

    audio.release();
    expect(audio.semitoneShift()).toBe(0);
    expect(audio.isKeyShiftEnabled()).toBe(true);
    expect(audio.effectiveSemitones()).toBe(0);
    expect(audio.hasStems).toBe(false);
  });

  it('falls back gracefully when a Signalsmith Stretch worklet fails to initialize', async () => {
    SignalsmithStretch.mockRejectedValueOnce(new Error('worklet module unavailable'));
    const issues = [];
    audio.playbackIssues.subscribe((issue) => issues.push(issue));

    await audio.loadStems({
      vocals: '/vocals.ogg',
      instrumental: '/instrumental.ogg',
    });
    await audio.play();

    expect(audio.isPlaying()).toBe(true);
    expect(audio.playbackStarted()).toBe(true);
    audio.pause();
    expect(audio.isPlaying()).toBe(false);
    expect(audio.playbackStarted()).toBe(true);
  });
});
