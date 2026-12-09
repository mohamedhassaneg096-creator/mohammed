"""Smart local tool discovery, incremental dependency checks, and PATH/settings binding for Windows."""

from __future__ import annotations

import argparse
import importlib
import importlib.metadata
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Mapping, MutableMapping, Optional, Tuple

BASE_DIR = Path(__file__).resolve().parent.parent

REQUIRED_FONTS: Dict[str, str] = {
    "IBMPlexSansArabic-Regular.woff2": "https://cdn.jsdelivr.net/gh/IBM/plex@master/IBM-Plex-Sans-Arabic/fonts/complete/woff2/IBMPlexSansArabic-Regular.woff2",
    "IBMPlexSansArabic-Medium.woff2": "https://cdn.jsdelivr.net/gh/IBM/plex@master/IBM-Plex-Sans-Arabic/fonts/complete/woff2/IBMPlexSansArabic-Medium.woff2",
    "IBMPlexSansArabic-SemiBold.woff2": "https://cdn.jsdelivr.net/gh/IBM/plex@master/IBM-Plex-Sans-Arabic/fonts/complete/woff2/IBMPlexSansArabic-SemiBold.woff2",
    "IBMPlexSansArabic-Bold.woff2": "https://cdn.jsdelivr.net/gh/IBM/plex@master/IBM-Plex-Sans-Arabic/fonts/complete/woff2/IBMPlexSansArabic-Bold.woff2",
}

_REQ_LINE_RE = re.compile(r"^\s*([A-Za-z0-9_.\-]+)(?:\[[^\]]+\])?\s*(.*)$")

_IMPORT_ALIAS_MAP: Dict[str, str] = {
    "pillow": "PIL",
    "opencv-python-headless": "cv2",
    "opencv-python": "cv2",
    "python-multipart": "multipart",
    "fastapi": "fastapi",
    "uvicorn": "uvicorn",
    "rapidfuzz": "rapidfuzz",
    "numpy": "numpy",
}

_VERSION_CACHE: Dict[str, str] = {}


def _norm_pkg_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", (name or "").strip().lower())


def _parse_ver_tuple(ver: str) -> Tuple[int, ...]:
    nums: List[int] = []
    for part in re.split(r"[^\d]+", (ver or "").strip()):
        if part:
            nums.append(int(part))
        if len(nums) >= 4:
            break
    return tuple(nums) if nums else (0,)


def _version_satisfies(installed_ver: str, constraint: str) -> bool:
    c = (constraint or "").strip()
    if not c:
        return True
    iv = _parse_ver_tuple(installed_ver)
    # Handle comma-separated constraints like ">=1.0,<2.0"
    for clause in [x.strip() for x in c.split(",") if x.strip()]:
        if clause.startswith(">="):
            rv = _parse_ver_tuple(clause[2:])
            if iv < rv:
                return False
        elif clause.startswith("=="):
            rv = _parse_ver_tuple(clause[2:])
            if iv[: len(rv)] != rv:
                return False
        elif clause.startswith(">"):
            rv = _parse_ver_tuple(clause[1:])
            if iv <= rv:
                return False
        elif clause.startswith("<="):
            rv = _parse_ver_tuple(clause[2:])
            if iv > rv:
                return False
        elif clause.startswith("<"):
            rv = _parse_ver_tuple(clause[1:])
            if iv >= rv:
                return False
    return True


def parse_requirements_specs(requirements_path: Path) -> List[Dict[str, str]]:
    """Parse requirements.txt into structured specs while preserving full install string."""
    if not requirements_path.exists():
        return []
    specs: List[Dict[str, str]] = []
    for raw in requirements_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line or line.startswith("-"):
            continue
        m = _REQ_LINE_RE.match(line)
        if not m:
            continue
        pkg_raw = m.group(1)
        constraint = m.group(2).strip()
        specs.append({
            "name": _norm_pkg_name(pkg_raw),
            "raw_name": pkg_raw,
            "constraint": constraint,
            "spec": line,
        })
    return specs


def _get_installed_distributions_map() -> Dict[str, str]:
    installed: Dict[str, str] = {}
    try:
        for dist in importlib.metadata.distributions():
            meta_name = dist.metadata.get("Name") if dist.metadata else None
            if meta_name:
                installed[_norm_pkg_name(meta_name)] = str(dist.version or "0.0.0")
    except Exception:
        pass
    return installed


