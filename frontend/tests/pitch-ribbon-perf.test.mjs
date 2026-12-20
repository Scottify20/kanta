import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

import { AudioPlayerService } from '../src/app/core/audio/audio-player.service.ts';
import { MicPitchService } from '../src/app/core/audio/mic-pitch.service.ts';
import {
  LivePitchTracker,
  NativeFrameClock,
  PitchSampleRingBuffer,
  shouldAcceptNativeSeq,
} from '../src/app/core/audio/mic-pitch.util.ts';
import { NativeMicMonitorService } from '../src/app/core/audio/native-mic-monitor.service.ts';
import {
  decodePitchGuide,
  findVisibleNoteRange,
  findVisibleWordRange,
  hasVocalActivityInWindow,
} from '../src/app/core/audio/pitch-guide.util.ts';
import { ToastService } from '../src/app/core/shell/toast.service.ts';
import {
  MonotonicPlayheadClock,
  RibbonRafController,
} from '../src/app/features/player/ui/pitch-guide-ribbon/pitch-ribbon-clock.ts';
import { PitchRibbonRenderer } from '../src/app/features/player/ui/pitch-guide-ribbon/pitch-ribbon-renderer.ts';

function makeSample(capturedPerfMs, midi = 60, songTimeMs = capturedPerfMs) {
  return {
    capturedPerfMs,
    songTimeMs,
    midi,
    hz: midi === null ? null : 440 * 2 ** ((midi - 69) / 12),
    clarity: 0.9,
    rmsDb: -18,
    isSinging: midi !== null,
    bleedRejected: false,
  };
}

function makeNote(start_ms, end_ms, midi_exact = 60) {
  return {
    start_ms,
    end_ms,
    midi_note: Math.round(midi_exact),
    midi_exact,
    confidence: 0.9,
    energy_db: -6,
    vibrato: false,
    glide: false,
    spoken: false,
    harmony: false,
  };
}

const injectors = [];

afterEach(() => {
  injectors.splice(0).forEach((inj) => inj.destroy());
  vi.restoreAllMocks();
});

describe('PitchSampleRingBuffer', () => {
  it('overwrites oldest entries at fixed capacity and preserves chronological order', () => {
    const buf = new PitchSampleRingBuffer(4);
    for (let i = 1; i <= 6; i++) {
      buf.push(makeSample(i * 100, 60 + i));
    }
    expect(buf.length).toBe(4);
    expect(buf.getRecentSince().map((s) => s.capturedPerfMs)).toEqual([300, 400, 500, 600]);
    expect(buf.getLatest()?.capturedPerfMs).toBe(600);
  });

  it('prunes samples strictly older than minCapturedPerfMs and reuses output array in-place', () => {
    const buf = new PitchSampleRingBuffer(10);
    for (let i = 0; i < 8; i++) {
      buf.push(makeSample(i * 500, 60));
    }
    buf.pruneOlderThan(1500);
    expect(buf.length).toBe(5);
    expect(buf.getRecentSince()[0].capturedPerfMs).toBe(1500);

    const scratch = [];
    const firstRef = scratch;
    const count1 = buf.copyRecentSince(2000, scratch);
    expect(count1).toBe(4);
    expect(scratch).toBe(firstRef);
    expect(scratch.map((s) => s.capturedPerfMs)).toEqual([2000, 2500, 3000, 3500]);

    const count2 = buf.copyRecentSince(3000, scratch);
    expect(count2).toBe(2);
    expect(scratch).toBe(firstRef);
    expect(scratch).toHaveLength(2);
    expect(scratch.map((s) => s.capturedPerfMs)).toEqual([3000, 3500]);

    buf.clear();
    expect(buf.length).toBe(0);
    expect(buf.getLatest()).toBeNull();
  });
});

describe('windowed note, word, and vocal activity lookups', () => {
  it('advancing cursor matches binary search and handles forward/backward seeks', () => {
    const notes = [];
    for (let i = 0; i < 50; i++) {
      notes.push(makeNote(i * 1000, i * 1000 + 600, 55 + (i % 12)));
    }

    const r1 = findVisibleNoteRange(notes, 10000, 14000, 0);
    expect(r1).toEqual({ start: 10, end: 15 });

    // Advancing cursor fast path
    const r2 = findVisibleNoteRange(notes, 11000, 15000, r1.start);
    expect(r2).toEqual({ start: 11, end: 16 });

    // Backward seek falls back to binary search
    const r3 = findVisibleNoteRange(notes, 2000, 4500, r2.start);
    expect(r3).toEqual({ start: 2, end: 5 });

    // Out-of-bounds window returns empty range
    const r4 = findVisibleNoteRange(notes, 90000, 95000, r3.start);
    expect(r4.start).toBe(r4.end);
  });

  it('findVisibleWordRange returns strictly overlapping words across cursor and seeks', () => {
    const words = Array.from({ length: 20 }, (_, i) => ({
      startMs: i * 800,
      endMs: i * 800 + 500,
      text: `w${i}`,
      lineIndex: Math.floor(i / 4),
      agent: 'v1',
    }));

    const r1 = findVisibleWordRange(words, 4000, 6500, 0);
    expect(r1).toEqual({ start: 5, end: 9 });
    expect(findVisibleWordRange(words, 4800, 7200, r1.start)).toEqual({ start: 6, end: 10 });
    expect(findVisibleWordRange(words, 500, 1800, 10)).toEqual({ start: 0, end: 3 });
  });

  it('hasVocalActivityInWindow uses binary search over lyrics accurately', () => {
    const lyrics = Array.from({ length: 100 }, (_, i) => ({
      startTimeMs: i * 4000,
      durationMs: 2000,
      words: i === 25 ? '' : `Line ${i}`,
      isInstrumental: i === 50,
    }));

    expect(hasVocalActivityInWindow(null, lyrics, 40500, 0, 500, 1000)).toBe(true);
    expect(hasVocalActivityInWindow(null, lyrics, 100500, 0, 400, 400)).toBe(false);
    expect(hasVocalActivityInWindow(null, lyrics, 200500, 0, 400, 400)).toBe(false);
    expect(hasVocalActivityInWindow(null, lyrics, 200500, 0, 400, 4000)).toBe(true);
  });
});

