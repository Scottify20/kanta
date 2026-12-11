# Architecture Notes

This document covers the cross-layer behaviors in Kanta that are not obvious from reading a single file.

## 1. Startup & Desktop Sidecar Lifecycle

- **Browser dev mode:** `backend/run_server.py` binds to `127.0.0.1:8004` and the Angular dev server connects using `API_URL` in `frontend/src/app/core/api/api-config.ts` (re-exported from `frontend/src/app/app.config.ts`).
- **Desktop mode (Tauri):** Tauri spawns the frozen PyInstaller backend with `KANTA_DESKTOP_PORT_DISCOVERY=1` and `KANTA_PARENT_PID=<pid>`.
  - `run_server.py` binds to `127.0.0.1` (falling back to an ephemeral port if `8004` is taken) and prints `KANTA_BACKEND_PORT=<port>` to stdout.
  - `frontend/src/main.ts` polls Tauri's `backend_port` command and `/health` before bootstrapping Angular.
  - A parent watchdog exits the backend if the Tauri process terminates unexpectedly.
  - On clean shutdown, FastAPI stops `queue_manager`, shuts down the media resize executor (`app/routes/media.py`), and runs a passive SQLite WAL checkpoint on `kanta.db` via `app/services/catalog/db/`.

## 2. Separation Queue & GPU Coordination

- **Single-consumer queue & duplicate karaoke entries:** `QueueManager` (`app/services/separation/queue_manager.py`) processes one separation or 3-stem upgrade job at a time, prioritized by `KARAOKE` (1) before `PROCESSING_ONLY` (2). Karaoke queue items can be added multiple times for duplicate encore performances (even with identical stems), while `enqueue_processing` deduplicates background stem-processing tasks per song/mode. When the queue drains, warm model weights are flushed from VRAM (`flush_separator_cache` in `app/services/separation/runtime.py`).
- **Preemption between Queue Separation and Batch Analysis:**
  - `mark_separation_active()` (`app/services/separation/runtime.py`) clears `_sep_idle_event` and calls `_quiesce_batch_gpu()` to wait for any in-flight batch GPU call to yield, then invokes registered cleanup callbacks to evict idle batch splitter sessions.
  - Background batch workers (`app/services/analysis/batch/analysis.py`) wrap GPU model loads and inference in `batch_gpu_use()` and check `is_separation_active()` inside tqdm's chunk callback, raising `SeparationYieldException` to exit cleanly after the current chunk and resume once the queue goes idle.
  - Retroactive 3-stem upgrades (`save_karaoke_stems`) run through the Processing Queue (`upgrade_song_karaoke_stems`), which also runs vocal analysis on the newly created `(Lead Vocals)` stem; batch reanalysis skips duplicate vocal work for songs already queued for upgrade.
- **Process isolation:** Heavy separation and batch jobs execute on `power_guard._heavy_executor` (`app/services/core/power_guard.py`) at below-normal Windows thread priority while holding a system sleep guard (`SetThreadExecutionState`).

## 3. Catalog Index, Paging & Selection

- **Storage:** `kanta.db` stores indexed song records, facets (albums, artists, genres, languages), and FTS5 search tables in SQLite WAL mode with composite sort/join indexes (`app/services/catalog/db/`). `split_metadata_values` splits multi-artist tags across both dotted and dotless markers (`feat.`/`feat`, `ft.`/`ft`, `featuring`, `&`, `,`, `/`) while guarding protected band names. Per-song metadata and analysis provenance are stored in `.kanta.json` sidecars alongside each track's audio/MIDI files (`app/services/catalog/record.py`). Artist search & facet queries prefer solo track artwork and surface disk-cached portraits (`artist_photo_url` from `app/services/media/artist_info.py`) before collaboration covers.
- **Automatic server-paged mode:** On load, `CatalogService` (`core/catalog/catalog.service.ts`) requests the first page from `/api/songs/page`.
  - At or below 2,000 tracks, the frontend loads the full catalog into memory and caches it locally (`shared/util/catalog-cache.ts`).
  - Above 2,000 tracks, `pagedMode` activates: `CatalogPagedStore` (`core/catalog/catalog-paged-store.ts`) fetches fixed-size pages on demand per `(tab, sort, filters, voice-fit)` bucket and prefetches ahead as the user scrolls.
- **Virtualized selection:** `CatalogVirtualizer` (`features/catalog/data-access/catalog-virtualizer.service.ts`) mounts only visible rows plus overscan. `CatalogSelectionService` (`features/catalog/data-access/catalog-selection.service.ts`) decouples selection from the mounted DOM—using entry keys in local/collection views and global indices (`idx:<n>`) in server-paged views—so `Ctrl+A`, `Shift+Click`, keyboard range navigation, and auto-scroll/wheel marquee selection span the full filtered view.

## 4. Playback, DSP & Live Microphone Monitoring

