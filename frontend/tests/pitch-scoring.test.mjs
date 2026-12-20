import { describe, expect, it } from 'vitest';

import { decodePitchGuide } from '../src/app/core/audio/pitch-guide.util.ts';
import {
  PitchScoringSession,
  computeGraceWindow,
  computeSignedErrorCents,
  evaluateNotePolicy,
  resolveScoringConfig,
  scoreErrorCents,
} from '../src/app/core/audio/pitch-scoring.util.ts';
import { recommendSoloKey } from '../src/app/core/party/vocal-fit.ts';

function makeGuide(notes, tier = 2) {
  return decodePitchGuide({
    schema: 'kanta.pitch_guide',
    version: 2,
    tier,
    source: tier === 1 ? 'midi' : 'lead_vocals_f0',
    status: 'ready',
    duration_ms: notes.length ? notes[notes.length - 1].end_ms + 1000 : 10000,
    key_tonic: 'C',
    key_mode: 'major',
    scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
    notes,
    contour: null,
  });
}

function makeLongNotes(count, overrides = {}) {
  const notes = [];
  for (let i = 0; i < count; i++) {
    notes.push({
      start_ms: i * 1000,
      end_ms: i * 1000 + 800,
      midi_note: 60,
      midi_exact: 60,
      confidence: 0.9,
      energy_db: -12,
      vibrato: false,
      glide: false,
      spoken: false,
      harmony: false,
      recovered: false,
      ...overrides,
    });
  }
  return notes;
}

function feedNoteFrames(session, startMs, endMs, midiFn, stepMs = 25, extra = {}) {
  for (let t = startMs; t <= endMs; t += stepMs) {
    session.ingestSample({
      songTimeMs: t,
      midi: typeof midiFn === 'function' ? midiFn(t) : midiFn,
      clarity: 0.9,
      rmsDb: -16,
      isSinging: true,
      bleedRejected: false,
      ...extra,
    });
  }
}

function defaultMeta(overrides = {}) {
  return {
    id: 'recap-1',
    songKey: 'Artist::Album::Song',
    displayTitle: 'Song',
    displayArtist: 'Artist',
    coverUrl: null,
    singerId: 's1',
    singerName: 'Alex',
    singerColor: '#6fd3e3',
    keyShift: 0,
    hasNext: true,
    isPracticeMode: false,
    autoDismissSec: 9,
    createdAtMs: 1000,
    ...overrides,
  };
}

