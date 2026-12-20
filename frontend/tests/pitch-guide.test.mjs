import '@angular/compiler';
import { createEnvironmentInjector, Injector, NgZone, runInInjectionContext, signal } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TEST_SCHEDULER_PROVIDER } from './_test-helpers.mjs';
import { AudioPlayerService } from '../src/app/core/audio/audio-player.service.ts';
import { MelodyGuideSynthService } from '../src/app/core/audio/melody-guide-synth.service.ts';
import { MicPitchService } from '../src/app/core/audio/mic-pitch.service.ts';
import { PitchGuideService } from '../src/app/core/audio/pitch-guide.service.ts';
import {
  computePhraseWindowBounds,
  computePitchDeltaCents,
  computeSpectralBleedMetrics,
  decodePitchGuide,
  decodePitchGuideContour,
  evaluateBleedGate,
  extractTimedWordsFromLyrics,
  findContourMidiAtMs,
  findTargetNoteAtMs,
  hasVocalActivityInWindow,
  midiToNoteLabel,
  resolveOctaveContinuityMidi,
  shiftedKeyLabel,
  shiftedMidi,
  shiftedScalePitchClasses,
} from '../src/app/core/audio/pitch-guide.util.ts';
import { PartySessionService } from '../src/app/core/party/party-session.service.ts';
import { PlaybackSettingsService } from '../src/app/core/playback/playback-settings.service.ts';
import { PracticeLoopService } from '../src/app/core/playback/practice-loop.service.ts';

function encodeZigzagVarintB64(deltas) {
  const bytes = [];
  for (const d of deltas) {
    let zz = ((d << 1) ^ (d >> 31)) >>> 0;
    while (zz >= 0x80) {
      bytes.push((zz & 0x7f) | 0x80);
      zz >>>= 7;
    }
    bytes.push(zz & 0x7f);
  }
  return Buffer.from(bytes).toString('base64');
}

const injectors = [];

