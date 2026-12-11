# PyInstaller spec for the Kanta backend sidecar.
#
#   cd backend
#   pyinstaller kanta-backend.spec --noconfirm --clean
#
# Environment flags (normally set by frontend/scripts/kanta.mjs):
#   KANTA_ONEFILE=1        single executable (default: 0 one-folder for fast CUDA startup)
#   KANTA_CUDA=1           bundle CUDA / cuDNN / onnxruntime-gpu providers
#   KANTA_CUDA_TARGET=...  informational label (e.g. cu132, cu128)
#   KANTA_BUNDLE_FFMPEG=1  bundle binaries from backend/vendor/
import importlib.util
import os
import sys
import tempfile
from pathlib import Path

from PyInstaller.utils.hooks import (
    collect_all,
    collect_data_files,
    collect_dynamic_libs,
    collect_submodules,
)

ROOT = Path(SPECPATH)
ONEFILE = os.environ.get("KANTA_ONEFILE") == "1"
CUDA = os.environ.get("KANTA_CUDA") == "1"
CUDA_TARGET = os.environ.get("KANTA_CUDA_TARGET", "cu132" if CUDA else "cpu")
STRIP = sys.platform != "win32"

print(
    f"[kanta-backend.spec] layout={'onefile' if ONEFILE else 'onedir'} | "
    f"cuda={'on (' + CUDA_TARGET + ')' if CUDA else 'off'} | strip={STRIP}"
)

# Guard against building a hybrid CPU/CUDA binary that bloats the exe and crashes `import torch`.
import onnxruntime as _ort
import torch as _torch

_installed_cuda = getattr(_torch.version, "cuda", None)
if CUDA and not _installed_cuda:
    raise RuntimeError(
        f"KANTA_CUDA=1 requested, but active venv has CPU-only torch {_torch.__version__}. "
        "Run `npm run setup:cuda` first."
    )
if not CUDA and _installed_cuda:
    raise RuntimeError(
        f"KANTA_CUDA=0 (CPU build) requested, but active venv has CUDA torch {_torch.__version__} "
        f"(CUDA {_installed_cuda}). Leaving CUDA torch in a CPU build bloats the exe by ~400 MB "
        "and crashes `import torch` when CUDA DLLs are stripped. Run `npm run setup:cpu` first."
    )
_ort_providers = _ort.get_available_providers()
if not CUDA and "CUDAExecutionProvider" in _ort_providers:
    raise RuntimeError(
        f"KANTA_CUDA=0 (CPU build) requested, but active venv has onnxruntime-gpu ({_ort_providers}). "
        "Run `npm run setup:cpu` first."
    )

# Runtime hook executed by PyInstaller before run_server.py starts:
# 1. Registers all frozen DLL directories with Windows LoadLibrary (`os.add_dll_directory`).
# 2. If `KANTA_DEBUG_TORCH=1` is set in the environment, prints the exact first `import torch`
#    result or full traceback to stderr so startup `try/except` blocks cannot mask it.
RTHOOK_SOURCE = r'''
import os
import sys
import traceback
from pathlib import Path

_meipass = getattr(sys, "_MEIPASS", None)
if _meipass:
    _base = Path(_meipass)
    _dll_dirs = [
        _base,
        _base / "torch" / "lib",
        _base / "onnxruntime" / "capi",
    ]
    _nvidia = _base / "nvidia"
    if _nvidia.is_dir():
        for _sub in list(_nvidia.rglob("bin")) + list(_nvidia.rglob("lib")):
            if _sub.is_dir():
                _dll_dirs.append(_sub)

    _seen = set()
    _path_entries = []
    for _d in _dll_dirs:
        if _d.is_dir():
            _s = str(_d)
            if _s not in _seen:
                _seen.add(_s)
                _path_entries.append(_s)
                if hasattr(os, "add_dll_directory"):
                    try:
                        os.add_dll_directory(_s)
                    except OSError:
                        pass
    if _path_entries:
        os.environ["PATH"] = (
            os.pathsep.join(_path_entries) + os.pathsep + os.environ.get("PATH", "")
        )

if os.environ.get("KANTA_DEBUG_TORCH") == "1":
    print(f"[kanta-rthook] _MEIPASS={_meipass}", file=sys.stderr, flush=True)
    try:
        import torch

        print(
            f"[kanta-rthook] torch={torch.__version__} cuda={torch.version.cuda} "
            f"avail={torch.cuda.is_available()}",
            file=sys.stderr,
            flush=True,
        )
    except Exception:
        print("[kanta-rthook] FIRST `import torch` FAILED:", file=sys.stderr, flush=True)
        traceback.print_exc()
        sys.stderr.flush()
'''

