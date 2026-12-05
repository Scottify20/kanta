// Cross-platform dev/build helper (Windows, Linux, macOS). Run through npm scripts in package.json.
//
// Commands:
//   setup [--cuda[=cu132|cu134|cu130|cu128|cu126] | --cpu]
//                         Create backend/venv, install dependencies & configure accelerator.
//                         Defaults to CUDA 13.2 when an NVIDIA GPU is detected.
//   doctor                Diagnostic preflight check (Python, Torch, CUDA, ONNX, FFmpeg, Rust).
//   check                 Fast Python syntax/import compilation check across backend/app.
//   backend               Run FastAPI server standalone with formatted console logs.
//   web                   Run backend + Angular dev server (localhost:4200) concurrently with clean log prefixes.
//   dev                   Run backend + `tauri dev` desktop app concurrently with clean shutdown.
//   sidecar [--cuda[=...]]
//                         PyInstaller build for this OS (onedir for CUDA; onefile for CPU/DirectML).
//   bundle [--cuda[=...]] [--skip-sidecar]
//                         Pre-validates frontend, compiles sidecar, and builds Tauri installer.
//   portable [--cuda[=...]]
//                         Self-contained package (Windows: zip with 1.9 GB split support; Linux: tar.gz).
//   clean [--all]         Remove build artifacts; --all drops Rust target/ & Angular .angular/ cache.
//   fetch [models|ffmpeg] [--mode basic|karaoke|full] [--quality fast|balanced|studio]
//                         Download runtime assets into the Kanta data directory.

import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const backend = resolve(root, '..', 'backend');
const platform = process.platform;
const win = platform === 'win32';
const mac = platform === 'darwin';
const linux = platform === 'linux';

const venvDir = join(backend, 'venv');
const venvBin = join(venvDir, win ? 'Scripts' : 'bin');
const venvPython = join(venvBin, win ? 'python.exe' : 'python');

const BUNDLE_CONFIG = {
  win32: 'tauri.bundle.conf.json',
  linux: 'tauri.bundle.linux.conf.json',
  darwin: 'tauri.bundle.macos.conf.json',
};

// 2026 PyTorch & ONNX Runtime wheel matrix
const DEFAULT_CUDA_TARGET = 'cu132';
const CUDA_TARGETS = {
  cu132: {
    torchIndex: 'https://download.pytorch.org/whl/cu132',
    onnxWheel: 'onnxruntime-gpu>=1.27',
    label: 'CUDA 13.2 (Default · Turing / Ampere / Ada / Blackwell)',
  },
  cu134: {
    torchIndex: 'https://download.pytorch.org/whl/cu134',
    onnxWheel: 'onnxruntime-gpu>=1.27',
    label: 'CUDA 13.4',
  },
  cu130: {
    torchIndex: 'https://download.pytorch.org/whl/cu130',
    onnxWheel: 'onnxruntime-gpu>=1.27',
    label: 'CUDA 13.0',
  },
  cu128: {
    torchIndex: 'https://download.pytorch.org/whl/cu128',
    onnxWheel: 'onnxruntime-gpu>=1.21,<1.27',
    label: 'CUDA 12.8',
  },
  cu126: {
    torchIndex: 'https://download.pytorch.org/whl/cu126',
    onnxWheel: 'onnxruntime-gpu>=1.18,<1.24',
    label: 'CUDA 12.6 (Legacy · Pascal / Volta)',
  },
};

