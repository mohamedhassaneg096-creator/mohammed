"""FastAPI server for AutoCut (127.0.0.1 only, offline Arabic RTL web UI + local pipeline APIs)."""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .matching import match_segments_to_transcript, parse_numbered_segments, update_cut_start_time
from .motion import render_image_motion_clip
from .motion_graphics import (
    DEFAULT_DURATION_SECONDS as MG_DEFAULT_DURATION,
    analyze_scenes_for_date_badge,
    enforce_timing_window,
    find_trigger_timestamp,
    install_remotion_once,
    load_motion_graphics,
    merge_ai_sfx_preserving_motion,
    render_item_overlay_and_preview,
    run_preflight_check,
    save_motion_graphics,
    sync_motion_graphic_sfx,
)
from .project import (
    BASE_DIR,
    LOG_FILE,
    _atomic_write_json,
    _read_json,
    create_project,
    delete_project,
    file_sha256,
    get_project_dir,
    list_projects,
    load_cuts,
    load_motions,
    load_project,
    load_scene_translations,
    load_transcript,
    logger,
    save_cuts,
    save_motions,
    save_project,
    save_scene_translations,
    save_transcript,
)
from .render import (
    export_single_scene_with_audio,
    export_timeline_video,
    get_resource_profile,
    slice_audio_into_clips,
)
from .scenes import SUPPORTED_EXTS, scan_scenes_folder
from .settings_store import (
    build_problem_report,
    get_app_version,
    get_public_global_settings,
    load_global_settings,
    redact_secrets,
    save_global_settings,
)
from .sfx import (
    DEFAULT_MAX_SFX_PCT,
    HARD_MAX_SFX_PCT,
    add_sfx_batch,
    delete_sfx_item,
    get_sfx_file_path,
    list_sfx_library,
    load_sfx_plan,
    rename_sfx_item,
    save_sfx_plan,
)
from .sfx_ai import (
    DEFAULT_FREELLM_BASE_URL,
    FREE_LLM_MODELS,
    has_arabic_chars,
    is_mostly_arabic,
    normalize_base_url,
    normalize_provider,
    plan_sfx_placements_ai,
    suggest_sfx_names_ai,
    test_ai_connection,
    translate_scene_to_arabic_ai,
    translate_scenes_ai,
)
from .timeline import TimelineInvariantError, build_timeline
from .tools_discovery import bind_discovered_tools, get_ffmpeg_bin, get_ffprobe_bin, scan_all_tools
from .transcribe import probe_media_duration
from .transcript_import import (
    TranscriptImportError,
    apply_ignored_segments,
    parse_and_normalize_transcript,
)
from .updater import (
    UpdaterError,
    check_github_version_only,
    plan_github_update,
    discard_staged_update,
    get_ready_staged_update,
    stage_github_update,
    stage_local_update,
    test_github_connection,
)
from .updater_helper import apply_staged_update, is_frontend_only_plan, list_backups
from .workspace_helpers import apply_quick_folder, create_demo_project, find_companion_files

WEB_DIR = BASE_DIR / "web"

# Auto-bind local FFmpeg/FFprobe/Python paths immediately when server starts
bind_discovered_tools(save=False, probe_versions=False)

app = FastAPI(title="AutoCut Local Server", docs_url=None, redoc_url=None)
SERVER_BOOT_ID = uuid.uuid4().hex[:12]


@app.middleware("http")
async def disable_shell_cache_middleware(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path or "/"
    if path in ("/", "/index.html", "/app.js", "/style.css", "/sw.js", "/manifest.json") or path.endswith((".html", ".js", ".css")):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


# Background job registry
_JOBS: Dict[str, Dict[str, Any]] = {}
_JOB_EVENTS: Dict[str, threading.Event] = {}
_JOB_PAUSE_EVENTS: Dict[str, threading.Event] = {}
_JOBS_LOCK = threading.Lock()


def _start_audio_slice_job(project_id: str, meta: Dict[str, Any], cuts: Dict[str, Any]) -> Optional[str]:
    """Launch Stage 1 immediate audio slicing in background and return job_id."""
    audio_path = meta.get("audio_path")
    if not audio_path or not Path(audio_path).exists() or not (cuts or {}).get("segments"):
        return None
    job_id = f"slice_{uuid.uuid4().hex[:8]}"
    cancel_ev = threading.Event()
    pause_ev = threading.Event()
    segs = cuts.get("segments") or []
    with _JOBS_LOCK:
        _JOB_EVENTS[job_id] = cancel_ev
        _JOB_PAUSE_EVENTS[job_id] = pause_ev
        _JOBS[job_id] = {
            "id": job_id,
            "type": "slice_audio",
            "stage_num": 1,
            "paused": False,
            "status": "running",
            "progress": 1.0,
            "elapsed": 0.0,
            "eta": None,
            "completed": 0,
            "total": len(segs),
            "message": "المرحلة 1: جاري قص الصوت فوراً إلى مقاطع مرقمة...",
            "clip_states": {int(s["id"]): "waiting" for s in segs},
            "audio_clips": [],
            "error": None,
        }

    def _run_slice() -> None:
        try:
            def _on_prog(info: Dict[str, Any]) -> None:
                _update_job(job_id, **info)

            clips = slice_audio_into_clips(
                project_id=project_id,
                audio_path=Path(audio_path),
                cuts=cuts,
                settings=meta.get("settings") or {},
                progress_callback=_on_prog,
                cancel_event=cancel_ev,
                pause_event=pause_ev,
            )
            save_project(project_id, {"audio_clips": clips})
            _update_job(job_id, status="done", progress=100.0, audio_clips=clips, message="اكتمل قص جميع المقاطع الصوتية!")
        except InterruptedError as exc:
            _update_job(job_id, status="cancelled", error=str(exc), message="تم إيقاف قص الصوت.")
        except Exception as exc:
            logger.exception("Audio slicing failed: %s", exc)
            _update_job(job_id, status="error", error=str(exc), message="تعذر قص المقاطع الصوتية.")

    threading.Thread(target=_run_slice, daemon=True).start()
    return job_id


def check_binaries() -> Dict[str, Any]:
    ffmpeg_bin = get_ffmpeg_bin()
    ffprobe_bin = get_ffprobe_bin()
    ffmpeg_ok = False
    ffprobe_ok = False
    ffmpeg_ver = ""
    try:
        res = subprocess.run([ffmpeg_bin, "-version"], capture_output=True, text=True)
        if res.returncode == 0:
            ffmpeg_ok = True
            ffmpeg_ver = (res.stdout.splitlines()[0] if res.stdout else "").strip()
    except FileNotFoundError:
        pass
    try:
        res = subprocess.run([ffprobe_bin, "-version"], capture_output=True, text=True)
        ffprobe_ok = res.returncode == 0
    except FileNotFoundError:
        pass

    try:
        import rapidfuzz  # noqa: F401
        rapidfuzz_ok = True
    except ImportError:
        rapidfuzz_ok = False

    tools_saved = (load_global_settings().get("tools") or {})
    return {
        "ok": ffmpeg_ok and ffprobe_ok,
        "version": get_app_version(),
        "ffmpeg_ok": ffmpeg_ok,
        "ffprobe_ok": ffprobe_ok,
        "ffmpeg_version": ffmpeg_ver,
        "ffmpeg_path": ffmpeg_bin if ffmpeg_ok else "",
        "ffprobe_path": ffprobe_bin if ffprobe_ok else "",
        "vibe_path": tools_saved.get("vibe_path", ""),
        "rapidfuzz_ok": rapidfuzz_ok,
        "transcription_mode": "external_import",
        "log_path": str(LOG_FILE),
    }


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    safe_err = redact_secrets(str(exc))
    logger.error("Unhandled error on %s %s: %s", request.method, request.url.path, safe_err)
    return JSONResponse(
        status_code=500,
        content={
            "ok": False,
            "error": "حدث خطأ داخلي غير متوقع أثناء تنفيذ العملية.",
            "hint": "راجع ملف السجل (logs/app.log) لمعرفة التفاصيل التقنية.",
        },
    )


def _update_job(job_id: str, **updates: Any) -> None:
    with _JOBS_LOCK:
        if job_id in _JOBS:
            _JOBS[job_id].update(updates)


@app.get("/api/health")
def api_health() -> Dict[str, Any]:
    data = check_binaries()
    data["boot_id"] = SERVER_BOOT_ID
    data["last_update_result"] = _read_json(BASE_DIR / "staging" / "last_update_result.json")
    data["staged_update"] = get_ready_staged_update()
    return data


@app.get("/api/tools/status")
def api_tools_status() -> Dict[str, Any]:
    return {"ok": True, **scan_all_tools()}


@app.post("/api/tools/rescan")
def api_tools_rescan() -> Dict[str, Any]:
    return {"ok": True, **bind_discovered_tools(save=True)}


@app.get("/api/projects")
def api_list_projects() -> Dict[str, Any]:
    return {"ok": True, "projects": list_projects()}


@app.post("/api/projects")
async def api_create_project(payload: Dict[str, Any]) -> Dict[str, Any]:
    name = str(payload.get("name") or "").strip() or "مشروع جديد"
    meta = create_project(name)
    return {"ok": True, "project": meta}


@app.post("/api/projects/demo")
def api_create_demo_project() -> Dict[str, Any]:
    meta = create_demo_project()
    return {"ok": True, "project": meta}


@app.get("/api/projects/{project_id}")
def api_get_project(project_id: str) -> Dict[str, Any]:
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    cuts = load_cuts(project_id)
    motions = load_motions(project_id)
    transcript = load_transcript(project_id)
    timeline = None
    if cuts and meta.get("scenes_scan"):
        try:
            scenes_map = (meta["scenes_scan"] or {}).get("scenes") or {}
            timeline = build_timeline(
                cuts,
                scenes_map,
                fps=int(meta["settings"].get("fps", 30)),
                overrides=meta.get("overrides") or {},
            )
        except TimelineInvariantError as exc:
            logger.warning("Timeline build note on load: %s", exc)

    pdir = get_project_dir(project_id)
    has_output = (pdir / "output" / "final.mp4").exists()
    sfx_plan = load_sfx_plan(project_id)
    scene_translations = load_scene_translations(project_id)
    motion_graphics = load_motion_graphics(project_id)
    return {
        "ok": True,
        "project": meta,
        "cuts": cuts,
        "timeline": timeline,
        "motions": motions,
        "motion_graphics": motion_graphics,
        "sfx_plan": sfx_plan,
        "scene_translations": scene_translations,
        "transcript": transcript,
        "has_transcript": transcript is not None,
        "has_output": has_output,
    }


@app.patch("/api/projects/{project_id}")
async def api_update_project(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    allowed = {"name", "raw_text", "translated_raw_text", "scenes_dir", "settings", "stage", "overrides"}
    updates = {k: v for k, v in payload.items() if k in allowed}
    try:
        if "translated_raw_text" in updates:
            raw_override = updates.get("raw_text") if isinstance(updates.get("raw_text"), str) else None
            meta = save_project(project_id, {k: v for k, v in updates.items() if k != "translated_raw_text"})
            synced = _sync_manual_translated_script(
                project_id,
                str(updates.get("translated_raw_text") or ""),
                raw_text_override=raw_override,
            )
            return {
                "ok": True,
                "project": synced["project"],
                "scene_translations": synced["scene_translations"],
            }
        meta = save_project(project_id, updates)
        return {"ok": True, "project": meta}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")


@app.delete("/api/projects/{project_id}")
def api_delete_project(project_id: str) -> Dict[str, Any]:
    delete_project(project_id)
    return {"ok": True}


@app.post("/api/projects/{project_id}/audio")
async def api_upload_audio(project_id: str, file: UploadFile = File(...)) -> Dict[str, Any]:
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    pdir = get_project_dir(project_id)
    audio_dir = pdir / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    for old in audio_dir.iterdir():
        if old.is_file():
            old.unlink()

    filename = Path(file.filename or "narration.mp3").name
    dest = audio_dir / filename
    with open(dest, "wb") as f:
        shutil.copyfileobj(file.file, f)

    try:
        duration = probe_media_duration(dest)
    except Exception as exc:
        logger.exception("Audio ffprobe failed: %s", exc)
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": "تعذر قراءة ملف الصوت. تأكد من أن الملف سليم وأن FFmpeg مثبت.",
                "hint": "FFmpeg غير مثبت أو الملف تالف — شغّل install.bat.",
            },
        )

    ahash = file_sha256(dest)
    meta = save_project(project_id, {
        "audio_path": str(dest.resolve()),
        "audio_filename": filename,
        "audio_hash": ahash,
        "audio_duration": round(duration, 3),
    })
    return {"ok": True, "project": meta, "companions": find_companion_files(dest)}


