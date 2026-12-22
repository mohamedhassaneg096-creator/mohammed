"""Global settings.json store, secret masking, log redaction, and safe problem-report generation."""

from __future__ import annotations

import json
import os
import platform
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from .project import BASE_DIR, DEFAULT_SETTINGS, LOG_FILE, _atomic_write_json, _read_json

SETTINGS_FILE = BASE_DIR / "settings.json"

DEFAULT_GLOBAL_SETTINGS: Dict[str, Any] = {
    "update_source": {
        "repo": "",
        "branch": "main",
        "subfolder": "auto",
        "token": "",
        "check_on_startup": True,
    },
    "defaults": dict(DEFAULT_SETTINGS),
    "ai_sfx": {
        "provider": "gemini",
        "base_url": "http://127.0.0.1:31415/v1",
        "api_key": "",
        "model": "gemini-4-hydrogen",
        "connected": False,
        "last_tested_at": "",
    },
    "tools": {
        "ffmpeg_path": "",
        "ffprobe_path": "",
        "python_path": "",
        "vibe_path": "",
        "auto_discovered": False,
        "last_scan_at": "",
    },
    "motion_graphics_sfx": {
        "date_badge": {"sfx_id": "", "volume_pct": 25.0},
    },
}

_TOKEN_PATTERNS = [
    re.compile(r"ghp_[A-Za-z0-9_]{10,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{10,}"),
    re.compile(r"gho_[A-Za-z0-9_]{10,}"),
    re.compile(r"AIza[0-9A-Za-z_\-]{10,}"),
    re.compile(r"(Authorization:\s*(?:Bearer|token)\s+)[^\s]+", re.IGNORECASE),
]


def get_app_version(base_dir: Optional[Path] = None) -> str:
    vfile = (base_dir or BASE_DIR) / "VERSION"
    if not vfile.exists():
        return "1.0.0"
    return vfile.read_text(encoding="utf-8").strip().lstrip("vV") or "1.0.0"


def load_global_settings(settings_file: Optional[Path] = None) -> Dict[str, Any]:
    path = settings_file or SETTINGS_FILE
    raw = _read_json(path) or {}
    merged_source = dict(DEFAULT_GLOBAL_SETTINGS["update_source"])
    merged_source.update(raw.get("update_source") or {})
    merged_defaults = dict(DEFAULT_GLOBAL_SETTINGS["defaults"])
    merged_defaults.update(raw.get("defaults") or {})
    merged_ai = dict(DEFAULT_GLOBAL_SETTINGS["ai_sfx"])
    merged_ai.update(raw.get("ai_sfx") or {})
    if merged_ai.get("provider") not in ("gemini", "freellm"):
        merged_ai["provider"] = "gemini"
    if not str(merged_ai.get("base_url") or "").strip():
        merged_ai["base_url"] = "http://127.0.0.1:31415/v1"
    if merged_ai.get("api_key") == "__KEEP__":
        merged_ai["api_key"] = ""
    merged_tools = dict(DEFAULT_GLOBAL_SETTINGS["tools"])
    merged_tools.update(raw.get("tools") or {})
    merged_mg_sfx = {"date_badge": dict(DEFAULT_GLOBAL_SETTINGS["motion_graphics_sfx"]["date_badge"])}
    raw_mg = raw.get("motion_graphics_sfx")
    if isinstance(raw_mg, dict):
        for tpl, val in raw_mg.items():
            if isinstance(val, dict):
                merged_mg_sfx[str(tpl)] = {
                    "sfx_id": str(val.get("sfx_id") or "").strip(),
                    "volume_pct": round(max(1.0, min(45.0, float(val.get("volume_pct", 25.0)))), 1),
                }
    return {
        "update_source": merged_source,
        "defaults": merged_defaults,
        "ai_sfx": merged_ai,
        "tools": merged_tools,
        "motion_graphics_sfx": merged_mg_sfx,
    }


