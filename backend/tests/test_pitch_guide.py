import gzip
import json
import math
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from fastapi.responses import JSONResponse

from app.routes import song_analysis
from app.services.analysis import pitch_guide
from app.services.analysis.batch import analysis as batch_analysis
from app.services.analysis.vocal_pitch import (
    GUIDE_HOP_MS,
    LOUDNESS_GATE_DB_BELOW_PEAK,
    PITCH_SR,
    audit_lead_vocal_yield,
    classify_stem_split_health,
    detect_glide,
    detect_spoken_frames,
    detect_vibrato,
    estimate_harmonic_periodicity,
    gate_frames_by_lyric_spans,
    midi_to_hz,
    phase_safe_stereo_to_mono,
    scrub_harmony_jumps,
    segment_guide_notes,
)

EXPECTED_TOP_KEYS = {
    "schema",
    "version",
    "tier",
    "source",
    "status",
    "generated_at",
    "fingerprint",
    "time_base",
    "pitch_base",
    "duration_ms",
    "key_tonic",
    "key_mode",
    "scale_pitch_classes",
    "tuning_cents",
    "flags",
    "notes",
    "contour",
}


def _make_synthetic_track(
    midi_values: np.ndarray,
    voiced: np.ndarray,
    *,
    conf: np.ndarray | None = None,
    db: np.ndarray | None = None,
    hop_ms: int = GUIDE_HOP_MS,
) -> dict[str, np.ndarray]:
    n = midi_values.size
    times_s = (np.arange(n, dtype=np.float64) * hop_ms) / 1000.0
    hz = np.where(voiced & np.isfinite(midi_values), np.array([midi_to_hz(float(m)) if np.isfinite(m) else 0.0 for m in midi_values]), 0.0).astype(np.float32)
    c = conf if conf is not None else np.where(voiced, 0.95, 0.25).astype(np.float32)
    d = db if db is not None else np.where(voiced, -12.0, -50.0).astype(np.float32)
    return {
        "times_s": times_s,
        "hz": hz,
        "conf": c.astype(np.float32),
        "db": d.astype(np.float32),
        "voiced": voiced.astype(bool),
    }


def _synth_harmonic_vocal(freq_hz: float, duration_s: float, sr: int = PITCH_SR, amp: float = 0.6) -> np.ndarray:
    t = np.arange(int(round(duration_s * sr)), dtype=np.float64) / sr
    sig = (
        1.0 * np.sin(2.0 * math.pi * freq_hz * t)
        + 0.35 * np.sin(4.0 * math.pi * freq_hz * t)
        + 0.15 * np.sin(6.0 * math.pi * freq_hz * t)
    )
    peak = float(np.max(np.abs(sig))) or 1.0
    return (sig / peak * amp).astype(np.float32)


def _signal_inspecting_tracker(
    audio: np.ndarray,
    sr: int,
    *,
    reference_peak_db: float | None = None,
):
    """Deterministic FFT/energy pitch tracker that genuinely reads the mono input audio."""
    a = np.asarray(audio, dtype=np.float32)
    hop = max(1, int(round(sr * 0.020)))
    win = hop
    n_fft = 2048
    n_frames = max(0, a.size // hop)
    if n_frames == 0:
        empty_f = np.zeros(0, dtype=np.float32)
        return empty_f, np.zeros(0, dtype=bool), empty_f, empty_f, None, None

    hann = np.hanning(win).astype(np.float64)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    band = (freqs >= 55.0) & (freqs <= 1100.0)
    band_freqs = freqs[band]

    times = (np.arange(n_frames, dtype=np.float32) * hop) / float(sr)
    pitches = np.zeros(n_frames, dtype=np.float32)
    loudness_db = np.full(n_frames, -120.0, dtype=np.float32)
    conf = np.full(n_frames, 0.1, dtype=np.float32)
    base_voiced = np.zeros(n_frames, dtype=bool)

    for i in range(n_frames):
        seg = a[i * hop : i * hop + win].astype(np.float64)
        rms = math.sqrt(float(np.mean(seg * seg)))
        db = 20.0 * math.log10(max(rms, 1e-6))
        loudness_db[i] = db
        if db < -55.0:
            continue
        spec = np.abs(np.fft.rfft(seg * hann, n=n_fft))
        mag_band = spec[band]
        peak_idx = int(np.argmax(mag_band))
        peak_val = float(mag_band[peak_idx])
        mean_val = float(np.mean(mag_band)) + 1e-12
        if peak_val / mean_val >= 4.0:
            pitches[i] = float(band_freqs[peak_idx])
            conf[i] = 0.95
            base_voiced[i] = True

    if np.any(base_voiced):
        peak_db = (
            float(reference_peak_db)
            if reference_peak_db is not None
            else float(np.percentile(loudness_db[base_voiced], 95))
        )
        voiced_mask = base_voiced & (loudness_db >= (peak_db - LOUDNESS_GATE_DB_BELOW_PEAK))
    else:
        voiced_mask = base_voiced

    raw_swift = SimpleNamespace(confidence=conf)
    return pitches, voiced_mask, times, loudness_db, raw_swift, None


def _write_midi_notes_json(path: Path, notes: list[dict], *, source: str = "midi_karaoke_aligned", engine: str = "midi_karaoke", musical_key: str | None = "C") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema_version": 4,
        "source": source,
        "engine": engine,
        "source_stem": "song.mid",
        "musical_key": musical_key,
        "duration_ms": notes[-1]["end_ms"] if notes else 0,
        "notes": notes,
    }
    path.write_text(json.dumps(payload), encoding="utf-8")


def _sample_midi_notes(count: int = 10, base_midi: int = 60, start_ms: int = 1000, step_ms: int = 500) -> list[dict]:
    notes = []
    for i in range(count):
        s = start_ms + i * step_ms
        notes.append({
            "start_ms": s,
            "end_ms": s + 400,
            "midi": base_midi + (i % 3),
            "midi_exact": float(base_midi + (i % 3)),
            "velocity": 0.8,
            "role": 0,
        })
    return notes