@app.post("/api/projects/{project_id}/audio-from-path")
async def api_audio_from_path(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    src = Path(str(payload.get("path") or "").strip())
    if not src.exists() or not src.is_file():
        return JSONResponse(status_code=400, content={"ok": False, "error": "ملف الصوت غير موجود في المسار المحدد."})

    pdir = get_project_dir(project_id)
    audio_dir = pdir / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    for old in audio_dir.iterdir():
        if old.is_file():
            old.unlink()

    dest = audio_dir / src.name
    shutil.copy2(src, dest)
    try:
        duration = probe_media_duration(dest)
    except Exception as exc:
        logger.exception("Audio ffprobe failed: %s", exc)
        return JSONResponse(status_code=400, content={"ok": False, "error": "تعذر قراءة ملف الصوت عبر FFmpeg."})

    meta = save_project(project_id, {
        "audio_path": str(dest.resolve()),
        "audio_filename": src.name,
        "audio_hash": file_sha256(dest),
        "audio_duration": round(duration, 3),
    })
    return {"ok": True, "project": meta, "companions": find_companion_files(src)}


@app.get("/api/projects/{project_id}/audio")
def api_stream_audio(project_id: str):
    meta = load_project(project_id)
    ap = meta.get("audio_path")
    if not ap or not Path(ap).exists():
        raise HTTPException(status_code=404, detail="ملف الصوت غير موجود.")
    return FileResponse(ap, filename=meta.get("audio_filename") or "audio")


@app.post("/api/projects/{project_id}/import-transcript")
async def api_import_transcript(
    project_id: str,
    request: Request,
    file: Optional[UploadFile] = File(default=None),
) -> Dict[str, Any]:
    """Import external transcript (JSON/SRT/VTT) via file upload, pasted text, or local_path."""
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    audio_dur = float(meta.get("audio_duration") or 0.0)
    raw_data: str | bytes = ""
    fname = "transcript.txt"

    if file is not None:
        fname = Path(file.filename or "transcript.txt").name
        raw_data = await file.read()
    else:
        ct = (request.headers.get("content-type") or "").lower()
        if "application/json" in ct:
            body = await request.json()
        else:
            body = {}
        local_path = str(body.get("local_path") or "").strip()
        if local_path:
            lp = Path(local_path)
            if not lp.exists() or not lp.is_file():
                return JSONResponse(status_code=400, content={"ok": False, "error": "ملف التفريغ المحدد غير موجود."})
            fname = lp.name
            raw_data = lp.read_bytes()
        else:
            fname = Path(str(body.get("filename") or "pasted_transcript.txt")).name
            raw_data = str(body.get("text") or "")

    try:
        transcript = parse_and_normalize_transcript(raw_data, audio_duration=audio_dur, filename=fname)
    except TranscriptImportError as exc:
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": exc.message,
                "hint": exc.hint,
                "code": exc.code,
                "preview_lines": exc.preview_lines,
            },
        )

    save_transcript(project_id, transcript)
    meta = save_project(
        project_id,
        {
            "transcript_filename": transcript["filename"],
            "transcript_precision": transcript["precision"],
        },
    )
    return {"ok": True, "transcript": transcript, "project": meta}


@app.post("/api/projects/{project_id}/transcript/ignored")
async def api_update_ignored_transcript_lines(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Toggle ignored lines inside imported transcript without deleting them; refreshes cuts if already matched."""
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    transcript = load_transcript(project_id)
    if not transcript:
        raise HTTPException(status_code=404, detail="لا يوجد ملف تفريغ مستورد لهذا المشروع.")

    ignored_indices = payload.get("ignored_indices") or []
    transcript = apply_ignored_segments(transcript, ignored_indices)
    save_transcript(project_id, transcript)

    cuts = load_cuts(project_id)
    timeline = None
    if cuts and meta.get("raw_text"):
        parsed = parse_numbered_segments(meta["raw_text"])
        if parsed["segments"]:
            cuts = match_segments_to_transcript(
                parsed["segments"],
                transcript,
                audio_duration=float(meta.get("audio_duration") or transcript.get("duration") or 0.0),
            )
            save_cuts(project_id, cuts)
            scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
            if scenes_map:
                timeline = build_timeline(
                    cuts,
                    scenes_map,
                    fps=int(meta["settings"].get("fps", 30)),
                    overrides=meta.get("overrides") or {},
                )

    return {"ok": True, "transcript": transcript, "cuts": cuts, "timeline": timeline}


def _format_numbered_translations(
    items: Dict[str, Dict[str, Any]],
    ordered_ids: Optional[List[int]] = None,
) -> str:
    """Format scene_translations items into numbered lines (1. ...) preserving scene order."""
    if not items:
        return ""
    lines: List[str] = []
    seen = set()
    if ordered_ids:
        for oid in ordered_ids:
            sid = str(oid)
            entry = items.get(sid)
            if not entry:
                continue
            txt = str(entry.get("ar") or "").strip()
            if txt:
                lines.append(f"{sid}. {txt}")
                seen.add(sid)

    remaining = [k for k in items.keys() if k not in seen]
    remaining.sort(key=lambda x: (0, int(x)) if str(x).isdigit() else (1, str(x)))
    for sid in remaining:
        entry = items.get(sid) or {}
        txt = str(entry.get("ar") or "").strip()
        if txt:
            lines.append(f"{sid}. {txt}")
    return "\n".join(lines)


def _sync_manual_translated_script(
    project_id: str,
    translated_raw_text: str,
    raw_text_override: Optional[str] = None,
) -> Dict[str, Any]:
    """Parse optional translated numbered script (any language) and sync with scene_translations.json by ID."""
    import hashlib

    meta = load_project(project_id)
    src_raw = raw_text_override if isinstance(raw_text_override, str) else str(meta.get("raw_text") or "")
    parsed_src = parse_numbered_segments(src_raw) if src_raw.strip() else {"segments": []}
    src_map: Dict[str, str] = {
        str(seg["id"]): str(seg.get("text") or "").strip()
        for seg in (parsed_src.get("segments") or [])
    }

    cuts = load_cuts(project_id) or {}
    for seg in (cuts.get("segments") or []):
        sid = str(seg.get("id"))
        if sid not in src_map:
            src_map[sid] = str(seg.get("text") or seg.get("matched_text") or "").strip()

    parsed_tr = parse_numbered_segments(translated_raw_text) if translated_raw_text.strip() else {"segments": [], "warnings": []}
    items: Dict[str, Dict[str, Any]] = {}
    tr_ids: List[int] = []
    for seg in (parsed_tr.get("segments") or []):
        sid = str(seg["id"])
        tr_text = str(seg.get("text") or "").strip()
        if not tr_text:
            continue
        tr_ids.append(int(seg["id"]))
        src_text = src_map.get(sid, "")
        shash = hashlib.sha1(src_text.encode("utf-8")).hexdigest()[:16] if src_text else ""
        items[sid] = {
            "source_hash": shash,
            "source": src_text,
            "ar": tr_text,
            "en": src_text,
            "manual": True,
        }

    meta = save_project(project_id, {"translated_raw_text": translated_raw_text})
    save_scene_translations(project_id, {"items": items})

    src_ids = sorted({int(k) for k in src_map.keys() if str(k).isdigit()})
    tr_id_set = set(tr_ids)
    src_id_set = set(src_ids)
    matched_ids = sorted(src_id_set & tr_id_set)
    missing_ids = sorted(src_id_set - tr_id_set) if tr_ids else []
    extra_ids = sorted(tr_id_set - src_id_set) if src_ids else []

    return {
        "project": meta,
        "segments": parsed_tr.get("segments") or [],
        "warnings": parsed_tr.get("warnings") or [],
        "matched_ids": matched_ids,
        "missing_ids": missing_ids,
        "extra_ids": extra_ids,
        "scene_translations": {"items": items},
    }


@app.post("/api/projects/{project_id}/parse-text")
async def api_parse_text(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    raw_text = str(payload.get("raw_text") or "")
    save_project(project_id, {"raw_text": raw_text})
    parsed = parse_numbered_segments(raw_text)
    return {"ok": True, **parsed}


@app.post("/api/projects/{project_id}/parse-translated-text")
async def api_parse_translated_text(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    translated_raw_text = str(payload.get("translated_raw_text") or "")
    raw_override = payload.get("raw_text") if isinstance(payload.get("raw_text"), str) else None
    try:
        synced = _sync_manual_translated_script(project_id, translated_raw_text, raw_text_override=raw_override)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    return {"ok": True, **synced}


@app.post("/api/projects/{project_id}/import-script-file")
async def api_import_script_file(
    project_id: str,
    request: Request,
    file: Optional[UploadFile] = File(default=None),
) -> Dict[str, Any]:
    """Load numbered script from a .txt file upload or local_path."""
    try:
        load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    if file is not None:
        raw_bytes = await file.read()
    else:
        body = await request.json()
        lp = Path(str(body.get("local_path") or "").strip())
        if not lp.exists() or not lp.is_file():
            return JSONResponse(status_code=400, content={"ok": False, "error": "ملف النص المحدد غير موجود."})
        raw_bytes = lp.read_bytes()

    if b"\x00" in raw_bytes:
        return JSONResponse(status_code=400, content={"ok": False, "error": "الملف المحدد ليس ملفاً نصياً (.txt)."})
    try:
        raw_text = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        return JSONResponse(status_code=400, content={"ok": False, "error": "تعذر قراءة الملف بترميز UTF-8."})

    meta = save_project(project_id, {"raw_text": raw_text})
    parsed = parse_numbered_segments(raw_text)
    return {"ok": True, "project": meta, **parsed}


@app.post("/api/projects/{project_id}/import-translated-script-file")
async def api_import_translated_script_file(
    project_id: str,
    request: Request,
    file: Optional[UploadFile] = File(default=None),
) -> Dict[str, Any]:
    """Load optional translated numbered script (any language) from a .txt file upload or local_path."""
    try:
        load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    if file is not None:
        raw_bytes = await file.read()
    else:
        body = await request.json()
        lp = Path(str(body.get("local_path") or "").strip())
        if not lp.exists() or not lp.is_file():
            return JSONResponse(status_code=400, content={"ok": False, "error": "ملف الترجمة المحدد غير موجود."})
        raw_bytes = lp.read_bytes()

    if b"\x00" in raw_bytes:
        return JSONResponse(status_code=400, content={"ok": False, "error": "الملف المحدد ليس ملفاً نصياً (.txt)."})
    try:
        translated_raw_text = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        return JSONResponse(status_code=400, content={"ok": False, "error": "تعذر قراءة الملف بترميز UTF-8."})

    synced = _sync_manual_translated_script(project_id, translated_raw_text)
    return {"ok": True, **synced}


@app.post("/api/projects/{project_id}/match-cuts")
async def api_match_cuts(project_id: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Build contiguous cut points by matching numbered script against the imported transcript."""
    payload = payload or {}
    meta = load_project(project_id)

    transcript = load_transcript(project_id)
    if not transcript:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": "يرجى استيراد ملف التفريغ (JSON أو SRT أو VTT) أولاً."},
        )

    raw_text = payload.get("raw_text") if payload.get("raw_text") is not None else meta.get("raw_text", "")
    parsed = parse_numbered_segments(raw_text)
    if not parsed["segments"]:
        return JSONResponse(status_code=400, content={"ok": False, "error": "يرجى إدخال النص المرقم (1..N) أولاً."})

    scenes_dir = str(payload.get("scenes_dir") if payload.get("scenes_dir") is not None else meta.get("scenes_dir") or "").strip()
    auto_mode = bool(payload.get("auto_mode", False))

    cuts = match_segments_to_transcript(
        segments=parsed["segments"],
        transcript=transcript,
        audio_duration=float(meta.get("audio_duration") or transcript.get("duration") or 0.0),
    )
    save_cuts(project_id, cuts)

    seg_ids = [s["id"] for s in parsed["segments"]]
    scan = meta.get("scenes_scan")
    if scenes_dir:
        scan = scan_scenes_folder(project_id, scenes_dir, segment_ids=seg_ids, generate_thumbs=True)
        meta = save_project(project_id, {"raw_text": raw_text, "scenes_dir": scenes_dir, "scenes_scan": scan})
    else:
        meta = save_project(project_id, {"raw_text": raw_text})

    timeline = None
    if scan and scan.get("scenes"):
        timeline = build_timeline(
            cuts,
            scan["scenes"],
            fps=int(meta["settings"].get("fps", 30)),
            overrides=meta.get("overrides") or {},
        )

    next_stage = "motion" if auto_mode else "cuts"
    meta = save_project(project_id, {"stage": next_stage})

    slice_job_id = None
    if meta["settings"].get("auto_slice_audio", True) and meta.get("audio_path"):
        slice_job_id = _start_audio_slice_job(project_id, meta, cuts)

    return {
        "ok": True,
        "project": meta,
        "cuts": cuts,
        "timeline": timeline,
        "scenes_scan": scan,
        "slice_job_id": slice_job_id,
    }