describe('MonotonicPlayheadClock', () => {
  it('ignores coarse HTMLAudioElement.currentTime jitter within the 18ms deadband', () => {
    const clock = new MonotonicPlayheadClock();
    const t0 = clock.sample({ playing: true, rawSongMs: 1000, perfMs: 100, audioCtxSec: 1.0, tempo: 1 });
    expect(t0).toBe(1000);

    // Raw HTMLAudioElement clock stays frozen while AudioContext advances smoothly by 16.6ms.
    const t1 = clock.sample({ playing: true, rawSongMs: 1000, perfMs: 116.6, audioCtxSec: 1.0166, tempo: 1 });
    expect(t1).toBeCloseTo(1016.6, 2);

    // Still within 18ms deadband on next tick -> wait, at 1016.6 raw=1000 => err=-16.6 (inside deadband).
    // At 1033.2 raw jumps to 1030 => err=-3.2 (pure monotonic progression continues smoothly).
    const t2 = clock.sample({ playing: true, rawSongMs: 1030, perfMs: 133.2, audioCtxSec: 1.0332, tempo: 1 });
    expect(t2).toBeCloseTo(1033.2, 2);
    expect(t2).toBeGreaterThan(t1);
  });

  it('gently damps drift outside deadband without reversing, snaps on seeks, and resets on pause', () => {
    const clock = new MonotonicPlayheadClock();
    clock.sample({ playing: true, rawSongMs: 5000, perfMs: 0, audioCtxSec: null, tempo: 1 });

    // Negative drift beyond deadband (-80ms) must not move backwards.
    const afterLag = clock.sample({ playing: true, rawSongMs: 4936, perfMs: 16, audioCtxSec: null, tempo: 1 });
    expect(afterLag).toBeGreaterThanOrEqual(5000);

    // Forward seek (>= 260ms jump) snaps immediately.
    const snapped = clock.sample({ playing: true, rawSongMs: 15000, perfMs: 32, audioCtxSec: null, tempo: 1 });
    expect(snapped).toBe(15000);

    // Pause resets anchor to raw position.
    const paused = clock.sample({ playing: false, rawSongMs: 12345, perfMs: 48, audioCtxSec: null, tempo: 1 });
    expect(paused).toBe(12345);

    const resumed = clock.sample({ playing: true, rawSongMs: 12345, perfMs: 1000, audioCtxSec: null, tempo: 1 });
    expect(resumed).toBe(12345);
  });
});

describe('RibbonRafController lifecycle', () => {
  it('never stacks loops on repeated start/pause/resume and cancels stale frames', () => {
    let nextId = 1;
    const pending = new Map();
    const cancelled = [];

    const schedule = vi.fn((cb) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    });
    const cancel = vi.fn((id) => {
      cancelled.push(id);
      pending.delete(id);
    });

    let active = true;
    const ticks = [];
    const ctrl = new RibbonRafController(
      (nowMs) => {
        ticks.push(nowMs);
        return active;
      },
      schedule,
      cancel,
    );

    ctrl.start();
    ctrl.start();
    ctrl.start();
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(pending.size).toBe(1);
    expect(ctrl.isRunning).toBe(true);

    // Grab the first callback reference before stopping to simulate a stale queued frame firing late.
    const [firstId, firstCb] = pending.entries().next().value;
    ctrl.stop();
    expect(cancel).toHaveBeenCalledWith(firstId);
    expect(ctrl.isRunning).toBe(false);

    // Firing the stale callback after stop() must NOT execute or reschedule.
    firstCb(100);
    expect(ticks).toEqual([]);
    expect(pending.size).toBe(0);

    const fireNext = (nowMs) => {
      const [id, cb] = pending.entries().next().value;
      pending.delete(id);
      cb(nowMs);
    };

    // Resume starts exactly one loop and advances cleanly across frames.
    ctrl.start();
    expect(schedule).toHaveBeenCalledTimes(2);
    fireNext(116);
    expect(ticks).toEqual([116]);
    expect(pending.size).toBe(1);

    // Returning false stops rescheduling cleanly.
    active = false;
    fireNext(132);
    expect(ticks).toEqual([116, 132]);
    expect(pending.size).toBe(0);
    expect(ctrl.isRunning).toBe(false);
  });
});