class PitchGuideDSPTests(unittest.TestCase):
    def test_scrub_harmony_jumps_viterbi_and_interpolation(self):
        # 4-frame octave jump (+12) -> folded back to ~60 and marked soft.
        m_oct = np.full(40, 60.0, dtype=np.float32)
        v_oct = np.ones(40, dtype=bool)
        m_oct[15:19] = 72.0
        out_m, out_v, soft = scrub_harmony_jumps(m_oct, v_oct, hop_ms=20)
        self.assertTrue(np.all(out_v))
        self.assertTrue(np.allclose(out_m[15:19], 60.0, atol=0.1))
        self.assertTrue(np.all(soft[15:19]))

        # 6-frame (120 ms) octave jump -> NOT folded by Pass A or Pass B.
        m_oct6 = np.full(40, 60.0, dtype=np.float32)
        m_oct6[15:21] = 72.0
        out_m6, out_v6, soft6 = scrub_harmony_jumps(m_oct6, np.ones(40, dtype=bool), hop_ms=20)
        self.assertTrue(np.all(out_v6))
        self.assertTrue(np.allclose(out_m6[15:21], 72.0, atol=0.1))
        self.assertFalse(np.any(soft6[15:21]))

        # 4-frame jump > 7 semitones (68.0) -> linearly interpolated and soft.
        m_short = np.full(40, 60.0, dtype=np.float32)
        m_short[15:19] = 68.0
        out_ms, out_vs, soft_s = scrub_harmony_jumps(m_short, np.ones(40, dtype=bool), hop_ms=20)
        self.assertTrue(np.all(out_vs))
        self.assertTrue(np.allclose(out_ms[15:19], 60.0, atol=0.1))
        self.assertTrue(np.all(soft_s[15:19]))

        # 10-frame (200 ms) jump > 7 semitones (68.0) -> kept.
        m_long = np.full(40, 60.0, dtype=np.float32)
        m_long[15:25] = 68.0
        out_ml, out_vl, soft_l = scrub_harmony_jumps(m_long, np.ones(40, dtype=bool), hop_ms=20)
        self.assertTrue(np.all(out_vl))
        self.assertTrue(np.allclose(out_ml[15:25], 68.0, atol=0.1))
        self.assertFalse(np.any(soft_l[15:25]))

    def test_detect_vibrato_and_glide_and_segmentation(self):
        t = np.arange(50, dtype=np.float64) * 0.02  # 1.0 s
        vib_note = 64.0 + 0.5 * np.sin(2.0 * math.pi * 5.5 * t)
        vib = detect_vibrato(vib_note, hop_ms=20)
        self.assertIsNotNone(vib)
        assert vib is not None
        self.assertAlmostEqual(vib["rate_hz"], 5.5, delta=0.5)
        self.assertGreaterEqual(vib["extent_cents"], 25.0)

        # Too shallow (0.1 semitone = 10 cents) -> None.
        shallow = 64.0 + 0.1 * np.sin(2.0 * math.pi * 5.5 * t)
        self.assertIsNone(detect_vibrato(shallow, hop_ms=20))

        # Too slow (2 Hz) -> None.
        slow = 64.0 + 0.5 * np.sin(2.0 * math.pi * 2.0 * t)
        self.assertIsNone(detect_vibrato(slow, hop_ms=20))

        # Glide ramp 60->64 over 200 ms (10 frames) + hold 64 for 500 ms (25 frames).
        glide_arr = np.concatenate([np.linspace(60.0, 64.0, 10), np.full(25, 64.0)])
        is_glide, center = detect_glide(glide_arr, hop_ms=20)
        self.assertTrue(is_glide)
        self.assertAlmostEqual(center, 64.0, delta=0.2)

        # Through segment_guide_notes, vibrato note stays a single note.
        t_ms = np.arange(50, dtype=np.int64) * 20
        voiced = np.ones(50, dtype=bool)
        conf = np.full(50, 0.95, dtype=np.float32)
        db = np.full(50, -12.0, dtype=np.float32)
        notes = segment_guide_notes(t_ms, vib_note.astype(np.float32), voiced, conf, db, hop_ms=20)
        self.assertEqual(len(notes), 1)
        self.assertTrue(notes[0]["vibrato"])
        self.assertAlmostEqual(notes[0]["midi_exact"], 64.0, delta=0.15)

    def test_spoken_detection_and_lyric_gating(self):
        # 2 s active unvoiced (spoken) followed by 2 s sung voiced.
        n = 200  # 4 s at 20 ms
        t_ms = np.arange(n, dtype=np.int64) * 20
        voiced = np.zeros(n, dtype=bool)
        voiced[100:] = True
        midi = np.full(n, np.nan, dtype=np.float32)
        midi[100:] = 62.0
        conf = np.where(voiced, 0.95, 0.30).astype(np.float32)
        db = np.full(n, -14.0, dtype=np.float32)

        spoken = detect_spoken_frames(t_ms, voiced, conf, db, midi, hop_ms=20)
        self.assertTrue(np.mean(spoken[:100]) > 0.85)
        # Allow minor boundary bleed from the 50-frame (1 s) sliding window straddling frame 100.
        self.assertFalse(np.any(spoken[115:]))

        # Lyric gating: voiced frames at 0-20s and 50-55s; >=3 spans in 0-20s.
        n_g = 3000  # 60 s
        tg = np.arange(n_g, dtype=np.int64) * 20
        vg = np.zeros(n_g, dtype=bool)
        vg[50:1000] = True     # 1-20 s
        vg[2500:2750] = True   # 50-55 s
        spans = [(1000, 6000), (7000, 12000), (13000, 19500)]
        gated_v, applied = gate_frames_by_lyric_spans(tg, vg, spans)
        self.assertTrue(applied)
        self.assertTrue(np.any(gated_v[50:1000]))
        self.assertFalse(np.any(gated_v[2500:2750]))

        # Empty spans -> unchanged, applied=False.
        unchanged, applied_empty = gate_frames_by_lyric_spans(tg, vg, [])
        self.assertFalse(applied_empty)
        self.assertTrue(np.array_equal(unchanged, vg))

    def test_phase_safe_stereo_to_mono_antiphase_and_haas(self):
        sr = PITCH_SR
        sig = _synth_harmonic_vocal(220.0, 1.0, sr=sr, amp=0.6)
        sig_rms = float(np.sqrt(np.mean(np.square(sig, dtype=np.float64))))

        # Anti-phase stereo (R = -L): naive mid cancels to ~0, phase-safe preserves full RMS & periodicity.
        naive_anti = 0.5 * (sig + (-sig))
        self.assertLess(float(np.sqrt(np.mean(np.square(naive_anti, dtype=np.float64)))), 1e-5)
        safe_anti = phase_safe_stereo_to_mono(sig, -sig, sr)
        safe_anti_rms = float(np.sqrt(np.mean(np.square(safe_anti, dtype=np.float64))))
        self.assertGreaterEqual(safe_anti_rms, 0.95 * sig_rms)
        times_s = np.linspace(0.1, 0.9, 20, dtype=np.float64)
        per = estimate_harmonic_periodicity(
            safe_anti,
            sr,
            times_s,
            np.full(times_s.size, 220.0, dtype=np.float32),
            np.ones(times_s.size, dtype=bool),
        )
        self.assertGreaterEqual(float(np.median(per)), 0.90)

        # Haas delay (~11.36 ms ≈ 2.5 cycles at 220 Hz -> severe mid cancellation of fundamental).
        delay_samples = int(round(sr * 0.01136))
        right_haas = np.concatenate([np.zeros(delay_samples, dtype=np.float32), sig[:-delay_samples]])
        naive_haas = 0.5 * (sig + right_haas)
        naive_haas_rms = float(np.sqrt(np.mean(np.square(naive_haas, dtype=np.float64))))
        self.assertLess(naive_haas_rms, 0.40 * sig_rms)
        safe_haas = phase_safe_stereo_to_mono(sig, right_haas, sr)
        safe_haas_rms = float(np.sqrt(np.mean(np.square(safe_haas, dtype=np.float64))))
        self.assertGreaterEqual(safe_haas_rms, 0.95 * sig_rms)

        # Centered mono (R = L) preserves full RMS.
        safe_mono = phase_safe_stereo_to_mono(sig, sig, sr)
        self.assertGreaterEqual(float(np.sqrt(np.mean(np.square(safe_mono, dtype=np.float64)))), 0.98 * sig_rms)

        # Hard-panned right (L = 0, R = sig) preserves full RMS.
        safe_right = phase_safe_stereo_to_mono(np.zeros_like(sig), sig, sr)
        self.assertGreaterEqual(float(np.sqrt(np.mean(np.square(safe_right, dtype=np.float64)))), 0.95 * sig_rms)

    def test_contour_roundtrip(self):
        n = 50
        t_ms = np.arange(n, dtype=np.int64) * 20
        midi = np.full(n, np.nan, dtype=np.float32)
        states = np.zeros(n, dtype=np.int8)
        # Voiced (state 1), soft (state 2), spoken (state 3), unvoiced (state 0).
        states[5:15] = 1
        midi[5:15] = np.linspace(60.0, 64.5, 10, dtype=np.float32)
        states[15:20] = 2
        midi[15:20] = 65.25
        states[30:40] = 3

        encoded = pitch_guide.encode_contour(t_ms, midi, states, hop_ms=20)
        self.assertIsNotNone(encoded)
        dt, dm, ds = pitch_guide.decode_contour(encoded)
        self.assertEqual(dt, t_ms.tolist())
        self.assertEqual(ds, states.tolist())
        for i in range(n):
            if states[i] in (1, 2):
                self.assertIsNotNone(dm[i])
                self.assertLessEqual(abs(dm[i] - float(midi[i])), 0.051)
            else:
                self.assertIsNone(dm[i])


class PitchGuideWaterfallAndPersistenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.song = Path(self.tmp.name).resolve() / "Artist" / "Album" / "Song"
        self.song.mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def _make_audio_stub(self):
        (self.song / "Song.flac").write_bytes(b"audio")

    def test_tier1_midi_aligned_preferred_over_stems(self):
        self._make_audio_stub()
        stems = self.song / "stems"
        stems.mkdir()
        (stems / "Song (Lead Vocals).flac").write_bytes(b"lead")
        _write_midi_notes_json(self.song / "melody" / "melody.json", _sample_midi_notes(10, 60))

        payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)
        self.assertEqual(payload["tier"], 1)
        self.assertEqual(payload["source"], "midi_aligned")
        self.assertEqual(len(payload["notes"]), 10)
        self.assertIsNotNone(payload["contour"])

    def test_tier1_melody_midi_warped_and_shifted(self):
        self._make_audio_stub()
        notes = _sample_midi_notes(10, 60, start_ms=1000, step_ms=500)
        _write_midi_notes_json(self.song / "melody" / "melody_midi.json", notes, source="midi_karaoke")
        sidecar = {
            "midi_karaoke": {
                "alignment": {
                    "confidence": 0.85,
                    "tempo_ratio": 1.0,
                    "semitone_shift": 2,
                    "time_map": [[0, 500], [10000, 10500]],
                }
            }
        }
        (self.song / ".kanta.json").write_text(json.dumps(sidecar), encoding="utf-8")

        payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)
        self.assertEqual(payload["tier"], 1)
        self.assertEqual(payload["source"], "midi_aligned")
        self.assertEqual(payload["notes"][0]["start_ms"], 1500)
        self.assertEqual(payload["notes"][0]["midi_note"], 62)

    def test_hybrid_midi_mode_uses_unwarped_timeline_and_separate_cache(self):
        self._make_audio_stub()
        notes = _sample_midi_notes(10, 60, start_ms=1000, step_ms=500)
        _write_midi_notes_json(self.song / "melody" / "melody_midi.json", notes, source="midi_karaoke")
        sidecar = {
            "vocal_range": {"median_hz": 261.63},  # MIDI 60
            "midi_karaoke": {
                "alignment": {
                    "confidence": 0.85,
                    "reliable": True,
                    "tempo_ratio": 1.0,
                    "semitone_shift": 14,  # folds mod 12 -> +2 key shift
                    "time_map": [[0, 500], [10000, 10500]],
                }
            },
        }
        (self.song / ".kanta.json").write_text(json.dumps(sidecar), encoding="utf-8")

        audio_payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True, mode="audio")
        midi_payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True, mode="midi")

        self.assertEqual(audio_payload["source"], "midi_aligned")
        self.assertEqual(audio_payload["time_base"], "original")
        self.assertEqual(audio_payload["notes"][0]["start_ms"], 1500)

        self.assertEqual(midi_payload["source"], "midi_native")
        self.assertEqual(midi_payload["time_base"], "midi")
        self.assertEqual(midi_payload["notes"][0]["start_ms"], 1000)
        self.assertEqual(midi_payload["notes"][0]["midi_note"], 62)

        audio_path = self.song / "melody" / pitch_guide.PITCH_GUIDE_FILE
        midi_path = self.song / "melody" / pitch_guide.PITCH_GUIDE_MIDI_FILE
        self.assertTrue(audio_path.is_file())
        self.assertTrue(midi_path.is_file())
        self.assertIsNotNone(pitch_guide.load_current_pitch_guide(self.song, mode="midi"))

        pitch_guide.invalidate_pitch_guide(self.song)
        self.assertFalse(audio_path.exists())
        self.assertFalse(midi_path.exists())

    def test_tier1_octave_sanity(self):
        self._make_audio_stub()
        _write_midi_notes_json(self.song / "melody" / "melody.json", _sample_midi_notes(10, 48))
        (self.song / ".kanta.json").write_text(
            json.dumps({"vocal_range": {"median_hz": 261.63}}),  # MIDI 60
            encoding="utf-8",
        )
        shifted = pitch_guide.build_and_save_pitch_guide(self.song, force=True)
        self.assertEqual(shifted["flags"]["octave_shift"], 12)
        self.assertEqual(shifted["notes"][0]["midi_note"], 60)

        # Vocal median ~50 (146.83 Hz) -> diff ~2 semitones -> no shift.
        (self.song / ".kanta.json").write_text(
            json.dumps({"vocal_range": {"median_hz": 146.83}}),
            encoding="utf-8",
        )
        unshifted = pitch_guide.build_and_save_pitch_guide(self.song, force=True)
        self.assertEqual(unshifted["flags"]["octave_shift"], 0)
        self.assertEqual(unshifted["notes"][0]["midi_note"], 48)

    def test_tier2_lead_vocals_and_spoken_note(self):
        self._make_audio_stub()
        stems = self.song / "stems"
        stems.mkdir()
        (stems / "Song (Lead Vocals).flac").write_bytes(b"lead")
        (stems / "Song (Vocals).flac").write_bytes(b"full")

        n = 200  # 4 s: first 2 s spoken, last 2 s sung on MIDI 62
        voiced = np.zeros(n, dtype=bool)
        voiced[100:] = True
        midi = np.full(n, np.nan, dtype=np.float32)
        midi[100:] = 62.0
        conf = np.where(voiced, 0.95, 0.30).astype(np.float32)
        db = np.full(n, -14.0, dtype=np.float32)
        track = _make_synthetic_track(midi, voiced, conf=conf, db=db)

        with patch.object(pitch_guide, "_track_vocal_f0", return_value=track):
            payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)

        self.assertEqual(payload["tier"], 2)
        self.assertEqual(payload["source"], "lead_vocals_f0")
        self.assertTrue(any(note["spoken"] for note in payload["notes"]))
        self.assertTrue(any(not note["spoken"] and note["midi_note"] == 62 for note in payload["notes"]))

    def test_tier3_combined_vocals(self):
        self._make_audio_stub()
        stems = self.song / "stems"
        stems.mkdir()
        (stems / "Song (Vocals).flac").write_bytes(b"full")

        midi = np.full(100, 60.0, dtype=np.float32)
        midi[40:44] = 72.0  # short octave jump to scrub
        voiced = np.ones(100, dtype=bool)
        track = _make_synthetic_track(midi, voiced)

        with patch.object(pitch_guide, "_track_vocal_f0", return_value=track):
            payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)

        self.assertEqual(payload["tier"], 3)
        self.assertEqual(payload["source"], "combined_vocals_f0")
        self.assertGreater(payload["flags"]["harmony_scrubbed_frames"], 0)

    def test_tier4_fallback_key_only(self):
        (self.song / ".kanta.json").write_text(
            json.dumps({"musical_key": "Am", "musical_key_mode": "Minor"}),
            encoding="utf-8",
        )
        payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)
        self.assertEqual(payload["tier"], 4)
        self.assertEqual(payload["source"], "fallback_key_only")
        self.assertEqual(payload["key_tonic"], "A")
        self.assertEqual(payload["key_mode"], "minor")
        self.assertEqual(payload["scale_pitch_classes"], [9, 11, 0, 2, 4, 5, 7])
        self.assertEqual(payload["notes"], [])
        self.assertIsNone(payload["contour"])

    def test_persistence_size_and_fingerprint_invalidation(self):
        self._make_audio_stub()
        stems = self.song / "stems"
        stems.mkdir()
        (stems / "Song (Lead Vocals).flac").write_bytes(b"lead-stem-bytes")

        # 3-minute synthetic tier-2 melody (9000 frames at 20 ms hop).
        n = 9000
        midi = np.full(n, np.nan, dtype=np.float32)
        voiced = np.zeros(n, dtype=bool)
        for p in range(0, n, 150):  # 3 s phrase cycle: 2 s sung, 1 s rest
            end = min(n, p + 100)
            t = np.arange(end - p, dtype=np.float32)
            base = 58.0 + ((p // 150) % 7) * 2.0
            midi[p:end] = base + 0.15 * np.sin(2.0 * math.pi * t / 10.0)
            voiced[p:end] = True
        track = _make_synthetic_track(midi, voiced)

        with patch.object(pitch_guide, "_track_vocal_f0", return_value=track):
            payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)

        gz_path = self.song / "melody" / pitch_guide.PITCH_GUIDE_FILE
        self.assertTrue(gz_path.is_file())
        size_bytes = gz_path.stat().st_size
        print(f"\n[test_pitch_guide] 3-min synthetic tier-2 sidecar size: {size_bytes} bytes")
        self.assertLess(size_bytes, 20 * 1024)

        cached = pitch_guide.load_current_pitch_guide(self.song)
        self.assertIsNotNone(cached)
        assert cached is not None
        self.assertEqual(cached["fingerprint"], payload["fingerprint"])

        # Adding/modifying a lyrics file invalidates the cached sidecar.
        lyrics_dir = self.song / "lyrics"
        lyrics_dir.mkdir()
        lrc = lyrics_dir / "Song.lrc"
        lrc.write_text("[00:01.00]Hello\n", encoding="utf-8")
        self.assertIsNone(pitch_guide.load_current_pitch_guide(self.song))

    def test_preemption_raises_deferred(self):
        self._make_audio_stub()
        stems = self.song / "stems"
        stems.mkdir()
        (stems / "Song (Lead Vocals).flac").write_bytes(b"lead")

        with patch.object(pitch_guide, "is_separation_active", return_value=True):
            with self.assertRaises(pitch_guide.PitchGuideDeferred):
                pitch_guide.build_and_save_pitch_guide(self.song, force=True)

    def test_360_style_antiphase_backing_triggers_lead_yield_fallback(self):
        self._make_audio_stub()
        stems = self.song / "stems"
        stems.mkdir()
        lead_path = stems / "Song (Lead Vocals).flac"
        back_path = stems / "Song (Backing Vocals).flac"
        lead_path.write_bytes(b"lead-bleed")
        back_path.write_bytes(b"backing-antiphase")

        lyrics_dir = self.song / "lyrics"
        lyrics_dir.mkdir()
        (lyrics_dir / "Song.lrc").write_text(
            "[00:00.00]Line one\n[00:01.00]Line two\n[00:02.00]Line three\n",
            encoding="utf-8",
        )

        # MIDI 64 (329.63 Hz) strong anti-phase stereo in Backing, near-silent bleed in Lead.
        sig = _synth_harmonic_vocal(midi_to_hz(64), 3.0, sr=PITCH_SR, amp=0.6)
        lead_l = 0.01 * sig
        lead_r = 0.01 * sig
        back_l = sig
        back_r = -sig

        def _fake_load(path: Path, _sr: int):
            if "(lead vocals)" in path.stem.casefold():
                return 0.5 * (lead_l + lead_r), 0.5 * (lead_l - lead_r), lead_l, lead_r
            return 0.5 * (back_l + back_r), 0.5 * (back_l - back_r), back_l, back_r

        with (
            patch.object(pitch_guide, "load_stereo_channels", side_effect=_fake_load),
            patch.object(pitch_guide, "run_pitch_tracker", side_effect=_signal_inspecting_tracker),
        ):
            payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)

        self.assertEqual(payload["version"], pitch_guide.PITCH_GUIDE_VERSION)
        self.assertEqual(payload["tier"], 3)
        self.assertEqual(payload["source"], "combined_vocals_f0")
        self.assertTrue(payload["flags"]["lead_yield_fallback"])
        self.assertEqual(payload["stem_split_health"], "inverted_or_wide")
        self.assertGreaterEqual(payload["lead_coverage_ratio"], 0.0)
        self.assertLessEqual(payload["lead_coverage_ratio"], 1.0)
        self.assertGreaterEqual(payload["backing_dominance_ratio"], 0.0)
        self.assertLessEqual(payload["backing_dominance_ratio"], 1.0)
        self.assertTrue(payload["notes"])
        self.assertTrue(any(n["midi_note"] == 64 for n in payload["notes"]))
        for n in payload["notes"]:
            self.assertGreaterEqual(n["confidence"], 0.55)
            self.assertLessEqual(n["confidence"], 0.92)
            self.assertFalse(n["harmony"])

    def test_dual_stem_arbitration_recovers_wide_chorus_dropouts_and_scrubs_tier2(self):
        self._make_audio_stub()
        stems = self.song / "stems"
        stems.mkdir()
        (stems / "Song (Lead Vocals).flac").write_bytes(b"lead-stem")
        (stems / "Song (Backing Vocals).flac").write_bytes(b"backing-stem")

        lyrics_dir = self.song / "lyrics"
        lyrics_dir.mkdir()
        (lyrics_dir / "Song.lrc").write_text(
            "[00:00.00]Verse one\n[00:02.00]Wide chorus\n[00:04.00]Verse two\n",
            encoding="utf-8",
        )

        sr = PITCH_SR
        total_samples = sr * 6
        verse_sig = _synth_harmonic_vocal(midi_to_hz(60), 2.0, sr=sr, amp=0.6)
        chorus_sig = _synth_harmonic_vocal(midi_to_hz(67), 2.0, sr=sr, amp=0.6)
        glitch_sig = _synth_harmonic_vocal(midi_to_hz(72), 0.08, sr=sr, amp=0.6)

        lead_l = np.zeros(total_samples, dtype=np.float32)
        lead_r = np.zeros(total_samples, dtype=np.float32)
        back_l = np.zeros(total_samples, dtype=np.float32)
        back_r = np.zeros(total_samples, dtype=np.float32)

        # Verse 1 (0-2 s) centered in Lead with an 80 ms octave-up glitch at 1.00-1.08 s.
        v1 = verse_sig.copy()
        g0 = int(round(1.00 * sr))
        v1[g0 : g0 + glitch_sig.size] = glitch_sig
        lead_l[: 2 * sr] = v1
        lead_r[: 2 * sr] = v1

        # Chorus (2-4 s): Lead drops out completely; Backing has anti-phase wide vocal at MIDI 67.
        back_l[2 * sr : 4 * sr] = chorus_sig
        back_r[2 * sr : 4 * sr] = -chorus_sig

        # Verse 2 (4-6 s) centered in Lead.
        lead_l[4 * sr : 6 * sr] = verse_sig
        lead_r[4 * sr : 6 * sr] = verse_sig

        def _fake_load(path: Path, _sr: int):
            if "(lead vocals)" in path.stem.casefold():
                return 0.5 * (lead_l + lead_r), 0.5 * (lead_l - lead_r), lead_l, lead_r
            return 0.5 * (back_l + back_r), 0.5 * (back_l - back_r), back_l, back_r

        with (
            patch.object(pitch_guide, "load_stereo_channels", side_effect=_fake_load),
            patch.object(pitch_guide, "run_pitch_tracker", side_effect=_signal_inspecting_tracker),
        ):
            payload = pitch_guide.build_and_save_pitch_guide(self.song, force=True)

        self.assertEqual(payload["version"], pitch_guide.PITCH_GUIDE_VERSION)
        self.assertEqual(payload["tier"], 2)
        self.assertEqual(payload["source"], "lead_vocals_f0")
        self.assertFalse(payload["flags"]["lead_yield_fallback"])
        self.assertEqual(payload["stem_split_health"], "partial_dropouts")
        self.assertGreaterEqual(payload["lead_coverage_ratio"], 0.4)
        self.assertLessEqual(payload["lead_coverage_ratio"], 1.0)
        self.assertGreaterEqual(payload["backing_dominance_ratio"], 0.0)
        self.assertLessEqual(payload["backing_dominance_ratio"], 1.0)
        self.assertGreater(payload["flags"]["dual_stem_recovered_frames"], 0)
        self.assertGreater(payload["flags"]["harmony_scrubbed_frames"], 0)

        verse_notes = [n for n in payload["notes"] if n["midi_note"] == 60 and not n["spoken"]]
        chorus_notes = [n for n in payload["notes"] if n["midi_note"] == 67 and not n["spoken"]]
        self.assertTrue(verse_notes)
        self.assertTrue(chorus_notes)
        self.assertGreater(
            min(n["confidence"] for n in verse_notes),
            max(n["confidence"] for n in chorus_notes),
        )