def save_global_settings(updates: Dict[str, Any], settings_file: Optional[Path] = None) -> Dict[str, Any]:
    path = settings_file or SETTINGS_FILE
    current = load_global_settings(path)
    if "update_source" in updates and isinstance(updates["update_source"], dict):
        src = dict(current["update_source"])
        for k, v in updates["update_source"].items():
            if k == "token":
                # Preserve existing token when UI sends masked placeholder or empty preserve flag
                if v == "__KEEP__":
                    continue
                src["token"] = str(v or "").strip()
            elif k == "check_on_startup":
                src[k] = bool(v)
            else:
                src[k] = str(v or "").strip()
        current["update_source"] = src
    if "defaults" in updates and isinstance(updates["defaults"], dict):
        d = dict(current["defaults"])
        d.update(updates["defaults"])
        current["defaults"] = d
    if "ai_sfx" in updates and isinstance(updates["ai_sfx"], dict):
        ai = dict(current["ai_sfx"])
        for k, v in updates["ai_sfx"].items():
            if k == "api_key":
                if v is None or v == "__KEEP__":
                    continue
                ai["api_key"] = str(v).strip()
            elif k == "provider":
                ai["provider"] = "freellm" if str(v or "").strip().lower() == "freellm" else "gemini"
            elif k == "base_url":
                cleaned = str(v or "").strip().rstrip("/")
                ai["base_url"] = cleaned or "http://127.0.0.1:31415/v1"
            elif k == "connected":
                ai["connected"] = bool(v)
            else:
                ai[k] = str(v or "").strip()
        current["ai_sfx"] = ai
    if "tools" in updates and isinstance(updates["tools"], dict):
        t = dict(current["tools"])
        for k, v in updates["tools"].items():
            if k == "auto_discovered":
                t[k] = bool(v)
            else:
                t[k] = str(v or "").strip()
        current["tools"] = t
    if "motion_graphics_sfx" in updates and isinstance(updates["motion_graphics_sfx"], dict):
        mg = dict(current.get("motion_graphics_sfx") or {})
        for tpl, val in updates["motion_graphics_sfx"].items():
            if isinstance(val, dict):
                mg[str(tpl)] = {
                    "sfx_id": str(val.get("sfx_id") or "").strip(),
                    "volume_pct": round(max(1.0, min(45.0, float(val.get("volume_pct", 25.0)))), 1),
                }
        current["motion_graphics_sfx"] = mg
    _atomic_write_json(path, current)
    return current


def mask_token(token: str) -> str:
    t = (token or "").strip()
    if not t:
        return ""
    if len(t) <= 8:
        return "••••••••"
    return "••••••••" + t[-4:]


def get_public_global_settings(settings_file: Optional[Path] = None) -> Dict[str, Any]:
    """Return global settings safe for UI/API responses (tokens/API keys are masked, never exposed in plaintext)."""
    data = load_global_settings(settings_file)
    src = dict(data["update_source"])
    raw_tok = src.pop("token", "")
    src["has_token"] = bool(raw_tok)
    src["token_masked"] = mask_token(raw_tok)
    ai = dict(data["ai_sfx"])
    raw_ai_key = ai.pop("api_key", "")
    ai["has_api_key"] = bool(raw_ai_key)
    ai["api_key_masked"] = mask_token(raw_ai_key)
    return {
        "update_source": src,
        "defaults": data["defaults"],
        "ai_sfx": ai,
        "tools": data["tools"],
        "motion_graphics_sfx": data.get("motion_graphics_sfx", {}),
    }


def redact_secrets(text: str, extra_secrets: Optional[List[str]] = None, settings_file: Optional[Path] = None) -> str:
    """Strip GitHub PATs / AI API keys / configured tokens from any log snippet or problem report."""
    out = str(text or "")
    secrets_to_scrub: List[str] = list(extra_secrets or [])
    try:
        gs = load_global_settings(settings_file)
        tok = gs["update_source"].get("token", "")
        ai_tok = gs["ai_sfx"].get("api_key", "")
        if tok:
            secrets_to_scrub.append(tok)
        if ai_tok:
            secrets_to_scrub.append(ai_tok)
    except Exception:
        pass

    for s in secrets_to_scrub:
        if s and len(s) >= 4:
            out = out.replace(s, "***REDACTED***")

    for pat in _TOKEN_PATTERNS:
        if pat.groups >= 1:
            out = pat.sub(r"\1***REDACTED***", out)
        else:
            out = pat.sub("***REDACTED***", out)
    return out


def build_problem_report(
    health: Dict[str, Any],
    base_dir: Optional[Path] = None,
    settings_file: Optional[Path] = None,
    log_file: Optional[Path] = None,
) -> str:
    """Generate a diagnostic problem report with zero secrets or raw tokens."""
    bdir = base_dir or BASE_DIR
    lfile = log_file or LOG_FILE
    pub = get_public_global_settings(settings_file)
    src = pub["update_source"]
    tools_info = pub.get("tools") or {}
    lines = [
        "=== AutoCut Problem Report ===",
        f"App Version: {get_app_version(bdir)}",
        f"OS: {platform.system()} {platform.release()} ({platform.machine()})",
        f"Python: {sys.version.split()[0]} ({tools_info.get('python_path') or sys.executable})",
        f"FFmpeg OK: {health.get('ffmpeg_ok')} ({health.get('ffmpeg_version', '')}) [{tools_info.get('ffmpeg_path') or health.get('ffmpeg_path') or 'PATH'}]",
        f"FFprobe Path: {tools_info.get('ffprobe_path') or health.get('ffprobe_path') or 'PATH'}",
        "Transcription Mode: external import only (JSON/SRT/VTT)",
        f"rapidfuzz OK: {health.get('rapidfuzz_ok')}",
        f"Update Repo: {src.get('repo') or '(not configured)'} [branch={src.get('branch')}, subfolder={src.get('subfolder')}, token_configured={src.get('has_token')}]",
        "",
        "--- Recent Logs (redacted) ---",
    ]
    if lfile.exists():
        raw_log = lfile.read_text(encoding="utf-8", errors="replace").splitlines()[-45:]
        lines.extend(raw_log)
    else:
        lines.append("(no log entries)")

    report = "\n".join(lines)
    return redact_secrets(report, settings_file=settings_file)