describe('MicPitchService 50 Hz throttling', () => {
  it('writes ring buffer on every 50 Hz frame while throttling NgZone UI signal updates to ~11 Hz', () => {
    const ngZoneRuns = [];
    const nativeMock = {
      isTauriRuntime: true,
      supported: signal(true),
      preferNative: signal(true),
      running: signal(true),
      status: signal({ supported: true, running: true, estimatedRoundtripMs: 10 }),
      error: signal(''),
      pitchTelemetryActive: signal(true),
      disconnected: new Subject(),
      canUseNative: signal(true),
      inputChannels: signal(1),
      latencyBadgeText: signal(''),
      healthSummary: signal(''),
      onPitchFrame: vi.fn(() => () => {}),
      setPitchTelemetry: vi.fn().mockResolvedValue(true),
      start: vi.fn().mockResolvedValue(true),
      stop: vi.fn().mockResolvedValue(undefined),
      hardMuteImmediate: vi.fn(),
      pushParams: vi.fn(),
      refreshStatus: vi.fn().mockResolvedValue(null),
      probeSupport: vi.fn().mockResolvedValue(true),
    };
    const audioMock = {
      playbackMixMatchDb: signal(0),
      playbackMixMatchReason: signal(''),
      outputDeviceId: signal(''),
      isPlaying: signal(false),
      hasMedia: false,
      tempo: signal(1),
      getPlaybackBleedGainScale: () => 0,
      getStemOutputLatencySeconds: () => 0,
      getLiveCurrentTime: () => 5,
      pause: vi.fn(),
      play: vi.fn().mockResolvedValue(undefined),
    };
    const injector = createEnvironmentInjector(
      [
        { provide: ɵChangeDetectionScheduler, useValue: { notify() {}, runningTick: false } },
        { provide: ɵEffectScheduler, useValue: { add() {}, schedule() {}, remove() {} } },
        {
          provide: NgZone,
          useValue: {
            run: (fn) => {
              ngZoneRuns.push(1);
              return fn();
            },
            runOutsideAngular: (fn) => fn(),
          },
        },
        { provide: AudioPlayerService, useValue: audioMock },
        { provide: NativeMicMonitorService, useValue: nativeMock },
        {
          provide: ToastService,
          useValue: { notify: vi.fn(), dismissSlot: vi.fn(), error: vi.fn(), toggle: vi.fn() },
        },
      ],
      Injector.NULL,
    );
    injectors.push(injector);
    const service = runInInjectionContext(injector, () => new MicPitchService());

    // Emit 25 frames at 50 Hz (20ms apart = 500ms) with tiny sub-threshold jitter on a steady A4.
    for (let i = 0; i < 25; i++) {
      service.processPitchTelemetryFrame({
        now: 1000 + i * 20,
        rawDb: -20,
        workletDb: -20,
        rawPeak: 0.2,
        voiced: true,
        hz: 440 + (i % 2) * 0.05,
        clarity: 0.92,
        hnrDb: 20,
        vocalBandRatio: 0.95,
        inputLatencyMs: 25,
        fromNative: true,
      });
    }

    const scratch = [];
    const copied = service.copyRecentPitchSamples(0, scratch);
    expect(copied).toBe(25);
    // Steady values + 90ms throttle should enter NgZone far fewer than 25 times (initial + singing onset only).
    expect(ngZoneRuns.length).toBeLessThanOrEqual(4);
  });
});