describe('psychoacoustic pitch scoring engine', () => {
  it('excludes consonant onset (~80-120ms) and offset (~60ms) grace windows from penalties', () => {
    const cfg = resolveScoringConfig('studio', true);
    const grace = computeGraceWindow({ start_ms: 1000, end_ms: 2000, glide: false }, cfg);
    expect(grace.coreStartMs).toBe(1080);
    expect(grace.coreEndMs).toBe(1940);

    const guide = makeGuide(makeLongNotes(16, { confidence: 0.95 }), 1);
    const session = new PitchScoringSession(guide, 0, 'studio', true);

    for (const n of guide.notes) {
      // Wildly off-pitch (+3.5 semitones) during onset and offset grace windows, dead-on inside core.
      feedNoteFrames(session, n.start_ms, n.end_ms, (t) => {
        if (t < n.start_ms + 80 || t > n.end_ms - 60) return 63.5;
        return 60.0;
      });
    }

    const recap = session.finalize(defaultMeta());
    expect(recap.scorable).toBe(true);
    expect(recap.subMetrics?.pitchAccuracy).toBeGreaterThanOrEqual(99);
  });

  it('excludes spoken segments and confidence < 0.35 notes from scoring penalties', () => {
    expect(
      evaluateNotePolicy(
        {
          start_ms: 0,
          end_ms: 1000,
          midi_note: 60,
          midi_exact: 60,
          confidence: 0.95,
          energy_db: -10,
          vibrato: false,
          glide: false,
          spoken: true,
          harmony: false,
        },
        2,
      ).scorable,
    ).toBe(false);

    expect(
      evaluateNotePolicy(
        {
          start_ms: 0,
          end_ms: 1000,
          midi_note: 60,
          midi_exact: 60,
          confidence: 0.34,
          energy_db: -10,
          vibrato: false,
          glide: false,
          spoken: false,
          harmony: false,
        },
        2,
      ).scorable,
    ).toBe(false);

    const medPolicy = evaluateNotePolicy(
      {
        start_ms: 0,
        end_ms: 1000,
        midi_note: 60,
        midi_exact: 60,
        confidence: 0.55,
        energy_db: -10,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
      },
      2,
    );
    expect(medPolicy.scorable).toBe(true);
    expect(medPolicy.weight).toBeCloseTo(0.55, 3);
    expect(medPolicy.toleranceBonusCents).toBe(20);
    expect(medPolicy.highReliability).toBe(false);

    const highPolicy = evaluateNotePolicy(
      {
        start_ms: 0,
        end_ms: 1000,
        midi_note: 60,
        midi_exact: 60,
        confidence: 0.85,
        energy_db: -10,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
      },
      2,
    );
    expect(highPolicy.weight).toBe(1.0);
    expect(highPolicy.toleranceBonusCents).toBe(0);
    expect(highPolicy.highReliability).toBe(true);
  });

  it('widens tolerance by +20 cents for fused/recovered or medium-confidence notes', () => {
    const offsetMidi = 60.65; // +65 cents sharp (outside standard 50c band, inside 70c widened band)
    const normalNotes = makeLongNotes(16, { confidence: 0.9, recovered: false });
    const recoveredNotes = makeLongNotes(16, { confidence: 0.9, recovered: true });

    const normalSession = new PitchScoringSession(makeGuide(normalNotes, 2), 0, 'standard', false);
    const recoveredSession = new PitchScoringSession(makeGuide(recoveredNotes, 2), 0, 'standard', false);

    for (const n of normalNotes) {
      feedNoteFrames(normalSession, n.start_ms, n.end_ms, offsetMidi);
      feedNoteFrames(recoveredSession, n.start_ms, n.end_ms, offsetMidi);
    }

    const normalRecap = normalSession.finalize(defaultMeta());
    const recoveredRecap = recoveredSession.finalize(defaultMeta());
    expect(recoveredRecap.subMetrics.pitchAccuracy).toBeGreaterThan(
      normalRecap.subMetrics.pitchAccuracy,
    );
    expect(scoreErrorCents(65, 70, 210)).toBeGreaterThan(scoreErrorCents(65, 50, 180));
  });

  it('handles octave folding in casual/standard and strict unison in standard-strict/studio', () => {
    expect(computeSignedErrorCents(48, 60, true)).toBeCloseTo(0, 5);
    expect(computeSignedErrorCents(48, 60, false)).toBeCloseTo(-1200, 5);

    const guide = makeGuide(makeLongNotes(16), 1);
    const casual = new PitchScoringSession(guide, 0, 'casual', false);
    const stdFold = new PitchScoringSession(guide, 0, 'standard', false);
    const stdStrict = new PitchScoringSession(guide, 0, 'standard', true);
    const studio = new PitchScoringSession(guide, 0, 'studio', false);

    for (const n of guide.notes) {
      // Sing comfortably one octave below.
      feedNoteFrames(casual, n.start_ms, n.end_ms, 48);
      feedNoteFrames(stdFold, n.start_ms, n.end_ms, 48);
      feedNoteFrames(stdStrict, n.start_ms, n.end_ms, 48);
      feedNoteFrames(studio, n.start_ms, n.end_ms, 48);
    }

    expect(casual.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBeGreaterThan(95);
    expect(stdFold.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBeGreaterThan(95);
    expect(stdStrict.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBe(0);
    expect(studio.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBe(0);
  });

  it('evaluates vibrato-flagged notes against their center pitch without penalty', () => {
    const guide = makeGuide(makeLongNotes(16, { vibrato: true, confidence: 0.92 }), 2);
    const session = new PitchScoringSession(guide, 0, 'studio', true);

    for (const n of guide.notes) {
      // +-45 cent sinusoidal vibrato at 5.5 Hz centered on MIDI 60.
      feedNoteFrames(session, n.start_ms, n.end_ms, (t) => 60 + 0.45 * Math.sin(2 * Math.PI * 5.5 * (t / 1000)));
    }

    const recap = session.finalize(defaultMeta());
    expect(recap.subMetrics.pitchAccuracy).toBeGreaterThan(94);
    expect(recap.subMetrics.toneStability).toBeGreaterThan(85);
  });

  it('returns Free Sing summary on Tier 4 key-only tracks and short <10s reference', () => {
    const tier4 = new PitchScoringSession(makeGuide([], 4), 0, 'casual', false).finalize(defaultMeta());
    expect(tier4.scorable).toBe(false);
    expect(tier4.score).toBeNull();
    expect(tier4.freeSingReason).toBe('key_only_track');
    expect(tier4.semitoneBins).toEqual([]);

    const shortGuide = makeGuide(makeLongNotes(6, { confidence: 0.9 }), 2); // 4.8s < 10s
    const shortSession = new PitchScoringSession(shortGuide, 0, 'casual', false);
    for (const n of shortGuide.notes) {
      feedNoteFrames(shortSession, n.start_ms, n.end_ms, 60);
    }
    const shortRecap = shortSession.finalize(defaultMeta());
    expect(shortRecap.scorable).toBe(false);
    expect(shortRecap.score).toBeNull();
    expect(shortRecap.freeSingReason).toBe('insufficient_reference');
  });

  it('selects hardestPhrase and coaching takeaway ONLY from high-confidence non-fused phrases', () => {
    // Phrase A (low confidence 0.55, terrible 0% pitch) — MUST be ignored by diagnostics.
    const phraseA = [];
    for (let i = 0; i < 6; i++) {
      phraseA.push({
        start_ms: 1000 + i * 600,
        end_ms: 1500 + i * 600,
        midi_note: 60,
        midi_exact: 60,
        confidence: 0.55,
        energy_db: -12,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
        recovered: true,
      });
    }
    // Phrase B (high confidence 0.85, sung ~28 cents flat).
    const phraseB = [];
    for (let i = 0; i < 8; i++) {
      phraseB.push({
        start_ms: 10000 + i * 700,
        end_ms: 10600 + i * 700,
        midi_note: 62,
        midi_exact: 62,
        confidence: 0.85,
        energy_db: -12,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
        recovered: false,
      });
    }
    // Phrase C (high confidence 0.90, sung dead-on).
    const phraseC = [];
    for (let i = 0; i < 8; i++) {
      phraseC.push({
        start_ms: 20000 + i * 700,
        end_ms: 20600 + i * 700,
        midi_note: 64,
        midi_exact: 64,
        confidence: 0.9,
        energy_db: -12,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
        recovered: false,
      });
    }

    const guide = makeGuide([...phraseA, ...phraseB, ...phraseC], 2);
    const session = new PitchScoringSession(guide, 0, 'standard', false);
    for (const n of phraseA) feedNoteFrames(session, n.start_ms, n.end_ms, 65); // awful
    for (const n of phraseB) feedNoteFrames(session, n.start_ms, n.end_ms, 61.72); // ~28c flat
    for (const n of phraseC) feedNoteFrames(session, n.start_ms, n.end_ms, 64.0); // spot-on

    const recap = session.finalize(defaultMeta({ isPracticeMode: true }));
    expect(recap.hardestPhrase).not.toBeNull();
    expect(recap.hardestPhrase.startMs).toBe(phraseB[0].start_ms);
    expect(recap.takeaway).toContain('flat');

    // Clean tessitura bins MUST exclude Phrase A (low-conf / recovered) and keep only sung MIDI 62 & 64.
    const binMidis = recap.semitoneBins.map((b) => b.midi);
    expect(binMidis).toContain(62);
    expect(binMidis).toContain(64);
    expect(binMidis).not.toContain(65);
    expect(recap.semitoneBins.every((b) => b.high_confidence === true)).toBe(true);

    // If ALL phrases are low-confidence, hardestPhrase & takeaway MUST be null.
    const allLowGuide = makeGuide(makeLongNotes(18, { confidence: 0.55 }), 2);
    const allLowSession = new PitchScoringSession(allLowGuide, 0, 'casual', false);
    for (const n of allLowGuide.notes) feedNoteFrames(allLowSession, n.start_ms, n.end_ms, 60);
    const allLowRecap = allLowSession.finalize(defaultMeta({ isPracticeMode: true }));
    expect(allLowRecap.hardestPhrase).toBeNull();
    expect(allLowRecap.takeaway).toBeNull();
    expect(allLowRecap.semitoneBins).toEqual([]);
  });

  it('softly blends learned tessitura into recommendSoloKey without overwriting manual physical limits', () => {
    const baseSinger = {
      id: 's1',
      name: 'Sam',
      avatar: null,
      initials: 'S',
      accentColor: '#4a8f8c',
      voiceType: 'Baritone',
      minHz: 98.0, // G2
      maxHz: 392.0, // G4
      minNote: 'G2',
      maxNote: 'G4',
      tessituraMinHz: 130.81, // C3
      tessituraMaxHz: 329.63, // E4
      isGuest: false,
    };
    const song = {
      is_duet: false,
      vocal_min_hz: 164.81,
      vocal_max_hz: 392.0, // G4 (right at manual physical limit)
      vocal_tessitura_min_hz: 196.0,
      vocal_tessitura_max_hz: 349.23,
    };

    const recWithout = recommendSoloKey(song, baseSinger);
    const recWithLearned = recommendSoloKey(song, {
      ...baseSinger,
      learnedTessituraMinHz: 110.0,
      learnedTessituraMaxHz: 261.63, // comfort sits lower -> pulls recommendation softly down
      learnedTessituraWeight: 0.45,
      learnedTessituraPerformances: 8,
    });

    // Without learned tessitura, recommendation stays unchanged; with learned lower tessitura, shift moves <= baseline.
    expect(recWithLearned.semitones).toBeLessThanOrEqual(recWithout.semitones);
    // Physical limit flag is still evaluated strictly against manual maxHz.
    expect(recWithLearned.hitsHighLimit).toBe(
      song.vocal_max_hz * 2 ** (recWithLearned.semitones / 12) > baseSinger.maxHz * 1.001,
    );
  });

  it('scores immediate voiced frames even before UI attackMs flips isSinging to true', () => {
    const guide = makeGuide(makeLongNotes(16, { confidence: 0.95 }), 1);
    const session = new PitchScoringSession(guide, 0, 'standard', true);
    for (const n of guide.notes) {
      feedNoteFrames(session, n.start_ms, n.end_ms, 60, 20, { isSinging: false, voiced: true });
    }
    const recap = session.finalize(defaultMeta());
    expect(recap.scorable).toBe(true);
    expect(recap.subMetrics?.pitchAccuracy).toBeGreaterThanOrEqual(99);
    expect(recap.score).toBeGreaterThanOrEqual(95);
  });

  it('evaluates short notes via grace fallback when frames land inside note bounds but outside shrunk core', () => {
    const shortNotes = [];
    for (let i = 0; i < 65; i++) {
      shortNotes.push({
        start_ms: 500 + i * 320,
        end_ms: 500 + i * 320 + 160,
        midi_note: 64,
        midi_exact: 64,
        confidence: 0.95,
        energy_db: -14,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
      });
    }
    const guide = makeGuide(shortNotes, 1);
    const session = new PitchScoringSession(guide, 0, 'casual', false);
    for (const n of guide.notes) {
      // Single voiced frame right near the onset (inside [start_ms, end_ms], before coreStartMs)
      session.ingestSample({
        songTimeMs: n.start_ms + 15,
        midi: 64,
        clarity: 0.92,
        rmsDb: -16,
        isSinging: false,
        voiced: true,
        bleedRejected: false,
      });
    }
    const recap = session.finalize(defaultMeta());
    expect(recap.scorable).toBe(true);
    expect(recap.subMetrics?.pitchAccuracy).toBeGreaterThanOrEqual(95);
  });

  it('caps breath sustain expectations on long notes in Casual mode', () => {
    const longNotes = makeLongNotes(8, { confidence: 0.95 }).map((n, i) => ({
      ...n,
      start_ms: i * 4000,
      end_ms: i * 4000 + 3500,
    }));
    const guide = makeGuide(longNotes, 1);
    const casual = new PitchScoringSession(guide, 0, 'casual', false);
    const studio = new PitchScoringSession(guide, 0, 'studio', true);

    for (const n of guide.notes) {
      // Sing dead-on for the first 1.1s of each 3.5s note before taking a breath.
      feedNoteFrames(casual, n.start_ms, n.start_ms + 1100, 60, 25);
      feedNoteFrames(studio, n.start_ms, n.start_ms + 1100, 60, 25);
    }

    const cRecap = casual.finalize(defaultMeta());
    const sRecap = studio.finalize(defaultMeta());
    expect(cRecap.subMetrics.timingPhrasing).toBeGreaterThanOrEqual(95);
    expect(cRecap.subMetrics.timingPhrasing).toBeGreaterThan(sRecap.subMetrics.timingPhrasing);
  });

  it('forgives in-key vocal curls only when target note was locked and keeps off-key singing low', () => {
    const guide = makeGuide(makeLongNotes(16, { confidence: 0.95 }), 1); // C major, target C4 (60)
    const curlSession = new PitchScoringSession(guide, 0, 'casual', false);
    const wrongKeySession = new PitchScoringSession(guide, 0, 'casual', false);

    for (const n of guide.notes) {
      // First 60% dead-on C4 (60), final 40% expressive curl up to D4 (62, in key) -> forgiven.
      feedNoteFrames(curlSession, n.start_ms, n.end_ms, (t) =>
        t < n.start_ms + 480 ? 60 : 62,
      );
      // Persistently +2.5 semitones wrong (62.5) -> must still score low (<45).
      feedNoteFrames(wrongKeySession, n.start_ms, n.end_ms, 62.5);
    }

    const curlRecap = curlSession.finalize(defaultMeta());
    const wrongRecap = wrongKeySession.finalize(defaultMeta());
    expect(curlRecap.subMetrics.pitchAccuracy).toBeGreaterThanOrEqual(88);
    expect(wrongRecap.score).toBeLessThan(45);
  });

  it('snaps quantized MIDI boundary edges within ±100ms in Casual when neighbor matches', () => {
    const notes = [];
    for (let i = 0; i < 16; i++) {
      notes.push({
        start_ms: i * 1000,
        end_ms: i * 1000 + 800,
        midi_note: i % 2 === 0 ? 60 : 64,
        midi_exact: i % 2 === 0 ? 60 : 64,
        confidence: 0.95,
        energy_db: -12,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
      });
    }
    const guide = makeGuide(notes, 1);
    const casual = new PitchScoringSession(guide, 0, 'casual', false);
    const studio = new PitchScoringSession(guide, 0, 'studio', true);

    for (const n of guide.notes) {
      // Sung 70ms early into each note boundary
      feedNoteFrames(casual, Math.max(0, n.start_ms - 70), n.end_ms - 70, n.midi_exact, 25);
      feedNoteFrames(studio, Math.max(0, n.start_ms - 70), n.end_ms - 70, n.midi_exact, 25);
    }

    expect(casual.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBeGreaterThanOrEqual(96);
    expect(studio.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBeGreaterThanOrEqual(90);
  });

  it('credits boundary-snapped short bars (<= 120 ms) when sung slightly late across a rapid run', () => {
    const notes = [];
    for (let i = 0; i < 100; i++) {
      const start = 500 + i * 115;
      notes.push({
        start_ms: start,
        end_ms: start + 110,
        midi_note: i % 2 === 0 ? 60 : 67,
        midi_exact: i % 2 === 0 ? 60 : 67,
        confidence: 0.95,
        energy_db: -12,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
      });
    }
    const guide = makeGuide(notes, 1);
    const casual = new PitchScoringSession(guide, 0, 'casual', false);
    const standard = new PitchScoringSession(guide, 0, 'standard', false);

    for (const n of guide.notes) {
      // Sung 35 ms late (overlapping the start of the next alternating bar).
      feedNoteFrames(casual, n.start_ms + 35, n.end_ms + 35, n.midi_exact, 10, {
        isSinging: false,
        voiced: true,
      });
      feedNoteFrames(standard, n.start_ms + 35, n.end_ms + 35, n.midi_exact, 10, {
        isSinging: false,
        voiced: true,
      });
    }

    expect(casual.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBeGreaterThanOrEqual(95);
    expect(standard.finalize(defaultMeta()).subMetrics.pitchAccuracy).toBeGreaterThanOrEqual(90);
  });

  it('credits stylized artist contour on Tier 1 fused guides (including transposed) while keeping off-key singing low', () => {
    const notes = makeLongNotes(16, { confidence: 0.95 }); // rigid MIDI at C4 (60)
    const hopMs = 20;
    const totalMs = notes[notes.length - 1].end_ms + 500;
    const frames = Math.ceil(totalMs / hopMs);
    const states = new Uint8Array(frames);
    const midi = new Float32Array(frames).fill(Number.NaN);
    for (const n of notes) {
      const i0 = Math.floor(n.start_ms / hopMs);
      const i1 = Math.min(frames, Math.ceil(n.end_ms / hopMs));
      for (let i = i0; i < i1; i++) {
        states[i] = 1;
        // Artist sings a stylized +2.5 semitone embellishing pitch above the rigid MIDI bar.
        midi[i] = 62.5;
      }
    }
    const baseGuide = decodePitchGuide({
      schema: 'kanta.pitch_guide',
      version: 4,
      tier: 1,
      source: 'midi_aligned',
      status: 'ready',
      duration_ms: totalMs,
      key_tonic: 'C',
      key_mode: 'major',
      scale_pitch_classes: [0, 2, 4, 5, 7, 9, 11],
      flags: { artist_contour_fused: true },
      notes,
      contour: null,
    });
    const guide = {
      ...baseGuide,
      contour: { hopMs, startMs: 0, frames, midi, states },
    };

    const transposedShift = 2;
    const styledSession = new PitchScoringSession(guide, transposedShift, 'casual', false);
    const offKeySession = new PitchScoringSession(guide, transposedShift, 'casual', false);

    for (const n of guide.notes) {
      // Matches artist contour (+2 transpose -> 64.5) even though rigid MIDI is 62.0.
      feedNoteFrames(styledSession, n.start_ms, n.end_ms, 62.5 + transposedShift, 20);
      // Matches neither MIDI (62) nor artist contour (64.5) -> tritone away (68).
      feedNoteFrames(offKeySession, n.start_ms, n.end_ms, 68.0, 20);
    }

    const styledRecap = styledSession.finalize(defaultMeta());
    const offKeyRecap = offKeySession.finalize(defaultMeta());
    expect(styledRecap.subMetrics.pitchAccuracy).toBeGreaterThanOrEqual(99);
    expect(styledRecap.score).toBeGreaterThanOrEqual(95);
    expect(offKeyRecap.score).toBeLessThan(45);
  });

  it('excludes demoted Tier 1 phantom instrumental notes (confidence < 0.35)', () => {
    const phantomPolicy = evaluateNotePolicy(
      {
        start_ms: 5000,
        end_ms: 5800,
        midi_note: 67,
        midi_exact: 67,
        confidence: 0.25,
        energy_db: -8,
        vibrato: false,
        glide: false,
        spoken: false,
        harmony: false,
      },
      1,
    );
    expect(phantomPolicy.scorable).toBe(false);
    expect(phantomPolicy.weight).toBe(0);
  });

  it('allows quiet/breathy real-mic clarity (0.72) and dynamic singing to reach 99-100 in Casual', () => {
    const melodyMidis = [55, 57, 59, 60, 62, 64, 65, 67];
    const melodicNotes = makeLongNotes(16, { confidence: 0.95 }).map((n, i) => {
      const m = melodyMidis[i % melodyMidis.length];
      return { ...n, midi_note: m, midi_exact: m };
    });
    const guide = makeGuide(melodicNotes, 1);
    const session = new PitchScoringSession(guide, 0, 'casual', false);

    for (let i = 0; i < guide.notes.length; i++) {
      const n = guide.notes[i];
      // Alternating realistic dynamics (-20 dB to -14 dB) with moderate real-mic clarity (0.72).
      const rmsDb = i % 2 === 0 ? -20 : -14;
      feedNoteFrames(session, n.start_ms, n.end_ms, n.midi_exact + 0.15, 20, {
        clarity: 0.72,
        rmsDb,
        voiced: true,
      });
    }

    const recap = session.finalize(defaultMeta());
    expect(recap.score).toBeGreaterThanOrEqual(99);
    expect(recap.subMetrics.toneStability).toBe(100);
    expect(recap.subMetrics.dynamicsRange).toBe(100);
  });
});
