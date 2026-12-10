"""Native OS folder/file selection dialogs and cross-platform 'Open folder in file manager'."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any, Optional

from app.services.core.paths import subprocess_kwargs

_TIMEOUT_SECONDS = 600


class DialogUnavailable(RuntimeError):
    pass


def _run(command: list[str]) -> Optional[str]:
    result = subprocess.run(
        command, capture_output=True, text=True, timeout=_TIMEOUT_SECONDS, **subprocess_kwargs()
    )
    if result.returncode != 0:
        return None
    path = result.stdout.strip()
    return path or None


def pick_folder(title: str = "Select folder", start: str = "") -> Optional[str]:
    """Return the chosen folder, or None when the user cancels."""
    if sys.platform == "win32":
        script = (
            "Add-Type -AssemblyName System.Windows.Forms;"
            "$d = New-Object System.Windows.Forms.FolderBrowserDialog;"
            f"$d.Description = '{title.replace(chr(39), '')}';"
            + (f"$d.SelectedPath = '{start.replace(chr(39), '')}';" if start else "")
            + "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }"
        )
        return _run(["powershell", "-NoProfile", "-STA", "-Command", script])
    if sys.platform == "darwin":
        script = f'POSIX path of (choose folder with prompt "{title.replace(chr(34), "")}")'
        path = _run(["osascript", "-e", script])
        return path.rstrip("/") or "/" if path else None
    if shutil.which("zenity"):
        command = ["zenity", "--file-selection", "--directory", f"--title={title}"]
        if start:
            command.append(f"--filename={start.rstrip('/')}/")
        return _run(command)
    if shutil.which("kdialog"):
        return _run(["kdialog", "--getexistingdirectory", start or ".", "--title", title])
    raise DialogUnavailable("No native folder dialog is available on this system.")


def pick_file(
    title: str = "Select file",
    start: str = "",
    filters: Optional[list[dict[str, Any]]] = None,
) -> Optional[str]:
    """Return a chosen file path, or None when cancelled."""
    if sys.platform == "win32":
        filter_parts: list[str] = []
        for f in filters or ():
            name = str(f.get("name") or "Files").replace("'", "").replace("|", "")
            exts = [str(e).lstrip(".").strip() for e in (f.get("extensions") or ()) if str(e).strip()]
            if exts:
                pattern = ";".join(f"*.{e}" for e in exts)
                filter_parts.append(f"{name}|{pattern}")
        filter_parts.append("All files|*.*")
        filter_str = "|".join(filter_parts)
        initial_dir = start.replace("'", "") if start and Path(start).is_dir() else (
            str(Path(start).parent).replace("'", "") if start else ""
        )
        script = (
            "Add-Type -AssemblyName System.Windows.Forms;"
            "$d = New-Object System.Windows.Forms.OpenFileDialog;"
            f"$d.Title = '{title.replace(chr(39), '')}';"
            f"$d.Filter = '{filter_str}';"
            + (f"$d.InitialDirectory = '{initial_dir}';" if initial_dir else "")
            + "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.FileName }"
        )
        return _run(["powershell", "-NoProfile", "-STA", "-Command", script])
    if sys.platform == "darwin":
        script = f'POSIX path of (choose file with prompt "{title.replace(chr(34), "")}")'
        return _run(["osascript", "-e", script])
    if shutil.which("zenity"):
        command = ["zenity", "--file-selection", f"--title={title}"]
        if start:
            command.append(f"--filename={start}")
        return _run(command)
    if shutil.which("kdialog"):
        return _run(["kdialog", "--getopenfilename", start or ".", "--title", title])
    raise DialogUnavailable("No native file dialog is available on this system.")


def open_folder(path: Path) -> None:
    """Open a directory in the host OS file manager (Explorer / Finder / xdg-open / WSL2 Explorer)."""
    resolved = path.expanduser().resolve()
    target = resolved if resolved.is_dir() else resolved.parent
    if not target.is_dir():
        raise FileNotFoundError(f"Folder not found: {target}")

    if sys.platform == "win32":
        os.startfile(str(target))  # type: ignore[attr-defined]
        return

    if sys.platform == "darwin":
        subprocess.Popen(["open", str(target)])
        return

    # WSL2 support: open directly in Windows File Explorer when explorer.exe + wslpath are available.
    if shutil.which("wslpath") and shutil.which("explorer.exe"):
        try:
            win_path = subprocess.run(
                ["wslpath", "-w", str(target)],
                capture_output=True,
                text=True,
                check=True,
                timeout=5,
            ).stdout.strip()
            if win_path:
                subprocess.Popen(["explorer.exe", win_path])
                return
        except Exception:
            pass

    opener = shutil.which("xdg-open")
    if opener:
        subprocess.Popen([opener, str(target)])
        return

    raise RuntimeError("No file manager opener is available on this system.")