describe('PitchRibbonRenderer latency-aligned short note hit fill & orb smoothing', () => {
  it('fills short capsules using sample.songTimeMs even when nowSongMs has already passed', () => {
    const noop = () => {};
    const fakeGrad = { addColorStop: noop };
    const ctx = {
      setTransform: noop,
      clearRect: noop,
      fillRect: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      arcTo: noop,
      bezierCurveTo: noop,
      fill: noop,
      stroke: noop,
      setLineDash: noop,
      fillText: noop,
      measureText: () => ({ width: 20 }),
      createLinearGradient: () => fakeGrad,
      globalCompositeOperation: 'source-over',
      globalAlpha: 1,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ctx,
    };

    const renderer = new PitchRibbonRenderer(fakeCanvas);
    renderer.resize(800, 180, 16);

    const guide = decodePitchGuide({
      schema: 'kanta.pitch_guide',
      version: 1,
      tier: 1,
      source: 'midi',
      status: 'ready',
      duration_ms: 10000,
      key_tonic: 'C',
      key_mode: 'major',
      scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
      notes: [
        {
          start_ms: 1000,
          end_ms: 1160,
          midi_note: 64,
          midi_exact: 64,
          confidence: 0.95,
          energy_db: -14,
          vibrato: false,
          glide: false,
          spoken: false,
          harmony: false,
        },
      ],
      contour: null,
    });

    const state = {
      guide,
      timedWords: [],
      lyrics: null,
      lyricsOffsetMs: 0,
      mode: 'ribbon',
      transposeSemitones: 0,
      tempo: 1,
      accentColor: '#4ade80',
      reducedGlass: false,
      reducedMotion: false,
      showWords: false,
      expanded: false,
      isPlaying: true,
      loopStartMs: null,
      loopEndMs: null,
      loopEnabled: false,
      countInSec: 0,
    };

    // nowSongMs is 1240 (80 ms PAST the 1000..1160 short note), while sample.songTimeMs is 1080 (dead center).
    const samples = [makeSample(1200, 64, 1080)];
    renderer.render(1220, 1240, state, samples, null);

    expect(renderer.noteHitFill.get(0)).toBeGreaterThanOrEqual(0.55);

    // Next frame with a sudden gap & pitch shift keeps smoothing stable without throwing.
    renderer.render(1236, 1256, state, [...samples, makeSample(1230, 67, 1096)], null);
    expect(renderer.smoothedOrbMidi).not.toBeNull();
    expect(renderer.smoothedOrbMidi).toBeGreaterThan(64);
    expect(renderer.smoothedOrbMidi).toBeLessThan(67);
  });

  it('fills short 100 ms capsules via boundary neighbor snap when samples land 35 ms past the bar edge', () => {
    const noop = () => {};
    const fakeGrad = { addColorStop: noop };
    const ctx = {
      setTransform: noop,
      clearRect: noop,
      fillRect: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      arcTo: noop,
      bezierCurveTo: noop,
      fill: noop,
      stroke: noop,
      setLineDash: noop,
      fillText: noop,
      measureText: () => ({ width: 20 }),
      createLinearGradient: () => fakeGrad,
      globalCompositeOperation: 'source-over',
      globalAlpha: 1,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    };
    const fakeCanvas = { width: 0, height: 0, getContext: () => ctx };
    const renderer = new PitchRibbonRenderer(fakeCanvas);
    renderer.resize(800, 180, 16);

    const guide = decodePitchGuide({
      schema: 'kanta.pitch_guide',
      version: 2,
      tier: 1,
      source: 'midi',
      status: 'ready',
      duration_ms: 5000,
      key_tonic: 'C',
      key_mode: 'major',
      scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
      notes: [makeNote(1000, 1100, 64), makeNote(1120, 1220, 69)],
      contour: null,
    });

    const state = {
      guide,
      timedWords: [],
      lyrics: null,
      lyricsOffsetMs: 0,
      mode: 'ribbon',
      transposeSemitones: 0,
      tempo: 1,
      accentColor: '#4ade80',
      reducedGlass: false,
      reducedMotion: false,
      showWords: false,
      expanded: false,
      isPlaying: true,
      difficulty: 'casual',
      octaveFold: true,
      loopStartMs: null,
      loopEndMs: null,
      loopEnabled: false,
      countInSec: 0,
    };

    // Sample arrives at 1135 ms (35 ms past the 1000..1100 short bar, inside next bar 69) singing MIDI 64.
    const samples = [makeSample(1160, 64, 1135)];
    renderer.render(1180, 1180, state, samples, null);

    expect(renderer.noteHitFill.get(0)).toBeGreaterThanOrEqual(0.65);
  });

  it('guards context loss, collapses zero-dx trail points, clamps offscreen capsules, and zeroes canvas on dispose', () => {
    const noop = () => {};
    let lost = false;
    const drawCalls = { bezier: 0, roundRects: [] };
    const fakeGrad = { addColorStop: noop };
    const ctx = {
      isContextLost: () => lost,
      setTransform: noop,
      clearRect: noop,
      fillRect: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      arcTo: (x1) => {
        drawCalls.roundRects.push(x1);
      },
      bezierCurveTo: () => {
        drawCalls.bezier++;
      },
      fill: noop,
      stroke: noop,
      setLineDash: noop,
      fillText: noop,
      measureText: () => ({ width: 20 }),
      createLinearGradient: () => fakeGrad,
      globalCompositeOperation: 'source-over',
      globalAlpha: 1,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    };
    const fakeCanvas = { width: 0, height: 0, getContext: () => ctx };
    const renderer = new PitchRibbonRenderer(fakeCanvas);
    renderer.resize(800, 180, 16);

    const guide = decodePitchGuide({
      schema: 'kanta.pitch_guide',
      version: 1,
      tier: 1,
      source: 'midi',
      status: 'ready',
      duration_ms: 20000,
      key_tonic: 'C',
      key_mode: 'major',
      scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
      notes: [makeNote(0, 18000, 60)],
      contour: null,
    });
    const state = {
      guide,
      timedWords: [],
      lyrics: null,
      lyricsOffsetMs: 0,
      mode: 'ribbon',
      transposeSemitones: 0,
      tempo: 1,
      accentColor: '#4ade80',
      reducedGlass: false,
      reducedMotion: false,
      showWords: false,
      expanded: false,
      isPlaying: true,
      loopStartMs: null,
      loopEndMs: null,
      loopEnabled: false,
      countInSec: 0,
    };

    // Context lost skips drawing completely.
    lost = true;
    renderer.render(1000, 5000, state, [makeSample(990, 60, 4990), makeSample(1000, 62, 4990)], null);
    expect(drawCalls.bezier).toBe(0);
    expect(drawCalls.roundRects.length).toBe(0);

    // Context active: duplicate-X points collapse instead of producing degenerate vertical Beziers.
    lost = false;
    renderer.render(
      1000,
      5000,
      state,
      [
        makeSample(960, 60, 4900),
        makeSample(970, 63, 4900.1),
        makeSample(980, 64, 4900.2),
        makeSample(990, 60, 4900.3),
      ],
      null,
    );
    expect(drawCalls.bezier).toBe(0);
    // Clamped offscreen capsule never emits extreme X coordinates.
    expect(drawCalls.roundRects.length).toBeGreaterThan(0);
    for (const x of drawCalls.roundRects) {
      expect(x).toBeGreaterThanOrEqual(-24);
      expect(x).toBeLessThanOrEqual(824);
    }

    // dispose() zeroes backing store dimensions to release GPU VRAM.
    renderer.dispose();
    expect(fakeCanvas.width).toBe(0);
    expect(fakeCanvas.height).toBe(0);
  });
});

