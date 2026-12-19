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
    detect_glide,
    detect_spoken_frames,
    detect_vibrato,
    gate_frames_by_lyric_spans,
    midi_to_hz,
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


if __name__ == "__main__":
    unittest.main()