def check_python_requirements(
    requirements_path: Optional[Path] = None,
    installed_map: Optional[Mapping[str, str]] = None,
) -> Dict[str, Any]:
    """Check which packages in requirements.txt are already installed vs genuinely missing."""
    req_file = requirements_path or (BASE_DIR / "requirements.txt")
    specs = parse_requirements_specs(req_file)
    dists = dict(installed_map) if installed_map is not None else _get_installed_distributions_map()

    installed_list: List[Dict[str, str]] = []
    missing_specs: List[str] = []
    missing_names: List[str] = []

    for item in specs:
        norm = item["name"]
        constraint = item["constraint"]
        found_ver = dists.get(norm)

        # Fallback: import check if dist metadata missing (only when installed_map wasn't explicitly injected)
        if found_ver is None and installed_map is None:
            mod_name = _IMPORT_ALIAS_MAP.get(norm)
            if mod_name:
                try:
                    mod = importlib.import_module(mod_name)
                    found_ver = str(getattr(mod, "__version__", "") or "999.0.0")
                except Exception:
                    found_ver = None

        if found_ver is not None and _version_satisfies(found_ver, constraint):
            installed_list.append({
                "name": item["raw_name"],
                "version": found_ver,
                "spec": item["spec"],
            })
        else:
            missing_specs.append(item["spec"])
            missing_names.append(item["raw_name"])

    return {
        "total": len(specs),
        "installed": installed_list,
        "missing": missing_specs,
        "missing_names": missing_names,
        "satisfied": len(missing_specs) == 0,
    }


def _dedupe_paths(paths: List[Path]) -> List[Path]:
    seen = set()
    out: List[Path] = []
    for p in paths:
        try:
            key = os.path.normcase(str(p.resolve()))
        except Exception:
            key = os.path.normcase(str(p))
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def _bounded_glob_dirs(root: Path, patterns: Tuple[str, ...], max_matches: int = 12) -> List[Path]:
    found: List[Path] = []
    if not root.exists() or not root.is_dir():
        return found
    for pat in patterns:
        try:
            for match in root.glob(pat):
                if match.is_dir():
                    found.append(match)
                    if len(found) >= max_matches:
                        return found
        except Exception:
            continue
    return found