describe('MicPitchService non-sticking jump confirmation', () => {
  it('holds one isolated >7st low-clarity outlier and accepts on the second consecutive frame', () => {
    const nativeMock = {
      isTauriRuntime: true,
      supported: signal(true),
      preferNative: signal(true),
      running: signal(true),
      status: signal({ supported: true, running: true, estimatedRoundtripMs: 10 }),
      error: signal(''),
      pitchTelemetryActive: signal(true),
      disconnected: new Subject(),
      canUseNative: signal(true),
      inputChannels: signal(1),
      latencyBadgeText: signal(''),
      healthSummary: signal(''),
      onPitchFrame: vi.fn(() => () => {}),
      setPitchTelemetry: vi.fn().mockResolvedValue(true),
      start: vi.fn().mockResolvedValue(true),
      stop: vi.fn().mockResolvedValue(undefined),
      hardMuteImmediate: vi.fn(),
      pushParams: vi.fn(),
      refreshStatus: vi.fn().mockResolvedValue(null),
      probeSupport: vi.fn().mockResolvedValue(true),
    };
    const audioMock = {
      playbackMixMatchDb: signal(0),
      playbackMixMatchReason: signal(''),
      outputDeviceId: signal(''),
      isPlaying: signal(true),
      hasMedia: true,
      tempo: signal(1),
      getPlaybackBleedGainScale: () => 0,
      getStemOutputLatencySeconds: () => 0,
      getAudioContextTimeSeconds: () => null,
      getLiveCurrentTime: () => 5,
      pause: vi.fn(),
      play: vi.fn().mockResolvedValue(undefined),
    };
    const injector = createEnvironmentInjector(
      [
        { provide: ɵChangeDetectionScheduler, useValue: { notify() {}, runningTick: false } },
        { provide: ɵEffectScheduler, useValue: { add() {}, schedule() {}, remove() {} } },
        {
          provide: NgZone,
          useValue: { run: (fn) => fn(), runOutsideAngular: (fn) => fn() },
        },
        { provide: AudioPlayerService, useValue: audioMock },
        { provide: NativeMicMonitorService, useValue: nativeMock },
        {
          provide: ToastService,
          useValue: { notify: vi.fn(), dismissSlot: vi.fn(), error: vi.fn(), toggle: vi.fn() },
        },
      ],
      Injector.NULL,
    );
    injectors.push(injector);
    const service = runInInjectionContext(injector, () => new MicPitchService());

    // Establish stable pitch around C4 (261.63 Hz, MIDI 60).
    for (let i = 0; i < 3; i++) {
      service.processPitchTelemetryFrame({
        now: 1000 + i * 20,
        rawDb: -20,
        workletDb: -20,
        rawPeak: 0.25,
        voiced: true,
        hz: 261.63,
        clarity: 0.85,
        hnrDb: 18,
        vocalBandRatio: 0.9,
        inputLatencyMs: 25,
        fromNative: true,
      });
    }
    expect(service.getLatestPitchSample()?.midi).toBeCloseTo(60, 1);

    // First frame >7 st jump (A4 = 440 Hz, MIDI 69) with clarity 0.66 is held for 1 frame (not latched to 60).
    service.processPitchTelemetryFrame({
      now: 1060,
      rawDb: -20,
      workletDb: -20,
      rawPeak: 0.25,
      voiced: true,
      hz: 440,
      clarity: 0.66,
      hnrDb: 14,
      vocalBandRatio: 0.88,
      inputLatencyMs: 25,
      fromNative: true,
    });
    expect(service.getLatestPitchSample()?.midi).toBeNull();

    // Second consecutive frame at A4 (440 Hz, MIDI 69) with clarity 0.66 confirms and accepts immediately.
    service.processPitchTelemetryFrame({
      now: 1080,
      rawDb: -20,
      workletDb: -20,
      rawPeak: 0.25,
      voiced: true,
      hz: 440,
      clarity: 0.66,
      hnrDb: 14,
      vocalBandRatio: 0.88,
      inputLatencyMs: 25,
      fromNative: true,
    });
    expect(service.getLatestPitchSample()?.midi).toBeCloseTo(69, 1);
    expect(service.getLatestPitchSample()?.voiced).toBe(true);
  });

  it('tracks direct ±12 st and ±11 st leaps without folding onto the previous octave and recovers from WASAPI seq restart', () => {
    const nativeMock = {
      supported: signal(true),
      running: signal(true),
      canUseNative: signal(true),
      inputChannels: signal(1),
      exclusiveCapture: signal(false),
      disconnected: new Subject(),
      onPitchFrame: vi.fn().mockReturnValue(() => undefined),
      setPitchTelemetry: vi.fn().mockResolvedValue(true),
      start: vi.fn().mockResolvedValue(true),
      stop: vi.fn().mockResolvedValue(undefined),
      hardMuteImmediate: vi.fn(),
      pushParams: vi.fn(),
      refreshStatus: vi.fn().mockResolvedValue(null),
      probeSupport: vi.fn().mockResolvedValue(true),
    };
    const audioMock = {
      playbackMixMatchDb: signal(0),
      playbackMixMatchReason: signal(''),
      outputDeviceId: signal(''),
      isPlaying: signal(true),
      hasMedia: true,
      tempo: signal(1),
      getPlaybackBleedGainScale: () => 0,
      getStemOutputLatencySeconds: () => 0,
      getAudioContextTimeSeconds: () => null,
      getLiveCurrentTime: () => 5,
      pause: vi.fn(),
      play: vi.fn().mockResolvedValue(undefined),
    };
    const injector = createEnvironmentInjector(
      [
        { provide: ɵChangeDetectionScheduler, useValue: { notify() {}, runningTick: false } },
        { provide: ɵEffectScheduler, useValue: { add() {}, schedule() {}, remove() {} } },
        {
          provide: NgZone,
          useValue: { run: (fn) => fn(), runOutsideAngular: (fn) => fn() },
        },
        { provide: AudioPlayerService, useValue: audioMock },
        { provide: NativeMicMonitorService, useValue: nativeMock },
        {
          provide: ToastService,
          useValue: { notify: vi.fn(), dismissSlot: vi.fn(), error: vi.fn(), toggle: vi.fn() },
        },
      ],
      Injector.NULL,
    );
    injectors.push(injector);
    const service = runInInjectionContext(injector, () => new MicPitchService());
    service.active.set(true);
    service.muted.set(false);
    service.setPitchTelemetryDemand('test-owner', true);

    const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);
    const emit = (seq, timestampMs, midi, clarity = 0.96) => {
      service.handleNativePitchFrame({
        seq,
        timestampMs,
        captureLatencyMs: 22,
        f0Hz: midiToHz(midi),
        midiNote: midi,
        clarity,
        rmsDb: -18,
        peak: 0.3,
        hnrDb: 20,
        vocalBandRatio: 0.92,
        voiced: true,
      });
    };

    // High sequence run: C4 (60) -> C5 (72) -> B4 (71) -> C4 (60)
    emit(500, 1000, 60);
    emit(501, 1020, 60);
    expect(service.getLatestPitchSample()?.midi).toBeCloseTo(60, 1);

    emit(502, 1040, 72);
    expect(service.getLatestPitchSample()?.midi).toBeCloseTo(72, 1);
    emit(503, 1060, 71);
    expect(service.getLatestPitchSample()?.midi).toBeCloseTo(71, 1);
    emit(504, 1080, 60);
    expect(service.getLatestPitchSample()?.midi).toBeCloseTo(60, 1);

    // Simulated WASAPI restart sends seq=1 after lastNativeSeq=504 -> must recover immediately.
    emit(1, 20, 64);
    expect(service.getLatestPitchSample()?.midi).toBeCloseTo(64, 1);
  });
});

