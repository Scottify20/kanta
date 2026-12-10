# Architecture Notes

This document covers the cross-layer behaviors in Kanta that are not obvious from reading a single file.

## 1. Startup & Desktop Sidecar Lifecycle

- **Browser dev mode:** `backend/run_server.py` binds to `127.0.0.1:8004` and the Angular dev server connects using `API_URL` in `frontend/src/app/app.config.ts`.
- **Desktop mode (Tauri):** Tauri spawns the frozen PyInstaller backend with `KANTA_DESKTOP_PORT_DISCOVERY=1` and `KANTA_PARENT_PID=<pid>`.
  - `run_server.py` binds to `127.0.0.1` (falling back to an ephemeral port if `8004` is taken) and prints `KANTA_BACKEND_PORT=<port>` to stdout.
  - `frontend/src/main.ts` polls Tauri's `backend_port` command and `/health` before bootstrapping Angular.
  - A parent watchdog exits the backend if the Tauri process terminates unexpectedly.
  - On clean shutdown, FastAPI stops `queue_manager` and runs a passive SQLite WAL checkpoint on `kanta.db`.

## 2. Separation Queue & GPU Coordination

- **Single-consumer queue:** `QueueManager` processes one separation or 3-stem upgrade job at a time, prioritized by `KARAOKE` (1) before `PROCESSING_ONLY` (2). When the queue drains, warm model weights are flushed from VRAM (`flush_separator_cache`).
- **Preemption between Queue Separation and Batch Analysis:**
  - `mark_separation_active()` clears `_sep_idle_event` and calls `_quiesce_batch_gpu()` to wait for any in-flight batch GPU call to yield, then invokes registered cleanup callbacks to evict idle batch splitter sessions.
  - Background batch workers wrap GPU model loads and inference in `batch_gpu_use()` and check `is_separation_active()` inside tqdm's chunk callback, raising `SeparationYieldException` to exit cleanly after the current chunk and resume once the queue goes idle.
  - Retroactive 3-stem upgrades (`save_karaoke_stems`) run through the Processing Queue (`upgrade_song_karaoke_stems`), which also runs vocal analysis on the newly created `(Lead Vocals)` stem; batch reanalysis skips duplicate vocal work for songs already queued for upgrade.
- **Process isolation:** Heavy separation and batch jobs execute on `power_guard._heavy_executor` at below-normal Windows thread priority while holding a system sleep guard (`SetThreadExecutionState`).

## 3. Catalog Index, Paging & Selection

- **Storage:** `kanta.db` stores indexed song records, facets (albums, artists, genres, languages), and FTS5 search tables in SQLite WAL mode. Per-song metadata and analysis provenance are stored in `.kanta.json` sidecars alongside each track's audio/MIDI files.
- **Automatic server-paged mode:** On load, `LibraryService` requests the first page from `/api/songs/page`.
  - At or below 2,000 tracks, the frontend loads the full catalog into memory and caches it locally.
  - Above 2,000 tracks, `pagedMode` activates: `LibraryPagedStore` fetches fixed-size pages on demand per `(tab, sort, filters, voice-fit)` bucket and prefetches ahead as the user scrolls.
- **Virtualized selection:** `CatalogVirtualizer` mounts only visible rows plus overscan. `CatalogSelectionService` decouples selection from the mounted DOM—using entry keys in local/collection views and global indices (`idx:<n>`) in server-paged views—so `Ctrl+A`, `Shift+Click`, keyboard range navigation, and auto-scroll/wheel marquee selection span the full filtered view.

## 4. Playback, DSP & Live Microphone Monitoring

- **Multi-stem playback:** `AudioPlayerService` and `stem-engine.ts` synchronize Instrumental, Vocals, Lead/Backing, and optional Demucs instrument stems through Web Audio with Signalsmith Stretch for real-time key and tempo shifting, ReplayGain gain staging, dynamic vocal pocket EQ, and acoustic F1–F3 vocal formant matching (`VocalTimbreService`).
- **Live microphone pipeline:**
  - **Native monitoring (Windows desktop):** `src-tauri/src/audio_monitor/` runs an `IAudioClient3` shared-mode WASAPI loop on an MMCSS Pro Audio thread with lock-free ring buffers and zero-lookahead vocal DSP, bridged through `NativeMicMonitorService`.
  - **Web Audio analysis & fallback:** `MicPitchService` uses `public/mic-pitch-processor.js` (AudioWorklet) for live pitch and formant tracking, room/voice calibration, howling feedback auto-mute, and `VoiceFxEngineService` fallback monitoring.

## 5. MIDI / KAR & Lyrics Pipeline

- **Ingestion:** Single `.mid`/`.kar` files and nested archives (`.zip`, `.rar`, `.7z`, `.tar.*`) are parsed, matched against existing studio tracks when possible (hybrid mode), or stored in bucketed standalone MIDI folders (`MIDI_ROOT_INDEX = -1`).
- **Alignment & reflow:** Hybrid tracks align MIDI melody and timing against the isolated vocal stem and store piecewise time-map anchors and key-shift compensation. MIDI lyrics can be reflowed against TTML/LRC references while preserving MIDI timing.
- **Passive enrichment:** Queued tracks can quietly warm missing lyrics, metadata, and cover art via a bounded background semaphore before notifying SSE queue subscribers.

## 6. Background Metadata Editor Tasks

- Modal-bound searches (online metadata, cover, artist photo, and streaming lyrics candidates) and MIDI layer audition previews stop when the Metadata Editor closes.
- Mutations that write files or run DSP (vocal range/FX analysis, 3-stem queue handoff, vocal stem swap, key/BPM detection, ReplayGain measurement, MIDI upload/layer updates, lyrics sync/reflow, artwork writes, and streaming batch edits) execute through `SongEditorTasksService` so closing the modal does not drop completion state or catalog sync. Progress and results reuse a single Dynamic Island toast slot per song (`song-edit:<key>`).