const c = {
  reset: '\x1b[0m',
  dim: '\x1b[90m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

function logStep(step, total, text) {
  console.log(`\n${c.bold}${c.cyan}[${step}/${total}]${c.reset} ${c.bold}${text}${c.reset}`);
}

function logOk(text) {
  console.log(`  ${c.green}✔${c.reset} ${text}`);
}

function logWarn(text) {
  console.log(`  ${c.yellow}⚠${c.reset} ${text}`);
}

function fail(message) {
  console.error(`\n${c.bold}${c.red}Error:${c.reset} ${message}`);
  process.exit(1);
}

/**
 * Runs direct executables with shell: false by default so Windows cmd.exe never
 * mangles version operators (>=, <) or paths containing spaces.
 * Pass { shell: win } explicitly only for .cmd shims (npm / npx).
 */
function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: false,
    ...options,
  });
  if (result.error) fail(`Could not run ${cmd}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function capture(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', shell: false, ...options });
  return result.status === 0 ? `${result.stdout}${result.stderr}`.trim() : null;
}

function commandExists(name) {
  const cmd = win ? 'where' : 'which';
  return capture(cmd, [name]) !== null;
}

function pythonLauncher() {
  if (existsSync(venvPython)) return { cmd: venvPython, pre: [], exe: venvPython };
  const candidates = win
    ? [['py', '-3.12'], ['py', '-3.11'], ['py', '-3.13'], ['python']]
    : [['python3.12'], ['python3.11'], ['python3.13'], ['python3']];
  for (const [cmd, ...pre] of candidates) {
    const out = capture(cmd, [
      ...pre,
      '-c',
      'import sys;print(sys.version_info[0]*100+sys.version_info[1]);print(sys.executable)',
    ]);
    if (!out) continue;
    const [verStr, exePath] = out.split(/\r?\n/);
    const version = Number(verStr);
    const exe = (exePath || '').trim() || cmd;
    if (version >= 311 && version <= 313) return { cmd, pre, exe };
    if (version === 310) {
      logWarn('Python 3.10 detected. Python 3.11 or 3.12 is strongly recommended for CUDA 13 PyTorch wheels.');
      return { cmd, pre, exe };
    }
  }
  return fail('Python 3.11-3.13 not found. Please install Python 3.12 from python.org and retry.');
}

function venvTool(name) {
  const local = join(venvBin, win ? `${name}.exe` : name);
  return existsSync(local) ? local : name;
}

function detectNvidiaGpu() {
  const out = capture('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader']);
  if (!out) return null;
  const first = out.split(/\r?\n/)[0].trim();
  const [name, mem] = first.split(',').map((s) => s.trim());
  return { name: name || 'NVIDIA GPU', memory: mem || 'Unknown VRAM' };
}

function parseCudaFlag(flags) {
  for (const flag of flags) {
    if (flag === '--cuda') return DEFAULT_CUDA_TARGET;
    if (flag.startsWith('--cuda=')) {
      const target = flag.split('=')[1].trim().toLowerCase();
      if (!CUDA_TARGETS[target]) {
        fail(`Unknown CUDA target "${target}". Supported: ${Object.keys(CUDA_TARGETS).join(', ')}`);
      }
      return target;
    }
  }
  return null;
}

function formatBytes(bytes) {
  if (!bytes || !Number.isFinite(bytes)) return '0 MB';
  const mb = bytes / 1_000_000;
  return mb >= 1000 ? `${(mb / 1000).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

function getDirectorySize(dir) {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += getDirectorySize(full);
      else if (entry.isFile()) total += statSync(full).size;
    } catch {
      // ignore unreadable
    }
  }
  return total;
}

function requireVenv() {
  if (!existsSync(venvPython)) {
    fail('backend/venv is missing. Run `npm run setup` first.');
  }
}

// ---------------------------------------------------------------------------
// Setup: Environment & Accelerators
// ---------------------------------------------------------------------------

