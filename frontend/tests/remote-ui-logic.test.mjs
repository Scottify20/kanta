import { encodeQR } from 'qr';
import { decodeQR } from 'qr/decode.js';
import { describe, expect, it } from 'vitest';
import { createProfileFromPreset } from '../src/app/core/party/vocal-classification.ts';
import {
  DEFAULT_ARTIST_DELIMITER_LIST,
  splitMetadataValues,
} from '../src/app/shared/util/metadata-delimiters.ts';
import {
  applyOptimisticCommandToNowPlaying,
  computeRemoteVoiceFitBadge,
  extractPlainLyricsLines,
  formatDuration,
  interpolatePlaybackSeconds,
} from '../src/app/features/remote/data-access/remote-voice-fit.util.ts';
import {
  isNearScrollBottom,
  stepBrowseChromeScroll,
} from '../src/app/features/remote/data-access/remote-browse-scroll.util.ts';
import { parsePartyRemoteQrPayload } from '../src/app/features/remote/data-access/remote-qr-scan.util.ts';

describe('remote mobile voice fit & playback helpers', () => {
  it('computes personal Voice Fit badges matching Kanta vocal-fit rules', () => {
    const tenor = createProfileFromPreset('Tenor', 'Alex');
    const uncalibrated = createProfileFromPreset('Uncalibrated', 'Guest');

    const comfortableSong = {
      is_duet: false,
      vocal_min_hz: 165,
      vocal_max_hz: 392,
      vocal_tessitura_min_hz: 196,
      vocal_tessitura_max_hz: 349,
    };
    const highSong = {
      is_duet: false,
      vocal_min_hz: 261.63,
      vocal_max_hz: 622.25,
      vocal_tessitura_min_hz: 311.13,
      vocal_tessitura_max_hz: 523.25,
    };
    const unanalyzedSong = {
      is_duet: false,
      vocal_min_hz: null,
      vocal_max_hz: null,
    };

    expect(computeRemoteVoiceFitBadge(comfortableSong, tenor)).toEqual({
      tone: 'natural',
      label: 'Great fit',
    });

    const highFit = computeRemoteVoiceFitBadge(highSong, tenor);
    expect(highFit).not.toBeNull();
    expect(['adjusted', 'reach']).toContain(highFit.tone);
    expect(highFit.label).toContain('st');

    expect(computeRemoteVoiceFitBadge(comfortableSong, uncalibrated)).toBeNull();
    expect(computeRemoteVoiceFitBadge(unanalyzedSong, tenor)).toBeNull();
  });

  it('interpolates playback progress cleanly while playing and clamps to duration', () => {
    expect(formatDuration(125)).toBe('2:05');
    expect(formatDuration(0)).toBe('0:00');
    expect(interpolatePlaybackSeconds(30, 200, 10_000, true, 15_500)).toBeCloseTo(35.5, 2);
    expect(interpolatePlaybackSeconds(30, 200, 10_000, false, 20_000)).toBe(30);
    expect(interpolatePlaybackSeconds(198, 200, 10_000, true, 20_000)).toBe(200);
  });

  it('applies optimistic command mutations with clamping and availability guards', () => {
    const base = {
      is_playing: false,
      semitone_shift: 5,
      guide_vocal_active: false,
      guide_vocal_available: true,
      mic_muted: false,
      mic_active: false,
      updated_at_ms: 1000,
    };

    const played = applyOptimisticCommandToNowPlaying(base, 'play_pause', 2000);
    expect(played.is_playing).toBe(true);
    expect(played.updated_at_ms).toBe(2000);

    const up1 = applyOptimisticCommandToNowPlaying(base, 'key_up');
    const up2 = applyOptimisticCommandToNowPlaying(up1, 'key_up');
    expect(up1.semitone_shift).toBe(6);
    expect(up2.semitone_shift).toBe(6);

    const reset = applyOptimisticCommandToNowPlaying(up2, 'key_reset');
    expect(reset.semitone_shift).toBe(0);

    const guide = applyOptimisticCommandToNowPlaying(base, 'guide_vocal_toggle');
    expect(guide.guide_vocal_active).toBe(true);

    // Mic mute must not flip when host mic is inactive
    const micInactive = applyOptimisticCommandToNowPlaying(base, 'mic_mute_toggle');
    expect(micInactive.mic_muted).toBe(false);

    const micActive = applyOptimisticCommandToNowPlaying(
      { ...base, mic_active: true },
      'mic_mute_toggle',
    );
    expect(micActive.mic_muted).toBe(true);

    // Granular commands: seek, tempo, timbre, mix boost, lyrics script
    const extended = {
      ...base,
      current_seconds: 12,
      tempo: 1,
      vocal_timbre_mode: 'match',
      volume_boost_db: 0,
      lyrics_display_mode: 'original',
    };
    expect(
      applyOptimisticCommandToNowPlaying(extended, 'seek', 2500, { seconds: 84 }).current_seconds,
    ).toBe(84);
    expect(
      applyOptimisticCommandToNowPlaying(extended, 'tempo_set', 2500, { tempo: 1.1 }).tempo,
    ).toBe(1.1);
    expect(
      applyOptimisticCommandToNowPlaying(extended, 'vocal_timbre_mode', 2500, { mode: 'brighter' })
        .vocal_timbre_mode,
    ).toBe('brighter');
    expect(
      applyOptimisticCommandToNowPlaying(extended, 'mix_boost_db', 2500, { db: 4 })
        .volume_boost_db,
    ).toBe(4);
    expect(
      applyOptimisticCommandToNowPlaying(extended, 'lyrics_script_toggle', 2500)
        .lyrics_display_mode,
    ).toBe('transliteration');
  });

  it('optimistically updates playback mode, melody guide, and auto-duck toggles', () => {
    const baseNp = {
      is_playing: true,
      semitone_shift: 0,
      guide_vocal_available: true,
      guide_vocal_active: false,
      playback_mode: 'audio',
      melody_guide_available: true,
      melody_guide_active: false,
      melody_guide_volume: 0.5,
      guide_auto_duck: false,
      mic_muted: false,
      mic_active: true,
      updated_at_ms: 1000,
    };

    const switched = applyOptimisticCommandToNowPlaying(baseNp, 'playback_mode_set', 2000, {
      mode: 'midi',
    });
    expect(switched.playback_mode).toBe('midi');

    const melodyOn = applyOptimisticCommandToNowPlaying(switched, 'melody_guide_toggle', 2000);
    expect(melodyOn.melody_guide_active).toBe(true);

    const volUp = applyOptimisticCommandToNowPlaying(melodyOn, 'melody_guide_volume', 2000, {
      volume: 0.85,
    });
    expect(volUp.melody_guide_volume).toBe(0.85);

    const ducked = applyOptimisticCommandToNowPlaying(baseNp, 'guide_auto_duck_toggle', 2000);
    expect(ducked.guide_auto_duck).toBe(true);
  });

  it('clamps optimistic mix boost 0..6 dB and updates voice FX auto-follow, preset, and instrument stems', () => {
    const np = {
      is_playing: true,
      semitone_shift: 0,
      guide_vocal_available: true,
      guide_vocal_active: false,
      mic_muted: false,
      mic_active: true,
      volume_boost_db: 0,
      voice_fx_enabled: true,
      voice_fx_auto_follow: false,
      voice_fx_preset: null,
      instrument_stems: [
        { id: 'drums', label: 'Drums', volume: 1 },
        { id: 'guitar', label: 'Guitar', volume: 1 },
      ],
      updated_at_ms: 1000,
    };

    expect(
      applyOptimisticCommandToNowPlaying(np, 'mix_boost_db', 2000, { db: 12 }).volume_boost_db,
    ).toBe(6);
    expect(
      applyOptimisticCommandToNowPlaying(np, 'mix_boost_db', 2000, { db: -3 }).volume_boost_db,
    ).toBe(0);

    const follow = applyOptimisticCommandToNowPlaying(np, 'voice_fx_auto_follow_toggle', 2000);
    expect(follow.voice_fx_auto_follow).toBe(true);
    expect(follow.voice_fx_preset).toBe('auto');

    const preset = applyOptimisticCommandToNowPlaying(follow, 'voice_fx_preset_set', 2000, {
      preset: 'studio',
    });
    expect(preset.voice_fx_preset).toBe('studio');
    expect(preset.voice_fx_auto_follow).toBe(false);
    expect(preset.voice_fx_enabled).toBe(true);

    const stemMixed = applyOptimisticCommandToNowPlaying(np, 'mix_instrument_stem_volume', 2000, {
      stem_id: 'drums',
      volume: 0.35,
    });
    expect(stemMixed.instrument_stems.find((s) => s.id === 'drums')?.volume).toBe(0.35);
    expect(stemMixed.instrument_stems.find((s) => s.id === 'guitar')?.volume).toBe(1);
  });

  it('handles hybrid guide_source_set, mic-off guards, and lyrics_color_mode_set cleanly', () => {
    const hybrid = {
      is_playing: true,
      semitone_shift: 0,
      playback_mode: 'audio',
      guide_vocal_available: true,
      guide_vocal_active: true,
      guide_vocal_volume: 0.45,
      vocals_volume: 0.45,
      melody_guide_available: true,
      melody_guide_active: false,
      melody_guide_volume: 0.3,
      mic_muted: false,
      mic_active: false,
      voice_fx_enabled: true,
      lyrics_color_mode: 'automatic',
      updated_at_ms: 1000,
    };

    const toMelody = applyOptimisticCommandToNowPlaying(hybrid, 'guide_source_set', 2000, {
      source: 'melody',
    });
    expect(toMelody.guide_vocal_active).toBe(false);
    expect(toMelody.vocals_volume).toBe(0);
    expect(toMelody.melody_guide_active).toBe(true);
    expect(toMelody.melody_guide_volume).toBe(0.3);

    const toVocals = applyOptimisticCommandToNowPlaying(toMelody, 'guide_source_set', 2000, {
      source: 'vocals',
    });
    expect(toVocals.melody_guide_active).toBe(false);
    expect(toVocals.guide_vocal_active).toBe(true);
    expect(toVocals.vocals_volume).toBeGreaterThan(0.2);

    // Mic-off blocks Voice FX optimistic mutation
    expect(
      applyOptimisticCommandToNowPlaying(hybrid, 'voice_fx_toggle', 2000).voice_fx_enabled,
    ).toBe(true);

    expect(
      applyOptimisticCommandToNowPlaying(hybrid, 'lyrics_color_mode_set', 2000, { mode: 'singer' })
        .lyrics_color_mode,
    ).toBe('singer');

    expect(
      applyOptimisticCommandToNowPlaying(hybrid, 'guide_backing_volume', 2000, { volume: 0.4 })
        .backing_volume,
    ).toBe(0.4);

    expect(
      applyOptimisticCommandToNowPlaying(hybrid, 'host_ui_scale_set', 2000, { scale: 2.5 })
        .host_ui_scale,
    ).toBe(2);
    expect(
      applyOptimisticCommandToNowPlaying(hybrid, 'host_ui_scale_set', 2000, { scale: 0.5 })
        .host_ui_scale,
    ).toBe(0.8);
  });

  it('extracts plain lyric lines from LRC and TTML for mobile candidate preview', () => {
    const lrcLines = extractPlainLyricsLines(
      '[ar:Artist]\n[ti:Song]\n[00:05.20]Hello <00:05.80>world\n[00:10.00]Second line',
      'lrc',
    );
    expect(lrcLines).toEqual(['Hello world', 'Second line']);

    const ttmlLines = extractPlainLyricsLines(
      '<tt><body><div><p begin="1s" end="3s"><span>Line</span> one &amp; two</p><p>Line three <span ttm:role="x-roman">ignored</span></p></div></body></tt>',
      'ttml',
    );
    expect(ttmlLines).toEqual(['Line one & two', 'Line three']);
  });

  it('splits dotless ft/feat/featuring artist delimiters without splitting inside words or protected bands', () => {
    expect(
      splitMetadataValues('Lady Gaga ft Elton John', DEFAULT_ARTIST_DELIMITER_LIST, 'artist'),
    ).toEqual(['Lady Gaga', 'Elton John']);
    expect(
      splitMetadataValues('Bruno Mars feat Cardi B', DEFAULT_ARTIST_DELIMITER_LIST, 'artist'),
    ).toEqual(['Bruno Mars', 'Cardi B']);
    expect(
      splitMetadataValues('Artist featuring Guest', DEFAULT_ARTIST_DELIMITER_LIST, 'artist'),
    ).toEqual(['Artist', 'Guest']);
    expect(
      splitMetadataValues('Taylor Swift', DEFAULT_ARTIST_DELIMITER_LIST, 'artist'),
    ).toEqual(['Taylor Swift']);
    expect(
      splitMetadataValues('After', DEFAULT_ARTIST_DELIMITER_LIST, 'artist'),
    ).toEqual(['After']);
    expect(
      splitMetadataValues('Ben&Ben', DEFAULT_ARTIST_DELIMITER_LIST, 'artist'),
    ).toEqual(['Ben&Ben']);
  });

  it('steps sticky browse chrome visibility without hiding in the top slot or jittering on short/bounced lists', () => {
    const baseInput = {
      clientHeight: 700,
      scrollHeight: 2400,
      chromeHeight: 116,
      forceVisible: false,
    };

    // Stays visible inside the top flow slot (y <= chromeHeight) and before directional threshold
    let state = { hidden: false, lastScrollY: 0, scrollAccum: 0 };
    state = stepBrowseChromeScroll(state, { ...baseInput, rawScrollTop: 110 });
    expect(state.hidden).toBe(false);

    // Passes chromeHeight + 24 (140) with downward delta >= 36 -> hides
    state = stepBrowseChromeScroll(state, { ...baseInput, rawScrollTop: 180 });
    expect(state.hidden).toBe(true);
    expect(state.scrollAccum).toBe(0);

    // Small downward wiggle keeps it hidden
    state = stepBrowseChromeScroll(state, { ...baseInput, rawScrollTop: 220 });
    expect(state.hidden).toBe(true);

    // iOS rubber-band bounce at the bottom edge does NOT flicker chrome back on
    state = stepBrowseChromeScroll(
      { hidden: true, lastScrollY: 1700, scrollAccum: 0 },
      { ...baseInput, rawScrollTop: 1697 },
    );
    expect(state.hidden).toBe(true);

    // Clear upward scroll reveals chrome
    state = stepBrowseChromeScroll(
      { hidden: true, lastScrollY: 500, scrollAccum: 0 },
      { ...baseInput, rawScrollTop: 468 },
    );
    expect(state.hidden).toBe(false);

    // Scrolling back inside <= chromeHeight always reveals chrome
    state = stepBrowseChromeScroll(
      { hidden: true, lastScrollY: 200, scrollAccum: 0 },
      { ...baseInput, rawScrollTop: 90 },
    );
    expect(state.hidden).toBe(false);

    // Short list never hides chrome
    state = stepBrowseChromeScroll(
      { hidden: false, lastScrollY: 0, scrollAccum: 0 },
      { clientHeight: 700, scrollHeight: 850, chromeHeight: 116, forceVisible: false, rawScrollTop: 150 },
    );
    expect(state.hidden).toBe(false);

    // forceVisible (open filter, search focus/query, group view) forces visible
    state = stepBrowseChromeScroll(
      { hidden: true, lastScrollY: 400, scrollAccum: 0 },
      { ...baseInput, forceVisible: true, rawScrollTop: 450 },
    );
    expect(state.hidden).toBe(false);
  });

  it('detects near-bottom scroll positions and ignores hidden tab panels', () => {
    expect(isNearScrollBottom(0, 0, 2000)).toBe(false);
    expect(isNearScrollBottom(0, 700, 0)).toBe(false);
    expect(isNearScrollBottom(200, 700, 2400, 400)).toBe(false);
    expect(isNearScrollBottom(1300, 700, 2400, 400)).toBe(true);
    expect(isNearScrollBottom(1750, 700, 2400, 400)).toBe(true);
  });

  it('parses valid Kanta Party Remote QR links and bare tokens while rejecting unsafe/unrelated payloads', () => {
    expect(
      parsePartyRemoteQrPayload(
        'http://192.168.1.42:8040/remote?t=abc123XYZ_9876',
        'http://192.168.1.42:8040',
      ),
    ).toEqual({
      token: 'abc123XYZ_9876',
      origin: 'http://192.168.1.42:8040',
      targetUrl: 'http://192.168.1.42:8040/remote?t=abc123XYZ_9876',
      sameOrigin: true,
    });

    // Host IP or port changed -> cross-origin navigation
    expect(
      parsePartyRemoteQrPayload(
        'http://192.168.1.55:8041/remote?t=newToken_998877',
        'http://192.168.1.42:8040',
      ),
    ).toEqual({
      token: 'newToken_998877',
      origin: 'http://192.168.1.55:8041',
      targetUrl: 'http://192.168.1.55:8041/remote?t=newToken_998877',
      sameOrigin: false,
    });

    // Bare token accepted as same-origin
    expect(parsePartyRemoteQrPayload('kanta_token_123456')).toEqual({
      token: 'kanta_token_123456',
      origin: null,
      targetUrl: null,
      sameOrigin: true,
    });

    // Unsafe schemes, missing token, or unrelated QR codes rejected
    expect(parsePartyRemoteQrPayload('javascript:alert(1)?t=abcdef123456')).toBeNull();
    expect(parsePartyRemoteQrPayload('data:text/html,hi?t=abcdef123456')).toBeNull();
    expect(parsePartyRemoteQrPayload('http://192.168.1.42:8040/remote')).toBeNull();
    expect(parsePartyRemoteQrPayload('WIFI:S:HomeNet;T:WPA;P:secret;;')).toBeNull();
    expect(parsePartyRemoteQrPayload('short')).toBeNull();
  });

  it('decodes a generated Kanta Party Remote QR image round-trip offline', () => {
    const url = 'http://192.168.1.42:8040/remote?t=QrRoundTripToken_42';
    const matrix = encodeQR(url, 'raw', { ecc: 'medium' });
    const border = 4;
    const scale = 4;
    const size = (matrix.length + border * 2) * scale;
    const rgba = new Uint8ClampedArray(size * size * 4);
    rgba.fill(255);

    for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (!matrix[y][x]) continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = (x + border) * scale + dx;
            const py = (y + border) * scale + dy;
            const idx = (py * size + px) * 4;
            rgba[idx] = 0;
            rgba[idx + 1] = 0;
            rgba[idx + 2] = 0;
            rgba[idx + 3] = 255;
          }
        }
      }
    }

    const decoded = decodeQR({ width: size, height: size, data: rgba }, { format: 'RGBA' });
    expect(decoded).toBe(url);
    expect(parsePartyRemoteQrPayload(decoded, 'http://192.168.1.42:8040')).toEqual({
      token: 'QrRoundTripToken_42',
      origin: 'http://192.168.1.42:8040',
      targetUrl: url,
      sameOrigin: true,
    });
  });
});
