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
//   sidecar [--cuda[=...]] [--onedir] [--onefile] [--bundle-ffmpeg]
//                         PyInstaller build for this OS (onedir on Windows & Linux CUDA; onefile on macOS/Linux CPU).
//   bundle [--cuda[=...]] [--skip-sidecar] [--bundle-ffmpeg] [--no-export]
//                         Pre-validates frontend, compiles sidecar, builds Tauri installer, and copies output to /builds.
//   portable [--cuda[=...] | --cpu] [--skip-sidecar] [--bundle-ffmpeg] [--no-export]
//                         Self-contained package (Windows: zip with 1.9 GB split support; Linux: tar.gz), exported to /builds.
//   release [--cpu | --cuda[=...]] [--bundle-ffmpeg]
//                         Full release pipeline: cleans temp artifacts, runs setup + build (CPU .exe and/or CUDA portable .zip), exports to /builds, and cleans again.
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
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(root, '..');
const backend = join(repoRoot, 'backend');
const buildsDir = join(repoRoot, 'builds');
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
 * Runs direct executables with shell: false so Windows cmd.exe never mangles
 * version operators (>=, <), paths with spaces, or triggers Node DEP0190.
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

function find7z() {
  if (capture('7z', ['i']) !== null) return '7z';
  if (win) {
    const candidates = [
      join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe'),
      join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', '7-Zip', '7z.exe'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function localPkgBin(pkgName, binName) {
  const pkgDir = join(root, 'node_modules', ...pkgName.split('/'));
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[binName];
    if (!rel) return null;
    const full = resolve(pkgDir, rel);
    return existsSync(full) ? full : null;
  } catch {
    return null;
  }
}

/** Resolves npm / ng / tauri to a direct executable so shell: true is never needed on Windows. */
function resolveNodeTool(tool, args = []) {
  if (tool === 'npm' && process.env.npm_execpath && /\.(?:[cm]?js)$/i.test(process.env.npm_execpath)) {
    return { cmd: process.execPath, args: [process.env.npm_execpath, ...args] };
  }
  if (tool === 'ng') {
    const bin = localPkgBin('@angular/cli', 'ng');
    if (bin) {
      return /\.(?:[cm]?js)$/i.test(bin)
        ? { cmd: process.execPath, args: [bin, ...args] }
        : { cmd: bin, args };
    }
  }
  if (tool === 'tauri') {
    const bin = localPkgBin('@tauri-apps/cli', 'tauri');
    if (bin) {
      return /\.(?:[cm]?js)$/i.test(bin)
        ? { cmd: process.execPath, args: [bin, ...args] }
        : { cmd: bin, args };
    }
  }
  if (win) {
    const shim = tool === 'npm' ? 'npm.cmd' : 'npx.cmd';
    const cmdArgs = tool === 'npm' ? args : [tool, ...args];
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', shim, ...cmdArgs] };
  }
  return tool === 'npm' ? { cmd: 'npm', args } : { cmd: 'npx', args: [tool, ...args] };
}

function resolveTauriBinaryName() {
  const tauriConfPath = join(root, 'src-tauri', 'tauri.conf.json');
  if (existsSync(tauriConfPath)) {
    try {
      const conf = JSON.parse(readFileSync(tauriConfPath, 'utf8'));
      if (typeof conf.mainBinaryName === 'string' && conf.mainBinaryName.trim()) {
        return conf.mainBinaryName.trim();
      }
    } catch {
      // fall through to Cargo.toml
    }
  }

  const cargoTomlPath = join(root, 'src-tauri', 'Cargo.toml');
  if (existsSync(cargoTomlPath)) {
    try {
      const toml = readFileSync(cargoTomlPath, 'utf8');
      const binMatch = toml.match(/\[\[bin\]\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m);
      if (binMatch?.[1]) return binMatch[1].trim();
      const pkgMatch = toml.match(/\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m);
      if (pkgMatch?.[1]) return pkgMatch[1].trim();
    } catch {
      // fall through to default
    }
  }

  return 'app';
}

function pythonLauncher() {
  if (existsSync(venvPython)) {
    const ok = capture(venvPython, ['-c', 'import sys;print(sys.version_info[0])']);
    if (ok === '3') return { cmd: venvPython, pre: [], exe: venvPython };
    logWarn('Existing backend/venv appears broken (base Python missing or moved). Recreating...');
    rmSync(venvDir, { recursive: true, force: true });
  }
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

function installedTorchInfo() {
  const result = spawnSync(
    venvPython,
    ['-c', 'import torch;print(torch.__version__);print(torch.version.cuda or "")'],
    { encoding: 'utf8', shell: false },
  );
  if (result.error || result.status !== 0) return null;
  const [version = '', cuda = ''] = result.stdout.trim().split(/\r?\n/);
  return { version: version.trim(), cuda: cuda.trim() };
}

function installedPackagesMatching(pythonFilterExpr) {
  const out = capture(venvPython, [
    '-c',
    `import importlib.metadata as m; print("\\n".join(sorted({d.metadata["Name"] for d in m.distributions() if d.metadata.get("Name") and (${pythonFilterExpr})})))`,
  ]);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Setup: Environment & Accelerators
// ---------------------------------------------------------------------------

function setup(flags) {
  const explicitCuda = parseCudaFlag(flags);
  const explicitCpu = flags.includes('--cpu');
  if (explicitCuda !== null && explicitCpu) {
    fail('Cannot pass both --cuda and --cpu to setup.');
  }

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

  const uninstallInstalled = (names) => {
    const unique = [...new Set(names.filter(Boolean))];
    if (!unique.length) return;
    const cmd = hasUv ? 'uv' : venvPython;
    const args = hasUv
      ? ['pip', 'uninstall', '--python', venvPython, ...unique]
      : ['-m', 'pip', 'uninstall', '-y', ...unique];
    const res = spawnSync(cmd, args, { cwd: backend, encoding: 'utf8', shell: false });
    if (res.error || res.status !== 0) {
      const detail = (res.stderr || res.stdout || res.error?.message || '').trim();
      fail(
        `Could not uninstall [${unique.join(', ')}] (close any running Kanta backend/app processes first):\n${detail}`,
      );
    }
  };

  if (!hasUv) {
    pipInstall(['--upgrade', 'pip', 'setuptools', 'wheel']);
  }

  logStep(2, 5, 'Installing PyTorch runtime');
  const existingTorch = installedTorchInfo();
  const staleAudioPkg = installedPackagesMatching('d.metadata["Name"].lower() == "torchaudio"');
  const existingNvidiaPkgs = installedPackagesMatching(
    'd.metadata["Name"].lower().startswith("nvidia-") or d.metadata["Name"].lower() == "triton"',
  );

  if (mac) {
    if (staleAudioPkg.length) uninstallInstalled(staleAudioPkg);
    pipInstall(['torch']);
  } else if (useCuda) {
    const matchesTarget =
      existingTorch !== null &&
      Boolean(existingTorch.cuda) &&
      existingTorch.version.includes(`+${cudaTarget}`);
    if (!matchesTarget) {
      const toRemove = [
        ...(existingTorch ? ['torch'] : []),
        ...staleAudioPkg,
        ...existingNvidiaPkgs,
      ];
      if (toRemove.length) {
        console.log(`  Removing mismatched PyTorch/CUDA packages (${toRemove.length}) ...`);
        uninstallInstalled(toRemove);
      }
      console.log(`  Fetching PyTorch ${cudaTarget} wheel from ${targetMeta.torchIndex} ...`);
      pipInstall(['torch', '--index-url', targetMeta.torchIndex]);
    } else {
      if (staleAudioPkg.length) uninstallInstalled(staleAudioPkg);
      logOk(`PyTorch ${existingTorch.version} already matches ${cudaTarget}`);
    }
  } else {
    const hasCudaTorch = existingTorch !== null && Boolean(existingTorch.cuda);
    if (hasCudaTorch || existingNvidiaPkgs.length || staleAudioPkg.length) {
      const toRemove = [
        ...(hasCudaTorch ? ['torch'] : []),
        ...staleAudioPkg,
        ...existingNvidiaPkgs,
      ];
      console.log(`  Removing CUDA/unused packages (${toRemove.length}) before CPU setup ...`);
      uninstallInstalled(toRemove);
    }
    console.log('  Fetching PyTorch CPU wheel ...');
    pipInstall(['torch', '--index-url', 'https://download.pytorch.org/whl/cpu']);
  }
  logOk('PyTorch installed');

  logStep(3, 5, 'Installing application dependencies (requirements.txt)');
  pipInstall(['-r', 'requirements.txt']);
  logOk('Core dependencies installed');

  logStep(4, 5, 'Configuring optimal ONNX Runtime accelerator');
  const installedOrt = installedPackagesMatching(
    'd.metadata["Name"].lower() in ("onnxruntime", "onnxruntime-directml", "onnxruntime-gpu")',
  );
  if (installedOrt.length) {
    uninstallInstalled(installedOrt);
  }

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

  // Re-verify PyTorch after requirements.txt (e.g., onnx2torch/torchvision can overwrite torch from PyPI)
  const afterTorch = installedTorchInfo();
  if (useCuda && (!afterTorch || !afterTorch.cuda || !afterTorch.version.includes(`+${cudaTarget}`))) {
    logWarn(
      `A dependency replaced PyTorch (${afterTorch?.version || 'missing'}). Reinstalling ${cudaTarget} wheel ...`,
    );
    uninstallInstalled(['torch']);
    pipInstall(['torch', '--index-url', targetMeta.torchIndex]);
  } else if (!useCuda && !mac && (!afterTorch || afterTorch.cuda)) {
    logWarn(
      `A dependency replaced CPU PyTorch (${afterTorch?.version || 'missing'}). Reinstalling CPU wheel ...`,
    );
    const leakedNvidia = installedPackagesMatching(
      'd.metadata["Name"].lower().startswith("nvidia-") or d.metadata["Name"].lower() == "triton"',
    );
    uninstallInstalled(['torch', ...leakedNvidia]);
    pipInstall(['torch', '--index-url', 'https://download.pytorch.org/whl/cpu']);
  }

  logStep(5, 5, 'Verifying core backend imports');
  const verifyRes = spawnSync(
    venvPython,
    [
      '-c',
      'import onnxruntime, torch, audio_separator, audioread, swift_f0, librosa, soundfile, mutagen, PIL, fastapi; print("OK")',
    ],
    { cwd: backend, encoding: 'utf8', shell: false },
  );
  if (verifyRes.error || verifyRes.status !== 0 || verifyRes.stdout.trim() !== 'OK') {
    const errText = (verifyRes.stderr || verifyRes.error?.message || '').trim();
    fail(`Core Python import verification failed:\n${errText}\nRun \`npm run doctor\` to inspect.`);
  }
  logOk('Verified onnxruntime + torch (co-import), audio-separator, audioread, swift-f0, librosa, soundfile & fastapi');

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

  const tauriVerCmd = resolveNodeTool('tauri', ['--version']);
  console.log(`${c.bold}Operating System:${c.reset}`);
  console.log(`  Platform:   ${platform} (${process.arch})`);
  console.log(`  Node.js:    ${process.version}`);
  console.log(`  Tauri CLI:  ${capture(tauriVerCmd.cmd, tauriVerCmd.args) || 'not found'}`);
  console.log(`  Rust/Cargo: ${capture('cargo', ['-V']) || 'not found'}`);

  console.log(`\n${c.bold}Python & Virtual Environment:${c.reset}`);
  if (!existsSync(venvPython)) {
    logWarn('backend/venv does not exist. Run `npm run setup` to initialize it.');
    return;
  }
  const pyVer = capture(venvPython, ['-c', 'import sys;print(sys.version.split()[0])']);
  console.log(`  Python:     ${pyVer} (${venvPython})`);

  const pkgProbe = capture(venvPython, [
    '-c',
    'import importlib.metadata as m\nfor p in ("audio-separator", "audioread", "swift-f0", "librosa", "soundfile"):\n try: print(f"{p} {m.version(p)}")\n except m.PackageNotFoundError: print(f"{p} MISSING")',
  ]);
  if (pkgProbe) {
    const items = pkgProbe.split(/\r?\n/);
    const hasMissing = items.some((line) => line.endsWith('MISSING'));
    console.log(`  Audio pkgs: ${hasMissing ? c.yellow : c.green}${items.join(', ')}${c.reset}`);
  }

  console.log(`\n${c.bold}PyTorch & Accelerators:${c.reset}`);
  const torchProbe = spawnSync(
    venvPython,
    [
      '-c',
      'import onnxruntime as o, torch;print(torch.__version__);print(torch.cuda.is_available());print(torch.version.cuda or "none");print(torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none");print(o.__version__);print(",".join(o.get_available_providers()))',
    ],
    { encoding: 'utf8', shell: false },
  );
  if (torchProbe.error || torchProbe.status !== 0) {
    fail(
      `Could not co-import onnxruntime + torch from backend/venv:\n${(torchProbe.stderr || torchProbe.error?.message || '').trim()}`,
    );
  }
  const [tVer, tCudaAvail, tCudaVer, tGpuName, oVer, oProviders] = torchProbe.stdout
    .trim()
    .split(/\r?\n/);
  console.log(`  PyTorch:    ${tVer}`);
  console.log(
    `  CUDA build: ${tCudaVer} (available: ${tCudaAvail === 'True' ? c.green + 'yes' : c.yellow + 'no'}${c.reset})`,
  );
  if (tCudaAvail === 'True') {
    console.log(`  Active GPU: ${c.green}${tGpuName}${c.reset}`);
  }

  console.log(`\n${c.bold}ONNX Runtime:${c.reset}`);
  console.log(`  Version:    ${oVer}`);
  console.log(`  Providers:  ${c.cyan}${oProviders}${c.reset}`);

  const torchIsCuda = tCudaVer !== 'none';
  const ortIsCuda = oProviders.includes('CUDAExecutionProvider');
  if (torchIsCuda !== ortIsCuda) {
    logWarn(
      `Accelerator mismatch: PyTorch is ${torchIsCuda ? 'CUDA' : 'CPU'}, ONNX Runtime is ${ortIsCuda ? 'CUDA' : 'CPU/DirectML'}. Run \`npm run setup:cuda\` or \`npm run setup:cpu\`.`,
    );
  }

  console.log(`\n${c.bold}FFmpeg:${c.reset}`);
  const ffProbe = capture(
    venvPython,
    [
      '-c',
      'from app.services.paths import ffmpeg_path;import shutil;p=ffmpeg_path();print(p);print(shutil.which(p) is not None or __import__("pathlib").Path(p).is_file())',
    ],
    { cwd: backend },
  );
  if (ffProbe) {
    const [ffPath, ffOk] = ffProbe.split(/\r?\n/);
    console.log(
      `  Path:       ${ffPath} (${ffOk === 'True' ? c.green + 'ready' : c.yellow + 'missing'}${c.reset})`,
    );
  }

  console.log(`\n${c.bold}Model Directory:${c.reset}`);
  const modelProbe = capture(
    venvPython,
    ['-c', 'from app.services.settings import get_model_dir;print(get_model_dir())'],
    { cwd: backend },
  );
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
  const attach = (stream, isErr) => {
    if (!stream) return;
    let pending = '';
    const out = isErr ? process.stderr : process.stdout;
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.includes('\r') ? raw.slice(raw.lastIndexOf('\r') + 1) : raw;
        if (line.length > 0) {
          out.write(`${color}${prefix}${c.reset} ${line}\n`);
        }
      }
    });
    stream.on('end', () => {
      const tail = pending.includes('\r') ? pending.slice(pending.lastIndexOf('\r') + 1) : pending;
      if (tail.trim().length > 0) {
        out.write(`${color}${prefix}${c.reset} ${tail}\n`);
      }
      pending = '';
    });
  };
  attach(child.stdout, false);
  attach(child.stderr, true);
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

function startBackendChild(args = ['--reload'], { inheritStdio = false } = {}) {
  requireVenv();
  return spawn(venvPython, ['-u', 'run_server.py', ...args], {
    cwd: backend,
    stdio: inheritStdio ? 'inherit' : ['inherit', 'pipe', 'pipe'],
    detached: !win,
    env: { ...process.env, PYTHONUNBUFFERED: '1', FORCE_COLOR: '1' },
  });
}

function runBackendStandalone(args = []) {
  console.log(`\n${c.bold}=== Starting Kanta Backend (FastAPI :8004) ===${c.reset}\n`);
  const api = startBackendChild(args, { inheritStdio: true });
  let cleaned = false;
  const cleanUp = () => {
    if (cleaned) return;
    cleaned = true;
    killProcessTree(api);
  };
  process.on('SIGINT', () => { cleanUp(); process.exit(0); });
  process.on('SIGTERM', () => { cleanUp(); process.exit(0); });
  process.on('exit', cleanUp);
  api.on('exit', (code) => {
    cleaned = true;
    process.exit(code ?? 0);
  });
}

function ensureRemoteBuilt(force = false) {
  const remoteIndex = join(root, 'dist', 'remote', 'browser', 'index.html');
  if (!force && existsSync(remoteIndex)) return;
  console.log('Building Party Remote mobile web bundle ...');
  const buildRemoteCmd = resolveNodeTool('npm', ['run', 'build:remote']);
  run(buildRemoteCmd.cmd, buildRemoteCmd.args, { cwd: root });
  logOk('Party Remote mobile bundle ready');
}

function runDevWeb() {
  ensureRemoteBuilt(false);
  console.log(`\n${c.bold}=== Starting Kanta Web Dev (FastAPI :8004 + Angular :4200) ===${c.reset}\n`);
  const api = startBackendChild(['--reload']);
  streamPrefixed(api, '[API]', c.cyan);

  const ngCmd = resolveNodeTool('ng', ['serve']);
  const web = spawn(ngCmd.cmd, ngCmd.args, {
    cwd: root,
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: false,
    detached: !win,
    env: { ...process.env, FORCE_COLOR: '1' },
  });
  streamPrefixed(web, '[WEB]', c.magenta);

  let cleaned = false;
  const cleanUp = () => {
    if (cleaned) return;
    cleaned = true;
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
  ensureRemoteBuilt(false);
  console.log(`\n${c.bold}=== Starting Kanta Desktop Dev (FastAPI :8004 + Tauri) ===${c.reset}\n`);
  const api = startBackendChild(['--reload']);
  streamPrefixed(api, '[API]', c.cyan);

  const tauriCmd = resolveNodeTool('tauri', ['dev']);
  const app = spawn(tauriCmd.cmd, tauriCmd.args, {
    cwd: root,
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: false,
    detached: !win,
    env: { ...process.env, FORCE_COLOR: '1' },
  });
  streamPrefixed(app, '[APP]', c.magenta);

  let cleaned = false;
  const cleanUp = () => {
    if (cleaned) return;
    cleaned = true;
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

function requireCudaTorch(expectedTarget) {
  const info = installedTorchInfo();
  if (!info) {
    fail('Could not import PyTorch from backend/venv. Run `npm run setup:cuda` first.');
  }
  if (!info.cuda) {
    fail(`backend/venv has a CPU-only PyTorch (${info.version}). Run \`npm run setup:cuda\` first.`);
  }
  if (expectedTarget && !info.version.includes(`+${expectedTarget}`)) {
    logWarn(`Active PyTorch is ${info.version} (requested target label: ${expectedTarget}).`);
  }
}

function requireCpuTorch() {
  const info = installedTorchInfo();
  if (!info) {
    fail('Could not import PyTorch from backend/venv. Run `npm run setup:cpu` first.');
  }
  if (info.cuda) {
    fail(
      `backend/venv currently has CUDA PyTorch (${info.version}), which bloats the CPU build by ~400 MB and breaks \`import torch\`.\n` +
      `Run \`npm run setup:cpu\` first, then re-run your CPU build.`,
    );
  }
}

function requireWorkingOnnx(wantCuda) {
  const result = spawnSync(
    venvPython,
    ['-c', 'import onnxruntime as o;print(",".join(o.get_available_providers()))'],
    { encoding: 'utf8', shell: false },
  );
  if (result.error || result.status !== 0) {
    const fixCmd = win
      ? 'backend\\venv\\Scripts\\python -m pip install "onnxruntime-directml>=1.18"'
      : 'backend/venv/bin/python -m pip install "onnxruntime>=1.18"';
    fail(`onnxruntime in backend/venv is unreadable:\n${result.stderr || result.error?.message}\nFix it with: ${fixCmd}`);
  }
  const providers = (result.stdout || '').trim();
  if (!wantCuda && providers.includes('CUDAExecutionProvider')) {
    fail(
      `backend/venv currently has onnxruntime-gpu (${providers}), which bloats the CPU build.\n` +
      `Run \`npm run setup:cpu\` first, then re-run your CPU build.`,
    );
  }
  if (wantCuda && !providers.includes('CUDAExecutionProvider')) {
    fail(
      `backend/venv does not have CUDAExecutionProvider (${providers}).\n` +
      `Run \`npm run setup:cuda\` first, then re-run your CUDA build.`,
    );
  }
}

const usesFolderBuild = (flags) =>
  !flags.includes('--onefile') &&
  (win ||
    flags.includes('--onedir') ||
    (linux && Boolean(parseCudaFlag(flags) || flags.includes('--cuda'))));

function buildSidecar(flags = []) {
  requireVenv();
  checkSyntax();
  ensureRemoteBuilt(false);

  const explicitCuda = parseCudaFlag(flags);
  const explicitCpu = flags.includes('--cpu');
  if (explicitCuda !== null && explicitCpu) {
    fail('Cannot pass both --cuda and --cpu to sidecar build.');
  }
  const wantCuda = !explicitCpu && (explicitCuda !== null || flags.includes('--cuda'));
  const cudaTarget = explicitCuda || DEFAULT_CUDA_TARGET;

  requireWorkingOnnx(wantCuda);
  if (wantCuda) requireCudaTorch(explicitCuda);
  else requireCpuTorch();

  const folder = usesFolderBuild(flags);
  const bundleFfmpeg = flags.includes('--bundle-ffmpeg') || process.env.KANTA_BUNDLE_FFMPEG === '1';
  console.log(`\n${c.bold}=== Building Kanta Backend (${folder ? 'onedir' : 'onefile'}) ===${c.reset}`);

  const start = Date.now();
  run(venvTool('pyinstaller'), ['kanta-backend.spec', '--noconfirm', '--clean'], {
    cwd: backend,
    env: {
      ...process.env,
      KANTA_ONEFILE: folder ? '0' : '1',
      KANTA_CUDA: wantCuda ? '1' : '0',
      KANTA_CUDA_TARGET: wantCuda ? cudaTarget : 'cpu',
      KANTA_BUNDLE_FFMPEG: bundleFfmpeg ? '1' : '0',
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

function exportBundleArtifacts(destDir = buildsDir) {
  mkdirSync(destDir, { recursive: true });
  const bundleRoot = join(root, 'src-tauri', 'target', 'release', 'bundle');
  const candidates = [];
  if (win) {
    const nsisDir = join(bundleRoot, 'nsis');
    if (existsSync(nsisDir)) {
      for (const name of readdirSync(nsisDir)) {
        if (name.toLowerCase().endsWith('.exe')) candidates.push(join(nsisDir, name));
      }
    }
  } else if (mac) {
    const dmgDir = join(bundleRoot, 'dmg');
    if (existsSync(dmgDir)) {
      for (const name of readdirSync(dmgDir)) {
        if (name.toLowerCase().endsWith('.dmg')) candidates.push(join(dmgDir, name));
      }
    }
  } else if (linux) {
    for (const [sub, ext] of [
      ['deb', '.deb'],
      ['appimage', '.appimage'],
    ]) {
      const subDir = join(bundleRoot, sub);
      if (!existsSync(subDir)) continue;
      for (const name of readdirSync(subDir)) {
        if (name.toLowerCase().endsWith(ext)) candidates.push(join(subDir, name));
      }
    }
  }

  if (!candidates.length) {
    fail(`No packaged installer artifacts found under ${bundleRoot}.`);
  }

  const exported = [];
  for (const src of candidates) {
    const fileName = src.split(/[\\/]/).pop();
    const dst = join(destDir, fileName);
    copyFileSync(src, dst);
    exported.push(dst);
  }
  return exported;
}

function exportPortableArtifacts(destDir = buildsDir, variant = 'cuda') {
  mkdirSync(destDir, { recursive: true });
  const outDir = join(root, 'dist', 'portable');
  const baseName = win
    ? `kanta-windows-${variant}-portable.zip`
    : `kanta-linux-${variant}-portable.tar.gz`;
  const isArchiveFile = (name) => name === baseName || name.startsWith(`${baseName}.`);

  // Clear stale prior matching archives or split parts before copying new build output
  if (existsSync(destDir)) {
    for (const existing of readdirSync(destDir)) {
      if (isArchiveFile(existing)) {
        rmSync(join(destDir, existing), { force: true });
      }
    }
  }

  const sources = existsSync(outDir)
    ? readdirSync(outDir)
        .filter(isArchiveFile)
        .sort()
        .map((name) => join(outDir, name))
    : [];
  if (!sources.length) {
    fail(`No portable archive (${baseName}*) found under ${outDir}.`);
  }

  const exported = [];
  for (const src of sources) {
    const fileName = src.split(/[\\/]/).pop();
    const dst = join(destDir, fileName);
    copyFileSync(src, dst);
    exported.push(dst);
  }
  return exported;
}

function stageWindowsBackendResource() {
  const backendDistDir = join(backend, 'dist', 'kanta-backend');
  const distExe = join(backendDistDir, 'kanta-backend.exe');
  if (!existsSync(distExe)) {
    fail(
      `Backend onedir build not found at ${distExe}. Run \`npm run backend:build\` (or omit \`--skip-sidecar\`) first.`,
    );
  }

  const binariesDir = join(root, 'src-tauri', 'binaries');
  mkdirSync(binariesDir, { recursive: true });
  for (const name of readdirSync(binariesDir)) {
    if (name.startsWith('kanta-backend-') && name.toLowerCase().endsWith('.exe')) {
      rmSync(join(binariesDir, name), { force: true });
    }
  }

  const stagedDir = join(binariesDir, 'backend');
  rmSync(stagedDir, { recursive: true, force: true });
  cpSync(backendDistDir, stagedDir, { recursive: true });
  logOk(`Staged Windows onedir backend resource at ${stagedDir} (${formatBytes(getDirectorySize(stagedDir))})`);
}

function buildBundle(flags = []) {
  if (win && (flags.includes('--cuda') || parseCudaFlag(flags))) {
    fail('The Windows CUDA PyTorch distribution exceeds NSIS installer limits. Use `npm run app:build:cuda:zip` for the portable package.');
  }

  const config = BUNDLE_CONFIG[platform];
  if (!config) fail(`No bundle configuration for platform: ${platform}`);

  logStep(1, 3, 'Pre-validating and building Angular frontend');
  const buildCmd = resolveNodeTool('npm', ['run', 'build']);
  run(buildCmd.cmd, buildCmd.args, { cwd: root });

  const useWinFolderResource = win && !flags.includes('--onefile');
  if (!flags.includes('--skip-sidecar')) {
    logStep(2, 3, 'Building backend sidecar');
    buildSidecar(flags);
    if (useWinFolderResource) {
      stageWindowsBackendResource();
    }
  } else {
    logStep(2, 3, 'Reusing existing backend sidecar (--skip-sidecar)');
    if (useWinFolderResource && !existsSync(join(root, 'src-tauri', 'binaries', 'backend', 'kanta-backend.exe'))) {
      stageWindowsBackendResource();
    }
  }

  logStep(3, 3, 'Packaging Tauri native bundle');
  const tauriBuildCmd = resolveNodeTool('tauri', ['build', '--config', `src-tauri/${config}`]);
  run(tauriBuildCmd.cmd, tauriBuildCmd.args, { cwd: root });

  if (!flags.includes('--no-export')) {
    const exported = exportBundleArtifacts(buildsDir);
    for (const dst of exported) {
      logOk(`Exported ${dst} (${formatBytes(statSync(dst).size)})`);
    }
  }
  logOk('Bundle build complete');
}

function buildPortable(flags = []) {
  const explicitCpu = flags.includes('--cpu');
  const explicitCuda = parseCudaFlag(flags);
  if (explicitCuda !== null && explicitCpu) {
    fail('Cannot pass both --cuda and --cpu to portable build.');
  }
  const wantCuda = !explicitCpu;
  const sidecarFlags = wantCuda
    ? ['--onedir', ...(explicitCuda || flags.includes('--cuda') ? flags : ['--cuda', ...flags])]
    : ['--onedir', ...flags];
  const backendDistDir = join(backend, 'dist', 'kanta-backend');

  logStep(1, 4, 'Pre-validating Angular frontend');
  const buildCmd = resolveNodeTool('npm', ['run', 'build']);
  run(buildCmd.cmd, buildCmd.args, { cwd: root });

  if (!flags.includes('--skip-sidecar')) {
    logStep(2, 4, 'Building backend distribution directory');
    buildSidecar(sidecarFlags);
  } else {
    logStep(2, 4, 'Reusing existing backend distribution directory (--skip-sidecar)');
    if (!existsSync(backendDistDir)) {
      fail(`Backend distribution directory not found at ${backendDistDir}. Re-run without --skip-sidecar.`);
    }
  }

  logStep(3, 4, 'Building Tauri application executable (--no-bundle)');
  const tauriBuildCmd = resolveNodeTool('tauri', ['build', '--no-bundle']);
  run(tauriBuildCmd.cmd, tauriBuildCmd.args, { cwd: root });

  logStep(4, 4, 'Assembling portable directory structure');
  const stage = join(root, 'dist', 'portable', 'kanta');
  rmSync(join(root, 'dist', 'portable'), { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  const releaseDir = join(root, 'src-tauri', 'target', 'release');
  const configuredBin = resolveTauriBinaryName();
  const ext = win ? '.exe' : '';
  const releaseBin = [configuredBin, 'kanta', 'app']
    .map((name) => join(releaseDir, `${name}${ext}`))
    .find((p) => existsSync(p));
  if (!releaseBin) {
    fail(`Could not find built Tauri executable in ${releaseDir} (expected ${configuredBin}${ext}).`);
  }

  const targetBin = join(stage, `kanta${ext}`);
  copyFileSync(releaseBin, targetBin);
  cpSync(backendDistDir, join(stage, 'backend'), { recursive: true });

  const outDir = join(root, 'dist', 'portable');
  const variant = wantCuda ? 'cuda' : 'cpu';
  if (win) {
    const archiveName = `kanta-windows-${variant}-portable.zip`;
    const sevenZip = find7z();
    if (sevenZip) {
      console.log('  Compressing with 7z (1.9 GB volume split for GitHub release assets) ...');
      run(sevenZip, ['a', '-tzip', '-v1900m', archiveName, 'kanta'], { cwd: outDir });
    } else {
      logWarn('7-Zip not found; falling back to Windows tar (creates a single unsplit zip).');
      run('tar', ['-a', '-c', '-f', archiveName, 'kanta'], { cwd: outDir });
    }
  } else {
    const archiveName = `kanta-linux-${variant}-portable.tar.gz`;
    console.log('  Compressing with tar (gzip) ...');
    run('tar', ['-czf', archiveName, 'kanta'], { cwd: outDir });
  }

  if (!flags.includes('--no-export')) {
    const exported = exportPortableArtifacts(buildsDir, variant);
    for (const dst of exported) {
      logOk(`Exported ${dst} (${formatBytes(statSync(dst).size)})`);
    }
  }
  logOk(`Portable distribution packaged in ${outDir}`);
}

function release(flags = []) {
  const explicitCpu = flags.includes('--cpu');
  const explicitCuda = parseCudaFlag(flags);
  const wantExplicitCuda = explicitCuda !== null || flags.includes('--cuda');
  if (explicitCpu && wantExplicitCuda) {
    fail('Pass either `--cpu`, `--cuda[=...]`, or neither to build both CPU and CUDA releases.');
  }

  const runCpu = explicitCpu || (!explicitCpu && !wantExplicitCuda);
  const runCuda = wantExplicitCuda || (!explicitCpu && !wantExplicitCuda);
  const cudaTarget = explicitCuda || DEFAULT_CUDA_TARGET;
  const extraBuildFlags = flags.includes('--bundle-ffmpeg') ? ['--bundle-ffmpeg'] : [];

  console.log(`\n${c.bold}=== Kanta Release Pipeline ===${c.reset}`);
  console.log(`  Output folder: ${buildsDir}`);
  if (runCpu && runCuda) {
    console.log(`  Targets:       CPU installer (.exe) + CUDA (${cudaTarget}) portable archive`);
  } else if (runCpu) {
    console.log('  Target:        CPU installer (.exe)');
  } else {
    console.log(`  Target:        CUDA (${cudaTarget}) portable archive`);
  }

  if (runCpu) {
    console.log(`\n${c.bold}${c.cyan}>>> Phase: CPU Release Build${c.reset}`);
    clean();
    setup(['--cpu']);
    buildBundle(extraBuildFlags);
  }

  if (runCuda) {
    console.log(`\n${c.bold}${c.cyan}>>> Phase: CUDA (${cudaTarget}) Release Build${c.reset}`);
    clean();
    setup([`--cuda=${cudaTarget}`]);
    if (win) {
      buildPortable([`--cuda=${cudaTarget}`, ...extraBuildFlags]);
    } else {
      buildBundle([`--cuda=${cudaTarget}`, ...extraBuildFlags]);
    }
  }

  console.log(`\n${c.bold}${c.cyan}>>> Final Cleanup${c.reset}`);
  clean();

  const finalFiles = existsSync(buildsDir)
    ? readdirSync(buildsDir)
        .filter((name) => {
          const low = name.toLowerCase();
          return (
            low.endsWith('.exe') ||
            low.endsWith('.zip') ||
            /\.zip\.\d+$/.test(low) ||
            low.endsWith('.tar.gz') ||
            low.endsWith('.dmg') ||
            low.endsWith('.deb') ||
            low.endsWith('.appimage')
          );
        })
        .sort()
    : [];
  console.log(`\n${c.green}${c.bold}✔ Release artifacts ready in ${buildsDir}:${c.reset}`);
  for (const name of finalFiles) {
    const full = join(buildsDir, name);
    console.log(`  - ${name} (${formatBytes(statSync(full).size)})`);
  }
}

function clean(flags = []) {
  const configuredBin = resolveTauriBinaryName();
  const targets = [
    join(backend, 'build'),
    join(backend, 'dist'),
    join(root, 'dist'),
    join(root, 'src-tauri', 'target', 'release', 'bundle'),
    join(root, 'src-tauri', 'target', 'release', 'nsis'),
    join(root, 'src-tauri', 'target', 'release', `${configuredBin}${win ? '.exe' : ''}`),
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
  for (const target of [...new Set(targets)]) {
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
  backend: () => runBackendStandalone(rest),
  web: runDevWeb,
  dev: runDevDesktop,
  sidecar: () => buildSidecar(rest),
  bundle: () => buildBundle(rest),
  portable: () => buildPortable(rest),
  release: () => release(rest),
  clean: () => clean(rest),
  fetch: () => fetchAssets(rest),
};

if (!command || command === '--help' || command === '-h') {
  console.log(`
${c.bold}Kanta CLI Management Tool${c.reset}

${c.bold}Development:${c.reset}
  npm run setup                     Setup backend/venv (auto-detects NVIDIA CUDA)
  npm run setup:cuda                Setup backend with CUDA 13.2 (default)
  node scripts/kanta.mjs setup --cuda=cu134|cu130|cu128|cu126
  npm run setup:cpu                 Setup backend for CPU/DirectML only
  npm run doctor                    Diagnostic health check of GPU, Torch, ONNX, FFmpeg & Rust
  npm run backend:check             Fast syntax/import check across backend/app
  npm run dev:web                   Concurrent FastAPI (:8004) + Angular (:4200) browser dev
  npm run dev:all                   Concurrent FastAPI (:8004) + Tauri desktop app dev
  npm run dev:backend               Run standalone FastAPI backend

${c.bold}Packaging:${c.reset}
  npm run backend:build             Compile PyInstaller CPU/DirectML backend (onedir on Windows)
  npm run backend:build:cuda        Compile PyInstaller CUDA onedir distribution
  npm run app:build                 Build native Tauri installer (NSIS / deb / app) & copy to /builds
  npm run app:build:cuda:zip        Build portable CUDA archive & copy to /builds
  npm run release                   Clean, build CPU installer + CUDA portable archive into /builds, then clean
  npm run release:cpu               Clean, setup CPU, build CPU installer into /builds, then clean
  npm run release:cuda              Clean, setup CUDA, build CUDA portable archive into /builds, then clean
  npm run clean                     Remove build artifacts (keeps /builds and backend/venv)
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