describe('LivePitchTracker stability and leap tracking', () => {
  const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

  it('tracks direct ±12 st and ±11 st leaps without octave folding or latching', () => {
    const tracker = new LivePitchTracker();
    let lastVoiced = 0;

    const push = (tMs, midi, clarity = 0.96) => {
      lastVoiced = tMs;
      return tracker.update(true, midiToHz(midi), clarity, tMs, lastVoiced);
    };

    expect(push(0, 60).midi).toBeCloseTo(60, 2);
    expect(push(20, 60).midi).toBeCloseTo(60, 2);
    expect(push(40, 72).midi).toBeCloseTo(72, 2);
    expect(push(60, 71).midi).toBeCloseTo(71, 2);
    expect(push(80, 60).midi).toBeCloseTo(60, 2);
  });

  it('rejects isolated 1-frame spikes and phrase-onset consonant spikes while confirming real leaps on frame 2', () => {
    const tracker = new LivePitchTracker();

    // Phrase-onset low-clarity consonant spike held until a 2nd consistent frame arrives.
    expect(tracker.update(true, midiToHz(74), 0.65, 100, 100).midi).toBeNull();
    expect(tracker.update(true, midiToHz(60), 0.85, 120, 120).midi).toBeCloseTo(60, 2);
    expect(tracker.update(true, midiToHz(60), 0.85, 140, 140).midi).toBeCloseTo(60, 2);

    // Isolated +4 st spike at clarity 0.72 is rejected.
    expect(tracker.update(true, midiToHz(64), 0.72, 160, 160).midi).toBeNull();
    expect(tracker.update(true, midiToHz(60), 0.85, 180, 180).midi).toBeCloseTo(60, 2);

    // Isolated +7 st spike at clarity 0.88 is rejected.
    expect(tracker.update(true, midiToHz(67), 0.88, 200, 200).midi).toBeNull();
    expect(tracker.update(true, midiToHz(60), 0.85, 220, 220).midi).toBeCloseTo(60, 2);

    // Genuine 2-frame melodic leap at moderate clarity (0.80) confirms on frame 2 without median lag.
    expect(tracker.update(true, midiToHz(65), 0.80, 240, 240).midi).toBeNull();
    expect(tracker.update(true, midiToHz(65), 0.80, 260, 260).midi).toBeCloseTo(65, 2);

    // Unvoiced gap >240 ms resets tracker anchor so next high-clarity note starts fresh.
    expect(tracker.update(false, 0, 0, 520, 260).midi).toBeNull();
    expect(tracker.update(true, midiToHz(72), 0.80, 540, 540).midi).toBeCloseTo(72, 2);
  });

  it('tracks a rapid 95 ms melodic run without median clipping while rejecting 10 ms single-frame spikes', () => {
    const tracker = new LivePitchTracker();
    const run = [60, 62, 64, 67, 69, 67, 64, 60, 72, 60];
    let t = 0;

    for (const target of run) {
      let locked = false;
      for (let f = 0; f < 9; f++) {
        t += 10;
        const res = tracker.update(true, midiToHz(target), 0.94, t, t);
        if (res.midi !== null && Math.abs(res.midi - target) <= 0.15) {
          locked = true;
        }
      }
      expect(locked).toBe(true);
    }

    // 10 ms isolated +7 st low-clarity crack must be rejected cleanly.
    const crack = tracker.update(true, midiToHz(67), 0.78, t + 10, t + 10);
    expect(crack.midi).toBeNull();
    const back = tracker.update(true, midiToHz(60), 0.94, t + 20, t + 20);
    expect(back.midi).toBeCloseTo(60, 1);
  });

  it('locks instantly on rapid 80 ms A<->B alternations at moderate clarity while rejecting 8 ms spikes', () => {
    const tracker = new LivePitchTracker();
    const pattern = [60, 64, 60, 64, 67, 62, 67, 62];
    let t = 0;

    for (const target of pattern) {
      let locked = false;
      for (let f = 0; f < 10; f++) {
        t += 8;
        const res = tracker.update(true, midiToHz(target), 0.76, t, t);
        if (res.midi !== null && Math.abs(res.midi - target) <= 0.15) {
          locked = true;
        }
      }
      expect(locked).toBe(true);
    }

    // Isolated 8 ms +7 st spike at moderate clarity (0.76) must still be rejected.
    const spike = tracker.update(true, midiToHz(69), 0.76, t + 8, t + 8);
    expect(spike.midi).toBeNull();
  });
});

