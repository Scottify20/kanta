import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import librosa
import numpy as np

from app.services.analysis import vocal_analysis


class VocalAnalysisTests(unittest.TestCase):
    def test_analysis_uses_swiftf0_pitch_tracker_and_summarizes_voiced_frames(self):
        pitch_values = np.linspace(120.0, 320.0, 140, dtype=np.float32)
        pitches = np.concatenate((pitch_values, np.array([50.0, 900.0], dtype=np.float32)))
        voiced_mask = np.array([True] * 140 + [False, False], dtype=bool)
        times = np.linspace(0.0, 14.2, len(pitches), dtype=np.float32)
        audio = np.ones(16000, dtype=np.float32)
        with (
            patch.object(
                vocal_analysis, "load_stereo_channels", return_value=(audio, None, 16000, False)
            ),
            patch.object(vocal_analysis, "center_focus_vocal", return_value=audio),
            patch.object(
                vocal_analysis,
                "run_pitch_tracker",
                return_value=(pitches, voiced_mask, times, None, None, None),
            ) as tracker,
            patch.object(vocal_analysis, "estimate_vocal_formant_hz", return_value=1550.0),
        ):
            result = vocal_analysis.analyze_vocal_range(Path("vocals.wav"))

        self.assertIsNotNone(result)
        self.assertEqual(tracker.call_count, 1)
        self.assertLess(result["min_hz"], result["max_hz"])
        self.assertLess(result["tessitura_min_hz"], result["tessitura_max_hz"])
        self.assertIn(
            result["voice_type"],
            {"Bass", "Baritone", "Tenor", "Alto", "Mezzo-Soprano", "Soprano"},
        )

    def test_instrumental_fallback_when_insufficient_frames_are_voiced(self):
        pitches = np.full(10, 220.0, dtype=np.float32)
        voiced_mask = np.ones(10, dtype=bool)
        times = np.linspace(0.0, 1.0, 10, dtype=np.float32)
        audio = np.ones(16000, dtype=np.float32)
        with (
            patch.object(
                vocal_analysis, "load_stereo_channels", return_value=(audio, None, 16000, False)
            ),
            patch.object(vocal_analysis, "center_focus_vocal", return_value=audio),
            patch.object(
                vocal_analysis,
                "run_pitch_tracker",
                return_value=(pitches, voiced_mask, times, None, None, None),
            ),
            patch.object(vocal_analysis, "estimate_vocal_formant_hz", return_value=None),
        ):
            self.assertIsNone(vocal_analysis.analyze_vocal_range(Path("instrumental.wav")))

    def test_sidecar_update_preserves_existing_keys(self):
        with tempfile.TemporaryDirectory() as temp:
            song_dir = Path(temp)
            sidecar = song_dir / ".kanta.json"
            sidecar.write_text(
                json.dumps({"date_added": 123.0, "custom": {"keep": True}}),
                encoding="utf-8",
            )
            expected_range = {
                "min_hz": 100.0,
                "max_hz": 300.0,
                "voice_type": "Alto",
            }
            pitches = np.linspace(120.0, 320.0, 140, dtype=np.float32)
            voiced = np.ones(140, dtype=bool)
            times = np.linspace(0.0, 14.0, 140, dtype=np.float32)
            audio = np.ones(16000, dtype=np.float32)
            with (
                patch.object(
                    vocal_analysis, "load_stereo_channels", return_value=(audio, None, 16000, False)
                ),
                patch.object(vocal_analysis, "center_focus_vocal", return_value=audio),
                patch.object(
                    vocal_analysis,
                    "run_pitch_tracker",
                    return_value=(pitches, voiced, times, None, None, None),
                ),
                patch.object(vocal_analysis, "estimate_vocal_formant_hz", return_value=1550.0),
                patch.object(vocal_analysis, "summarize_pitches", return_value=expected_range),
                patch.object(vocal_analysis, "compute_fx_segments", return_value=([], {})),
            ):
                result = vocal_analysis.analyze_and_save_vocal_range(
                    song_dir, song_dir / "stems" / "Song (Vocals).mp3"
                )

            saved = json.loads(sidecar.read_text(encoding="utf-8"))
            self.assertEqual(result, expected_range)
            self.assertEqual(saved["date_added"], 123.0)
            self.assertEqual(saved["custom"], {"keep": True})
            self.assertEqual(saved["vocal_range"], expected_range)

    def test_key_and_bpm_analysis_returns_camelot_key_and_rounded_tempo(self):
        major_profile = vocal_analysis._KEY_PROFILES["Major"]
        chroma = np.tile(major_profile[:, np.newaxis], (1, 4))
        samples = np.ones(2048, dtype=np.float32)
        with (
            patch.object(vocal_analysis, "decode_pcm", return_value=samples),
            patch.object(librosa.effects, "percussive", return_value=samples),
            patch.object(librosa.onset, "onset_strength", return_value=np.ones(16)),
            patch.object(librosa.beat, "beat_track", return_value=(np.array([123.6]), [])),
            patch.object(librosa.effects, "harmonic", return_value=samples),
            patch.object(librosa, "estimate_tuning", return_value=0.0),
            patch.object(librosa.feature, "chroma_cqt", return_value=chroma),
        ):
            result = vocal_analysis.analyze_track_metadata(Path("master.wav"))

        self.assertEqual(
            result,
            {
                "bpm": 124,
                "musical_key": "C",
                "musical_key_mode": "Major",
                "camelot_key": "8B",
            },
        )

    def test_minor_key_maps_to_minor_camelot_wheel_code(self):
        minor_profile = np.roll(vocal_analysis._KEY_PROFILES["Minor"], 9)
        chroma = np.tile(minor_profile[:, np.newaxis], (1, 3))
        samples = np.ones(2048, dtype=np.float32)
        with (
            patch.object(vocal_analysis, "decode_pcm", return_value=samples),
            patch.object(librosa.effects, "harmonic", return_value=samples),
            patch.object(librosa, "estimate_tuning", return_value=0.0),
            patch.object(librosa.feature, "chroma_cqt", return_value=chroma),
        ):
            result = vocal_analysis.analyze_track_metadata(
                Path("instrumental.wav"), analyze_musical_key=True, analyze_bpm=False
            )

        self.assertEqual(
            result,
            {
                "musical_key": "Am",
                "musical_key_mode": "Minor",
                "camelot_key": "8A",
            },
        )

    def test_key_uses_primary_audio_while_tempo_uses_bpm_audio_path(self):
        lead_samples = np.full(2048, 0.25, dtype=np.float32)
        master_samples = np.full(2048, 0.75, dtype=np.float32)
        chroma = np.tile(vocal_analysis._KEY_PROFILES["Major"][:, np.newaxis], (1, 4))
        with (
            patch.object(
                vocal_analysis, "decode_pcm", side_effect=[lead_samples, master_samples]
            ) as decode,
            patch.object(librosa.effects, "percussive", side_effect=lambda y, **_kw: y) as perc,
            patch.object(librosa.onset, "onset_strength", return_value=np.ones(16)),
            patch.object(librosa.beat, "beat_track", return_value=(np.array([120.0]), [])),
            patch.object(librosa.effects, "harmonic", side_effect=lambda y, **_kw: y) as harm,
            patch.object(librosa, "estimate_tuning", return_value=0.0),
            patch.object(librosa.feature, "chroma_cqt", return_value=chroma),
        ):
            result = vocal_analysis.analyze_track_metadata(
                Path("lead.wav"),
                analyze_musical_key=True,
                analyze_bpm=True,
                bpm_audio_path=Path("master.wav"),
            )

        self.assertEqual(
            [call.args[0] for call in decode.call_args_list],
            [Path("lead.wav"), Path("master.wav")],
        )
        self.assertTrue(np.array_equal(harm.call_args.args[0], lead_samples))
        self.assertTrue(np.array_equal(perc.call_args.args[0], master_samples))
        self.assertEqual(result["musical_key"], "C")
        self.assertEqual(result["bpm"], 120)

    def test_key_and_bpm_sidecar_update_preserves_existing_keys(self):
        with tempfile.TemporaryDirectory() as temp:
            song_dir = Path(temp)
            sidecar = song_dir / ".kanta.json"
            sidecar.write_text(
                json.dumps({"date_added": 42.0, "custom": "keep"}),
                encoding="utf-8",
            )
            result = {
                "musical_key": "D",
                "musical_key_mode": "Major",
                "camelot_key": "10B",
                "bpm": 96,
            }
            with patch.object(vocal_analysis, "analyze_track_metadata", return_value=result):
                saved = vocal_analysis.analyze_and_save_track_metadata(
                    song_dir, song_dir / "master.wav"
                )

            data = json.loads(sidecar.read_text(encoding="utf-8"))
            self.assertEqual(saved, result)
            self.assertEqual(data["date_added"], 42.0)
            self.assertEqual(data["custom"], "keep")
            self.assertEqual(data["musical_key"], "D")
            self.assertEqual(data["camelot_key"], "10B")
            self.assertEqual(data["bpm"], 96)


if __name__ == "__main__":
    unittest.main()