class PitchGuideAPITests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.song = self.root / "Artist" / "Album" / "Song"
        self.song.mkdir(parents=True)
        (self.song / ".kanta.json").write_text(
            json.dumps({"musical_key": "C", "musical_key_mode": "Major"}),
            encoding="utf-8",
        )

    def tearDown(self):
        self.tmp.cleanup()

    async def test_api_build_cache_and_deferred(self):
        async def _sync_exec(fn, *args):
            return fn(*args)

        with (
            patch.object(song_analysis, "_locate", return_value=(self.song, self.root, 0)),
            patch.object(song_analysis, "run_in_heavy_executor", side_effect=_sync_exec),
        ):
            res = await song_analysis.get_song_pitch_guide("Artist", "Album", "Song", refresh=False)
            self.assertIsInstance(res, dict)
            self.assertFalse(res["cached"])
            self.assertEqual(set(res.keys()), EXPECTED_TOP_KEYS | {"cached"})
            json.dumps(res)  # must be JSON-serializable

            # Second call hits cache.
            cached_res = await song_analysis.get_song_pitch_guide("Artist", "Album", "Song", refresh=False)
            self.assertTrue(cached_res["cached"])
            self.assertEqual(cached_res["fingerprint"], res["fingerprint"])

        # Forced deferred response -> HTTP 202.
        async def _defer_exec(_fn, *_args):
            raise pitch_guide.PitchGuideDeferred("busy")

        with (
            patch.object(song_analysis, "_locate", return_value=(self.song, self.root, 0)),
            patch.object(song_analysis, "run_in_heavy_executor", side_effect=_defer_exec),
        ):
            deferred = await song_analysis.get_song_pitch_guide("Artist", "Album", "Song", refresh=True)
            self.assertIsInstance(deferred, JSONResponse)
            self.assertEqual(deferred.status_code, 202)
            body = json.loads(bytes(deferred.body).decode("utf-8"))
            self.assertEqual(body["status"], "deferred")

    async def test_stale_sidecar_version_triggers_lazy_regeneration(self):
        async def _sync_exec(fn, *args):
            return fn(*args)

        mel_dir = self.song / "melody"
        mel_dir.mkdir(parents=True, exist_ok=True)
        stale_payload = {
            "schema": pitch_guide.PITCH_GUIDE_SCHEMA,
            "version": 1,
            "tier": 4,
            "source": "fallback_key_only",
            "status": "ready",
            "generated_at": 0.0,
            "fingerprint": pitch_guide.compute_inputs_fingerprint(self.song),
            "time_base": "original",
            "pitch_base": "original",
            "duration_ms": 0,
            "key_tonic": "C",
            "key_mode": "major",
            "scale_pitch_classes": [0, 2, 4, 5, 7, 9, 11],
            "tuning_cents": 0,
            "flags": {
                "lyrics_gated": False,
                "octave_shift": 0,
                "harmony_scrubbed_frames": 0,
                "spoken_ms": 0,
                "alignment_confidence": None,
            },
            "notes": [],
            "contour": None,
        }
        with gzip.open(mel_dir / pitch_guide.PITCH_GUIDE_FILE, "wt", encoding="utf-8") as fh:
            json.dump(stale_payload, fh)

        self.assertIsNone(pitch_guide.load_current_pitch_guide(self.song))

        with (
            patch.object(song_analysis, "_locate", return_value=(self.song, self.root, 0)),
            patch.object(song_analysis, "run_in_heavy_executor", side_effect=_sync_exec),
        ):
            regen = await song_analysis.get_song_pitch_guide("Artist", "Album", "Song", refresh=False)
            self.assertFalse(regen["cached"])
            self.assertEqual(regen["version"], pitch_guide.PITCH_GUIDE_VERSION)

            cached_res = await song_analysis.get_song_pitch_guide("Artist", "Album", "Song", refresh=False)
            self.assertTrue(cached_res["cached"])
            self.assertEqual(cached_res["version"], pitch_guide.PITCH_GUIDE_VERSION)


