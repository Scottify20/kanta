# Building Kanta (Windows, macOS & Linux)

Kanta packages an Angular frontend inside a Tauri v2 desktop shell alongside a PyInstaller-frozen FastAPI backend (`kanta-backend`) and, on Windows, a native Rust WASAPI low-latency vocal monitor (`frontend/src-tauri/src/audio_monitor/`). In release builds, Tauri launches and terminates the backend sidecar automatically; in dev, you can run the backend separately or alongside Tauri.

Cross-compiling the Python sidecar is not supported—build on the target OS.

## Desktop & Packaging Architecture

- **`frontend/src-tauri/src/lib.rs`** — Spawns the `kanta-backend` sidecar in release builds, passes `KANTA_PARENT_PID` and `KANTA_DESKTOP_PORT_DISCOVERY=1`, discovers the bound loopback port, and terminates the sidecar on exit.
- **`frontend/src-tauri/tauri.bundle*.conf.json`** — Platform bundle configs (`tauri.bundle.conf.json`, `tauri.bundle.linux.conf.json`, `tauri.bundle.macos.conf.json`) keep `bundle.externalBin` and installer settings separate so `tauri dev` works without a prebuilt sidecar.
- **`frontend/src-tauri/capabilities/default.json`** — Grants sidecar execution, native file/folder dialogs, and window fullscreen permissions. Desktop fullscreen uses the Tauri window API (WebView2/WKWebView DOM fullscreen is unreliable) with a DOM fallback in browsers.
- **`backend/run_server.py` & `backend/kanta-backend.spec`** — Frozen backend entrypoint and PyInstaller spec. On Windows frozen builds, `run_server.py` registers `torch/lib`, `onnxruntime/capi`, and PEP 420 `nvidia/*` DLL directories before importing PyTorch, pre-imports PyTorch on the main thread, watches `KANTA_PARENT_PID`, and redirects missing stdout/stderr streams to `<data dir>/logs/backend.log`.
- **`frontend/src/main.ts`** — In Tauri mode, polls `backend_port` and `GET /health` before bootstrapping Angular.
- **`backend/app/services/paths.py` & `backend/requirements.txt`** — Cross-platform data directory resolution, FFmpeg lookup, Windows-safe filenames, and per-OS ONNX Runtime markers.

## Prerequisites

### Windows
1. **Node.js 22+** and **npm**
2. **Rust (MSVC toolchain)** and **Visual Studio C++ Build Tools** (WebView2 ships with Windows 11 and is bootstrapped by the installer on Windows 10)
3. **Python 3.11 or 3.12**
4. **7-Zip** (optional, on `PATH`) for splitting portable CUDA builds into `<1.9 GB` volumes for GitHub Releases

### Linux (Ubuntu / Debian)
~~~bash
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev patchelf
~~~
Build Linux packages on the oldest Ubuntu release you intend to support.

### macOS
- Xcode Command Line Tools (`xcode-select --install`), Node.js 22+, Rust, and Python 3.11/3.12.

## Environment Setup

All orchestration commands live in `frontend/scripts/kanta.mjs` and are run from `frontend/`:

~~~powershell
cd frontend
npm ci
npm run setup            # Creates backend/venv, installs deps, and selects CUDA or CPU PyTorch
~~~

Force a specific PyTorch backend if needed:

~~~powershell
npm run setup:cuda       # NVIDIA CUDA PyTorch + GPU ONNX Runtime
npm run setup:cpu        # CPU-only PyTorch
~~~

Manual venv setup (alternative):

~~~powershell
cd backend
python -m venv venv
.\venv\Scripts\activate
pip install -r requirements.txt pyinstaller
pip install torch --index-url https://download.pytorch.org/whl/cu121   # Or plain `pip install torch` for CPU
~~~

## Development

~~~powershell
cd frontend
npm run dev              # Tauri desktop dev workflow
npm run dev:all          # FastAPI backend + `tauri dev` together
npm run dev:backend      # FastAPI backend only on http://127.0.0.1:8004
~~~

- **Desktop ports:** Packaged builds prefer `http://127.0.0.1:8004`. If busy, `run_server.py` binds exclusively to an available ephemeral loopback port and prints `KANTA_BACKEND_PORT=<port>`.
- **Browser dev ports:** Standalone dev servers use `--port` or `KANTA_PORT` (default `8004`), matching `API_URL` in `frontend/src/app/app.config.ts`.

## Production Builds

AI models and FFmpeg are **not** bundled by default so installers stay compact.

### Windows — Standard Installer (CPU / DirectML)

~~~powershell
cd frontend
npm run app:build
~~~

Builds the PyInstaller sidecar into `frontend/src-tauri/binaries/` and creates an NSIS installer under `frontend/src-tauri/target/release/bundle/nsis/`.

### Windows — Portable CUDA Build (NVIDIA GPU)