function setup(flags) {
  const explicitCuda = parseCudaFlag(flags);
  const explicitCpu = flags.includes('--cpu');
  const gpu = detectNvidiaGpu();
  const useCuda = !mac && !explicitCpu && (explicitCuda !== null || Boolean(gpu));
  const cudaTarget = explicitCuda || DEFAULT_CUDA_TARGET;
  const targetMeta = CUDA_TARGETS[cudaTarget];

  console.log(`\n${c.bold}=== Kanta Environment Setup ===${c.reset}`);
  if (useCuda) {
    console.log(`  Accelerator:  ${c.green}NVIDIA CUDA (${cudaTarget})${c.reset} — ${targetMeta.label}`);
    if (gpu) console.log(`  Hardware:     ${gpu.name} (${gpu.memory})`);
  } else if (mac) {
    console.log(`  Accelerator:  ${c.cyan}Apple Silicon / MPS (Metal)${c.reset}`);
  } else if (win) {
    console.log(`  Accelerator:  ${c.yellow}DirectML (Windows iGPU / AMD / Intel / CPU)${c.reset}`);
  } else {
    console.log(`  Accelerator:  ${c.dim}CPU only${c.reset}`);
  }

  const pyInfo = pythonLauncher();
  const hasUv = commandExists('uv');

  logStep(1, 5, 'Preparing Python virtual environment');
  if (!existsSync(venvPython)) {
    if (hasUv) {
      console.log(`  Using uv with ${pyInfo.exe} ...`);
      run('uv', ['venv', venvDir, '--python', pyInfo.exe, '--seed'], { cwd: backend });
    } else {
      console.log('  Creating virtual environment via python -m venv ...');
      run(pyInfo.cmd, [...pyInfo.pre, '-m', 'venv', venvDir], { cwd: backend });
    }
    logOk('Virtual environment created at backend/venv');
  } else {
    logOk('Existing backend/venv found');
  }

  const pipInstall = (args, options = {}) => {
    if (hasUv) {
      run('uv', ['pip', 'install', '--python', venvPython, ...args], { cwd: backend, ...options });
    } else {
      run(venvPython, ['-m', 'pip', 'install', ...args], { cwd: backend, ...options });
    }
  };

  const pipUninstallQuiet = (packages) => {
    if (hasUv) {
      spawnSync('uv', ['pip', 'uninstall', '--python', venvPython, ...packages], {
        cwd: backend,
        stdio: 'ignore',
        shell: false,
      });
    } else {
      spawnSync(venvPython, ['-m', 'pip', 'uninstall', '-y', ...packages], {
        cwd: backend,
        stdio: 'ignore',
        shell: false,
      });
    }
  };

  if (!hasUv) {
    pipInstall(['--upgrade', 'pip', 'setuptools', 'wheel']);
  }

  logStep(2, 5, 'Installing PyTorch runtime');
  if (mac) {
    pipInstall(['torch', 'torchaudio']);
  } else if (useCuda) {
    console.log(`  Fetching PyTorch ${cudaTarget} wheels from ${targetMeta.torchIndex} ...`);
    pipInstall(['torch', 'torchaudio', '--index-url', targetMeta.torchIndex]);
  } else {
    console.log('  Fetching PyTorch CPU wheel ...');
    pipInstall(['torch', 'torchaudio', '--index-url', 'https://download.pytorch.org/whl/cpu']);
  }
  logOk('PyTorch installed');

  logStep(3, 5, 'Installing application dependencies (requirements.txt)');
  pipInstall(['-r', 'requirements.txt']);
  logOk('Core dependencies installed');

  logStep(4, 5, 'Configuring optimal ONNX Runtime accelerator');
  pipUninstallQuiet(['onnxruntime', 'onnxruntime-directml', 'onnxruntime-gpu']);

  if (useCuda) {
    console.log(`  Installing ${targetMeta.onnxWheel} ...`);
    pipInstall([targetMeta.onnxWheel]);
  } else if (win) {
    console.log('  Installing onnxruntime-directml>=1.18 ...');
    pipInstall(['onnxruntime-directml>=1.18']);
  } else {
    console.log('  Installing onnxruntime>=1.18 (CPU) ...');
    pipInstall(['onnxruntime>=1.18']);
  }

  // Safety sanity check: verify PyTorch CUDA state if CUDA was requested
  if (useCuda) {
    const verifiedCuda = capture(venvPython, ['-c', 'import torch;print(torch.version.cuda or "")']);
    if (!verifiedCuda) {
      logWarn('A dependency replaced CUDA PyTorch with CPU. Reinstalling CUDA wheels ...');
      pipInstall(['--force-reinstall', '--no-deps', 'torch', 'torchaudio', '--index-url', targetMeta.torchIndex]);
    }
  }

  logStep(5, 5, 'Verifying core backend imports');
  const verify = capture(venvPython, [
    '-c',
    'import torch, onnxruntime, audio_separator, librosa, audioread, soundfile, fastapi; print("OK")',
  ], { cwd: backend });
  if (verify !== 'OK') {
    fail('Core Python import verification failed. Run `npm run doctor` to inspect missing packages.');
  }
  logOk('Verified torch, onnxruntime, audio-separator, librosa, audioread & fastapi');

  console.log(`\n${c.bold}${c.green}✔ Kanta backend environment is ready!${c.reset}`);
  console.log('Next steps:');
  console.log(`  ${c.cyan}npm run assets:ffmpeg${c.reset} — Download FFmpeg if not already on PATH`);
  console.log(`  ${c.cyan}npm run doctor${c.reset}        — Inspect active hardware, Torch, ONNX & FFmpeg status`);
  console.log(`  ${c.cyan}npm run dev:all${c.reset}       — Start FastAPI + Tauri desktop app\n`);
}