class PitchGuideUpgradeHookTests(unittest.TestCase):
    def test_upgrade_song_karaoke_stems_schedules_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            song_dir = Path(tmp) / "Song"
            stems = song_dir / "stems"
            stems.mkdir(parents=True)
            src_vocal = stems / "Song (Vocals).flac"
            src_vocal.write_bytes(b"v")
            lead_out = stems / "Song (Lead Vocals).flac"
            backing_out = stems / "Song (Backing Vocals).flac"
            tmp_lead = stems / "tmp_lead.flac"
            tmp_back = stems / "tmp_back.flac"
            tmp_lead.write_bytes(b"l")
            tmp_back.write_bytes(b"b")

            with (
                patch.object(batch_analysis, "find_vocal_stems", return_value=(src_vocal, src_vocal, None)),
                patch.object(batch_analysis, "get_inference_device", return_value="cpu"),
                patch.object(batch_analysis, "get_separation_quality", return_value="balanced"),
                patch.object(batch_analysis, "resolve_karaoke_split_model", return_value="model.onnx"),
                patch.object(batch_analysis, "acquire_warm_separator", return_value=SimpleNamespace()),
                patch.object(batch_analysis.separator_service, "separate_lead_backing_temp", return_value=(tmp_lead, tmp_back)),
                patch.object(batch_analysis, "_save_karaoke_split_stems", return_value=(lead_out, backing_out)),
                patch.object(batch_analysis, "analyze_and_save_vocal_range", return_value=None),
                patch.object(batch_analysis, "mark_separation_active", return_value=nullcontext()),
                patch.object(batch_analysis, "schedule_pitch_guide_refresh") as mock_refresh,
            ):
                lead, backing = batch_analysis.upgrade_song_karaoke_stems(song_dir)

            self.assertEqual((lead, backing), (lead_out, backing_out))
            mock_refresh.assert_called_once_with(song_dir)