CUDA PyTorch + cuDNN DLLs make the backend ~4 GB, which exceeds NSIS's 2 GB archive limit. Windows CUDA releases therefore use a portable one-folder build:

~~~powershell
cd frontend
npm run setup:cuda
npm run app:build:cuda:zip
~~~

Outputs `kanta.exe` + `backend/` into `dist/portable/`. If `7z` is on `PATH`, the archive is split into `<1.9 GB` volumes for GitHub Releases; otherwise `tar` produces a single `.zip`. Users extract and run `kanta.exe`.

### macOS & Linux

~~~bash
cd frontend
npm run app:build        # Produces .dmg on macOS or .deb / .AppImage on Linux
~~~

On Linux/macOS with CUDA, `npm run app:build:cuda` builds the CUDA sidecar and native bundle directly. Use `rustc -vV` to check the host target triple (`x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-unknown-linux-gnu`).

## Models, SoundFonts & FFmpeg

- **First-run setup:** On first launch, Kanta opens a setup modal (`/api/setup/status`, `/api/setup/install`) offering to download missing separation models, the default SoundFont (`models/soundfonts/MuseScore_General.sf3`), and FFmpeg into the user data directory. Models also download on demand on first use.
- **Pre-fetching assets:** Run `npm run assets:fetch` (or `assets:models` / `assets:ffmpeg`) from `frontend/` to populate the data directory ahead of time.
- **Data directory locations:**
  - Windows: `%APPDATA%\Kanta`
  - macOS: `~/Library/Application Support/Kanta`
  - Linux: `~/.local/share/kanta`
  - Override on any OS with `KANTA_DATA_DIR`.
- **Bundling FFmpeg (optional):** Place `ffmpeg` / `ffprobe` binaries in `backend/vendor/` and set `KANTA_BUNDLE_FFMPEG=1` before building. Otherwise Kanta checks `<data dir>/bin`, `KANTA_FFMPEG`, and `PATH`.

## Runtime & Release Notes

- **Sidecar startup size:** One-file PyInstaller builds unpack into a temp folder on every launch. One-folder builds (`app:build:cuda:zip` or `bundle.resources`) avoid unpack overhead for large GPU runtimes.
- **GPU backends:** CUDA (NVIDIA), DirectML (DX12 GPUs on Windows), MPS (Apple Silicon), Vulkan (Linux), and CPU fallback. On Windows desktop builds, **Settings → Backup & System** also lets you pin the WebView2 UI renderer to Integrated or Dedicated GPU to keep dedicated VRAM free for stem separation.
- **Code signing & identifier:** Bundle identifier is `com.scottify20.kanta` (`frontend/src-tauri/tauri.conf.json`). Unsigned Windows installers trigger SmartScreen; configure `bundle.windows.signCommand` or a signing certificate for public releases.
- **Paths & drives:** The API exchanges `/`-separated relative URLs; absolute paths appear only in settings and the folder picker (which enumerates Windows drive letters via `/api/fs/devices` and `/api/fs/browse`).
- **Developer mode & logs:** Enabling **Settings → Backup & System → Developer Mode** adds an **Open log window** action for live backend/client logs. Rotating file logs are written to `<data dir>/logs/kanta.log`.
- **Auto-updates:** Not currently configured (`tauri-plugin-updater` can be added once signed release manifests are hosted).

## Quick Commands (`frontend/`)

In VS Code, these actions are also exposed under **Terminal → Run Task**.

| Command | What it does |
| --- | --- |
| `npm run setup` | Creates `backend/venv` and installs dependencies (CUDA PyTorch if an NVIDIA GPU is detected, else CPU) |
| `npm run setup:cuda` | Forces CUDA PyTorch and GPU ONNX Runtime |
| `npm run setup:cpu` | Forces CPU-only PyTorch |
| `npm run dev` | Starts Tauri desktop dev build |
| `npm run dev:all` | Runs FastAPI backend and `tauri dev` together |
| `npm run dev:backend` | Runs FastAPI backend only on `127.0.0.1:8004` |
| `npm run backend:build` | Builds PyInstaller sidecar into `src-tauri/binaries/` |
| `npm run backend:build:cuda` | Builds CUDA PyInstaller sidecar (fails if venv lacks CUDA) |
| `npm run app:build` | Builds sidecar and OS installer (`nsis`, `dmg`, `deb`, `appimage`) |
| `npm run app:build:cuda` | Builds CUDA sidecar and native bundle (non-Windows) |
| `npm run app:build:cuda:zip` | Windows only: builds portable one-folder CUDA release in `dist/portable/` |
| `npm run assets:fetch` | Downloads models and FFmpeg (`assets:models` / `assets:ffmpeg` individually) |
| `npm run clean` | Removes build outputs (`backend/build`, `backend/dist`, `frontend/dist`, `src-tauri/binaries/*`, bundles) |
| `npm run clean:all` | Same as `clean`, plus `src-tauri/target` and `.angular` (keeps `backend/venv` and user data) |