rthook_file = Path(tempfile.gettempdir()) / "pyi_rth_kanta_torch.py"
rthook_file.write_text(RTHOOK_SOURCE, encoding="utf-8")

EXCLUDES = [
    "tkinter",
    "matplotlib",
    "IPython",
    "pytest",
    "notebook",
    "jupyter",
    "torchvision",
    "tensorboard",
    "torch.utils.tensorboard",
    "caffe2",
    "pandas.tests",
    "numpy.tests",
    "scipy.tests",
    "sklearn.tests",
    "numba.tests",
    "Cython",
    "pip",
    "wheel",
]
if not CUDA:
    EXCLUDES += ["nvidia", "triton"]

DROP_BINARIES = (
    ()
    if CUDA
    else (
        "libonnxruntime_providers_cuda",
        "libonnxruntime_providers_tensorrt",
        "onnxruntime_providers_cuda",
        "onnxruntime_providers_tensorrt",
        "torch_cuda",
        "c10_cuda",
        "caffe2_nvrtc",
        "libcudart",
        "libcudnn",
        "libcublas",
        "libcufft",
        "libcusparse",
        "libcurand",
        "libcusolver",
        "libnvjitlink",
        "libnvrtc",
        "libcupti",
        "cudart64_",
        "cudnn",
        "cublas",
        "cufft",
        "cusparse",
        "curand",
        "cusolver",
        "nvjitlink",
        "nvrtc",
        "cupti",
    )
)

REQUIRED_PACKAGES = (
    "audio_separator",
    "audioread",
    "swift_f0",
    "onnxruntime",
    "librosa",
    "soundfile",
    "mutagen",
    "PIL",
)
OPTIONAL_PACKAGES = ("aifc", "sunau") if sys.version_info >= (3, 13) else ()

datas, binaries, hiddenimports = [], [], []

# Explicitly collect torch DLLs and package data so PyTorch 2.15's torch/lib is always complete.
binaries += collect_dynamic_libs("torch")
datas += collect_data_files("torch")

for package in REQUIRED_PACKAGES:
    try:
        pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
    except Exception as exc:
        raise RuntimeError(f"Failed to collect required package '{package}': {exc}") from exc
    datas += pkg_datas
    binaries += pkg_binaries
    hiddenimports += pkg_hidden

for package in OPTIONAL_PACKAGES:
    if importlib.util.find_spec(package) is None:
        continue
    try:
        pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
        datas += pkg_datas
        binaries += pkg_binaries
        hiddenimports += pkg_hidden
    except Exception as exc:
        print(f"[kanta-backend.spec] warning: optional package '{package}' skipped: {exc}")