- **Multi-stem playback:** `AudioPlayerService` (`core/audio/audio-player.service.ts`), `StemEngine` (`core/audio/stem-engine.ts`), and `PlayerControllerService` (`features/player/data-access/player-controller.service.ts`) synchronize Instrumental, Vocals, Lead/Backing, and lazily loaded Demucs instrument stems (`Drums`, `Bass`, `Guitar`, `Piano`, `Other`) through Web Audio with Signalsmith Stretch for real-time key and tempo shifting, ReplayGain gain staging, dynamic vocal pocket EQ (`core/audio/vocal-pocket.service.ts`), and acoustic F1–F3 vocal formant matching (`core/audio/vocal-timbre.service.ts`). Auto-loaded idle first-in-queue tracks stay paused with `0:00` progress until playback starts (hiding the announcement loading bar and keeping `MiniLyrics` hidden until active play). Toast notifications (`ToastService` in `core/shell/toast.service.ts`) separate host playback/queue/party/error categories from per-category Phone Remote toggles under **Settings → Notifications**.
- **Live microphone pipeline:**
  - **Native monitoring (Windows desktop):** `src-tauri/src/audio_monitor/` runs an `IAudioClient3` shared-mode WASAPI loop on an MMCSS Pro Audio thread with lock-free ring buffers and zero-lookahead vocal DSP, bridged through `NativeMicMonitorService` (`core/audio/native-mic-monitor.service.ts`).
  - **Web Audio analysis & fallback:** `MicPitchService` (`core/audio/mic-pitch.service.ts`) uses `public/mic-pitch-processor.js` (AudioWorklet) for live pitch and formant tracking, room/voice calibration (`core/audio/mic-calibration.engine.ts`), howling feedback auto-mute (`core/audio/mic-feedback-guard.ts`), and `VoiceFxEngineService` (`core/audio/voice-fx-engine.service.ts`) fallback monitoring.

## 5. MIDI / KAR & Lyrics Pipeline

- **Ingestion:** Single `.mid`/`.kar` files and nested archives (`.zip`, `.rar`, `.7z`, `.tar.*`) are parsed (`app/services/midi/parser.py`), matched against existing studio tracks when possible (hybrid mode), or stored in bucketed standalone MIDI folders (`MIDI_ROOT_INDEX = -1`, `app/services/midi/karaoke.py`).
- **Alignment & reflow:** Hybrid tracks align MIDI melody and timing against the isolated vocal stem (`app/services/midi/align.py`) and store piecewise time-map anchors and key-shift compensation. MIDI lyrics can be reflowed against TTML/LRC references while preserving MIDI timing (`app/services/lyrics/fusion.py`).
- **Passive enrichment:** Queued tracks can quietly warm missing lyrics, metadata, and cover art via a bounded background semaphore (`app/services/media/enrichment.py`) before notifying SSE queue subscribers.

## 6. Background Metadata Editor Tasks

- Modal-bound searches (online metadata, cover, artist photo, and streaming lyrics candidates) and MIDI layer audition previews stop when the Metadata Editor (`shared/modals/metadata-editor/`) closes.
- Mutations that write files or run DSP (vocal range/FX analysis, 3-stem queue handoff, vocal stem swap, key/BPM detection, ReplayGain measurement, MIDI upload/layer updates, lyrics sync/reflow, artwork writes, and streaming batch edits) execute through `SongEditorTasksService` (`core/catalog/song-editor-tasks.service.ts`) so closing the modal does not drop completion state or catalog sync. Progress and results reuse a single Dynamic Island toast slot per song (`song-edit:<key>`).

## 7. QR Party Remote & On-Demand LAN Gateway

- **Strict loopback + on-demand LAN separation:** The primary FastAPI backend (`app/main.py`) stays bound strictly to `127.0.0.1` and serves host control/sync routes under `/api/party-remote/*` (`app/routes/party_remote.py`). Enabling Party Remote starts a second `uvicorn.Server` task (`PartyGatewayManager` in `app/services/party/gateway.py`) bound to `0.0.0.0:8040` (auto-falling back through `8041..8059` or ephemeral) serving a completely separate allowlisted ASGI app (`remote_app`: `/remote/*`, `/rapi/*`, image-only resized `/rapi/cover/*`, and `/rapi/artist-photo/*` with up to `384px` support for crisp collection & artist artwork). Disabling or exiting Kanta stops the LAN server cleanly and revokes active guest SSE streams.
- **Granular permissions, presets & Host PIN:** `app/services/party/permissions.py` enforces 20+ capability keys (`queue_only`, `basic`, `full`, `co_host` presets plus per-singer overrides) and host-only `host_ui_scale` gating on every guest route and command (`COMMAND_PERMISSION_MAP`). Guests default to `basic` permissions unless the host configures an optional Host PIN (`pbkdf2_hmac` SHA-256) and unlocks elevated/host controls from a phone session (`POST /rapi/host-auth`).
- **Host ↔ Guest sync & bundling:** `PartyStateHub` (`app/services/party/state.py`) mirrors roster, singer/duet assignments, queue reorder events (including re-queuing previously played songs while keeping the playing track anchored), round-robin order, queue limits, and throttled Now Playing telemetry (including 3-stem backing vocals, separate instrument stems, hybrid vocal/melody guide states, mic active/muted telemetry, and `host_ui_scale`) across loopback (`/api/party-remote/host-stream`) and LAN (`/rapi/stream`) SSE streams. `PartyRemoteBridgeService` (`core/party/party-remote-bridge.service.ts`) emits immediate category-tagged host toasts before async track loads settle and routes permitted remote commands through `PlaybackTransportService`, `AudioPlayerService`, `MelodyGuideSynthService`, `MicPitchService`, and `LayoutService`. The mobile remote web app (`features/remote/`, built to `dist/remote/browser` and bundled into `remote_web/` in `kanta-backend.spec`) uses per-tab independent scroll containers, drag-and-drop queue reordering with auto-scroll to Now Playing, voice-fit sorting/filtering, shared `<app-color-picker>`, keyboard/note-selector vocal range editing, and scoped remote metadata/lyrics sync & preview tools.