class StemSplitHealthTests(unittest.TestCase):
    def test_classify_stem_split_health_tiers(self):
        self.assertEqual(
            classify_stem_split_health(0.92, 0.12, reliable=True, recovered_ratio=0.04),
            "clean",
        )
        self.assertEqual(
            classify_stem_split_health(0.75, 0.20, reliable=True, recovered_ratio=0.05),
            "partial_dropouts",
        )
        self.assertEqual(
            classify_stem_split_health(0.92, 0.15, reliable=True, recovered_ratio=0.18),
            "partial_dropouts",
        )
        self.assertEqual(
            classify_stem_split_health(0.92, 0.40, reliable=True, recovered_ratio=0.02),
            "partial_dropouts",
        )
        self.assertEqual(
            classify_stem_split_health(0.25, 0.80, reliable=False, recovered_ratio=0.0),
            "inverted_or_wide",
        )

    def test_audit_lead_vocal_yield_includes_health(self):
        n = 100
        t_ms = np.arange(n, dtype=np.int64) * 20
        lead_v = np.ones(n, dtype=bool)
        fused_v = np.ones(n, dtype=bool)
        lead_db = np.full(n, -10.0, dtype=np.float32)
        back_db = np.full(n, -24.0, dtype=np.float32)
        fused_db = np.full(n, -10.0, dtype=np.float32)
        clean = audit_lead_vocal_yield(t_ms, lead_v, fused_v, lead_db, back_db, fused_db)
        self.assertEqual(clean["stem_split_health"], "clean")

        inv = audit_lead_vocal_yield(
            t_ms,
            np.zeros(n, dtype=bool),
            fused_v,
            np.full(n, -40.0, dtype=np.float32),
            np.full(n, -10.0, dtype=np.float32),
            fused_db,
        )
        self.assertEqual(inv["stem_split_health"], "inverted_or_wide")

    def test_non_3stem_omits_health_and_legacy_3stem_recomputes(self):
        with tempfile.TemporaryDirectory() as tmp:
            song_dir = Path(tmp).resolve() / "Artist" / "Album" / "Song"
            stems = song_dir / "stems"
            stems.mkdir(parents=True)
            (song_dir / "Song.flac").write_bytes(b"audio")
            (stems / "Song (Vocals).flac").write_bytes(b"voc")

            track = _make_synthetic_track(np.full(100, 60.0, dtype=np.float32), np.ones(100, dtype=bool))
            with patch.object(pitch_guide, "_track_vocal_f0", return_value=track):
                payload_2stem = pitch_guide.build_and_save_pitch_guide(song_dir, force=True)
            self.assertNotIn("stem_split_health", payload_2stem)
            self.assertNotIn("lead_coverage_ratio", payload_2stem)
            self.assertNotIn("backing_dominance_ratio", payload_2stem)

            # Now simulate legacy v2 3-stem sidecar lacking stem_split_health.
            (stems / "Song (Lead Vocals).flac").write_bytes(b"lead")
            (stems / "Song (Backing Vocals).flac").write_bytes(b"back")
            fp = pitch_guide.compute_inputs_fingerprint(song_dir)
            legacy_3stem = {
                **payload_2stem,
                "version": pitch_guide.PITCH_GUIDE_VERSION,
                "tier": 2,
                "source": "lead_vocals_f0",
                "fingerprint": fp,
            }
            pitch_guide._write_pitch_guide_atomic(song_dir, legacy_3stem)
            self.assertIsNone(pitch_guide.load_current_pitch_guide(song_dir))

            pitch_guide.invalidate_pitch_guide(song_dir)
            self.assertFalse((song_dir / "melody" / pitch_guide.PITCH_GUIDE_FILE).exists())

    def test_tier1_midi_lyric_gating_removes_instrumental_solos(self):
        with tempfile.TemporaryDirectory() as tmp:
            song_dir = Path(tmp).resolve() / "Artist" / "Album" / "Song"
            song_dir.mkdir(parents=True)
            (song_dir / "Song.flac").write_bytes(b"audio")
            midi_notes = [
                # Instrumental solo notes far outside any lyric span
                {"start_ms": 500, "end_ms": 900, "midi": 64, "velocity": 0.8},
                {"start_ms": 1000, "end_ms": 1400, "midi": 67, "velocity": 0.8},
            ] + [
                {"start_ms": 10000 + i * 500, "end_ms": 10400 + i * 500, "midi": 60, "velocity": 0.8}
                for i in range(10)
            ]
            fake_midi = {
                "source": "midi_aligned",
                "alignment_confidence": 0.98,
                "octave_shift": 0,
                "musical_key": "C major",
                "duration_ms": 20000,
                "notes": midi_notes,
            }
            fake_lyrics = [
                {"start_ms": 10000, "end_ms": 11500},
                {"start_ms": 11500, "end_ms": 13000},
                {"start_ms": 13000, "end_ms": 14500},
                {"start_ms": 14500, "end_ms": 16000},
            ]
            with (
                patch.object(pitch_guide, "build_midi_pitch_reference", return_value=fake_midi),
                patch("app.services.midi.align.load_song_lyric_lines", return_value=fake_lyrics),
            ):
                payload = pitch_guide.build_and_save_pitch_guide(song_dir, force=True, mode="audio")
            self.assertEqual(payload["tier"], 1)
            self.assertTrue(payload["flags"]["lyrics_gated"])
            self.assertEqual(len(payload["notes"]), 10)
            self.assertTrue(all(n["start_ms"] >= 10000 for n in payload["notes"]))

    def test_tier1_fuses_real_vocal_contour_and_demotes_phantom_midi_notes(self):
        with tempfile.TemporaryDirectory() as tmp:
            song_dir = Path(tmp).resolve() / "Artist" / "Album" / "Song"
            stems = song_dir / "stems"
            stems.mkdir(parents=True)
            (song_dir / "Song.flac").write_bytes(b"audio")
            (stems / "Song (Lead Vocals).flac").write_bytes(b"lead-vocals")

            # 8 vocal-backed notes (1000..9000 ms, note 0 is 1000 ms long with vibrato)
            # + 2 phantom instrumental MIDI notes far in silence (14000..16000 ms).
            midi_notes = [
                {"start_ms": 1000, "end_ms": 2000, "midi": 64, "velocity": 0.8},
            ] + [
                {"start_ms": 2200 + i * 700, "end_ms": 2700 + i * 700, "midi": 64, "velocity": 0.8}
                for i in range(7)
            ] + [
                {"start_ms": 14000, "end_ms": 14500, "midi": 67, "velocity": 0.8},
                {"start_ms": 15000, "end_ms": 15500, "midi": 69, "velocity": 0.8},
            ]
            fake_midi = {
                "source": "midi_aligned",
                "alignment_confidence": 0.96,
                "octave_shift": 0,
                "musical_key": "C major",
                "duration_ms": 18000,
                "notes": midi_notes,
            }

            n_frames = 900  # 18 s at 20 ms hop
            midi_vals = np.full(n_frames, np.nan, dtype=np.float32)
            voiced = np.zeros(n_frames, dtype=bool)
            # Note 0 (50..100): vibrato at 5.5 Hz, ±45 cents around MIDI 64
            t_v = np.arange(50, dtype=np.float64) * 0.02
            midi_vals[50:100] = (64.0 + 0.45 * np.sin(2.0 * math.pi * 5.5 * t_v)).astype(np.float32)
            voiced[50:100] = True
            for i in range(7):
                f0 = (2200 + i * 700) // 20
                f1 = (2700 + i * 700) // 20
                midi_vals[f0:f1] = 64.0
                voiced[f0:f1] = True

            fake_track = _make_synthetic_track(midi_vals, voiced, hop_ms=GUIDE_HOP_MS)
            with (
                patch.object(pitch_guide, "build_midi_pitch_reference", return_value=fake_midi),
                patch.object(pitch_guide, "_track_vocal_f0", return_value=fake_track),
                patch.object(pitch_guide, "batch_gpu_use", return_value=nullcontext()),
            ):
                payload = pitch_guide.build_and_save_pitch_guide(song_dir, force=True, mode="audio")

            self.assertEqual(payload["version"], pitch_guide.PITCH_GUIDE_VERSION)
            self.assertEqual(payload["tier"], 1)
            self.assertTrue(payload["flags"]["artist_contour_fused"])
            self.assertTrue(payload["notes"][0]["vibrato"])
            self.assertEqual(payload["notes"][8]["confidence"], 0.25)
            self.assertEqual(payload["notes"][9]["confidence"], 0.25)
            self.assertGreater(payload["notes"][0]["confidence"], 0.8)


if __name__ == "__main__":
    unittest.main()