if CUDA:
    # Flatten PEP 420 `nvidia` runtime libraries directly into `.` (_internal/),
    # skipping any DLL filename already collected from torch/lib to avoid duplicate/mismatched copies.
    collected_nvidia = 0
    seen_names: set[str] = {
        Path(src).name.lower() if sys.platform == "win32" else Path(src).name
        for src, _ in binaries
    }
    try:
        import nvidia  # type: ignore[import-not-found]

        lib_patterns = ("*.dll",) if sys.platform == "win32" else ("*.so", "*.so.*")
        for ns_root in getattr(nvidia, "__path__", []):
            base = Path(ns_root)
            if not base.is_dir():
                continue
            for pattern in lib_patterns:
                for lib_file in sorted(base.rglob(pattern)):
                    if not lib_file.is_file():
                        continue
                    key = lib_file.name.lower() if sys.platform == "win32" else lib_file.name
                    if key in seen_names:
                        continue
                    seen_names.add(key)
                    binaries.append((str(lib_file), "."))
                    collected_nvidia += 1
    except Exception as exc:
        print(f"[kanta-backend.spec] info: nvidia namespace scan skipped ({exc}); relying on torch/lib")
    print(f"[kanta-backend.spec] collected {collected_nvidia} NVIDIA namespace runtime libraries")

hiddenimports += collect_submodules("uvicorn") + collect_submodules("app")
hiddenimports += [
    "multipart",
    "python_multipart",
    "email.mime.multipart",
    "anyio._backends._asyncio",
]

vendor = ROOT / "vendor"
if os.environ.get("KANTA_BUNDLE_FFMPEG") == "1" and vendor.is_dir():
    for tool in vendor.iterdir():
        if tool.is_file():
            binaries.append((str(tool), "."))

models_dir = ROOT / "models"
if models_dir.is_dir():
    for yaml_file in sorted(models_dir.glob("*.yaml")):
        datas.append((str(yaml_file), "models"))

default_settings_file = ROOT / "app" / "default_settings.json"
if default_settings_file.is_file():
    datas.append((str(default_settings_file), "app"))

remote_web_dir = ROOT.parent / "frontend" / "dist" / "remote" / "browser"
if (remote_web_dir / "index.html").is_file():
    bundled_remote = 0
    for asset in sorted(remote_web_dir.rglob("*")):
        if not asset.is_file():
            continue
        rel_parent = asset.relative_to(remote_web_dir).parent
        dest_dir = "remote_web" if str(rel_parent) == "." else f"remote_web/{rel_parent.as_posix()}"
        datas.append((str(asset), dest_dir))
        bundled_remote += 1
    print(f"[kanta-backend.spec] bundled {bundled_remote} mobile Party Remote asset(s) into remote_web/")
else:
    print("[kanta-backend.spec] warning: frontend/dist/remote/browser not found; run `npm run build:remote` first")

a = Analysis(
    ["run_server.py"],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    runtime_hooks=[str(rthook_file)],
    excludes=EXCLUDES,
    module_collection_mode={"torch": "pyz+py"},
)

a.datas = [
    d
    for d in a.datas
    if not any(m in d[0].replace("\\", "/") for m in ("/tests/", "/testing/_internal/"))
]
if DROP_BINARIES:
    a.binaries = [
        b
        for b in a.binaries
        if not b[0].lower().replace("\\", "/").split("/")[-1].startswith(DROP_BINARIES)
    ]

sized_bins = []
for dest, src, *_ in a.binaries:
    try:
        sized_bins.append((Path(src).stat().st_size, dest))
    except OSError:
        pass
sized_bins.sort(reverse=True)
total_bin_mb = sum(sz for sz, _ in sized_bins) / (1024 * 1024)
print(f"[kanta-backend.spec] total binaries: {total_bin_mb:.1f} MB uncompressed ({len(a.binaries)} files)")
for sz, dest in sized_bins[:12]:
    print(f"  {sz / (1024 * 1024):7.1f} MB  {dest}")

pyz = PYZ(a.pure)

if ONEFILE:
    exe = EXE(
        pyz,
        a.scripts,
        a.binaries,
        a.datas,
        [],
        name="kanta-backend",
        console=True,
        upx=False,
        strip=STRIP,
    )
else:
    exe = EXE(
        pyz,
        a.scripts,
        [],
        exclude_binaries=True,
        name="kanta-backend",
        console=True,
        upx=False,
        strip=STRIP,
    )
    coll = COLLECT(
        exe,
        a.binaries,
        a.datas,
        name="kanta-backend",
        upx=False,
        strip=STRIP,
    )