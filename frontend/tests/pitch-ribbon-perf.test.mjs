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
import { PitchSampleRingBuffer } from '../src/app/core/audio/mic-pitch.util.ts';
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
});