@app.post("/api/projects/{project_id}/slice-audio")
async def api_slice_audio(project_id: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Stage 1: Slice narration audio immediately into numbered per-scene audio clips."""
    payload = payload or {}
    meta = load_project(project_id)
    cuts = load_cuts(project_id)
    if not cuts or not cuts.get("segments"):
        return JSONResponse(status_code=400, content={"ok": False, "error": "يرجى إتمام مطابقة نقاط القص أولاً قبل قص الصوت."})
    audio_path = meta.get("audio_path")
    if not audio_path or not Path(audio_path).exists():
        return JSONResponse(status_code=400, content={"ok": False, "error": "ملف الصوت غير موجود."})

    if payload.get("sync"):
        clips = slice_audio_into_clips(project_id, Path(audio_path), cuts, settings=meta.get("settings") or {})
        meta = save_project(project_id, {"audio_clips": clips})
        return {"ok": True, "audio_clips": clips, "project": meta}

    job_id = _start_audio_slice_job(project_id, meta, cuts)
    return {"ok": True, "job_id": job_id}


@app.get("/api/projects/{project_id}/audio-clips/{seg_id}")
def api_get_audio_clip(project_id: str, seg_id: int):
    pdir = get_project_dir(project_id)
    clips_dir = pdir / "audio_clips"
    matches = sorted(clips_dir.glob(f"clip_{int(seg_id)}_*.m4a"))
    if not matches:
        raise HTTPException(status_code=404, detail="المقطع الصوتي غير مقصوص بعد.")
    return FileResponse(matches[-1], media_type="audio/mp4", filename=f"clip_{int(seg_id)}.m4a")


@app.post("/api/projects/{project_id}/quick-folder")
async def api_quick_folder(
    project_id: str,
    request: Request,
    files: Optional[List[UploadFile]] = File(default=None),
) -> Dict[str, Any]:
    """Quick project import from one folder (local folder path OR browser webkitdirectory file upload)."""
    try:
        load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    if files:
        uploaded: List[tuple[str, bytes]] = []
        for uf in files:
            rel = str(uf.filename or "").strip()
            if not rel:
                continue
            uploaded.append((rel, await uf.read()))
        res = apply_quick_folder(project_id, uploaded_files=uploaded)
    else:
        body = await request.json()
        fpath = str(body.get("folder_path") or "").strip()
        if not fpath:
            return JSONResponse(status_code=400, content={"ok": False, "error": "يرجى تحديد المجلد أولاً."})
        res = apply_quick_folder(project_id, folder_path=Path(fpath))

    if not res.get("ok"):
        return JSONResponse(status_code=400, content=res)
    return res


@app.post("/api/projects/{project_id}/scan-scenes")
async def api_scan_scenes(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    meta = load_project(project_id)
    scenes_dir = str(payload.get("scenes_dir") or meta.get("scenes_dir") or "").strip()
    raw_text = str(payload.get("raw_text") if payload.get("raw_text") is not None else meta.get("raw_text") or "")
    parsed = parse_numbered_segments(raw_text)
    seg_ids = [s["id"] for s in parsed["segments"]]

    scan = scan_scenes_folder(project_id, scenes_dir, segment_ids=seg_ids, generate_thumbs=True)
    save_project(project_id, {"scenes_dir": scenes_dir, "raw_text": raw_text, "scenes_scan": scan})
    return scan


@app.post("/api/projects/{project_id}/upload-scenes")
async def api_upload_scenes(project_id: str, files: List[UploadFile] = File(...)) -> Dict[str, Any]:
    meta = load_project(project_id)
    pdir = get_project_dir(project_id)
    up_dir = pdir / "uploaded_scenes"
    if up_dir.exists():
        shutil.rmtree(up_dir)
    up_dir.mkdir(parents=True, exist_ok=True)

    saved_count = 0
    for uf in files:
        fname = Path(uf.filename or "").name
        if not fname or Path(fname).suffix.lower() not in SUPPORTED_EXTS:
            continue
        dest = up_dir / fname
        with open(dest, "wb") as f:
            shutil.copyfileobj(uf.file, f)
        saved_count += 1

    if saved_count == 0:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": "لم يتم العثور على صور أو مقاطع فيديو مدعومة في الملفات المحددة."},
        )

    parsed = parse_numbered_segments(meta.get("raw_text") or "")
    seg_ids = [s["id"] for s in parsed["segments"]]
    scan = scan_scenes_folder(project_id, up_dir, segment_ids=seg_ids, generate_thumbs=True)
    save_project(project_id, {"scenes_dir": str(up_dir.resolve()), "scenes_scan": scan})
    return {**scan, "scenes_dir": str(up_dir.resolve())}


@app.post("/api/projects/{project_id}/replace-scene/{seg_id}")
async def api_replace_scene(project_id: str, seg_id: int, file: UploadFile = File(...)) -> Dict[str, Any]:
    """Replace a single segment's scene file during post-export manual review (§10b)."""
    meta = load_project(project_id)
    pdir = get_project_dir(project_id)
    rep_dir = pdir / "replaced_scenes"
    rep_dir.mkdir(parents=True, exist_ok=True)
    orig_name = Path(file.filename or f"scene_{seg_id}.png").name
    ext = Path(orig_name).suffix.lower()
    if ext not in SUPPORTED_EXTS:
        raise HTTPException(status_code=400, detail="صيغة الملف غير مدعومة.")

    dest = rep_dir / f"{seg_id}_{uuid.uuid4().hex[:6]}{ext}"
    with open(dest, "wb") as f:
        shutil.copyfileobj(file.file, f)

    from .scenes import VIDEO_EXTS, generate_scene_thumbnail, probe_scene_media
    is_video = ext in VIDEO_EXTS
    info = probe_scene_media(dest, is_video)
    thumb_name = f"scene_{seg_id}_custom_{uuid.uuid4().hex[:4]}.jpg"
    generate_scene_thumbnail(dest, is_video, pdir / "thumbnails" / thumb_name, force=True)

    overrides = dict(meta.get("overrides") or {})
    seg_ov = dict(overrides.get(str(seg_id)) or {})
    seg_ov["scene"] = {
        "number": seg_id,
        "path": str(dest.resolve()),
        "filename": orig_name,
        "ext": ext,
        "type": "video" if is_video else "image",
        "width": info["width"],
        "height": info["height"],
        "duration": info["duration"],
        "sha256": file_sha256(dest),
        "thumbnail_url": f"/api/projects/{project_id}/thumbnails/{thumb_name}",
    }
    overrides[str(seg_id)] = seg_ov
    meta = save_project(project_id, {"overrides": overrides})

    cuts = load_cuts(project_id)
    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    timeline = build_timeline(cuts, scenes_map, fps=int(meta["settings"].get("fps", 30)), overrides=overrides)
    return {"ok": True, "project": meta, "timeline": timeline}


@app.get("/api/jobs/{job_id}")
def api_job_status(job_id: str) -> Dict[str, Any]:
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="المهمة غير موجودة.")
        return {"ok": True, "job": dict(job)}


@app.post("/api/jobs/{job_id}/cancel")
def api_cancel_job(job_id: str) -> Dict[str, Any]:
    with _JOBS_LOCK:
        ev = _JOB_EVENTS.get(job_id)
        if ev:
            ev.set()
        pev = _JOB_PAUSE_EVENTS.get(job_id)
        if pev:
            pev.clear()
    return {"ok": True}


@app.post("/api/jobs/{job_id}/pause")
def api_pause_job(job_id: str) -> Dict[str, Any]:
    with _JOBS_LOCK:
        pev = _JOB_PAUSE_EVENTS.get(job_id)
        if not pev:
            raise HTTPException(status_code=404, detail="المهمة غير موجودة.")
        pev.set()
        if job_id in _JOBS:
            _JOBS[job_id]["paused"] = True
            _JOBS[job_id]["message"] = "تم الإيقاف المؤقت — اضغط استئناف للمتابعة"
    return {"ok": True, "paused": True}


@app.post("/api/jobs/{job_id}/resume")
def api_resume_job(job_id: str) -> Dict[str, Any]:
    with _JOBS_LOCK:
        pev = _JOB_PAUSE_EVENTS.get(job_id)
        if not pev:
            raise HTTPException(status_code=404, detail="المهمة غير موجودة.")
        pev.clear()
        if job_id in _JOBS:
            _JOBS[job_id]["paused"] = False
            _JOBS[job_id]["message"] = "جاري استئناف المعالجة..."
    return {"ok": True, "paused": False}