// ---------------------------------------------------------------------------
// Diagnostics: Doctor Preflight
// ---------------------------------------------------------------------------

function doctor() {
  console.log(`\n${c.bold}=== Kanta Doctor Diagnostic Preflight ===${c.reset}\n`);

  console.log(`${c.bold}Operating System:${c.reset}`);
  console.log(`  Platform:   ${platform} (${process.arch})`);
  console.log(`  Node.js:    ${process.version}`);
  console.log(`  Tauri CLI:  ${capture('npx', ['tauri', '--version'], { shell: win }) || 'not found'}`);
  console.log(`  Rust/Cargo: ${capture('cargo', ['-V']) || 'not found'}`);

  console.log(`\n${c.bold}Python & Virtual Environment:${c.reset}`);
  if (!existsSync(venvPython)) {
    logWarn('backend/venv does not exist. Run `npm run setup` to initialize it.');
    return;
  }
  const pyVer = capture(venvPython, ['-c', 'import sys;print(sys.version.split()[0])']);
  console.log(`  Python:     ${pyVer} (${venvPython})`);

  const audioDeps = capture(venvPython, [
    '-c',
    'import importlib.metadata as m; print(", ".join(f"{p} {m.version(p)}" for p in ("audio-separator", "librosa", "audioread", "soundfile")))',
  ]);
  console.log(`  Audio pkgs: ${audioDeps ? c.green + audioDeps : c.yellow + 'missing package (run npm run setup)'}${c.reset}`);

  console.log(`\n${c.bold}PyTorch & Accelerators:${c.reset}`);
  const torchProbe = capture(venvPython, [
    '-c',
    'import torch;print(torch.__version__);print(torch.cuda.is_available());print(torch.version.cuda or "none");print(torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none")',
  ]);
  if (!torchProbe) {
    fail('Could not import PyTorch from backend/venv.');
  }
  const [tVer, tCudaAvail, tCudaVer, tGpuName] = torchProbe.split(/\r?\n/);
  console.log(`  PyTorch:    ${tVer}`);
  console.log(`  CUDA build: ${tCudaVer} (available: ${tCudaAvail === 'True' ? c.green + 'yes' : c.yellow + 'no'}${c.reset})`);
  if (tCudaAvail === 'True') {
    console.log(`  Active GPU: ${c.green}${tGpuName}${c.reset}`);
  }

  console.log(`\n${c.bold}ONNX Runtime:${c.reset}`);
  const ortProbe = capture(venvPython, [
    '-c',
    'import onnxruntime as o;print(o.__version__);print(",".join(o.get_available_providers()))',
  ]);
  if (!ortProbe) {
    logWarn('onnxruntime is not installed or failed to import.');
  } else {
    const [oVer, oProviders] = ortProbe.split(/\r?\n/);
    console.log(`  Version:    ${oVer}`);
    console.log(`  Providers:  ${c.cyan}${oProviders}${c.reset}`);
  }

  console.log(`\n${c.bold}FFmpeg:${c.reset}`);
  const ffProbe = capture(venvPython, [
    '-c',
    'from app.services.paths import ffmpeg_path;import shutil;p=ffmpeg_path();print(p);print(shutil.which(p) is not None or __import__("pathlib").Path(p).is_file())',
  ], { cwd: backend });
  if (ffProbe) {
    const [ffPath, ffOk] = ffProbe.split(/\r?\n/);
    console.log(`  Path:       ${ffPath} (${ffOk === 'True' ? c.green + 'ready' : c.yellow + 'missing'}${c.reset})`);
  }

  console.log(`\n${c.bold}Model Directory:${c.reset}`);
  const modelProbe = capture(venvPython, [
    '-c',
    'from app.services.settings import get_model_dir;print(get_model_dir())',
  ], { cwd: backend });
  if (modelProbe) {
    const mDir = modelProbe.trim();
    const count = existsSync(mDir) ? readdirSync(mDir).filter((f) => !f.startsWith('.')).length : 0;
    const size = formatBytes(getDirectorySize(mDir));
    console.log(`  Directory:  ${mDir}`);
    console.log(`  Installed:  ${count} file(s) · ${size}`);
  }
  console.log('');
}