def get_windows_tool_search_dirs(
    base_dir: Optional[Path] = None,
    extra_roots: Optional[List[Path]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> List[Path]:
    """Collect candidate directories where FFmpeg/FFprobe or CLI tools might already live on Windows."""
    bdir = Path(base_dir) if base_dir else BASE_DIR
    e = env if env is not None else os.environ
    dirs: List[Path] = []

    # 1. Bundled/project-local tool directories first
    dirs.extend([
        bdir / "bin",
        bdir / "tools",
        bdir / "tools" / "bin",
        bdir / "tools" / "ffmpeg" / "bin",
        bdir / "ffmpeg" / "bin",
    ])

    # 2. Caller-provided search roots
    for r in extra_roots or []:
        rp = Path(r)
        dirs.append(rp)
        dirs.append(rp / "bin")

    # 3. Current PATH entries
    path_raw = e.get("PATH") or e.get("Path") or ""
    for part in path_raw.split(os.pathsep):
        part_clean = part.strip().strip('"')
        if part_clean:
            dirs.append(Path(part_clean))

    # 4. Standard Windows installation directories & package managers
    local_app = e.get("LOCALAPPDATA") or ""
    prog_files = e.get("ProgramFiles") or e.get("PROGRAMFILES") or ""
    prog_files_x86 = e.get("ProgramFiles(x86)") or e.get("PROGRAMFILES(X86)") or ""
    user_profile = e.get("USERPROFILE") or ""
    program_data = e.get("ProgramData") or e.get("PROGRAMDATA") or ""
    system_drive = e.get("SystemDrive") or "C:"

    if system_drive and not system_drive.endswith(("\\", "/")):
        sys_root = Path(system_drive + os.sep)
    else:
        sys_root = Path(system_drive or "C:\\")

    dirs.extend([
        sys_root / "ffmpeg" / "bin",
        sys_root / "ffmpeg",
        sys_root / "tools" / "ffmpeg" / "bin",
        sys_root / "tools" / "bin",
    ])

    if prog_files:
        pf = Path(prog_files)
        dirs.extend([
            pf / "ffmpeg" / "bin",
            pf / "ffmpeg",
            pf / "FFmpeg" / "bin",
            pf / "FFmpeg",
            pf / "Shotcut",
            pf / "ImageMagick",
        ])
        dirs.extend(_bounded_glob_dirs(pf, ("ffmpeg*/bin", "FFmpeg*/bin")))

    if prog_files_x86:
        pfx = Path(prog_files_x86)
        dirs.extend([pfx / "ffmpeg" / "bin", pfx / "FFmpeg" / "bin"])

    if local_app:
        la = Path(local_app)
        dirs.extend([
            la / "Microsoft" / "WinGet" / "Links",
            la / "Programs" / "ffmpeg" / "bin",
            la / "ffmpeg" / "bin",
        ])
        winget_pkgs = la / "Microsoft" / "WinGet" / "Packages"
        dirs.extend(
            _bounded_glob_dirs(
                winget_pkgs,
                (
                    "*FFmpeg*/*/bin",
                    "*FFmpeg*/*/*/bin",
                    "Gyan.FFmpeg*/*/bin",
                    "BtbN.FFmpeg*/*/bin",
                    "*FFmpeg*",
                ),
            )
        )
        dirs.extend(_bounded_glob_dirs(la / "Programs", ("*ffmpeg*/bin", "*FFmpeg*/bin", "yt-dlp*")))

    if user_profile:
        up = Path(user_profile)
        dirs.extend([
            up / "scoop" / "shims",
            up / "scoop" / "apps" / "ffmpeg" / "current" / "bin",
            up / "ffmpeg" / "bin",
            up / "bin",
        ])
        dirs.extend(_bounded_glob_dirs(up / "Downloads", ("ffmpeg*/bin", "ffmpeg*/*/bin")))

    if program_data:
        pd = Path(program_data)
        dirs.extend([
            pd / "chocolatey" / "bin",
            pd / "chocolatey" / "lib" / "ffmpeg" / "tools" / "ffmpeg" / "bin",
        ])

    return _dedupe_paths(dirs)


def _is_candidate_exec(path: Path) -> bool:
    if not path.exists() or not path.is_file():
        return False
    if os.name == "nt":
        return True
    return os.access(path, os.X_OK) or path.suffix.lower() in (".exe", ".bat", ".cmd")


def find_tool_executable(
    tool_name: str,
    base_dir: Optional[Path] = None,
    extra_roots: Optional[List[Path]] = None,
    env: Optional[Mapping[str, str]] = None,
    configured_path: Optional[str] = None,
    preferred_dir: Optional[Path] = None,
) -> Optional[str]:
    """Locate an executable on PATH, configured path, or standard Windows install folders."""
    names = [tool_name] if tool_name.lower().endswith(".exe") else [f"{tool_name}.exe", tool_name]

    # 1. Explicitly configured path first
    if configured_path:
        cp = Path(configured_path)
        if _is_candidate_exec(cp):
            return str(cp.resolve())

    # 2. Preferred sibling folder (e.g. ffprobe next to discovered ffmpeg)
    if preferred_dir and preferred_dir.is_dir():
        for nm in names:
            cand = preferred_dir / nm
            if _is_candidate_exec(cand):
                return str(cand.resolve())

    # 3. Scan ordered search dirs
    for folder in get_windows_tool_search_dirs(base_dir=base_dir, extra_roots=extra_roots, env=env):
        if not folder.exists() or not folder.is_dir():
            continue
        for nm in names:
            cand = folder / nm
            if _is_candidate_exec(cand):
                return str(cand.resolve())

    # 4. Fallback to shutil.which on provided env PATH
    path_str = (env or os.environ).get("PATH") or (env or os.environ).get("Path")
    hit = shutil.which(tool_name, path=path_str)
    if hit:
        return str(Path(hit).resolve())
    return None


def find_python_executable(
    base_dir: Optional[Path] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Optional[str]:
    """Discover existing Python interpreter (.venv first, then system Python installations)."""
    bdir = Path(base_dir) if base_dir else BASE_DIR
    e = env if env is not None else os.environ

    candidates: List[Path] = [
        bdir / ".venv" / "Scripts" / "python.exe",
        bdir / ".venv" / "bin" / "python",
        bdir / ".venv" / "bin" / "python3",
    ]
    if sys.executable:
        candidates.append(Path(sys.executable))

    for nm in ("python", "python3"):
        hit = shutil.which(nm, path=e.get("PATH") or e.get("Path"))
        if hit:
            candidates.append(Path(hit))

    local_app = e.get("LOCALAPPDATA") or ""
    prog_files = e.get("ProgramFiles") or e.get("PROGRAMFILES") or ""
    user_profile = e.get("USERPROFILE") or ""

    if local_app:
        candidates.extend(Path(local_app).glob("Programs/Python/Python3*/python.exe"))
        candidates.extend(Path(local_app).glob("Microsoft/WindowsApps/python3*.exe"))
    if prog_files:
        candidates.extend(Path(prog_files).glob("Python3*/python.exe"))
    if user_profile:
        candidates.append(Path(user_profile) / "scoop" / "shims" / "python.exe")
        candidates.extend(Path(user_profile).glob("miniconda3/python.exe"))
        candidates.extend(Path(user_profile).glob("anaconda3/python.exe"))

    for cand in _dedupe_paths(candidates):
        if _is_candidate_exec(cand):
            return str(cand.resolve())
    return None


def find_vibe_executable(
    base_dir: Optional[Path] = None,
    env: Optional[Mapping[str, str]] = None,
    extra_roots: Optional[List[Path]] = None,
) -> Optional[str]:
    """Optionally locate companion Vibe transcription app if installed on the PC."""
    e = env if env is not None else os.environ
    roots: List[Path] = list(extra_roots or [])
    local_app = e.get("LOCALAPPDATA") or ""
    prog_files = e.get("ProgramFiles") or e.get("PROGRAMFILES") or ""
    if local_app:
        la = Path(local_app)
        roots.extend([la / "Programs" / "vibe", la / "Programs" / "Vibe", la / "vibe", la / "Vibe"])
    if prog_files:
        pf = Path(prog_files)
        roots.extend([pf / "vibe", pf / "Vibe"])
    return find_tool_executable("vibe", base_dir=base_dir, extra_roots=roots, env=e)


def check_fonts_status(web_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Check which offline Arabic font files are already cached in web/fonts/."""
    wdir = Path(web_dir) if web_dir else (BASE_DIR / "web")
    fdir = wdir / "fonts"
    present: List[str] = []
    missing: Dict[str, str] = {}
    for fname, url in REQUIRED_FONTS.items():
        fpath = fdir / fname
        if fpath.exists() and fpath.is_file() and fpath.stat().st_size > 1024:
            present.append(fname)
        else:
            missing[fname] = url
    return {
        "fonts_dir": str(fdir),
        "total": len(REQUIRED_FONTS),
        "present": present,
        "missing": missing,
        "missing_files": list(missing.keys()),
        "satisfied": len(missing) == 0,
    }


def download_missing_fonts(web_dir: Optional[Path] = None, timeout_s: int = 20) -> Dict[str, Any]:
    """Download ONLY missing offline Arabic font files; never re-download existing ones."""
    status = check_fonts_status(web_dir)
    fdir = Path(status["fonts_dir"])
    fdir.mkdir(parents=True, exist_ok=True)
    downloaded: List[str] = []
    failed: List[str] = []

    for fname, url in status["missing"].items():
        dest = fdir / fname
        tmp = fdir / f"{fname}.part"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "AutoCut-Setup/1.4"})
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                data = resp.read()
            if len(data) > 1024:
                tmp.write_bytes(data)
                os.replace(tmp, dest)
                downloaded.append(fname)
            else:
                failed.append(fname)
        except Exception:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
            failed.append(fname)

    after = check_fonts_status(web_dir)
    return {
        "downloaded": downloaded,
        "failed": failed,
        "skipped": status["present"],
        "satisfied": after["satisfied"],
    }


def probe_tool_version(bin_path: Optional[str]) -> str:
    if not bin_path:
        return ""
    if bin_path in _VERSION_CACHE:
        return _VERSION_CACHE[bin_path]
    try:
        res = subprocess.run([bin_path, "-version"], capture_output=True, text=True, timeout=6)
        if res.returncode == 0 and res.stdout:
            ver = res.stdout.splitlines()[0].strip()
            _VERSION_CACHE[bin_path] = ver
            return ver
    except Exception:
        pass
    return ""


def inject_tool_paths(
    ffmpeg_path: Optional[str] = None,
    ffprobe_path: Optional[str] = None,
    env: Optional[MutableMapping[str, str]] = None,
) -> List[str]:
    """Prepend discovered tool parent directories to PATH and set AUTOCUT_*_BIN env vars."""
    target = env if env is not None else os.environ
    added_dirs: List[str] = []

    current_raw = target.get("PATH") or ""
    current_parts = [p for p in current_raw.split(os.pathsep) if p]
    current_norm = {os.path.normcase(p) for p in current_parts}

    for key, bpath in (("AUTOCUT_FFMPEG_BIN", ffmpeg_path), ("AUTOCUT_FFPROBE_BIN", ffprobe_path)):
        if not bpath:
            continue
        p = Path(bpath)
        if p.exists() and p.is_file():
            resolved = str(p.resolve())
            target[key] = resolved
            parent = str(p.resolve().parent)
            pnorm = os.path.normcase(parent)
            if pnorm not in current_norm:
                current_parts.insert(0, parent)
                current_norm.add(pnorm)
                added_dirs.append(parent)

    if added_dirs:
        target["PATH"] = os.pathsep.join(current_parts)
    return added_dirs


def _read_settings_tools(settings_file: Path) -> Dict[str, Any]:
    if not settings_file.exists():
        return {}
    try:
        raw = json.loads(settings_file.read_text(encoding="utf-8"))
        return raw.get("tools") if isinstance(raw, dict) and isinstance(raw.get("tools"), dict) else {}
    except Exception:
        return {}


def _write_settings_tools(settings_file: Path, tools_payload: Dict[str, Any]) -> None:
    existing: Dict[str, Any] = {}
    if settings_file.exists():
        try:
            loaded = json.loads(settings_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                existing = loaded
        except Exception:
            existing = {}

    existing["tools"] = tools_payload
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = settings_file.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, settings_file)


def scan_all_tools(
    base_dir: Optional[Path] = None,
    settings_file: Optional[Path] = None,
    extra_roots: Optional[List[Path]] = None,
    env: Optional[Mapping[str, str]] = None,
    installed_map: Optional[Mapping[str, str]] = None,
    probe_versions: bool = True,
) -> Dict[str, Any]:
    """Search machine for every tool AutoCut needs without triggering any downloads."""
    bdir = Path(base_dir) if base_dir else BASE_DIR
    sfile = Path(settings_file) if settings_file else (bdir / "settings.json")
    saved_tools = _read_settings_tools(sfile)

    ffmpeg_path = find_tool_executable(
        "ffmpeg",
        base_dir=bdir,
        extra_roots=extra_roots,
        env=env,
        configured_path=saved_tools.get("ffmpeg_path"),
    )
    preferred_dir = Path(ffmpeg_path).parent if ffmpeg_path else None
    ffprobe_path = find_tool_executable(
        "ffprobe",
        base_dir=bdir,
        extra_roots=extra_roots,
        env=env,
        configured_path=saved_tools.get("ffprobe_path"),
        preferred_dir=preferred_dir,
    )
    python_path = find_python_executable(base_dir=bdir, env=env)
    vibe_path = find_vibe_executable(base_dir=bdir, env=env, extra_roots=extra_roots)

    pip_status = check_python_requirements(bdir / "requirements.txt", installed_map=installed_map)
    fonts_status = check_fonts_status(bdir / "web")

    ffmpeg_ver = probe_tool_version(ffmpeg_path) if probe_versions else ""
    ffprobe_ver = probe_tool_version(ffprobe_path) if probe_versions else ""

    ffmpeg_ok = bool(ffmpeg_path and (not probe_versions or bool(ffmpeg_ver) or Path(ffmpeg_path).exists()))
    ffprobe_ok = bool(ffprobe_path and (not probe_versions or bool(ffprobe_ver) or Path(ffprobe_path).exists()))

    missing_items: List[str] = []
    if not ffmpeg_ok:
        missing_items.append("ffmpeg")
    if not ffprobe_ok:
        missing_items.append("ffprobe")
    if not pip_status["satisfied"]:
        missing_items.extend([f"pip:{name}" for name in pip_status["missing_names"]])
    if not fonts_status["satisfied"]:
        missing_items.extend([f"font:{name}" for name in fonts_status["missing_files"]])

    ready = bool(ffmpeg_ok and ffprobe_ok and pip_status["satisfied"])
    needs_download = bool((not ready) or (not fonts_status["satisfied"]))

    return {
        "base_dir": str(bdir),
        "python_path": python_path or "",
        "python_version": sys.version.split()[0],
        "venv_exists": (bdir / ".venv").exists(),
        "ffmpeg_path": ffmpeg_path or "",
        "ffprobe_path": ffprobe_path or "",
        "ffmpeg_ok": ffmpeg_ok,
        "ffprobe_ok": ffprobe_ok,
        "ffmpeg_version": ffmpeg_ver,
        "vibe_path": vibe_path or "",
        "pip": pip_status,
        "fonts": fonts_status,
        "missing_items": missing_items,
        "ready": ready,
        "needs_download": needs_download,
        "scanned_at": datetime.now(timezone.utc).isoformat(),
    }


def bind_discovered_tools(
    base_dir: Optional[Path] = None,
    settings_file: Optional[Path] = None,
    extra_roots: Optional[List[Path]] = None,
    env: Optional[MutableMapping[str, str]] = None,
    save: bool = True,
    probe_versions: bool = True,
) -> Dict[str, Any]:
    """Scan local tools, inject discovered bin dirs into PATH, and persist paths to settings.json."""
    bdir = Path(base_dir) if base_dir else BASE_DIR
    sfile = Path(settings_file) if settings_file else (bdir / "settings.json")
    scan = scan_all_tools(
        base_dir=bdir,
        settings_file=sfile,
        extra_roots=extra_roots,
        env=env,
        probe_versions=probe_versions,
    )
    added_dirs = inject_tool_paths(
        ffmpeg_path=scan["ffmpeg_path"] or None,
        ffprobe_path=scan["ffprobe_path"] or None,
        env=env,
    )
    scan["injected_path_dirs"] = added_dirs

    if save:
        _write_settings_tools(
            sfile,
            {
                "ffmpeg_path": scan["ffmpeg_path"],
                "ffprobe_path": scan["ffprobe_path"],
                "python_path": scan["python_path"],
                "vibe_path": scan["vibe_path"],
                "auto_discovered": True,
                "last_scan_at": scan["scanned_at"],
            },
        )
    return scan


def get_ffmpeg_bin(base_dir: Optional[Path] = None) -> str:
    """Return bound ffmpeg binary path (falling back to discovery then plain 'ffmpeg')."""
    env_bin = os.environ.get("AUTOCUT_FFMPEG_BIN", "").strip()
    if env_bin and Path(env_bin).exists():
        return env_bin
    found = find_tool_executable("ffmpeg", base_dir=base_dir)
    if found:
        inject_tool_paths(ffmpeg_path=found)
        return found
    return "ffmpeg"


def get_ffprobe_bin(base_dir: Optional[Path] = None) -> str:
    """Return bound ffprobe binary path (falling back to discovery then plain 'ffprobe')."""
    env_bin = os.environ.get("AUTOCUT_FFPROBE_BIN", "").strip()
    if env_bin and Path(env_bin).exists():
        return env_bin
    found = find_tool_executable("ffprobe", base_dir=base_dir)
    if found:
        inject_tool_paths(ffprobe_path=found)
        return found
    return "ffprobe"


def install_missing_pip_packages(requirements_path: Optional[Path] = None) -> Dict[str, Any]:
    """Install ONLY missing Python packages from requirements.txt using current interpreter's pip."""
    status = check_python_requirements(requirements_path)
    missing = status["missing"]
    if not missing:
        return {"ok": True, "installed": [], "skipped_count": len(status["installed"]), "message": "All packages present"}

    cmd = [sys.executable, "-m", "pip", "install", *missing]
    res = subprocess.run(cmd, check=False)
    if res.returncode != 0:
        return {"ok": False, "installed": [], "failed": missing, "returncode": res.returncode}

    after = check_python_requirements(requirements_path)
    return {
        "ok": after["satisfied"],
        "installed": missing,
        "skipped_count": len(status["installed"]),
        "remaining_missing": after["missing"],
    }


def _print_scan_summary(scan: Dict[str, Any]) -> None:
    print(f"[SCAN] Python   : {scan['python_path'] or 'NOT FOUND'} (v{scan['python_version']})")
    print(f"[SCAN] FFmpeg   : {scan['ffmpeg_path'] or 'MISSING'}")
    print(f"[SCAN] FFprobe  : {scan['ffprobe_path'] or 'MISSING'}")
    if scan["vibe_path"]:
        print(f"[SCAN] Vibe     : {scan['vibe_path']} (optional)")
    pip_info = scan["pip"]
    print(
        f"[SCAN] Packages : {len(pip_info['installed'])}/{pip_info['total']} installed"
        + (f" | missing: {', '.join(pip_info['missing_names'])}" if pip_info["missing"] else " | all ready")
    )
    fonts_info = scan["fonts"]
    print(
        f"[SCAN] Fonts    : {len(fonts_info['present'])}/{fonts_info['total']} cached"
        + (f" | missing: {len(fonts_info['missing_files'])}" if not fonts_info["satisfied"] else " | all ready")
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="AutoCut smart local tool discovery and incremental setup helper")
    parser.add_argument("--base-dir", default=str(BASE_DIR))
    parser.add_argument("--scan", action="store_true", help="Scan machine and print detected/missing tools")
    parser.add_argument("--json", action="store_true", help="Print JSON scan output")
    parser.add_argument("--bind", action="store_true", help="Discover, bind to settings.json + PATH, exit 0 if ready else 2")
    parser.add_argument("--check-ready", action="store_true", help="Quiet readiness check (exit 0 if ready, 2 if setup needed)")
    parser.add_argument("--check-ffmpeg", action="store_true", help="Exit 0 if both ffmpeg and ffprobe found anywhere on disk, else 2")
    parser.add_argument("--missing-pip", action="store_true", help="Print missing pip specs one per line")
    parser.add_argument("--install-missing-pip", action="store_true", help="Install only missing pip packages")
    parser.add_argument("--download-missing-fonts", action="store_true", help="Download only missing Arabic fonts")
    args = parser.parse_args()

    bdir = Path(args.base_dir).resolve()

    if args.missing_pip:
        pip_info = check_python_requirements(bdir / "requirements.txt")
        for spec in pip_info["missing"]:
            print(spec)
        return 0

    if args.install_missing_pip:
        pip_res = install_missing_pip_packages(bdir / "requirements.txt")
        if pip_res.get("installed"):
            print(f"[OK] Installed missing Python packages: {', '.join(pip_res['installed'])}")
        else:
            print(f"[SKIP] All {pip_res.get('skipped_count', 0)} required Python packages already present.")
        return 0 if pip_res.get("ok") else 1

    if args.download_missing_fonts:
        f_res = download_missing_fonts(bdir / "web")
        if f_res["downloaded"]:
            print(f"[OK] Downloaded missing fonts: {', '.join(f_res['downloaded'])}")
        else:
            print(f"[SKIP] All {len(f_res['skipped'])} Arabic UI fonts already present.")
        if f_res["failed"]:
            print(f"[WARN] Could not download {len(f_res['failed'])} fonts (offline fallback active).")
        return 0

    if args.check_ffmpeg:
        scan = bind_discovered_tools(base_dir=bdir, save=True, probe_versions=False)
        if not args.json:
            if scan["ffmpeg_ok"] and scan["ffprobe_ok"]:
                print(f"[OK] Bound FFmpeg: {scan['ffmpeg_path']}")
                print(f"[OK] Bound FFprobe: {scan['ffprobe_path']}")
            else:
                print("[MISSING] FFmpeg or FFprobe not found on disk yet.")
        else:
            print(json.dumps(scan, ensure_ascii=False, indent=2))
        return 0 if (scan["ffmpeg_ok"] and scan["ffprobe_ok"]) else 2

    if args.bind:
        scan = bind_discovered_tools(base_dir=bdir, save=True)
        if args.json:
            print(json.dumps(scan, ensure_ascii=False, indent=2))
        else:
            _print_scan_summary(scan)
        return 0 if scan["ready"] else 2

    if args.check_ready:
        scan = bind_discovered_tools(base_dir=bdir, save=False, probe_versions=False)
        return 0 if scan["ready"] else 2

    # Default / --scan
    scan = scan_all_tools(base_dir=bdir)
    if args.json:
        print(json.dumps(scan, ensure_ascii=False, indent=2))
    else:
        _print_scan_summary(scan)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
