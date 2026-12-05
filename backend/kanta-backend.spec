# PyInstaller spec for the Kanta backend sidecar.
#
#   cd backend
#   pyinstaller kanta-backend.spec --noconfirm
#
# Environment flags (normally set by frontend/scripts/kanta.mjs):
#   KANTA_ONEFILE=1        single executable (default: 0 one-folder for fast CUDA startup)
#   KANTA_CUDA=1           bundle CUDA / cuDNN / onnxruntime-gpu providers
#   KANTA_CUDA_TARGET=...  informational label (e.g. cu132, cu128)
#   KANTA_BUNDLE_FFMPEG=1  bundle binaries from backend/vendor/
import importlib.util
import os
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = Path(SPECPATH)
ONEFILE = os.environ.get("KANTA_ONEFILE") == "1"
CUDA = os.environ.get("KANTA_CUDA") == "1"
CUDA_TARGET = os.environ.get("KANTA_CUDA_TARGET", "cu132" if CUDA else "cpu")
STRIP = sys.platform != "win32"

print(
    f"[kanta-backend.spec] layout={'onefile' if ONEFILE else 'onedir'} | "
    f"cuda={'on (' + CUDA_TARGET + ')' if CUDA else 'off'} | strip={STRIP}"
)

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
    "torch.testing._internal",
    "pandas.tests",
    "numpy.tests",
    "scipy.tests",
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
        "libcudart",
        "libcudnn",
        "libcublas",
        "libcufft",
        "libcusparse",
        "libcurand",
        "libcusolver",
        "libnvjitlink",
        "libnvrtc",
        "cudart64_",
        "cudnn",
        "cublas",
        "cufft",
        "cusparse",
        "curand",
        "cusolver",
        "nvjitlink",
        "nvrtc",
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
OPTIONAL_PACKAGES = (
    ("aifc", "sunau") if sys.version_info >= (3, 13) else ()
)

datas, binaries, hiddenimports = [], [], []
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
    # Walk the PEP 420 `nvidia` namespace package directly so CUDA 12/13 & cuDNN 9 libs
    # are collected reliably on both Windows (.dll) and Linux (.so*) for portable runs.
    try:
        import nvidia  # type: ignore[import-not-found]

        lib_patterns = ("*.dll",) if sys.platform == "win32" else ("*.so", "*.so.*")
        seen_nvidia: set[tuple[str, str]] = set()
        for ns_root in getattr(nvidia, "__path__", []):
            base = Path(ns_root)
            if not base.is_dir():
                continue
            for pattern in lib_patterns:
                for lib_file in base.rglob(pattern):
                    if not lib_file.is_file():
                        continue
                    rel_dir = str(Path("nvidia") / lib_file.parent.relative_to(base))
                    pair = (str(lib_file), rel_dir)
                    if pair not in seen_nvidia:
                        seen_nvidia.add(pair)
                        binaries.append(pair)
        print(f"[kanta-backend.spec] collected {len(seen_nvidia)} NVIDIA runtime libraries")
    except Exception as exc:
        print(f"[kanta-backend.spec] warning: could not scan nvidia namespace package: {exc}")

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

a = Analysis(
    ["run_server.py"],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=EXCLUDES,
)

a.datas = [
    d
    for d in a.datas
    if not any(m in d[0].replace("\\", "/") for m in ("/tests/", "/test/", "/testing/_internal/"))
]
if DROP_BINARIES:
    a.binaries = [
        b
        for b in a.binaries
        if not b[0].lower().replace("\\", "/").split("/")[-1].startswith(DROP_BINARIES)
    ]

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