function checkSyntax() {
  requireVenv();
  console.log('Compiling backend Python modules ...');
  run(venvPython, ['-m', 'compileall', '-q', 'app', 'run_server.py', 'scripts'], { cwd: backend });
  logOk('Python syntax clean');
}

// ---------------------------------------------------------------------------
// Dev Server Runners (Prefixed & Process-Group Safe)
// ---------------------------------------------------------------------------

function streamPrefixed(child, prefix, color) {
  const lineReader = (stream, isErr) => {
    if (!stream) return;
    const rl = createInterface({ input: stream });
    rl.on('line', (line) => {
      const out = isErr ? process.stderr : process.stdout;
      out.write(`${color}${prefix}${c.reset} ${line}\n`);
    });
  };
  lineReader(child.stdout, false);
  lineReader(child.stderr, true);
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (win) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // already stopped
      }
    }
  }
}

function startBackendChild(args = ['--reload']) {
  requireVenv();
  return spawn(venvPython, ['run_server.py', ...args], {
    cwd: backend,
    stdio: ['inherit', 'pipe', 'pipe'],
    detached: !win,
    env: { ...process.env, PYTHONUNBUFFERED: '1', FORCE_COLOR: '1' },
  });
}

function runDevWeb() {
  console.log(`\n${c.bold}=== Starting Kanta Web Dev (FastAPI :8004 + Angular :4200) ===${c.reset}\n`);
  const api = startBackendChild(['--reload']);
  streamPrefixed(api, '[API]', c.cyan);

  const web = spawn('npx', ['ng', 'serve'], {
    cwd: root,
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: win,
    detached: !win,
    env: { ...process.env, FORCE_COLOR: '1' },
  });
  streamPrefixed(web, '[WEB]', c.magenta);

  const cleanUp = () => {
    killProcessTree(api);
    killProcessTree(web);
  };
  process.on('SIGINT', () => { cleanUp(); process.exit(0); });
  process.on('SIGTERM', () => { cleanUp(); process.exit(0); });
  process.on('exit', cleanUp);

  api.on('exit', (code) => {
    if (code) console.error(`[API] Exited with code ${code}`);
    cleanUp();
    process.exit(code ?? 0);
  });
  web.on('exit', (code) => {
    cleanUp();
    process.exit(code ?? 0);
  });
}