@app.put("/api/projects/{project_id}/cuts")
async def api_save_cuts(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    meta = load_project(project_id)
    cuts = payload.get("cuts")
    if not cuts:
        raise HTTPException(status_code=400, detail="بيانات القص غير صالحة.")
    save_cuts(project_id, cuts)
    if payload.get("stage"):
        meta = save_project(project_id, {"stage": payload["stage"]})

    timeline = None
    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    if scenes_map or cuts.get("segments"):
        timeline = build_timeline(
            cuts,
            scenes_map,
            fps=int(meta["settings"].get("fps", 30)),
            overrides=meta.get("overrides") or {},
        )
    return {"ok": True, "cuts": cuts, "timeline": timeline}


@app.post("/api/projects/{project_id}/cuts/{seg_id}/start")
async def api_update_cut_start(project_id: str, seg_id: int, payload: Dict[str, Any]) -> Dict[str, Any]:
    meta = load_project(project_id)
    cuts = load_cuts(project_id)
    if not cuts:
        raise HTTPException(status_code=404, detail="لم يتم إنشاء نقاط القص بعد.")
    new_start = float(payload["start"])
    cuts = update_cut_start_time(cuts, seg_id, new_start)
    save_cuts(project_id, cuts)

    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    timeline = build_timeline(
        cuts,
        scenes_map,
        fps=int(meta["settings"].get("fps", 30)),
        overrides=meta.get("overrides") or {},
    )
    return {"ok": True, "cuts": cuts, "timeline": timeline}


@app.get("/api/ffmpeg/transitions")
def api_ffmpeg_transitions() -> Dict[str, Any]:
    """Dynamically list all xfade transitions supported by the installed FFmpeg binary."""
    import re as _re
    import subprocess as _sp
    from .tools_discovery import get_ffmpeg_bin as _ffbin

    out = [{"id": "cut", "label": "قطع (بدون انتقال)"}]
    try:
        res = _sp.run([_ffbin(), "-hide_banner", "-h", "filter=xfade"], capture_output=True, text=True, timeout=6)
        txt = (res.stdout or "") + "\n" + (res.stderr or "")
        seen = {"cut"}
        for line in txt.splitlines():
            m = _re.match(r"^\s+([a-z0-9_]+)\s+\d+\s+\.\.FV", line)
            if m:
                tid = m.group(1)
                if tid not in seen:
                    seen.add(tid)
                    out.append({"id": tid, "label": tid})
    except Exception:
        pass
    return {"ok": True, "transitions": out}


@app.put("/api/projects/{project_id}/motions")
async def api_save_motions(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    import re as _re

    timing_mode = str(payload.get("timing_mode") or "continuous")
    if timing_mode not in ("continuous", "hold_last_10"):
        timing_mode = "continuous"
    try:
        trans_dur = float(payload.get("transition_duration", 0.4))
    except (TypeError, ValueError):
        trans_dur = 0.4
    trans_dur = max(0.3, min(0.5, trans_dur))
    try:
        g_strength = float(payload.get("global_strength", 7))
    except (TypeError, ValueError):
        g_strength = 7.0
    try:
        snap_pct = float(payload.get("snap_zoom_pct", 30))
    except (TypeError, ValueError):
        snap_pct = 30.0
    try:
        chain_pct = float(payload.get("snap_chain_pct", snap_pct))
    except (TypeError, ValueError):
        chain_pct = snap_pct

    raw_custom = payload.get("custom_transitions")
    clean_custom: List[Dict[str, str]] = []
    if isinstance(raw_custom, list):
        for item in raw_custom[:60]:
            if not isinstance(item, dict):
                continue
            label = str(item.get("label") or "").strip()[:60]
            kind = "expr" if item.get("kind") == "expr" else "xfade"
            code = str(item.get("code") or "").strip()[:300]
            if not label or not code:
                continue
            if kind == "xfade" and not _re.match(r"^[a-z0-9_]{2,40}$", code):
                continue
            if kind == "expr" and any(ch in code for ch in (";", "\n", "\r", "`", "$")):
                continue
            cid = str(item.get("id") or f"custom_{len(clean_custom) + 1}")
            cid = _re.sub(r"[^a-zA-Z0-9_\-]", "", cid)[:48] or f"custom_{len(clean_custom) + 1}"
            clean_custom.append({"id": cid, "label": label, "kind": kind, "code": code})

    motions = {
        "global_strength": max(1.0, min(40.0, g_strength)),
        "snap_zoom_pct": max(5.0, min(60.0, snap_pct)),
        "snap_chain_pct": max(5.0, min(60.0, chain_pct)),
        "timing_mode": timing_mode,
        "transition_duration": round(trans_dur, 2),
        "custom_transitions": clean_custom,
        "assignments": payload.get("assignments") or {},
    }
    save_motions(project_id, motions)
    save_project(project_id, {})
    return {"ok": True, "motions": motions}


@app.post("/api/projects/{project_id}/motions/preview")
async def api_preview_motion(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Render a fast 480p preview MP4 for the selected image motion (3-4s default duration)."""
    meta = load_project(project_id)
    seg_id = int(payload["segment_id"])
    motion = payload.get("motion")
    global_strength = float(payload.get("global_strength", 15))
    dur_s = float(payload.get("duration") or meta["settings"].get("default_motion_duration", 3.5))
    dur_s = max(1.5, min(6.0, dur_s))
    preview_fps = 24
    frame_count = max(24, int(round(dur_s * preview_fps)))

    overrides = meta.get("overrides") or {}
    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    scene = (overrides.get(str(seg_id)) or {}).get("scene") or scenes_map.get(str(seg_id))
    if not scene or scene.get("type") != "image":
        raise HTTPException(status_code=404, detail="الصورة غير موجودة للمعاينة.")

    pdir = get_project_dir(project_id)
    preview_name = f"preview_{seg_id}_{uuid.uuid4().hex[:6]}.mp4"
    out_mp4 = pdir / "previews" / preview_name
    for old in (pdir / "previews").glob(f"preview_{seg_id}_*.mp4"):
        old.unlink(missing_ok=True)

    prof = get_resource_profile(meta.get("settings"))
    cuts = load_cuts(project_id) or {}
    seg = next((s for s in (cuts.get("segments") or []) if int(s.get("id", -1)) == seg_id), None)
    seg_dur = None
    if seg:
        seg_dur = max(0.4, float(seg.get("end", 0)) - float(seg.get("start", 0)))
        dur_s = seg_dur
        frame_count = max(12, int(round(dur_s * preview_fps)))

    audio_path = meta.get("audio_path")
    has_audio = bool(audio_path and Path(audio_path).exists() and seg)
    vid_only = pdir / "previews" / f"vid_{preview_name}"
    render_image_motion_clip(
        src_image=Path(scene["path"]),
        out_clip=vid_only if has_audio else out_mp4,
        frame_count=frame_count,
        width=854,
        height=480,
        fps=preview_fps,
        background_fill=meta["settings"].get("background_fill", "blurred"),
        motion=motion,
        global_strength=global_strength,
        ffmpeg_threads=prof["ffmpeg_threads"] or None,
    )

    if has_audio and vid_only.exists():
        start_s = max(0.0, float(seg.get("start", 0.0)))
        mux_cmd = [
            get_ffmpeg_bin(), "-y",
            *(["-threads", str(prof["ffmpeg_threads"])] if prof["ffmpeg_threads"] else []),
            "-i", str(vid_only),
            "-ss", f"{start_s:.3f}",
            "-t", f"{dur_s:.3f}",
            "-i", str(audio_path),
            "-c:v", "copy",
            "-c:a", "aac",
            "-b:a", "128k",
            "-shortest",
            str(out_mp4),
        ]
        mux_res = subprocess.run(mux_cmd, capture_output=True, text=True)
        if mux_res.returncode == 0 and out_mp4.exists():
            vid_only.unlink(missing_ok=True)
        else:
            os.replace(vid_only, out_mp4)

    return {
        "ok": True,
        "preview_url": f"/api/projects/{project_id}/previews/{preview_name}",
    }


def _resolve_ai_cfg(payload: Dict[str, Any]) -> Dict[str, str]:
    saved_ai = load_global_settings().get("ai_sfx") or {}
    provider = normalize_provider(payload.get("provider") or saved_ai.get("provider") or "gemini")
    raw_base = payload.get("base_url")
    base_url = (
        str(raw_base).strip()
        if isinstance(raw_base, str) and raw_base.strip()
        else str(saved_ai.get("base_url") or DEFAULT_FREELLM_BASE_URL).strip()
    )
    raw_key = payload.get("api_key")
    if payload.get("clear_api_key"):
        api_key = ""
    elif raw_key is None or str(raw_key).strip() in ("", "__KEEP__"):
        api_key = str(saved_ai.get("api_key") or "").strip()
        if not api_key and provider == "gemini":
            api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    else:
        api_key = str(raw_key).strip()

    default_model = "gemini-4-hydrogen" if provider == "gemini" else ""
    raw_model = payload.get("model")
    model = (
        str(raw_model).strip()
        if isinstance(raw_model, str) and raw_model.strip()
        else str(saved_ai.get("model") or default_model).strip()
    )
    if provider == "gemini" and model not in ("gemini-4-hydrogen", "gemini-3.1-flash-lite"):
        model = "gemini-4-hydrogen"
    return {
        "provider": provider,
        "base_url": base_url,
        "api_key": api_key,
        "model": model,
    }


@app.post("/api/projects/{project_id}/translate-scenes")
async def api_translate_scenes(project_id: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Translate the full numbered script/scenes in ONE batch call and split per scene ID in scene_translations.json."""
    import hashlib

    payload = payload or {}
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    raw_text_override = payload.get("raw_text")
    if isinstance(raw_text_override, str) and raw_text_override.strip():
        meta = save_project(project_id, {"raw_text": raw_text_override})

    cuts = load_cuts(project_id) or {}
    segments = cuts.get("segments") or []

    # Always prefer parsing the full numbered script when present so batch context stays intact
    script_text = (raw_text_override if isinstance(raw_text_override, str) else meta.get("raw_text") or "").strip()
    if script_text and (isinstance(raw_text_override, str) or not segments):
        parsed_script = parse_numbered_segments(script_text)
        if parsed_script.get("segments"):
            segments = parsed_script["segments"]

    target_seg_id = payload.get("segment_id")
    if target_seg_id is not None:
        segments = [s for s in segments if str(s.get("id")) == str(target_seg_id)]

    cached = load_scene_translations(project_id)
    items: Dict[str, Dict[str, str]] = dict(cached.get("items") or {})

    to_translate: List[Dict[str, Any]] = []
    saved_arabic = False
    for seg in segments:
        sid = str(seg.get("id"))
        src = str(seg.get("text") or seg.get("matched_text") or "").strip()
        if not src:
            continue
        shash = hashlib.sha1(src.encode("utf-8")).hexdigest()[:16]
        prev = items.get(sid)
        # Re-translate if previous cached row wasn't actually Arabic for non-Arabic source
        if (
            prev
            and prev.get("source_hash") == shash
            and prev.get("ar")
            and (is_mostly_arabic(src) or has_arabic_chars(prev.get("ar", "")))
        ):
            continue
        if is_mostly_arabic(src):
            items[sid] = {
                "source_hash": shash,
                "source": src,
                "ar": src,
                "en": (prev or {}).get("en", "") if (prev and prev.get("source_hash") == shash) else "",
            }
            saved_arabic = True
            continue
        to_translate.append({"id": sid, "text": src, "hash": shash})

    if saved_arabic and not to_translate:
        save_scene_translations(project_id, {"items": items})
        return {"ok": True, "skipped_arabic": True, "translated_count": 0, "scene_translations": {"items": items}}

    if not to_translate:
        return {"ok": True, "translated_count": 0, "scene_translations": {"items": items}}

    cfg = _resolve_ai_cfg(payload)
    if cfg["provider"] == "gemini" and not cfg["api_key"]:
        if saved_arabic:
            save_scene_translations(project_id, {"items": items})
        return {
            "ok": False,
            "missing_key": True,
            "error": "يرجى إدخال وحفظ مفتاح Google AI Studio API أولاً من إعدادات الذكاء الاصطناعي (أو التبديل إلى FreeLLM).",
            "scene_translations": {"items": items},
        }

    try:
        batch_res = translate_scenes_ai(
            api_key=cfg["api_key"],
            scenes=[{"id": row["id"], "text": row["text"]} for row in to_translate],
            model=cfg["model"],
            provider=cfg["provider"],
            base_url=cfg["base_url"],
        )
        translated_count = 0
        for row in to_translate:
            sid = row["id"]
            ar = str((batch_res.get(sid) or {}).get("ar") or "").strip()
            if ar and has_arabic_chars(ar):
                items[sid] = {
                    "source_hash": row["hash"],
                    "source": row["text"],
                    "ar": ar,
                    "en": row["text"],
                }
                translated_count += 1
        if translated_count == 0:
            return {
                "ok": False,
                "error": "لم يُرجِع مزود الذكاء الاصطناعي ترجمة عربية فعلية. جرّب نموذجاً آخر أو تحقق من الاتصال.",
                "scene_translations": {"items": items},
            }
        save_scene_translations(project_id, {"items": items})
        ordered_ids = [int(s["id"]) for s in segments if str(s.get("id", "")).isdigit()]
        translated_raw_text = _format_numbered_translations(items, ordered_ids=ordered_ids)
        save_project(project_id, {"translated_raw_text": translated_raw_text})
        return {
            "ok": True,
            "translated_count": translated_count,
            "translated_raw_text": translated_raw_text,
            "scene_translations": {"items": items},
        }
    except (ValueError, ConnectionError, RuntimeError) as exc:
        return {"ok": False, "error": str(exc), "scene_translations": {"items": items}}


@app.post("/api/projects/{project_id}/export-scene/{seg_id}")
async def api_export_single_scene(project_id: str, seg_id: int) -> Dict[str, Any]:
    """Stage 2 independent per-scene export: render and mux just one scene with its audio slice."""
    meta = load_project(project_id)
    cuts = load_cuts(project_id)
    if not cuts:
        return JSONResponse(status_code=400, content={"ok": False, "error": "يرجى إتمام مرحلة القص أولاً."})
    audio_path = meta.get("audio_path")
    if not audio_path or not Path(audio_path).exists():
        return JSONResponse(status_code=400, content={"ok": False, "error": "ملف الصوت غير موجود."})

    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    timeline = build_timeline(
        cuts,
        scenes_map,
        fps=int(meta["settings"].get("fps", 30)),
        overrides=meta.get("overrides") or {},
    )
    item = next((it for it in timeline["items"] if int(it["segment_id"]) == int(seg_id)), None)
    if not item:
        raise HTTPException(status_code=404, detail="المشهد غير موجود في الخط الزمني.")

    motions = load_motions(project_id)
    motion = (motions.get("assignments") or {}).get(str(seg_id)) if item["scene_type"] == "image" else None
    global_strength = float(motions.get("global_strength", meta["settings"].get("default_motion_strength", 15)))
    res = export_single_scene_with_audio(
        project_id=project_id,
        item=item,
        audio_path=Path(audio_path),
        settings=meta["settings"],
        motion=motion,
        global_strength=global_strength,
    )
    return res


@app.post("/api/projects/{project_id}/export")
async def api_start_export(project_id: str) -> Dict[str, Any]:
    meta = load_project(project_id)
    cuts = load_cuts(project_id)
    if not cuts:
        return JSONResponse(status_code=400, content={"ok": False, "error": "يرجى إتمام مرحلة التفريغ والقص أولاً."})

    audio_path = meta.get("audio_path")
    if not audio_path or not Path(audio_path).exists():
        return JSONResponse(status_code=400, content={"ok": False, "error": "ملف الصوت غير موجود."})

    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    timeline = build_timeline(
        cuts,
        scenes_map,
        fps=int(meta["settings"].get("fps", 30)),
        overrides=meta.get("overrides") or {},
    )
    motions = load_motions(project_id)

    job_id = uuid.uuid4().hex[:10]
    cancel_ev = threading.Event()
    pause_ev = threading.Event()
    with _JOBS_LOCK:
        _JOB_EVENTS[job_id] = cancel_ev
        _JOB_PAUSE_EVENTS[job_id] = pause_ev
        _JOBS[job_id] = {
            "id": job_id,
            "type": "export",
            "stage_num": 2,
            "paused": False,
            "status": "running",
            "progress": 0.0,
            "elapsed": 0.0,
            "eta": None,
            "message": "جاري بدء التصدير...",
            "clip_states": {int(it["segment_id"]): "waiting" for it in timeline["items"]},
            "report": None,
            "error": None,
        }

    def _run_export() -> None:
        try:
            def _on_prog(info: Dict[str, Any]) -> None:
                _update_job(job_id, **info)

            report = export_timeline_video(
                project_id=project_id,
                audio_path=Path(audio_path),
                timeline=timeline,
                settings=meta["settings"],
                motions_data=motions,
                progress_callback=_on_prog,
                cancel_event=cancel_ev,
                pause_event=pause_ev,
            )
            save_project(project_id, {"stage": "export", "export_report": report})
            _update_job(job_id, status="done", progress=100.0, report=report, message="اكتمل التصدير بنجاح!")
        except InterruptedError as exc:
            _update_job(job_id, status="cancelled", error=str(exc), message="تم إلغاء التصدير.")
        except Exception as exc:
            logger.exception("Export failed: %s", exc)
            _update_job(
                job_id,
                status="error",
                error="حدث خطأ أثناء تصيير الفيديو. تأكد من تثبيت FFmpeg وراجع ملف السجل.",
                message="فشل التصدير.",
            )

    threading.Thread(target=_run_export, daemon=True).start()
    return {"ok": True, "job_id": job_id}


@app.get("/api/projects/{project_id}/output/final.mp4")
def api_get_output_video(project_id: str):
    pdir = get_project_dir(project_id)
    out = pdir / "output" / "final.mp4"
    if not out.exists():
        raise HTTPException(status_code=404, detail="الفيديو النهائي غير موجود بعد.")
    return FileResponse(out, media_type="video/mp4")


@app.get("/api/projects/{project_id}/output/{filename}")
def api_get_scene_output_video(project_id: str, filename: str):
    pdir = get_project_dir(project_id)
    safe_name = Path(filename).name
    out = pdir / "output" / safe_name
    if not out.exists():
        raise HTTPException(status_code=404, detail="ملف المخرجات غير موجود.")
    return FileResponse(out, media_type="video/mp4")


@app.get("/api/projects/{project_id}/thumbnails/{filename}")
def api_get_thumbnail(project_id: str, filename: str):
    pdir = get_project_dir(project_id)
    safe_name = Path(filename).name
    fpath = pdir / "thumbnails" / safe_name
    if not fpath.exists():
        raise HTTPException(status_code=404, detail="الصورة المصغرة غير موجودة.")
    return FileResponse(fpath)


@app.get("/api/projects/{project_id}/previews/{filename}")
def api_get_preview(project_id: str, filename: str):
    pdir = get_project_dir(project_id)
    safe_name = Path(filename).name
    fpath = pdir / "previews" / safe_name
    if not fpath.exists():
        raise HTTPException(status_code=404, detail="المعاينة غير موجودة.")
    return FileResponse(fpath, media_type="video/mp4")


@app.get("/api/projects/{project_id}/scene-file/{seg_id}")
def api_get_scene_file(project_id: str, seg_id: int):
    meta = load_project(project_id)
    overrides = meta.get("overrides") or {}
    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    scene = (overrides.get(str(seg_id)) or {}).get("scene") or scenes_map.get(str(seg_id))
    if not scene or not scene.get("path") or not Path(scene["path"]).exists():
        raise HTTPException(status_code=404, detail="ملف المشهد غير موجود.")
    return FileResponse(scene["path"])


@app.post("/api/system/pick-folder")
def api_pick_folder() -> Dict[str, Any]:
    """Open native Windows folder picker dialog (PowerShell) on localhost."""
    if platform.system() == "Windows":
        ps_script = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; "
            "$dlg.Description = 'اختر مجلد المشاهد المرقمة'; "
            "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }"
        )
        res = subprocess.run(["powershell", "-NoProfile", "-Command", ps_script], capture_output=True, text=True)
        path = res.stdout.strip()
        return {"ok": bool(path), "path": path}
    return {"ok": False, "path": "", "error": "منتقي المجلدات الأصلي متاح على نظام ويندوز، أو يمكنك سحب الملفات وإفلاتها هنا."}


@app.post("/api/system/open-path")
async def api_open_path(payload: Dict[str, Any]) -> Dict[str, Any]:
    target = str(payload.get("target") or "")
    project_id = payload.get("project_id")
    path_to_open: Optional[Path] = None

    if target == "log":
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        if not LOG_FILE.exists():
            LOG_FILE.write_text("", encoding="utf-8")
        path_to_open = LOG_FILE
    elif project_id:
        pdir = get_project_dir(str(project_id))
        if target == "output_folder":
            path_to_open = pdir / "output"
        elif target == "output_video":
            path_to_open = pdir / "output" / "final.mp4"

    if not path_to_open or not path_to_open.exists():
        return {"ok": False, "error": "المسار المطلوب غير موجود."}

    if platform.system() == "Windows":
        os.startfile(str(path_to_open))  # type: ignore[attr-defined]
        return {"ok": True}
    return {"ok": True, "path": str(path_to_open)}


@app.get("/api/system/problem-report")
def api_problem_report() -> Dict[str, Any]:
    return {"ok": True, "report": build_problem_report(check_binaries())}


# ---------- Global Settings, GitHub Delta Patch Updater, Local Fallback & Rollback ----------

def _trigger_swap_and_restart(pending_payload: Dict[str, Any]) -> None:
    """Write pending swap marker and exit engine cleanly so helper/supervisor swaps unlocked files and restarts."""
    pending_file = BASE_DIR / "staging" / ".pending_swap.json"
    _atomic_write_json(pending_file, pending_payload)

    def _exit_soon() -> None:
        time.sleep(0.35)
        if os.environ.get("AUTOCUT_SUPERVISED") == "1":
            os._exit(42)
        else:
            cmd = [
                sys.executable, "-m", "app.updater_helper",
                "--action", pending_payload["action"],
                "--base-dir", str(BASE_DIR),
                "--wait-pid", str(os.getpid()),
                "--restart",
            ]
            if pending_payload["action"] == "apply":
                cmd += ["--stage-dir", str(pending_payload["stage_dir"])]
            elif pending_payload["action"] == "rollback":
                cmd += ["--backup-id", str(pending_payload["backup_id"])]
            subprocess.Popen(cmd, cwd=str(BASE_DIR))
            os._exit(0)

    threading.Thread(target=_exit_soon, daemon=True).start()


@app.get("/api/settings/global")
def api_get_global_settings() -> Dict[str, Any]:
    return {"ok": True, **get_public_global_settings(), "version": get_app_version()}


@app.put("/api/settings/global")
async def api_save_global_settings(payload: Dict[str, Any]) -> Dict[str, Any]:
    save_global_settings(payload)
    return {"ok": True, **get_public_global_settings()}


@app.post("/api/updates/test-connection")
async def api_updates_test_connection(payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = payload or {}
    saved = load_global_settings()["update_source"]
    repo = str(payload.get("repo") if payload.get("repo") is not None else saved.get("repo", "")).strip()
    branch = str(payload.get("branch") if payload.get("branch") is not None else saved.get("branch", "main")).strip() or "main"
    subfolder = str(payload.get("subfolder") if payload.get("subfolder") is not None else saved.get("subfolder", "auto")).strip() or "auto"
    raw_tok = payload.get("token")
    token = saved.get("token", "") if (raw_tok is None or raw_tok == "__KEEP__") else str(raw_tok).strip()

    try:
        res = test_github_connection(repo=repo, branch=branch, subfolder=subfolder, token=token)
        return res
    except UpdaterError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})


@app.get("/api/updates/check")
def api_updates_check() -> Dict[str, Any]:
    try:
        return check_github_version_only()
    except UpdaterError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})


