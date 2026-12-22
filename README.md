# Kanta

Kanta is a local-first desktop karaoke and vocal practice app built with FastAPI, Angular, and Tauri. It runs stem separation locally, manages a SQLite-indexed song catalog, plays synchronized multi-stem audio and MIDI karaoke tracks, and handles real-time pitch, formant, and microphone monitoring.

## What it does

- **Local stem separation:** 2-stem (Instrumental + Vocals), 3-stem Karaoke (Lead + Backing + Instrumental), and Full multi-instrument Demucs pipelines via `audio-separator` (ONNX, Mel-Band/BS-RoFormer, Demucs) with CUDA, Metal, DirectML, Vulkan, and CPU support.
- **Synchronized playback & pitch/tempo DSP:** Multi-stem Web Audio engine with real-time key shifting, tempo adjustment, ReplayGain leveling, dynamic vocal pocket carving, and acoustic F1–F3 vocal formant matching.
- **MIDI / KAR karaoke:** Native SoundFont playback, archive ingestion (`.zip`, `.rar`, `.7z`, `.tar.*`), multi-layer melody/mute controls, and automatic alignment against studio audio and TTML/LRC lyrics.
- **Lyrics, metadata & batch tools:** Word-synced TTML and line-synced LRC rendering, audio-aligned lyrics auto-sync, Romanization/transliteration, multi-provider lyrics/metadata/cover search, single or batch tag editing (**Analyze all** + inline **Batch Actions**), and studio/MIDI-scoped batch analysis & enrichment with live Dynamic Island progress.
- **Singers, voice fit, pitch scoring & live mic:** Calibrated singer profiles with a vocal range studio, unison key recommendations, round-robin party queueing, 4-tier pitch guide ribbon/dot with forgiving dual-reference real-song scoring and post-song recap fanfare, low-latency native WASAPI mic monitoring (shared or Exclusive capture on Windows/Tauri) with Web Audio fallback, fast 8 ms pitch tracking, feedback protection, and live Voice FX.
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
python -m venv venv
.\venv\Scripts\activate      # macOS/Linux: source venv/bin/activate
pip install -r requirements.txt
python run_server.py --reload
```

### Frontend & Tauri Desktop

```bash
cd frontend
npm ci
npm start                    # Browser dev UI (http://localhost:4200 -> http://127.0.0.1:8004)
npm run dev:all              # Backend + Tauri desktop window together
```

## Production Builds

```bash
cd frontend
npm run setup                # Auto-installs CUDA or CPU PyTorch in backend/venv
npm run release              # Builds CPU NSIS .exe + CUDA portable .zip into /builds/ and cleans temp artifacts
```

Or build an individual target (`npm run release:cpu` / `npm run release:cuda`, or `npm run app:build` on macOS/Linux). See [docs/windows-build.md](./docs/windows-build.md) for prerequisites, sidecar bundling, and troubleshooting.

## Checks & Tests

```bash
cd backend && python -m compileall app run_server.py scripts && pytest
cd frontend && npm run build && npm test
cd frontend/src-tauri && cargo check
```

## Further Reading

- [Documentation Index](./docs/README.md)
- [Architecture Notes](./docs/architecture.md)
- [Build & Packaging Guide](./docs/windows-build.md)