function runDevDesktop() {
  console.log(`\n${c.bold}=== Starting Kanta Desktop Dev (FastAPI :8004 + Tauri) ===${c.reset}\n`);
  const api = startBackendChild(['--reload']);
  streamPrefixed(api, '[API]', c.cyan);

  const app = spawn('npx', ['tauri', 'dev'], {
    cwd: root,
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: win,
    detached: !win,
    env: { ...process.env, FORCE_COLOR: '1' },
  });
  streamPrefixed(app, '[APP]', c.magenta);

  const cleanUp = () => {
    killProcessTree(api);
    killProcessTree(app);
  };
  process.on('SIGINT', () => { cleanUp(); process.exit(0); });
  process.on('SIGTERM', () => { cleanUp(); process.exit(0); });
  process.on('exit', cleanUp);

  api.on('exit', (code) => {
    if (code) console.error(`[API] Exited with code ${code}`);
    cleanUp();
    process.exit(code ?? 0);
  });
  app.on('exit', (code) => {
    cleanUp();
    process.exit(code ?? 0);
  });
}

// ---------------------------------------------------------------------------
// Packaging: Sidecar, Bundle & Portable
// ---------------------------------------------------------------------------

function hostTriple() {
  const out = capture('rustc', ['-vV']) ?? '';
  const match = out.match(/host: (\S+)/);
  return match ? match[1] : fail('rustc not found. Install Rust from https://rustup.rs and reopen your terminal.');
}

function requireCudaTorch() {
  const result = spawnSync(
    venvPython,
    ['-c', 'import torch;print(torch.__version__);print(torch.version.cuda or "")'],
    { encoding: 'utf8' },
  );
  if (result.error || result.status !== 0) {
    fail('Could not import PyTorch from backend/venv. Run `npm run setup:cuda` first.');
  }
  const [version, cuda] = result.stdout.trim().split(/\r?\n/);
  if (!cuda) {
    fail(`backend/venv has a CPU-only PyTorch (${version}). Run \`npm run setup:cuda\` first.`);
  }
}

function requireWorkingOnnx() {
  const result = spawnSync(
    venvPython,
    ['-c', 'import onnxruntime as o;print(",".join(o.get_available_providers()))'],
    { encoding: 'utf8' },
  );
  if (result.error || result.status !== 0) {
    const fixCmd = win
      ? 'backend\\venv\\Scripts\\python -m pip install "onnxruntime-directml>=1.18"'
      : 'backend/venv/bin/python -m pip install "onnxruntime>=1.18"';
    fail(`onnxruntime in backend/venv is unreadable:\n${result.stderr || result.error?.message}\nFix it with: ${fixCmd}`);
  }
}

const usesFolderBuild = (flags) => (win || linux) && Boolean(parseCudaFlag(flags) || flags.includes('--cuda'));