@app.post("/api/updates/plan")
def api_updates_plan() -> Dict[str, Any]:
    try:
        return plan_github_update()
    except UpdaterError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})


@app.get("/api/updates/staged")
def api_updates_staged() -> Dict[str, Any]:
    return {"ok": True, "staged": get_ready_staged_update()}


@app.post("/api/updates/discard-staged")
def api_updates_discard_staged() -> Dict[str, Any]:
    discard_staged_update()
    return {"ok": True}


@app.post("/api/updates/download")
def api_updates_download() -> Dict[str, Any]:
    """Step 1: Download & SHA-1 verify changed files into staging/ WITHOUT applying or restarting."""
    try:
        plan = plan_github_update(include_commits=False)
    except UpdaterError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})

    if not plan.get("update_available") and plan.get("change_count", 0) == 0:
        return {"ok": True, "already_latest": True, "version": plan["local_version"]}

    job_id = uuid.uuid4().hex[:10]
    cancel_ev = threading.Event()
    with _JOBS_LOCK:
        _JOB_EVENTS[job_id] = cancel_ev
        _JOBS[job_id] = {
            "id": job_id,
            "type": "update_download",
            "status": "running",
            "progress": 0.0,
            "bytes_downloaded": 0,
            "total_bytes": plan["total_bytes"],
            "mb_downloaded": 0.0,
            "total_mb": plan["total_mb"],
            "speed_mb_s": 0.0,
            "message": "جاري بدء تنزيل ملفات التحديث...",
            "staged": None,
            "error": None,
        }

    def _run_download() -> None:
        try:
            def _on_prog(info: Dict[str, Any]) -> None:
                _update_job(
                    job_id,
                    progress=info.get("percent", 0.0),
                    bytes_downloaded=info.get("bytes_downloaded", 0),
                    total_bytes=info.get("total_bytes", 0),
                    mb_downloaded=info.get("mb_downloaded", 0.0),
                    total_mb=info.get("total_mb", 0.0),
                    speed_mb_s=info.get("speed_mb_s", 0.0),
                    message=info.get("message", "جاري التنزيل..."),
                )

            stage_github_update(plan, progress_callback=_on_prog, cancel_event=cancel_ev)
            ready = get_ready_staged_update()
            _update_job(
                job_id,
                status="done",
                progress=100.0,
                staged=ready,
                message="تم تنزيل التحديث والتحقق منه ✓ — اضغط «تطبيق التحديث» لتفعيله فوراً.",
            )
        except InterruptedError as exc:
            _update_job(job_id, status="cancelled", error=str(exc), message="تم إلغاء التنزيل.")
        except UpdaterError as exc:
            _update_job(job_id, status="error", error=str(exc), message="تعذر تنزيل التحديث.")
        except Exception as exc:
            logger.error("Update download error: %s", redact_secrets(str(exc)))
            _update_job(job_id, status="error", error="حدث خطأ أثناء تنزيل التحديث. لم يتم تغيير أي ملف.", message="فشل التنزيل.")

    threading.Thread(target=_run_download, daemon=True).start()
    return {"ok": True, "job_id": job_id, "plan": plan}