describe('shouldAcceptNativeSeq & NativeFrameClock', () => {
  it('accepts increasing sequences, drops duplicates/stale frames, and detects WASAPI restarts', () => {
    expect(shouldAcceptNativeSeq(1, 0)).toBe('accept');
    expect(shouldAcceptNativeSeq(10, 9)).toBe('accept');
    expect(shouldAcceptNativeSeq(9, 9)).toBe('drop');
    expect(shouldAcceptNativeSeq(8, 10)).toBe('drop');
    expect(shouldAcceptNativeSeq(0, 10)).toBe('drop');
    expect(shouldAcceptNativeSeq(1, 4500)).toBe('restart');
    expect(shouldAcceptNativeSeq(5, 11)).toBe('restart');
    expect(shouldAcceptNativeSeq(8, 4500)).toBe('drop');
  });

  it('preserves ~20 ms inter-frame spacing across multi-frame drained batches', () => {
    const clock = new NativeFrameClock();
    // Anchor clock in steady state, then drain a 3-frame batch arriving together at 5040 ms.
    const t0 = clock.resolveFramePerfMs(980, 4980);
    const t1 = clock.resolveFramePerfMs(1000, 5040);
    const t2 = clock.resolveFramePerfMs(1020, 5040);
    const t3 = clock.resolveFramePerfMs(1040, 5040);

    expect(t0).toBe(4980);
    expect(t2 - t1).toBeGreaterThan(15);
    expect(t2 - t1).toBeLessThan(25);
    expect(t3 - t2).toBeGreaterThan(15);
    expect(t3 - t2).toBeLessThan(25);
    expect(t3).toBeCloseTo(5040, 0);
  });
});

describe('mic-pitch-processor.js MPM_v3 worklet', () => {
  function loadWorkletProcessor(sampleRate = 48000) {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(resolve(testDir, '../public/mic-pitch-processor.js'), 'utf8');
    const messages = [];
    let ProcessorCtor = null;

    class MockAudioWorkletProcessor {
      constructor() {
        this.port = {
          postMessage: (msg) => messages.push(msg),
        };
      }
    }

    const factory = new Function(
      'AudioWorkletProcessor',
      'registerProcessor',
      'sampleRate',
      src,
    );
    factory(
      MockAudioWorkletProcessor,
      (_name, ctor) => {
        ProcessorCtor = ctor;
      },
      sampleRate,
    );

    const processor = new ProcessorCtor();
    const feed = (signal) => {
      const block = 128;
      for (let i = 0; i < signal.length; i += block) {
        processor.process([[signal.subarray(i, Math.min(i + block, signal.length))]]);
      }
    };
    return { processor, messages, feed };
  }

  it('tracks pure sines from E2 (82.41 Hz) through G5 (783.99 Hz) within 15 cents', () => {
    const sr = 48000;
    const freqs = [82.41, 110.0, 146.83, 220.0, 293.66, 440.0, 523.25, 783.99];
    const midiOf = (hz) => 69 + 12 * Math.log2(hz / 440);

    for (const freq of freqs) {
      const { messages, feed } = loadWorkletProcessor(sr);
      const n = Math.round(sr * 0.3);
      const sig = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        sig[i] = 0.45 * Math.sin((2 * Math.PI * freq * i) / sr);
      }
      feed(sig);
      // Skip until the 2048-sample (42.7 ms) fallback window is completely filled (6 * 384 = 2304 >= 2048).
      const settled = messages.slice(6);
      expect(settled.length).toBeGreaterThan(3);
      for (const m of settled) {
        expect(m.voiced).toBe(true);
        const errCents = Math.abs(midiOf(m.hz) - midiOf(freq)) * 100;
        expect(errCents).toBeLessThan(15);
      }
    }
  });

  it('tracks bright H2-dominant tones across direct ±12 st leaps (MIDI 60 -> 72 -> 60) with zero octave errors', () => {
    const sr = 48000;
    const { messages, feed } = loadWorkletProcessor(sr);
    const segMidis = [60, 72, 60];
    const segSamples = Math.round(sr * 0.35);
    const sig = new Float32Array(segSamples * segMidis.length);
    const midiOf = (hz) => 69 + 12 * Math.log2(hz / 440);

    let phase = 0;
    let outIdx = 0;
    for (const m of segMidis) {
      const hz = 440 * 2 ** ((m - 69) / 12);
      for (let i = 0; i < segSamples; i++) {
        phase += (2 * Math.PI * hz) / sr;
        sig[outIdx++] = 0.25 * (0.7 * Math.sin(phase) + 1.0 * Math.sin(2 * phase));
      }
    }

    feed(sig);
    // Hop size = 384 samples -> 8.0 ms/frame. Check settled interior frames of each 350 ms segment.
    const hopMs = (384 / sr) * 1000;
    for (let s = 0; s < segMidis.length; s++) {
      const target = segMidis[s];
      const t0 = s * 350 + 90;
      const t1 = (s + 1) * 350 - 30;
      const frames = messages.filter((_m, idx) => {
        const t = (idx + 1) * hopMs;
        return t >= t0 && t <= t1;
      });
      expect(frames.length).toBeGreaterThan(3);
      for (const f of frames) {
        expect(f.voiced).toBe(true);
        const errCents = Math.abs(midiOf(f.hz) - target) * 100;
        expect(errCents).toBeLessThan(15);
      }
    }
  });

  it('tracks all 10 rapid 95 ms harmonic short bars within 25 cents', () => {
    const sr = 48000;
    const { messages, feed } = loadWorkletProcessor(sr);
    const segMidis = [60, 62, 64, 67, 69, 67, 64, 60, 72, 60];
    const segMs = 95;
    const segSamples = Math.round((sr * segMs) / 1000);
    const sig = new Float32Array(segSamples * segMidis.length);
    const midiOf = (hz) => 69 + 12 * Math.log2(hz / 440);

    let phase = 0;
    let outIdx = 0;
    for (const m of segMidis) {
      const hz = 440 * 2 ** ((m - 69) / 12);
      for (let i = 0; i < segSamples; i++) {
        const env = Math.min(1, i / 180, (segSamples - 1 - i) / 180);
        phase += (2 * Math.PI * hz) / sr;
        sig[outIdx++] =
          env * 0.28 * (0.7 * Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase));
      }
    }

    feed(sig);
    const hopMs = (384 / sr) * 1000;
    const halfWinMs = (0.5 * 576 * 2 * 1000) / sr;
    for (let s = 0; s < segMidis.length; s++) {
      const target = segMidis[s];
      const t0 = s * segMs;
      const t1 = (s + 1) * segMs;
      const hit = messages.some((m, idx) => {
        const frameCenterMs = (idx + 1) * hopMs - halfWinMs;
        return (
          m.voiced &&
          frameCenterMs >= t0 &&
          frameCenterMs <= t1 &&
          Math.abs(midiOf(m.hz) - target) * 100 < 25
        );
      });
      expect(hit).toBe(true);
    }
  });

  it('tracks 80 ms rapid alternations via 24 ms sub-window and preserves E2 low bass via 42.7 ms fallback', () => {
    const sr = 48000;
    const midiOf = (hz) => 69 + 12 * Math.log2(hz / 440);

    // 1. 80 ms rapid alternation trill
    const { messages: trillMsgs, feed: feedTrill } = loadWorkletProcessor(sr);
    const segMidis = [60, 64, 60, 64, 67, 62, 67, 62, 72, 60];
    const segMs = 80;
    const segSamples = Math.round((sr * segMs) / 1000);
    const sig = new Float32Array(segSamples * segMidis.length);
    let phase = 0;
    let outIdx = 0;
    for (const m of segMidis) {
      const hz = 440 * 2 ** ((m - 69) / 12);
      for (let i = 0; i < segSamples; i++) {
        const env = Math.min(1, i / 140, (segSamples - 1 - i) / 140);
        phase += (2 * Math.PI * hz) / sr;
        sig[outIdx++] =
          env * 0.28 * (0.7 * Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase));
      }
    }
    feedTrill(sig);
    const hopMs = (384 / sr) * 1000;
    const fastHalfWinMs = (0.5 * 576 * 2 * 1000) / sr;
    for (let s = 0; s < segMidis.length; s++) {
      const target = segMidis[s];
      const t0 = s * segMs;
      const t1 = (s + 1) * segMs;
      const hit = trillMsgs.some((m, idx) => {
        const centerMs = (idx + 1) * hopMs - fastHalfWinMs;
        return (
          m.voiced &&
          centerMs >= t0 - 12 &&
          centerMs <= t1 + 12 &&
          Math.abs(midiOf(m.hz) - target) * 100 < 25
        );
      });
      expect(hit).toBe(true);
    }

    // 2. Low bass E2 (82.41 Hz) still tracks accurately via 42.7 ms fallback
    const { messages: bassMsgs, feed: feedBass } = loadWorkletProcessor(sr);
    const bassSig = new Float32Array(Math.round(sr * 0.25));
    for (let i = 0; i < bassSig.length; i++) {
      bassSig[i] = 0.45 * Math.sin((2 * Math.PI * 82.41 * i) / sr);
    }
    feedBass(bassSig);
    const settledBass = bassMsgs.slice(5);
    expect(settledBass.length).toBeGreaterThan(5);
    for (const m of settledBass) {
      expect(m.voiced).toBe(true);
      expect(Math.abs(midiOf(m.hz) - midiOf(82.41)) * 100).toBeLessThan(15);
    }
  });
});