function buildSidecar(flags = []) {
  requireVenv();
  checkSyntax();
  requireWorkingOnnx();

  const explicitCuda = parseCudaFlag(flags);
  const wantCuda = explicitCuda !== null || flags.includes('--cuda');
  const cudaTarget = explicitCuda || DEFAULT_CUDA_TARGET;
  if (wantCuda) requireCudaTorch();

  const folder = usesFolderBuild(flags);
  console.log(`\n${c.bold}=== Building Kanta Backend (${folder ? 'onedir' : 'onefile'}) ===${c.reset}`);

  const start = Date.now();
  run(venvTool('pyinstaller'), ['kanta-backend.spec', '--noconfirm'], {
    cwd: backend,
    env: {
      ...process.env,
      KANTA_ONEFILE: folder ? '0' : '1',
      KANTA_CUDA: wantCuda ? '1' : '0',
      KANTA_CUDA_TARGET: cudaTarget,
    },
  });

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  if (folder) {
    const dir = join(backend, 'dist', 'kanta-backend');
    console.log(`\n${c.green}✔ Backend onedir package ready${c.reset} (${elapsed}s) · ${formatBytes(getDirectorySize(dir))}:`);
    console.log(`  ${dir}`);
    return;
  }

  const built = join(backend, 'dist', win ? 'kanta-backend.exe' : 'kanta-backend');
  const target = join(root, 'src-tauri', 'binaries', `kanta-backend-${hostTriple()}${win ? '.exe' : ''}`);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(built, target);
  console.log(`\n${c.green}✔ Sidecar executable ready${c.reset} (${elapsed}s) · ${formatBytes(statSync(target).size)}:`);
  console.log(`  ${target}`);
}

function buildBundle(flags = []) {
  if (win && (flags.includes('--cuda') || parseCudaFlag(flags))) {
    fail('The Windows CUDA PyTorch distribution exceeds NSIS installer limits. Use `npm run app:build:cuda:zip` for the portable package.');
  }

  const config = BUNDLE_CONFIG[platform];
  if (!config) fail(`No bundle configuration for platform: ${platform}`);

  logStep(1, 3, 'Pre-validating and building Angular frontend');
  run('npm', ['run', 'build'], { cwd: root, shell: win });

  if (!flags.includes('--skip-sidecar')) {
    logStep(2, 3, 'Building backend sidecar');
    buildSidecar(flags);
  } else {
    logStep(2, 3, 'Reusing existing backend sidecar (--skip-sidecar)');
  }

  logStep(3, 3, 'Packaging Tauri native bundle');
  run('npx', ['tauri', 'build', '--config', `src-tauri/${config}`], { cwd: root, shell: win });
  logOk('Bundle build complete');
}

function buildPortable(flags = []) {
  const mergedFlags = flags.includes('--cuda') || parseCudaFlag(flags) ? flags : ['--cuda', ...flags];

  logStep(1, 3, 'Building backend distribution directory');
  buildSidecar(mergedFlags);

  logStep(2, 3, 'Building Tauri application executable (--no-bundle)');
  run('npx', ['tauri', 'build', '--no-bundle'], { cwd: root, shell: win });

  logStep(3, 3, 'Assembling portable directory structure');
  const stage = join(root, 'dist', 'portable', 'kanta');
  rmSync(join(root, 'dist', 'portable'), { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  const releaseBin = join(root, 'src-tauri', 'target', 'release', win ? 'kanta.exe' : 'kanta');
  const targetBin = join(stage, win ? 'kanta.exe' : 'kanta');
  copyFileSync(releaseBin, targetBin);
  cpSync(join(backend, 'dist', 'kanta-backend'), join(stage, 'backend'), { recursive: true });

  const outDir = join(root, 'dist', 'portable');
  if (win) {
    const has7z = capture('7z', ['i']) !== null;
    if (has7z) {
      console.log('  Compressing with 7z (1.9 GB volume split for GitHub release assets) ...');
      run('7z', ['a', '-tzip', '-v1900m', 'kanta-windows-portable.zip', 'kanta'], { cwd: outDir });
    } else {
      console.log('  Compressing with tar ...');
      run('tar', ['-a', '-c', '-f', 'kanta-windows-portable.zip', 'kanta'], { cwd: outDir });
    }
  } else {
    console.log('  Compressing with tar (gzip) ...');
    run('tar', ['-czf', 'kanta-linux-portable.tar.gz', 'kanta'], { cwd: outDir });
  }

  logOk(`Portable distribution packaged in ${outDir}`);
}

function clean(flags = []) {
  const targets = [
    join(backend, 'build'),
    join(backend, 'dist'),
    join(root, 'dist'),
    join(root, 'src-tauri', 'target', 'release', 'bundle'),
    join(root, 'src-tauri', 'target', 'release', 'nsis'),
    join(root, 'src-tauri', 'target', 'release', 'app.exe'),
    join(root, 'src-tauri', 'target', 'release', 'kanta.exe'),
    join(root, 'src-tauri', 'target', 'release', 'kanta'),
  ];
  if (flags.includes('--all')) {
    targets.push(join(root, 'src-tauri', 'target'), join(root, '.angular'));
  }

  const binaries = join(root, 'src-tauri', 'binaries');
  if (existsSync(binaries)) {
    for (const name of readdirSync(binaries)) {
      if (name !== '.gitignore') targets.push(join(binaries, name));
    }
  }

  const appDir = join(backend, 'app');
  if (existsSync(appDir)) {
    const walkPycache = (d) => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === '__pycache__') targets.push(full);
          else walkPycache(full);
        }
      }
    };
    walkPycache(appDir);
  }

  let removed = 0;
  for (const target of targets) {
    if (!existsSync(target)) continue;
    rmSync(target, { recursive: true, force: true });
    console.log(`  Removed ${target}`);
    removed++;
  }
  console.log(`${c.green}✔ Cleaned ${removed} target(s).${c.reset}`);
}