@app.post("/api/updates/apply-staged")
def api_updates_apply_staged() -> Dict[str, Any]:
    """
    Step 2: Apply already-downloaded update cleanly while preserving projects & settings.json.
    - Pure frontend/metadata updates apply IN-PLACE instantly (mode='refresh', no server restart!).
    - Backend Python updates swap cleanly via supervisor/helper (mode='reload_server', returns old_boot_id).
    """
    staged = get_ready_staged_update()
    if not staged:
        return JSONResponse(status_code=400, content={"ok": False, "error": "لا يوجد تحديث منزّل جاهز للتطبيق. نزّل التحديث أولاً."})

    stage_root = Path(staged["stage_root"])
    plan = _read_json(stage_root / "plan.json")
    if not isinstance(plan, dict):
        discard_staged_update()
        return JSONResponse(status_code=400, content={"ok": False, "error": "ملف خطة التحديث غير صالح. يرجى إعادة تنزيل التحديث."})

    if is_frontend_only_plan(plan):
        res = apply_staged_update(BASE_DIR, stage_root, skip_self_test=True)
        if not res.get("ok"):
            return JSONResponse(status_code=400, content=res)
        return {
            "ok": True,
            "mode": "refresh",
            "new_version": res.get("new_version"),
            "changelog": res.get("changelog") or [],
            "message": "تم تطبيق التحديث بنجاح ✓ جاري تحديث الواجهة...",
        }

    # Backend Python files changed: swap cleanly via helper/supervisor and wait for new boot_id
    target_ver = str(plan.get("new_version") or staged.get("new_version") or "")
    _trigger_swap_and_restart({"action": "apply", "stage_dir": str(stage_root)})
    return {
        "ok": True,
        "mode": "reload_server",
        "old_boot_id": SERVER_BOOT_ID,
        "new_version": target_ver,
        "message": "جاري تطبيق التحديث وتحديث الصفحة تلقائياً...",
    }


@app.post("/api/updates/apply")
def api_updates_apply() -> Dict[str, Any]:
    """Legacy wrapper: downloads into staging (or uses existing staged update)."""
    return api_updates_download()


@app.post("/api/updates/local-zip")
async def api_updates_local_zip(file: UploadFile = File(...)) -> Dict[str, Any]:
    """Offline fallback: stage update from an uploaded .zip release ready for one-click Apply."""
    tmp_zip = BASE_DIR / "staging" / f"upload_{uuid.uuid4().hex[:6]}.zip"
    tmp_zip.parent.mkdir(parents=True, exist_ok=True)
    try:
        with open(tmp_zip, "wb") as f:
            shutil.copyfileobj(file.file, f)
        res = stage_local_update(tmp_zip)
        return {"ok": True, "staged": res["staged"], "plan": res["plan"]}
    except UpdaterError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})
    finally:
        tmp_zip.unlink(missing_ok=True)