describe('PitchRibbonRenderer GPU recovery contract', () => {
  it('supports softwareFallback (willReadFrequently) and returns false when context is lost', () => {
    const requestedOptions = [];
    let lost = false;
    const noop = () => {};
    const ctx = {
      isContextLost: () => lost,
      setTransform: noop,
      clearRect: noop,
      fillRect: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      arcTo: noop,
      bezierCurveTo: noop,
      fill: noop,
      stroke: noop,
      setLineDash: noop,
      fillText: noop,
      measureText: () => ({ width: 20 }),
      createLinearGradient: () => ({ addColorStop: noop }),
      globalCompositeOperation: 'source-over',
      globalAlpha: 1,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: (_type, opts) => {
        requestedOptions.push(opts);
        return ctx;
      },
    };
    const renderer = new PitchRibbonRenderer(fakeCanvas, true);
    expect(requestedOptions[0]).toEqual({ alpha: true, willReadFrequently: true });
    renderer.resize(640, 160, 16);

    const state = {
      guide: null,
      timedWords: [],
      lyrics: null,
      lyricsOffsetMs: 0,
      mode: 'ribbon',
      transposeSemitones: 0,
      tempo: 1,
      accentColor: '#4ade80',
      reducedGlass: false,
      reducedMotion: false,
      showWords: false,
      expanded: false,
      isPlaying: true,
      loopStartMs: null,
      loopEndMs: null,
      loopEnabled: false,
      countInSec: 0,
    };

    expect(renderer.render(100, 1000, state, [], null)).toBe(true);
    lost = true;
    expect(renderer.isContextLost()).toBe(true);
    expect(renderer.render(116, 1016, state, [], null)).toBe(false);
  });
});