function fetchAssets(args) {
  requireVenv();
  run(venvPython, ['scripts/fetch_assets.py', ...args], { cwd: backend });
}

// ---------------------------------------------------------------------------
// CLI Router
// ---------------------------------------------------------------------------

const [command, ...rest] = process.argv.slice(2);
const commands = {
  setup: () => setup(rest),
  doctor,
  check: checkSyntax,
  backend: () => {
    const api = startBackendChild([]);
    api.on('exit', (code) => process.exit(code ?? 0));
  },
  web: runDevWeb,
  dev: runDevDesktop,
  sidecar: () => buildSidecar(rest),
  bundle: () => buildBundle(rest),
  portable: () => buildPortable(rest),
  clean: () => clean(rest),
  fetch: () => fetchAssets(rest),
};

if (!command || command === '--help' || command === '-h') {
  console.log(`
${c.bold}Kanta CLI Management Tool${c.reset}

${c.bold}Development:${c.reset}
  npm run setup                     Setup backend/venv (auto-detects NVIDIA CUDA)
  npm run setup:cuda                Setup backend with CUDA 13.2 (default)
  npm run setup:cuda:128            Setup backend with CUDA 12.8
  npm run setup:cuda:126            Setup backend with CUDA 12.6 (legacy GPUs)
  npm run setup:cpu                 Setup backend for CPU only
  npm run doctor                    Diagnostic health check of GPU, Torch, ONNX, FFmpeg & Rust
  npm run backend:check             Fast syntax/import check across backend/app
  npm run dev:web                   Concurrent FastAPI (:8004) + Angular (:4200) browser dev
  npm run dev:all                   Concurrent FastAPI (:8004) + Tauri desktop app dev
  npm run dev:backend               Run standalone FastAPI backend

${c.bold}Packaging:${c.reset}
  npm run backend:build             Compile PyInstaller sidecar executable
  npm run backend:build:cuda        Compile PyInstaller CUDA onedir distribution
  npm run app:build                 Build native Tauri installer (NSIS / deb / app)
  npm run app:build:cuda:zip        Build portable self-contained archive (Windows zip / Linux tar.gz)
  npm run clean                     Remove build artifacts
  npm run clean:all                 Remove build artifacts, Rust target/ and Angular cache

${c.bold}Assets:${c.reset}
  npm run assets:fetch              Download active models and FFmpeg
  npm run assets:models             Download active separation models
  npm run assets:ffmpeg             Download FFmpeg
`);
  process.exit(0);
}

if (!commands[command]) {
  fail(`Unknown command "${command}". Run \`node scripts/kanta.mjs --help\` for usage.`);
}
commands[command]();