@app.post("/api/updates/local-folder")
async def api_updates_local_folder(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Offline fallback: stage update from a local folder path ready for one-click Apply."""
    folder = str(payload.get("path") or "").strip()
    try:
        res = stage_local_update(Path(folder))
        return {"ok": True, "staged": res["staged"], "plan": res["plan"]}
    except UpdaterError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})


@app.get("/api/updates/backups")
def api_updates_backups() -> Dict[str, Any]:
    return {"ok": True, "backups": list_backups()}


@app.post("/api/updates/rollback")
async def api_updates_rollback(payload: Dict[str, Any]) -> Dict[str, Any]:
    backup_id = str(payload.get("backup_id") or "").strip()
    if not backup_id:
        return JSONResponse(status_code=400, content={"ok": False, "error": "يرجى اختيار نسخة احتياطية للتراجع إليها."})
    bdir = BASE_DIR / "backups" / Path(backup_id).name
    if not (bdir / "backup_meta.json").exists():
        return JSONResponse(status_code=404, content={"ok": False, "error": "النسخة الاحتياطية غير موجودة."})
    _trigger_swap_and_restart({"action": "rollback", "backup_id": Path(backup_id).name})
    return {"ok": True, "restarting": True, "old_boot_id": SERVER_BOOT_ID}


@app.post("/api/updates/ack-result")
def api_updates_ack_result() -> Dict[str, Any]:
    res_file = BASE_DIR / "staging" / "last_update_result.json"
    if res_file.exists():
        res_file.unlink(missing_ok=True)
    return {"ok": True}


# ---------- Stage 5: Sound Effects (SFX) Library, AI Planner & Timeline Plan ----------

@app.get("/api/sfx-library")
def api_list_sfx_library(search: str = "", offset: int = 0, limit: int = 60) -> Dict[str, Any]:
    data = list_sfx_library(search=search, offset=offset, limit=limit)
    return {"ok": True, **data}


@app.post("/api/sfx-library/upload")
async def api_upload_sfx_batch(files: List[UploadFile] = File(...)) -> Dict[str, Any]:
    if not files:
        return JSONResponse(status_code=400, content={"ok": False, "error": "يرجى اختيار ملف صوتي واحد على الأقل."})
    payload: List[tuple] = []
    for f in files:
        raw = await f.read()
        payload.append((f.filename or "sfx.wav", raw))
    res = add_sfx_batch(payload)
    return {"ok": True, **res}


@app.patch("/api/sfx-library/{sfx_id}")
async def api_rename_sfx(sfx_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    name = str(payload.get("name") or "").strip()
    try:
        item = rename_sfx_item(sfx_id, name)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})
    if not item:
        raise HTTPException(status_code=404, detail="المؤثر الصوتي غير موجود.")
    return {"ok": True, "item": item}


@app.delete("/api/sfx-library/{sfx_id}")
def api_delete_sfx(sfx_id: str) -> Dict[str, Any]:
    deleted = delete_sfx_item(sfx_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="المؤثر الصوتي غير موجود.")
    return {"ok": True}


@app.get("/api/sfx-library/{sfx_id}/audio")
def api_get_sfx_audio(sfx_id: str):
    fpath = get_sfx_file_path(sfx_id)
    if not fpath or not fpath.exists():
        raise HTTPException(status_code=404, detail="ملف المؤثر غير موجود.")
    return FileResponse(fpath)


@app.post("/api/sfx-library/suggest-names")
async def api_suggest_sfx_names(payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = payload or {}
    cfg = _resolve_ai_cfg(payload)

    lib = list_sfx_library(search="", offset=0, limit=500)
    target_ids = payload.get("ids")
    items = lib["items"]
    if isinstance(target_ids, list) and target_ids:
        tset = {str(x) for x in target_ids}
        items = [it for it in items if it.get("id") in tset]
    try:
        suggestions = suggest_sfx_names_ai(
            api_key=cfg["api_key"],
            items=items,
            model=cfg["model"],
            provider=cfg["provider"],
            base_url=cfg["base_url"],
        )
        return {"ok": True, "suggestions": suggestions}
    except (ValueError, ConnectionError, RuntimeError) as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})


@app.post("/api/sfx-ai/save")
async def api_save_sfx_ai_settings(payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Explicitly save shared AI provider, OpenAI base URL, API key, model, and connection status persistently."""
    payload = payload or {}
    cfg = _resolve_ai_cfg(payload)
    try:
        base_url = normalize_base_url(cfg["base_url"]) if cfg["provider"] == "freellm" else (cfg["base_url"] or DEFAULT_FREELLM_BASE_URL)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})

    updates: Dict[str, Any] = {
        "provider": cfg["provider"],
        "base_url": base_url,
        "model": cfg["model"],
    }
    if payload.get("clear_api_key"):
        updates["api_key"] = ""
    elif isinstance(payload.get("api_key"), str) and payload["api_key"].strip() not in ("", "__KEEP__"):
        updates["api_key"] = payload["api_key"].strip()
    if "connected" in payload:
        updates["connected"] = bool(payload.get("connected"))
        if updates["connected"]:
            updates["last_tested_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    save_global_settings({"ai_sfx": updates})
    pub = get_public_global_settings()
    return {
        "ok": True,
        "ai_sfx": pub["ai_sfx"],
        "message": "تم حفظ إعدادات الاتصال والمفتاح بشكل دائم ✓",
    }


@app.post("/api/sfx-ai/test-connection")
async def api_test_sfx_ai_connection(payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Real HTTP connection test for Gemini or local FreeLLM. Never fakes success or wipes saved keys."""
    payload = payload or {}
    cfg = _resolve_ai_cfg(payload)
    try:
        res = test_ai_connection(
            api_key=cfg["api_key"],
            model=cfg["model"],
            provider=cfg["provider"],
            base_url=cfg["base_url"],
        )
        if payload.get("save_on_success"):
            save_updates: Dict[str, Any] = {
                "provider": res["provider"],
                "base_url": res.get("base_url") or cfg["base_url"] or DEFAULT_FREELLM_BASE_URL,
                "model": res["model"],
                "connected": True,
                "last_tested_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            if isinstance(payload.get("api_key"), str) and payload["api_key"].strip() not in ("", "__KEEP__"):
                save_updates["api_key"] = payload["api_key"].strip()
            save_global_settings({"ai_sfx": save_updates})
        return {**res, "models": res.get("models") or (FREE_LLM_MODELS if res["provider"] == "gemini" else [])}
    except (ValueError, ConnectionError, RuntimeError) as exc:
        if payload.get("save_on_success"):
            save_global_settings({"ai_sfx": {"connected": False}})
        return JSONResponse(status_code=400, content={"ok": False, "connected": False, "error": str(exc)})


@app.get("/api/projects/{project_id}/sfx-plan")
def api_get_project_sfx_plan(project_id: str) -> Dict[str, Any]:
    try:
        load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    plan = load_sfx_plan(project_id)
    return {"ok": True, "sfx_plan": plan, "hard_max_sfx_pct": HARD_MAX_SFX_PCT}


@app.put("/api/projects/{project_id}/sfx-plan")
async def api_save_project_sfx_plan(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    audio_dur = float(meta.get("audio_duration") or 0.0)
    plan = save_sfx_plan(project_id, payload, audio_duration=audio_dur)
    return {"ok": True, "sfx_plan": plan}


@app.post("/api/projects/{project_id}/sfx-ai-suggest")
async def api_project_sfx_ai_suggest(project_id: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = payload or {}
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")

    cuts = load_cuts(project_id) or {}
    segments = cuts.get("segments") or []
    transcript = load_transcript(project_id)
    audio_dur = float(meta.get("audio_duration") or 0.0)
    if audio_dur <= 0 and segments:
        audio_dur = max(float(s.get("end") or 0.0) for s in segments)

    cfg = _resolve_ai_cfg(payload)
    curr_plan = load_sfx_plan(project_id)
    req_max = payload.get("max_sfx_pct", curr_plan.get("max_sfx_pct", DEFAULT_MAX_SFX_PCT))
    max_sfx_pct = min(HARD_MAX_SFX_PCT, max(5.0, float(req_max)))

    lib = list_sfx_library(search="", offset=0, limit=500)
    try:
        result = plan_sfx_placements_ai(
            api_key=cfg["api_key"],
            model=cfg["model"],
            segments=segments,
            transcript=transcript,
            library_items=lib["items"],
            audio_duration=audio_dur,
            max_sfx_pct=max_sfx_pct,
            provider=cfg["provider"],
            base_url=cfg["base_url"],
        )
        merged_placements = merge_ai_sfx_preserving_motion(
            curr_plan.get("placements") or [],
            result.get("placements", []),
        )
        return {
            "ok": True,
            "placements": merged_placements,
            "ignored_warnings": result.get("ignored_warnings", []),
            "preserved_motion_sfx": sum(1 for p in merged_placements if p.get("source") == "motion_graphics"),
        }
    except (ValueError, ConnectionError, RuntimeError) as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})


# ---------- Stage 5: Motion Graphics (Remotion Date Badge + Pre-flight + SFX Sync) ----------

_MG_RENDER_JOBS: Dict[str, Dict[str, Any]] = {}


def _build_mg_timeline(meta: Dict[str, Any], cuts: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if not cuts or not (meta.get("scenes_scan") or {}).get("scenes"):
        return None
    try:
        return build_timeline(
            cuts,
            (meta["scenes_scan"] or {}).get("scenes") or {},
            fps=int(meta["settings"].get("fps", 30)),
            overrides=meta.get("overrides") or {},
        )
    except Exception:
        return None


@app.get("/api/projects/{project_id}/motion-graphics")
def api_get_motion_graphics(project_id: str) -> Dict[str, Any]:
    try:
        load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    mg = load_motion_graphics(project_id)
    gs = get_public_global_settings()
    return {
        "ok": True,
        "motion_graphics": mg,
        "template_sfx": gs.get("motion_graphics_sfx") or {},
    }


@app.put("/api/motion-graphics/template-sfx")
async def api_save_mg_template_sfx(payload: Dict[str, Any]) -> Dict[str, Any]:
    tpl = str(payload.get("template") or "date_badge").strip()
    sfx_id = str(payload.get("sfx_id") or "").strip()
    vol = max(1.0, min(45.0, float(payload.get("volume_pct", 25.0))))
    saved = save_global_settings({"motion_graphics_sfx": {tpl: {"sfx_id": sfx_id, "volume_pct": vol}}})
    return {"ok": True, "template_sfx": saved.get("motion_graphics_sfx") or {}}


@app.post("/api/projects/{project_id}/motion-graphics/preflight")
async def api_mg_preflight(project_id: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = payload or {}
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    cuts = load_cuts(project_id)
    transcript = load_transcript(project_id)
    ai_cfg = _resolve_ai_cfg(payload)
    run_remote = bool(payload.get("run_remote_probes", True))
    res = run_preflight_check(
        project_id=project_id,
        meta=meta,
        cuts=cuts,
        transcript=transcript,
        ai_cfg=ai_cfg,
        run_remote_probes=run_remote,
    )
    return res


@app.post("/api/motion-graphics/install-remotion")
def api_mg_install_remotion() -> Dict[str, Any]:
    res = install_remotion_once()
    if not res.get("ok"):
        return JSONResponse(status_code=400, content=res)
    return res


@app.post("/api/projects/{project_id}/motion-graphics/analyze")
async def api_mg_analyze(project_id: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = payload or {}
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    cuts = load_cuts(project_id)
    if not cuts or not (cuts.get("segments") or []):
        return JSONResponse(status_code=400, content={"ok": False, "error": "لا توجد مقاطع مطابقة في المشروع. أكمل التفريغ والمطابقة أولاً."})
    transcript = load_transcript(project_id)
    ai_cfg = _resolve_ai_cfg(payload)
    timeline = _build_mg_timeline(meta, cuts)
    single_mode = bool(payload.get("single_scene_mode", True))
    try:
        res = analyze_scenes_for_date_badge(
            project_id=project_id,
            meta=meta,
            cuts=cuts,
            transcript=transcript,
            ai_cfg=ai_cfg,
            timeline=timeline,
            single_scene_mode=single_mode,
        )
        return res
    except (ValueError, ConnectionError, RuntimeError) as exc:
        return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})
    except Exception as exc:
        logger.exception("Motion graphics analyze failed: %s", exc)
        return JSONResponse(status_code=500, content={"ok": False, "error": f"تعذر تحليل المشاهد بالـ AI: {exc}"})


@app.post("/api/projects/{project_id}/motion-graphics/items")
async def api_mg_add_manual_item(project_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    cuts = load_cuts(project_id) or {}
    segments = cuts.get("segments") or []
    sid = int(payload.get("scene_id") or 0)
    seg = next((s for s in segments if int(s["id"]) == sid), None)
    if not seg:
        return JSONResponse(status_code=404, content={"ok": False, "error": "رقم المشهد غير موجود في المشروع."})

    transcript = load_transcript(project_id)
    date_text = str(payload.get("date_text") or "").strip() or "1941"
    label_text = str(payload.get("label_text") or "").strip()
    trigger = str(payload.get("word_trigger") or date_text).strip()
    s_start = float(seg.get("start") or 0.0)
    s_end = float(seg.get("end") or (s_start + 3.0))
    s_dur = max(0.2, s_end - s_start)

    match_info = find_trigger_timestamp(trigger, date_text, transcript, s_start, s_end)
    raw_off = max(0.0, float(match_info["word_abs_sec"]) - s_start) if (match_info["found"] and match_info["word_abs_sec"] is not None) else 0.0
    motions = load_motions(project_id)
    assignments = motions.get("assignments") or {}
    tr_dur = float(motions.get("transition_duration") or 0.4)
    has_prev_tr = bool((assignments.get(str(sid - 1)) or {}).get("transition_after", "cut") not in ("", "cut", "none"))
    has_next_tr = bool((assignments.get(str(sid)) or {}).get("transition_after", "cut") not in ("", "cut", "none"))
    win = enforce_timing_window(raw_off, s_dur, MG_DEFAULT_DURATION, has_prev_tr, has_next_tr, tr_dur)

    mg = load_motion_graphics(project_id)
    items = [it for it in (mg.get("items") or []) if int(it.get("scene_id") or 0) != sid]
    item = {
        "id": f"mg_{sid}_{uuid.uuid4().hex[:6]}",
        "scene_id": sid,
        "sentence": str(seg.get("text") or ""),
        "template": "date_badge",
        "enabled": True,
        "fields": {"date_text": date_text, "label_text": label_text, "accent_color": "#6C9BFF"},
        "word_trigger": trigger,
        "matched_word_text": match_info.get("matched_text", ""),
        "trigger_match_status": match_info["match_status"],
        "word_abs_sec": match_info["word_abs_sec"],
        "start_offset_sec": win["start_offset_sec"],
        "duration_sec": win["duration_sec"],
        "scene_start_sec": round(s_start, 3),
        "scene_duration": round(s_dur, 3),
        "timing_adjusted": bool(win["timing_adjusted"]),
        "timing_warning": " | ".join(w for w in (match_info.get("warning"), win.get("timing_warning")) if w),
        "x": 0.22,
        "y": 0.22,
        "reason": "أضيف يدوياً بواسطة المستخدم.",
        "status": "suggested",
        "error_message": "",
        "overlay_path": "",
        "preview_path": "",
        "comp_cache_path": "",
    }
    items.append(item)
    items.sort(key=lambda z: int(z.get("scene_id") or 0))
    mg["items"] = items
    saved = save_motion_graphics(project_id, mg)
    return {"ok": True, "item": item, "motion_graphics": saved}


@app.patch("/api/projects/{project_id}/motion-graphics/items/{item_id}")
async def api_mg_update_item(project_id: str, item_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    mg = load_motion_graphics(project_id)
    target = next((it for it in (mg.get("items") or []) if it.get("id") == item_id), None)
    if not target:
        return JSONResponse(status_code=404, content={"ok": False, "error": "عنصر الموشن غير موجود."})

    if "enabled" in payload:
        target["enabled"] = bool(payload["enabled"])
    if "x" in payload:
        target["x"] = round(max(0.12, min(0.88, float(payload["x"]))), 4)
    if "y" in payload:
        target["y"] = round(max(0.12, min(0.88, float(payload["y"]))), 4)
    if "fields" in payload and isinstance(payload["fields"], dict):
        f = dict(target.get("fields") or {})
        f.update(payload["fields"])
        target["fields"] = f
    if "word_trigger" in payload:
        target["word_trigger"] = str(payload["word_trigger"] or "").strip()

    recalc_timing = False
    if "start_offset_sec" in payload:
        req_off = max(0.0, float(payload["start_offset_sec"]))
        target["trigger_match_status"] = "manual"
        recalc_timing = True
    else:
        req_off = float(target.get("start_offset_sec") or 0.0)
    if "duration_sec" in payload:
        req_dur = max(0.5, min(6.0, float(payload["duration_sec"])))
        recalc_timing = True
    else:
        req_dur = float(target.get("duration_sec") or MG_DEFAULT_DURATION)

    if recalc_timing:
        sid = int(target["scene_id"])
        motions = load_motions(project_id)
        assignments = motions.get("assignments") or {}
        tr_dur = float(motions.get("transition_duration") or 0.4)
        has_prev_tr = bool((assignments.get(str(sid - 1)) or {}).get("transition_after", "cut") not in ("", "cut", "none"))
        has_next_tr = bool((assignments.get(str(sid)) or {}).get("transition_after", "cut") not in ("", "cut", "none"))
        win = enforce_timing_window(req_off, float(target.get("scene_duration") or 3.0), req_dur, has_prev_tr, has_next_tr, tr_dur)
        target["start_offset_sec"] = win["start_offset_sec"]
        target["duration_sec"] = win["duration_sec"]
        target["timing_adjusted"] = bool(win["timing_adjusted"])
        target["timing_warning"] = win["timing_warning"]

    # Editing geometry/text/timing resets approval so user re-renders cleanly
    if any(k in payload for k in ("x", "y", "fields", "start_offset_sec", "duration_sec")):
        if target.get("status") in ("ready", "approved"):
            target["status"] = "suggested"

    saved = save_motion_graphics(project_id, mg)
    # Keep SFX synced if item was disabled/unapproved
    sfx_plan = sync_motion_graphic_sfx(
        project_id,
        target,
        scene_start_sec=float(target.get("scene_start_sec") or 0.0),
        audio_duration=float(meta.get("audio_duration") or 0.0),
    )
    return {"ok": True, "item": target, "motion_graphics": saved, "sfx_plan": sfx_plan}


@app.delete("/api/projects/{project_id}/motion-graphics/items/{item_id}")
def api_mg_delete_item(project_id: str, item_id: str) -> Dict[str, Any]:
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    mg = load_motion_graphics(project_id)
    removed = next((it for it in (mg.get("items") or []) if it.get("id") == item_id), None)
    mg["items"] = [it for it in (mg.get("items") or []) if it.get("id") != item_id]
    saved = save_motion_graphics(project_id, mg)
    sfx_plan = load_sfx_plan(project_id)
    if removed:
        removed["enabled"] = False
        removed["status"] = "suggested"
        sfx_plan = sync_motion_graphic_sfx(
            project_id,
            removed,
            scene_start_sec=float(removed.get("scene_start_sec") or 0.0),
            audio_duration=float(meta.get("audio_duration") or 0.0),
        )
    return {"ok": True, "motion_graphics": saved, "sfx_plan": sfx_plan}


@app.post("/api/projects/{project_id}/motion-graphics/items/{item_id}/approve")
def api_mg_approve_item(project_id: str, item_id: str) -> Dict[str, Any]:
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    mg = load_motion_graphics(project_id)
    target = next((it for it in (mg.get("items") or []) if it.get("id") == item_id), None)
    if not target:
        return JSONResponse(status_code=404, content={"ok": False, "error": "عنصر الموشن غير موجود."})
    if not target.get("overlay_path") or not Path(str(target["overlay_path"])).exists():
        return JSONResponse(status_code=400, content={"ok": False, "error": "ركّب المشهد أولاً قبل الموافقة والتثبيت."})
    target["status"] = "approved"
    target["enabled"] = True
    saved = save_motion_graphics(project_id, mg)
    sfx_plan = sync_motion_graphic_sfx(
        project_id,
        target,
        scene_start_sec=float(target.get("scene_start_sec") or 0.0),
        audio_duration=float(meta.get("audio_duration") or 0.0),
    )
    return {"ok": True, "item": target, "motion_graphics": saved, "sfx_plan": sfx_plan}


@app.post("/api/projects/{project_id}/motion-graphics/render")
async def api_mg_start_render(project_id: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = payload or {}
    try:
        meta = load_project(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="المشروع غير موجود.")
    cuts = load_cuts(project_id) or {}
    timeline = _build_mg_timeline(meta, cuts)
    if not timeline:
        return JSONResponse(status_code=400, content={"ok": False, "error": "تعذر بناء الخط الزمني — تأكد من ربط المشاهد والتفريغ."})

    only_item_id = str(payload.get("item_id") or "").strip()
    mg = load_motion_graphics(project_id)
    targets = [
        it for it in (mg.get("items") or [])
        if (it.get("id") == only_item_id if only_item_id else (it.get("enabled", True) and it.get("status") != "approved"))
    ]
    if not targets:
        return JSONResponse(status_code=400, content={"ok": False, "error": "لا توجد مشاهد محددة تحتاج للتركيب."})

    job_id = f"mgjob_{uuid.uuid4().hex[:8]}"
    _MG_RENDER_JOBS[job_id] = {
        "job_id": job_id,
        "project_id": project_id,
        "status": "running",
        "progress": 0,
        "current_scene_id": None,
        "message": "بدء تجهيز المشاهد المختارة...",
        "completed": 0,
        "total": len(targets),
        "errors": {},
    }

    def _run() -> None:
        from .render import render_single_clip
        job = _MG_RENDER_JOBS[job_id]
        pdir = get_project_dir(project_id)
        cache_dir = pdir / "cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        motions = load_motions(project_id)
        assignments = motions.get("assignments") or {}
        global_strength = float(motions.get("global_strength", meta["settings"].get("default_motion_strength", 7)))
        tl_by_id = {int(z["segment_id"]): z for z in timeline["items"]}
        audio_path = Path(meta["audio_path"]) if meta.get("audio_path") else None

        for idx, target in enumerate(targets):
            sid = int(target["scene_id"])
            job["current_scene_id"] = sid
            target["status"] = "rendering"
            target["error_message"] = ""
            save_motion_graphics(project_id, mg)
            try:
                tl_item = tl_by_id.get(sid)
                if not tl_item:
                    raise RuntimeError(f"المشهد #{sid} غير موجود في الخط الزمني.")
                motion = assignments.get(str(sid)) if tl_item["scene_type"] == "image" else None
                base_clip = render_single_clip(tl_item, cache_dir, meta["settings"], motion, global_strength, ffmpeg_threads=2)

                def _cb(pct: int, msg: str) -> None:
                    overall = ((idx + (max(0, min(100, pct)) / 100.0)) / max(1, len(targets))) * 100.0
                    job["progress"] = round(overall, 1)
                    job["message"] = msg

                out = render_item_overlay_and_preview(
                    project_id=project_id,
                    item=target,
                    base_clip_path=Path(base_clip["clip_path"]),
                    audio_path=audio_path,
                    settings=meta["settings"],
                    progress_cb=_cb,
                )
                target.update(out)
                target["status"] = "ready"
                target["error_message"] = ""
            except Exception as exc:
                logger.exception("Motion graphic render failed for scene %s: %s", sid, exc)
                target["status"] = "failed"
                target["error_message"] = str(exc)
                job["errors"][str(sid)] = str(exc)
            save_motion_graphics(project_id, mg)
            job["completed"] = idx + 1
            job["progress"] = round(((idx + 1) / max(1, len(targets))) * 100.0, 1)

        job["status"] = "done"
        job["message"] = "اكتمل تركيب المشاهد المختارة!" if not job["errors"] else f"اكتمل مع فشل {len(job['errors'])} مشهد — يمكنك إعادته لوحده."

    threading.Thread(target=_run, daemon=True).start()
    return {"ok": True, "job_id": job_id, "total": len(targets)}


@app.get("/api/motion-graphics/jobs/{job_id}")
def api_mg_job_status(job_id: str) -> Dict[str, Any]:
    job = _MG_RENDER_JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="العملية غير موجودة.")
    return {"ok": True, "job": job, "motion_graphics": load_motion_graphics(job["project_id"])}


@app.get("/api/projects/{project_id}/previews/{filename}")
def api_serve_project_preview(project_id: str, filename: str):
    pdir = get_project_dir(project_id)
    safe_name = Path(filename).name
    fpath = pdir / "previews" / safe_name
    if not fpath.exists():
        raise HTTPException(status_code=404, detail="ملف المعاينة غير موجود.")
    return FileResponse(fpath, media_type="video/mp4")


# PWA endpoints for offline installable localhost app
@app.get("/manifest.json")
def pwa_manifest():
    return FileResponse(WEB_DIR / "manifest.json", media_type="application/manifest+json")


@app.get("/sw.js")
def pwa_service_worker():
    return FileResponse(
        WEB_DIR / "sw.js",
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/"},
    )


@app.get("/icon.svg")
def pwa_icon_svg():
    return FileResponse(WEB_DIR / "icons" / "icon.svg", media_type="image/svg+xml")


@app.get("/pwa-192x192.png")
def pwa_icon_192():
    return FileResponse(WEB_DIR / "icons" / "pwa-192x192.png", media_type="image/png")


@app.get("/pwa-512x512.png")
def pwa_icon_512():
    return FileResponse(WEB_DIR / "icons" / "pwa-512x512.png", media_type="image/png")


@app.get("/pwa-maskable-512x512.png")
def pwa_icon_maskable():
    return FileResponse(WEB_DIR / "icons" / "pwa-maskable-512x512.png", media_type="image/png")


@app.get("/apple-touch-icon.png")
def pwa_apple_icon():
    return FileResponse(WEB_DIR / "icons" / "apple-touch-icon.png", media_type="image/png")


# Serve static frontend from autocut/web/
app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True), name="web")
