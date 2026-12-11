# Kanta

Kanta is a local-first desktop karaoke and vocal practice app built with FastAPI, Angular, and Tauri. It runs stem separation locally, manages a SQLite-indexed song catalog, plays synchronized multi-stem audio and MIDI karaoke tracks, and handles real-time pitch, formant, and microphone monitoring.

## What it does

- **Local stem separation:** 2-stem (Instrumental + Vocals), 3-stem Karaoke (Lead + Backing + Instrumental), and Full multi-instrument Demucs pipelines via `audio-separator` (ONNX, Mel-Band/BS-RoFormer, Demucs) with CUDA, Metal, DirectML, Vulkan, and CPU support.
- **Synchronized playback & pitch/tempo DSP:** Multi-stem Web Audio engine with real-time key shifting, tempo adjustment, ReplayGain leveling, dynamic vocal pocket carving, and acoustic F1–F3 vocal formant matching.
- **MIDI / KAR karaoke:** Native SoundFont playback, archive ingestion (`.zip`, `.rar`, `.7z`, `.tar.*`), multi-layer melody/mute controls, and automatic alignment against studio audio and TTML/LRC lyrics.
- **Lyrics & metadata:** Word-synced TTML and line-synced LRC rendering, audio-aligned lyrics auto-sync, Romanization/transliteration, multi-provider lyrics/metadata/cover search, and single or batch tag editing.
- **Singers, voice fit & live mic:** Calibrated singer profiles with a vocal range studio, unison key recommendations, round-robin party queueing, low-latency native WASAPI mic monitoring on Windows (Rust/Tauri) with Web Audio fallback, feedback protection, and live Voice FX.
- **Large-library catalog:** SQLite FTS5 search and automatic server-side windowed paging for libraries over 2,000 tracks.
- **QR Party Remote:** On-demand LAN gateway serving a zero-install mobile web app for guest browsing, voice-fit matching, queueing, and host-gated remote playback controls.

## Repository layout

- [`backend/`](./backend/) — Python FastAPI server, SQLite index, stem separation, audio/MIDI analysis, and PyInstaller sidecar spec.
- [`frontend/`](./frontend/) — Angular standalone/signals UI, Web Audio DSP, and the Tauri v2 desktop wrapper (`frontend/src-tauri/`, including the Rust WASAPI audio monitor).
- [`docs/`](./docs/) — Build notes and architecture reference.

## Requirements

- **Python 3.11+** (3.12 recommended) and `uv` or `pip`
- **Node.js 20+** and `npm`
- **FFmpeg / FFprobe** on `PATH` (or set via `KANTA_FFMPEG`)
- **Rust toolchain** (only required when running or building the Tauri desktop app)

## Development

### Backend

```bash
cd backend
pip install -r requirements.txt
python run_server.py --reload