afterEach(() => {
  injectors.splice(0).forEach((inj) => inj.destroy());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('pitch-guide compact contour decoder', () => {
  it('decodes RLE states 0/1/2/3 with multi-byte zigzag varint deltas', () => {
    // 1 unvoiced, 4 voiced/soft (deltas: 0, +1, -12, +150), 2 spoken, 1 unvoiced
    const contour = {
      hop_ms: 20,
      start_ms: 100,
      frames: 8,
      pitch_unit: 0.1,
      encoding: 'zigzag-varint-b64',
      pitch_base: 640, // 64.0
      pitch_deltas: encodeZigzagVarintB64([0, 1, -12, 150]),
      voicing_rle: [0, 1, 1, 2, 2, 2, 3, 2, 0, 1],
    };

    const decoded = decodePitchGuideContour(contour);
    expect(decoded).not.toBeNull();
    expect(decoded.hopMs).toBe(20);
    expect(decoded.startMs).toBe(100);
    expect(decoded.frames).toBe(8);
    expect(Array.from(decoded.states)).toEqual([0, 1, 1, 2, 2, 3, 3, 0]);
    expect(Number.isNaN(decoded.midi[0])).toBe(true);
    expect(decoded.midi[1]).toBeCloseTo(64.0, 2);
    expect(decoded.midi[2]).toBeCloseTo(64.1, 2);
    expect(decoded.midi[3]).toBeCloseTo(62.9, 2);
    expect(decoded.midi[4]).toBeCloseTo(77.9, 2);
    expect(Number.isNaN(decoded.midi[5])).toBe(true);
    expect(Number.isNaN(decoded.midi[6])).toBe(true);
    expect(Number.isNaN(decoded.midi[7])).toBe(true);
  });

  it('returns null for Tier 4 null contour and uses fallback bounds', () => {
    expect(decodePitchGuideContour(null)).toBeNull();
    const decoded = decodePitchGuide({
      schema: 'kanta.pitch_guide',
      version: 1,
      tier: 4,
      source: 'fallback_key_only',
      status: 'ready',
      duration_ms: 180000,
      key_tonic: 'A',
      key_mode: 'minor',
      scale_pitch_classes: [9, 11, 0, 2, 4, 5, 7],
      notes: [],
      contour: null,
    });
    expect(decoded.contour).toBeNull();
    expect(decoded.notes).toEqual([]);
    expect(decoded.minMidi).toBe(48);
    expect(decoded.maxMidi).toBe(72);
    expect(decoded.medianMidi).toBe(60);
  });
});

describe('live key transpose, lookup & interlude helpers', () => {
  it('shifts midi notes, scale pitch classes, and key labels cleanly', () => {
    expect(shiftedMidi(64, -2)).toBe(62);
    expect(shiftedScalePitchClasses([9, 11, 0, 2, 4, 5, 7], 3)).toEqual([0, 2, 3, 5, 7, 8, 10]);
    expect(shiftedKeyLabel('A', 'minor', 3)).toBe('C minor');
    expect(shiftedKeyLabel('C', 'major', -1)).toBe('B major');
    expect(midiToNoteLabel(60)).toBe('C4');
    expect(midiToNoteLabel(66)).toBe('F#4');
    expect(computePitchDeltaCents(64.25, 64.0)).toBeCloseTo(25, 4);
  });

  it('finds target notes via binary search and interpolates contour frames', () => {
    const guide = decodePitchGuide({
      schema: 'kanta.pitch_guide',
      version: 1,
      tier: 2,
      source: 'lead_vocals_f0',
      status: 'ready',
      duration_ms: 10000,
      key_tonic: 'C',
      key_mode: 'major',
      scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
      notes: [
        { start_ms: 1000, end_ms: 1500, midi_note: 60, midi_exact: 60, confidence: 0.9, energy_db: -4, vibrato: false, glide: false, spoken: false, harmony: false },
        { start_ms: 2000, end_ms: 2600, midi_note: 64, midi_exact: 64.1, confidence: 0.95, energy_db: -3, vibrato: true, glide: false, spoken: false, harmony: false },
      ],
      contour: {
        hop_ms: 20,
        start_ms: 1000,
        frames: 3,
        pitch_unit: 0.1,
        encoding: 'zigzag-varint-b64',
        pitch_base: 600,
        pitch_deltas: encodeZigzagVarintB64([0, 10, 10]),
        voicing_rle: [1, 3],
      },
    });

    const hit = findTargetNoteAtMs(guide.notes, 2250, 2);
    expect(hit?.index).toBe(1);
    expect(hit?.targetMidi).toBeCloseTo(66.1, 3);
    expect(findTargetNoteAtMs(guide.notes, 1750, 0)).toBeNull();

    const interp = findContourMidiAtMs(guide.contour, 1010, -1);
    expect(interp?.midi).toBeCloseTo(59.5, 2);

    const win = computePhraseWindowBounds(guide, 1200, 0);
    expect(win.halfSpan).toBeGreaterThanOrEqual(7.5);
    expect(win.centerMidi).toBeCloseTo(62.05, 1);

    expect(hasVocalActivityInWindow(guide, null, 7000, 0)).toBe(false);
    expect(hasVocalActivityInWindow(guide, null, 1100, 0)).toBe(true);
  });
});

describe('data-tier aware timed words extraction', () => {
  it('extracts real timed word parts with lyricsOffsetMs applied', () => {
    const lyrics = [
      {
        startTimeMs: 1000,
        durationMs: 2000,
        words: 'Hello world',
        agent: 'v1',
        parts: [
          { startTimeMs: 1000, durationMs: 800, words: 'Hel' },
          { startTimeMs: 1800, durationMs: 400, words: 'lo', isBackground: true },
          { startTimeMs: 1800, durationMs: 1200, words: 'world' },
        ],
      },
    ];
    const words = extractTimedWordsFromLyrics(lyrics, 250);
    expect(words).toEqual([
      { startMs: 1250, endMs: 2050, text: 'Hel', lineIndex: 0, agent: 'v1' },
      { startMs: 2050, endMs: 3250, text: 'world', lineIndex: 0, agent: 'v1' },
    ]);
  });

  it('strictly returns [] for line-synced LRC with no real word timings', () => {
    const lrcLines = [
      { startTimeMs: 1000, durationMs: 2500, words: 'Line only lyric' },
      { startTimeMs: 4000, durationMs: 0, words: 'Another line', parts: [{ startTimeMs: 4000, durationMs: 0, words: 'Another' }] },
    ];
    expect(extractTimedWordsFromLyrics(lrcLines, 0)).toEqual([]);
  });
});

describe('octave continuity prior & speaker bleed rejection', () => {
  it('suppresses ±12st octave flicker using calibrated vocal range + continuity', () => {
    // Baritone range A2 (45) .. A4 (69), singing around C4 (60), sudden YIN spike to C5 (72)
    expect(resolveOctaveContinuityMidi(72, 60.2, 45, 69)).toBeCloseTo(60, 3);
    // Genuine close-step jump within range stays untouched
    expect(resolveOctaveContinuityMidi(65, 60, 45, 69)).toBeCloseTo(65, 3);
  });

  it('measures HNR and vocal band ratio and rejects noisy speaker bleed', () => {
    const fftSize = 1024;
    const sr = 48000;
    const binCount = fftSize / 2;
    const binHz = sr / fftSize;

    // Harmonic voice at 220 Hz
    const voiceBins = new Float32Array(binCount).fill(-90);
    for (let h = 1; h <= 6; h++) {
      const idx = Math.round((220 * h) / binHz);
      voiceBins[idx] = -25;
    }
    const voiceMetrics = computeSpectralBleedMetrics(voiceBins, sr, fftSize, 220);
    expect(voiceMetrics.hnrDb).toBeGreaterThan(20);
    expect(voiceMetrics.vocalBandRatio).toBeGreaterThan(0.9);

    const accepted = evaluateBleedGate({
      workletDb: -22,
      calibratedFloorDb: -58,
      clarity: 0.82,
      hnrDb: voiceMetrics.hnrDb,
      vocalBandRatio: voiceMetrics.vocalBandRatio,
      playbackGainScale: 0.8,
      echoCancellation: false,
      sensitivity: 'balanced',
      baseRmsThresholdDb: -37,
      baseNoiseMarginDb: 8,
      baseClarityThreshold: 0.65,
    });
    expect(accepted.accepted).toBe(true);
    expect(accepted.bleedRejected).toBe(false);

    // Flat broadband speaker bleed
    const bleed = evaluateBleedGate({
      workletDb: -30,
      calibratedFloorDb: -58,
      clarity: 0.7,
      hnrDb: 1.5,
      vocalBandRatio: 0.32,
      playbackGainScale: 1.0,
      echoCancellation: false,
      sensitivity: 'balanced',
      baseRmsThresholdDb: -37,
      baseNoiseMarginDb: 8,
      baseClarityThreshold: 0.65,
    });
    expect(bleed.accepted).toBe(false);
    expect(bleed.bleedRejected).toBe(true);

    // Moderate-clarity breathy/reverberant vocal during playback must pass without a hidden HNR cliff.
    const breathyVocal = evaluateBleedGate({
      workletDb: -24,
      calibratedFloorDb: -58,
      clarity: 0.67,
      hnrDb: 2.9,
      vocalBandRatio: 0.62,
      playbackGainScale: 0.85,
      echoCancellation: false,
      sensitivity: 'balanced',
      baseRmsThresholdDb: -37,
      baseNoiseMarginDb: 8,
      baseClarityThreshold: 0.65,
    });
    expect(breathyVocal.accepted).toBe(true);
    expect(breathyVocal.bleedRejected).toBe(false);

    // Wired-headphone monitoring relaxes speaker-bleed rejection further.
    const headphoneVocal = evaluateBleedGate({
      workletDb: -28,
      calibratedFloorDb: -58,
      clarity: 0.66,
      hnrDb: 2.0,
      vocalBandRatio: 0.42,
      playbackGainScale: 1.0,
      echoCancellation: false,
      monitoringHeadphones: true,
      sensitivity: 'balanced',
      baseRmsThresholdDb: -37,
      baseNoiseMarginDb: 8,
      baseClarityThreshold: 0.65,
    });
    expect(headphoneVocal.accepted).toBe(true);
    expect(headphoneVocal.bleedRejected).toBe(false);

    // Quiet harmonic voice (-35 dB, high clarity & HNR) is rescued during playback
    // while broadband bleed at low HNR/vocalBandRatio stays rejected.
    const quietHarmonic = evaluateBleedGate({
      workletDb: -35,
      calibratedFloorDb: -54,
      clarity: 0.78,
      hnrDb: 8.0,
      vocalBandRatio: 0.72,
      playbackGainScale: 0.9,
      echoCancellation: false,
      sensitivity: 'balanced',
      baseRmsThresholdDb: -41,
      baseNoiseMarginDb: 7.0,
      baseClarityThreshold: 0.58,
    });
    expect(quietHarmonic.accepted).toBe(true);

    // Sustain hysteresis holds soft breathy note tails cleanly when currentlyVoiced=true.
    const coldTail = evaluateBleedGate({
      workletDb: -34,
      calibratedFloorDb: -48,
      clarity: 0.54,
      hnrDb: 3.1,
      vocalBandRatio: 0.55,
      playbackGainScale: 0.7,
      echoCancellation: false,
      currentlyVoiced: false,
      sensitivity: 'balanced',
      baseRmsThresholdDb: -41,
      baseNoiseMarginDb: 7.0,
      baseClarityThreshold: 0.58,
    });
    const sustainedTail = evaluateBleedGate({
      workletDb: -34,
      calibratedFloorDb: -48,
      clarity: 0.54,
      hnrDb: 3.1,
      vocalBandRatio: 0.55,
      playbackGainScale: 0.7,
      echoCancellation: false,
      currentlyVoiced: true,
      sensitivity: 'balanced',
      baseRmsThresholdDb: -41,
      baseNoiseMarginDb: 7.0,
      baseClarityThreshold: 0.58,
    });
    expect(coldTail.accepted).toBe(false);
    expect(sustainedTail.accepted).toBe(true);
  });
});

describe('PitchGuideService lifecycle & HTTP 202 retry', () => {
  function setupPitchGuide(initialMode = 'ribbon') {
    const modeSig = signal(initialMode);
    const micPitchMock = {
      active: signal(false),
      starting: signal(false),
      permissionState: signal('unknown'),
      monitorEnabled: signal(false),
      start: vi.fn().mockResolvedValue(true),
      stop: vi.fn(),
      setSingerRangePrior: vi.fn(),
    };
    const injector = createEnvironmentInjector(
      [
        TEST_SCHEDULER_PROVIDER,
        { provide: AudioPlayerService, useValue: { isPlaying: signal(false) } },
        { provide: MicPitchService, useValue: micPitchMock },
        { provide: PartySessionService, useValue: { currentSinger: signal(null) } },
        {
          provide: PlaybackSettingsService,
          useValue: {
            pitchGuideMode: modeSig,
            setPitchGuideMode: vi.fn((m) => modeSig.set(m)),
            cyclePitchGuideMode: vi.fn(() => modeSig()),
          },
        },
        { provide: MelodyGuideSynthService, useValue: { mode: signal('off') } },
      ],
      Injector.NULL,
    );
    injectors.push(injector);
    return {
      service: runInInjectionContext(injector, () => new PitchGuideService()),
      modeSig,
      micPitchMock,
    };
  }

  it('performs zero fetch calls when mode is off', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { service } = setupPitchGuide('off');
    await service.loadForSong({ artist: 'A', album: 'B', title: 'C' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(service.status()).toBe('idle');
  });

  it('handles HTTP 202 deferred retry and cancels timer on clear', async () => {
    vi.useFakeTimers();
    const readyPayload = {
      schema: 'kanta.pitch_guide',
      version: 1,
      tier: 4,
      source: 'fallback_key_only',
      status: 'ready',
      duration_ms: 1000,
      key_tonic: 'G',
      key_mode: 'major',
      scale_pitch_classes: [7, 9, 11, 0, 2, 4, 6],
      notes: [],
      contour: null,
    };
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        status: 202,
        ok: true,
        headers: { get: () => '2' },
        json: async () => ({ status: 'deferred', reason: 'separation_active', retry_after_ms: 2000 }),
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        headers: { get: () => null },
        json: async () => readyPayload,
      });
    vi.stubGlobal('fetch', fetchSpy);

    const { service } = setupPitchGuide('ribbon');
    await service.loadForSong({ artist: 'A', album: 'B', title: 'Song' });
    expect(service.status()).toBe('deferred');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(service.status()).toBe('ready');
    expect(service.guide()?.payload.key_tonic).toBe('G');

    service.clear();
    expect(service.status()).toBe('idle');
    expect(service.guide()).toBeNull();
  });

  it('fetches and caches hybrid audio vs midi pitch guides separately and clears both on invalidateSong', async () => {
    const audioPayload = {
      schema: 'kanta.pitch_guide',
      version: 2,
      tier: 1,
      source: 'midi_aligned',
      time_base: 'original',
      status: 'ready',
      duration_ms: 5000,
      key_tonic: 'C',
      key_mode: 'major',
      scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
      notes: [],
      contour: null,
    };
    const midiPayload = {
      ...audioPayload,
      source: 'midi_native',
      time_base: 'midi',
      key_tonic: 'D',
    };
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({ status: 200, ok: true, headers: { get: () => null }, json: async () => audioPayload })
      .mockResolvedValueOnce({ status: 200, ok: true, headers: { get: () => null }, json: async () => midiPayload })
      .mockResolvedValueOnce({ status: 200, ok: true, headers: { get: () => null }, json: async () => midiPayload });
    vi.stubGlobal('fetch', fetchSpy);

    const { service } = setupPitchGuide('ribbon');
    const song = { artist: 'A', album: 'B', title: 'Hybrid' };

    await service.loadForSong(song, false, 'audio');
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/pitch-guide');
    expect(String(fetchSpy.mock.calls[0][0])).not.toContain('mode=midi');
    expect(service.guide()?.payload.time_base).toBe('original');

    await service.loadForSong(song, false, 'midi');
    expect(String(fetchSpy.mock.calls[1][0])).toContain('mode=midi');
    expect(service.guide()?.payload.time_base).toBe('midi');
    expect(service.guide()?.payload.key_tonic).toBe('D');

    // Switching back to audio serves cached audio guide without extra fetch.
    await service.loadForSong(song, false, 'audio');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(service.guide()?.payload.time_base).toBe('original');

    // Switching to midi hits cache, then invalidateSong clears both caches and refetches active mode.
    await service.loadForSong(song, false, 'midi');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    service.invalidateSong(song, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(String(fetchSpy.mock.calls[2][0])).toContain('mode=midi');
    expect(String(fetchSpy.mock.calls[2][0])).toContain('refresh=true');
  });

  it('clamps ribbonScale and toggles showRibbonWords and focusMode with fallback signals', () => {
    const { service } = setupPitchGuide('ribbon');
    expect(service.ribbonScale()).toBe(1);
    expect(service.showRibbonWords()).toBe(true);
    expect(service.focusMode()).toBe(false);

    service.setRibbonScale(2.5);
    expect(service.ribbonScale()).toBe(1.6);
    service.setRibbonScale(0.4);
    expect(service.ribbonScale()).toBe(0.8);
    service.setRibbonScale(1.24);
    expect(service.ribbonScale()).toBe(1.2);

    service.setShowRibbonWords(false);
    expect(service.showRibbonWords()).toBe(false);

    service.toggleFocusMode();
    expect(service.focusMode()).toBe(true);
    service.setFocusMode(false);
    expect(service.focusMode()).toBe(false);
  });
});

describe('PracticeLoopService', () => {
  it('clamps A–B bounds, enforces minimum gap, and computes count-in jump target', () => {
    const isPractice = signal(true);
    const seekSpy = vi.fn();
    const injector = createEnvironmentInjector(
      [
        TEST_SCHEDULER_PROVIDER,
        { provide: NgZone, useValue: { runOutsideAngular: (fn) => fn() } },
        {
          provide: AudioPlayerService,
          useValue: {
            isPlaying: signal(false),
            getLiveCurrentTime: () => 10,
            seek: seekSpy,
          },
        },
        { provide: PitchGuideService, useValue: { isPracticeMode: isPractice } },
      ],
      Injector.NULL,
    );
    injectors.push(injector);
    const loop = runInInjectionContext(injector, () => new PracticeLoopService());

    loop.setRange(20, 20.4, 100);
    expect(loop.startSec()).toBe(20);
    expect(loop.endSec()).toBe(21.5);
    expect(loop.hasRange()).toBe(true);

    loop.setPointB(32, 100);
    expect(loop.enabled()).toBe(true);
    expect(loop.activeLoop()).toBe(true);

    expect(loop.getJumpBackTargetSec()).toBe(18);
    loop.jumpToLoopStart();
    expect(seekSpy).toHaveBeenCalledWith(18);

    loop.clearLoop();
    expect(loop.hasRange()).toBe(false);
    expect(loop.enabled()).toBe(false);
  });
});
