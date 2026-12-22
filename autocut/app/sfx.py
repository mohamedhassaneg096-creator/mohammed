"""Sound Effects (SFX) library persistence, placement validation, hard volume capping, and throttled FFmpeg mixing."""

from __future__ import annotations

import hashlib
import math
import os
import re
import shutil
import subprocess
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .project import BASE_DIR, _atomic_write_json, _read_json, file_sha256, get_project_dir, logger
from .render import get_resource_profile
from .tools_discovery import get_ffmpeg_bin
from .transcribe import probe_media_duration

SFX_LIBRARY_DIR = BASE_DIR / "sfx_library"
SFX_MANIFEST_FILE = SFX_LIBRARY_DIR / "library.json"
HARD_MAX_SFX_PCT = 45.0
DEFAULT_MAX_SFX_PCT = 35.0
DEFAULT_MASTER_SFX_PCT = 25.0
SUPPORTED_SFX_EXTS = {".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac", ".opus", ".webm"}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _clean_sfx_stem(filename: str) -> str:
    stem = Path(filename or "sfx").stem
    stem = re.sub(r"[_\-]+", " ", stem).strip()
    return stem or "مؤثر صوتي"


def _ensure_library_root(library_root: Optional[Path] = None) -> Path:
    root = library_root or SFX_LIBRARY_DIR
    root.mkdir(parents=True, exist_ok=True)
    return root


def _load_library_manifest(library_root: Optional[Path] = None) -> List[Dict[str, Any]]:
    root = _ensure_library_root(library_root)
    manifest = _read_json(root / "library.json", default=None)
    if not isinstance(manifest, dict):
        return []
    items = manifest.get("items")
    return items if isinstance(items, list) else []


def _save_library_manifest(items: List[Dict[str, Any]], library_root: Optional[Path] = None) -> None:
    root = _ensure_library_root(library_root)
    _atomic_write_json(
        root / "library.json",
        {"version": 1, "updated_at": _utc_now(), "items": items},
    )


def list_sfx_library(
    search: str = "",
    offset: int = 0,
    limit: int = 60,
    library_root: Optional[Path] = None,
) -> Dict[str, Any]:
    items = _load_library_manifest(library_root)
    q = (search or "").strip().lower()
    if q:
        filtered = [
            it
            for it in items
            if q in str(it.get("name", "")).lower() or q in str(it.get("filename", "")).lower()
        ]
    else:
        filtered = items

    total = len(items)
    matched = len(filtered)
    off = max(0, int(offset))
    lim = max(1, min(500, int(limit)))
    page = filtered[off : off + lim]
    return {
        "total": total,
        "matched": matched,
        "offset": off,
        "limit": lim,
        "items": page,
    }


def _fast_audio_duration(dest: Path, index_in_batch: int) -> float:
    if dest.suffix.lower() == ".wav":
        try:
            import wave
            with wave.open(str(dest), "rb") as w:
                fr = w.getframerate()
                nf = w.getnframes()
                if fr > 0 and nf > 0:
                    return round(max(0.1, nf / float(fr)), 2)
        except Exception:
            pass
    if index_in_batch < 60:
        try:
            return round(max(0.1, probe_media_duration(dest)), 2)
        except Exception:
            pass
    return 1.5


def add_sfx_batch(
    files: List[Tuple[str, bytes]],
    library_root: Optional[Path] = None,
) -> Dict[str, Any]:
    """Save a batch of uploaded SFX files into the local library directory cleanly without crashing on odd files."""
    root = _ensure_library_root(library_root)
    items = _load_library_manifest(root)
    by_hash = {it.get("sha256"): it for it in items if it.get("sha256")}

    added: List[Dict[str, Any]] = []
    skipped: List[str] = []

    for idx, (orig_name, raw_bytes) in enumerate(files):
        safe_name = Path(orig_name or "sfx.wav").name
        ext = Path(safe_name).suffix.lower()
        if ext not in SUPPORTED_SFX_EXTS or not raw_bytes:
            skipped.append(safe_name)
            continue

        sha = hashlib.sha256(raw_bytes).hexdigest()
        if sha in by_hash:
            # Reuse existing entry instead of duplicating 1000s of files
            added.append(by_hash[sha])
            continue

        sfx_id = f"sfx_{uuid.uuid4().hex[:10]}"
        stored_name = f"{sfx_id}{ext}"
        dest = root / stored_name
        dest.write_bytes(raw_bytes)

        dur = _fast_audio_duration(dest, idx)

        entry = {
            "id": sfx_id,
            "name": _clean_sfx_stem(safe_name),
            "filename": safe_name,
            "stored_name": stored_name,
            "duration": dur,
            "size_bytes": len(raw_bytes),
            "sha256": sha,
            "created_at": _utc_now(),
        }
        items.append(entry)
        by_hash[sha] = entry
        added.append(entry)

    _save_library_manifest(items, root)
    return {"added": added, "skipped": skipped, "total": len(items)}


def rename_sfx_item(
    sfx_id: str,
    new_name: str,
    library_root: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    root = _ensure_library_root(library_root)
    items = _load_library_manifest(root)
    clean = str(new_name or "").strip()
    if not clean:
        raise ValueError("اسم المؤثر لا يمكن أن يكون فارغاً.")

    updated = None
    for it in items:
        if it.get("id") == sfx_id:
            it["name"] = clean[:80]
            updated = it
            break

    if updated:
        _save_library_manifest(items, root)
    return updated


def delete_sfx_item(sfx_id: str, library_root: Optional[Path] = None) -> bool:
    root = _ensure_library_root(library_root)
    items = _load_library_manifest(root)
    remaining: List[Dict[str, Any]] = []
    removed: Optional[Dict[str, Any]] = None
    for it in items:
        if it.get("id") == sfx_id:
            removed = it
        else:
            remaining.append(it)

    if not removed:
        return False

    stored = Path(removed.get("stored_name") or "").name
    if stored:
        fpath = (root / stored).resolve()
        if str(fpath).startswith(str(root.resolve()) + os.sep):
            fpath.unlink(missing_ok=True)

    _save_library_manifest(remaining, root)
    return True


def get_sfx_file_path(sfx_id: str, library_root: Optional[Path] = None) -> Optional[Path]:
    root = _ensure_library_root(library_root).resolve()
    items = _load_library_manifest(root)
    for it in items:
        if it.get("id") == sfx_id:
            stored = Path(it.get("stored_name") or "").name
            if not stored:
                return None
            fpath = (root / stored).resolve()
            if str(fpath).startswith(str(root) + os.sep) and fpath.exists():
                return fpath
    return None


def clamp_max_sfx_pct(val: Any) -> float:
    try:
        num = float(val)
    except (TypeError, ValueError):
        return DEFAULT_MAX_SFX_PCT
    if not math.isfinite(num):
        return DEFAULT_MAX_SFX_PCT
    return round(max(5.0, min(HARD_MAX_SFX_PCT, num)), 1)


def default_sfx_plan() -> Dict[str, Any]:
    return {
        "master_volume_pct": DEFAULT_MASTER_SFX_PCT,
        "master_sfx_pct": DEFAULT_MASTER_SFX_PCT,
        "max_sfx_pct": DEFAULT_MAX_SFX_PCT,
        "ducking_enabled": True,
        "duck_depth_pct": 45,
        "placements": [],
    }


def load_sfx_plan(
    project_id: str,
    projects_root: Optional[Path] = None,
) -> Dict[str, Any]:
    pdir = get_project_dir(project_id, projects_root)
    raw = _read_json(pdir / "sfx_plan.json")
    plan = default_sfx_plan()
    if isinstance(raw, dict):
        raw_master = raw.get("master_volume_pct", raw.get("master_sfx_pct", DEFAULT_MASTER_SFX_PCT))
        master_val = round(max(0.0, min(100.0, float(raw_master))), 1)
        plan["master_volume_pct"] = master_val
        plan["master_sfx_pct"] = master_val
        plan["max_sfx_pct"] = clamp_max_sfx_pct(raw.get("max_sfx_pct", DEFAULT_MAX_SFX_PCT))
        plan["ducking_enabled"] = bool(raw.get("ducking_enabled", True))
        plan["duck_depth_pct"] = round(max(0.0, min(85.0, float(raw.get("duck_depth_pct", 45)))), 1)
        if isinstance(raw.get("placements"), list):
            plan["placements"] = raw["placements"]
    return plan


def save_sfx_plan(
    project_id: str,
    plan_updates: Dict[str, Any],
    audio_duration: Optional[float] = None,
    projects_root: Optional[Path] = None,
    library_root: Optional[Path] = None,
) -> Dict[str, Any]:
    pdir = get_project_dir(project_id, projects_root)
    plan = default_sfx_plan()
    if "master_volume_pct" in plan_updates or "master_sfx_pct" in plan_updates:
        raw_master = plan_updates.get("master_volume_pct", plan_updates.get("master_sfx_pct", DEFAULT_MASTER_SFX_PCT))
        master_val = round(max(0.0, min(100.0, float(raw_master))), 1)
        plan["master_volume_pct"] = master_val
        plan["master_sfx_pct"] = master_val
    if "max_sfx_pct" in plan_updates:
        plan["max_sfx_pct"] = clamp_max_sfx_pct(plan_updates["max_sfx_pct"])
    if "ducking_enabled" in plan_updates:
        plan["ducking_enabled"] = bool(plan_updates["ducking_enabled"])
    if "duck_depth_pct" in plan_updates:
        plan["duck_depth_pct"] = round(max(0.0, min(85.0, float(plan_updates["duck_depth_pct"]))), 1)

    max_pct = plan["max_sfx_pct"]
    lib_items = _load_library_manifest(library_root)
    by_id = {it["id"]: it for it in lib_items}

    sanitized: List[Dict[str, Any]] = []
    for pl in plan_updates.get("placements") or []:
        if not isinstance(pl, dict):
            continue
        sfx_id = str(pl.get("sfx_id") or "").strip()
        if by_id and sfx_id not in by_id:
            continue
        try:
            t_sec = max(0.0, round(float(pl.get("time_sec", 0.0)), 2))
            if audio_duration and audio_duration > 0:
                t_sec = min(round(float(audio_duration), 2), t_sec)
            vol = round(max(1.0, min(max_pct, float(pl.get("volume_pct", min(25.0, max_pct))))), 1)
        except (TypeError, ValueError):
            continue
        lib_entry = by_id.get(sfx_id) or {}
        raw_src = str(pl.get("source") or "manual").strip()
        if raw_src not in ("ai", "manual", "motion_graphics"):
            raw_src = "manual"
        entry: Dict[str, Any] = {
            "id": str(pl.get("id") or f"pl_{uuid.uuid4().hex[:8]}"),
            "sfx_id": sfx_id,
            "sfx_name": str(lib_entry.get("name") or pl.get("sfx_name") or sfx_id),
            "time_sec": t_sec,
            "after_word": str(pl.get("after_word") or "").strip(),
            "volume_pct": vol,
            "duration": float(lib_entry.get("duration") or pl.get("duration") or 1.5),
            "source": raw_src,
            "reason": str(pl.get("reason") or "").strip(),
        }
        if pl.get("motion_item_id"):
            entry["motion_item_id"] = str(pl["motion_item_id"]).strip()
        if raw_src == "motion_graphics":
            entry["locked"] = True
        sanitized.append(entry)

    sanitized.sort(key=lambda x: x["time_sec"])
    plan["placements"] = sanitized
    _atomic_write_json(pdir / "sfx_plan.json", plan)
    return plan


def validate_and_apply_ai_commands(
    commands: Any,
    library_items: List[Dict[str, Any]],
    audio_duration: float,
    max_sfx_pct: float = DEFAULT_MAX_SFX_PCT,
    transcript: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Strictly validate structured AI SFX placement commands against the real library & timeline bounds.
    Invalid names or out-of-range timings are ignored with user-facing warnings instead of crashing.
    """
    max_cap = clamp_max_sfx_pct(max_sfx_pct)
    dur_limit = max(0.5, float(audio_duration or 0.0))

    if not isinstance(commands, list):
        return {
            "placements": [],
            "ignored_warnings": ["استجابة الذكاء الاصطناعي لم تكن قائمة أوامر صالحة."],
        }

    by_id = {str(it["id"]).strip(): it for it in library_items}
    by_name = {str(it.get("name") or "").strip().lower(): it for it in library_items if it.get("name")}
    by_file = {Path(str(it.get("filename") or "")).stem.strip().lower(): it for it in library_items if it.get("filename")}

    # Index transcript words if available for after_word timestamp snapping
    words_list = (transcript or {}).get("words") or []

    accepted: List[Dict[str, Any]] = []
    warnings: List[str] = []

    for idx, cmd in enumerate(commands):
        if not isinstance(cmd, dict):
            warnings.append(f"تم تجاهل أمر #{idx + 1} لأن صيغته غير صالحة.")
            continue

        req_id = str(cmd.get("sfx_id") or "").strip()
        req_name = str(cmd.get("sfx_name") or "").strip()

        matched = by_id.get(req_id)
        if not matched and req_name:
            matched = by_name.get(req_name.lower()) or by_file.get(req_name.lower())
        if not matched:
            label = req_name or req_id or f"#{idx + 1}"
            warnings.append(f"تم تجاهل المؤثر «{label}» لأنه غير موجود في المكتبة.")
            continue

        raw_time = cmd.get("time_sec")
        after_word = str(cmd.get("after_word") or "").strip()
        try:
            t_sec = float(raw_time) if raw_time is not None else -1.0
        except (TypeError, ValueError):
            t_sec = -1.0

        # If time_sec wasn't numeric or is invalid, attempt snapping from after_word only if valid word exists
        if (not math.isfinite(t_sec) or t_sec < 0.0) and after_word and words_list:
            aw_low = after_word.lower()
            found_w = next((w for w in words_list if aw_low in str(w.get("text", "")).lower()), None)
            if found_w is not None:
                t_sec = float(found_w.get("end") or found_w.get("start") or 0.0)

        if not math.isfinite(t_sec) or t_sec < 0.0 or t_sec > dur_limit:
            warnings.append(
                f"تم تجاهل توقيت غير صالح ({raw_time}) للمؤثر «{matched['name']}» (مدة الفيلم {dur_limit:.1f}ث)."
            )
            continue

        raw_vol = cmd.get("volume_pct", 25.0)
        try:
            req_vol = float(raw_vol)
        except (TypeError, ValueError):
            req_vol = 25.0
        if not math.isfinite(req_vol):
            req_vol = 25.0

        clamped_vol = round(max(1.0, min(max_cap, req_vol)), 1)
        if req_vol > max_cap:
            warnings.append(
                f"تم خفض صوت المؤثر «{matched['name']}» تلقائياً من {req_vol:.0f}% إلى الحد الأقصى المسموح {max_cap:.0f}%."
            )

        accepted.append({
            "id": f"pl_{uuid.uuid4().hex[:8]}",
            "sfx_id": matched["id"],
            "sfx_name": matched["name"],
            "time_sec": round(t_sec, 2),
            "after_word": after_word,
            "volume_pct": clamped_vol,
            "duration": float(matched.get("duration") or 1.5),
            "source": "ai",
            "reason": str(cmd.get("reason") or "").strip(),
        })

    accepted.sort(key=lambda x: x["time_sec"])
    return {"placements": accepted, "ignored_warnings": warnings}


def _compute_effective_gain(
    placement_vol_pct: float,
    master_vol_pct: float,
    max_sfx_pct: float,
) -> float:
    """Compute final linear amplitude gain strictly bounded under max_sfx_pct & HARD_MAX_SFX_PCT."""
    hard_cap_ratio = clamp_max_sfx_pct(max_sfx_pct) / 100.0
    p_ratio = max(0.0, min(hard_cap_ratio, float(placement_vol_pct) / 100.0))
    m_ratio = max(0.0, min(1.0, float(master_vol_pct) / 100.0))
    return round(min(hard_cap_ratio, HARD_MAX_SFX_PCT / 100.0, p_ratio * m_ratio), 4)


def mix_narration_with_sfx(
    narration_path: Path,
    out_audio_path: Path,
    sfx_plan: Dict[str, Any],
    settings: Optional[Dict[str, Any]] = None,
    library_root: Optional[Path] = None,
) -> Dict[str, Any]:
    """
    Mix original narration audio with placed SFX tracks in throttled batches:
      - Preserves exact narration duration (`duration=first`)
      - Enforces hard SFX gain ceiling (`<= HARD_MAX_SFX_PCT`)
      - Applies sidechain auto-ducking when narration is speaking if `ducking_enabled=True`
      - Honors `resource_mode` FFmpeg thread limits (CPU/GPU friendly)
    """
    prof = get_resource_profile(settings)
    threads = prof["ffmpeg_threads"] or None
    thread_args = ["-threads", str(threads)] if threads else []

    placements = sfx_plan.get("placements") or []
    master_pct = float(sfx_plan.get("master_volume_pct", sfx_plan.get("master_sfx_pct", DEFAULT_MASTER_SFX_PCT)))
    max_pct = clamp_max_sfx_pct(sfx_plan.get("max_sfx_pct", DEFAULT_MAX_SFX_PCT))
    ducking = bool(sfx_plan.get("ducking_enabled", True))
    duck_depth = max(10.0, min(85.0, float(sfx_plan.get("duck_depth_pct", 45))))

    valid_items: List[Tuple[Dict[str, Any], Path, float]] = []
    for pl in placements:
        spath = get_sfx_file_path(str(pl.get("sfx_id") or ""), library_root=library_root)
        if not spath:
            continue
        gain = _compute_effective_gain(float(pl.get("volume_pct", 25.0)), master_pct, max_pct)
        if gain <= 0.0:
            continue
        valid_items.append((pl, spath, gain))

    out_audio_path.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg_bin = get_ffmpeg_bin()
    if not valid_items:
        # No active audible SFX; convert/copy narration cleanly
        cmd = [
            ffmpeg_bin, "-y", *thread_args,
            "-i", str(narration_path),
            "-c:a", "aac", "-b:a", "192k",
            str(out_audio_path),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"فشل تجهيز مسار الصوت: {res.stderr[-400:]}")
        return {"mixed_count": 0, "ducking": False, "output": str(out_audio_path)}

    narr_dur = max(0.5, probe_media_duration(narration_path))
    tmp_dir = out_audio_path.parent / f"sfx_tmp_{uuid.uuid4().hex[:6]}"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    try:
        # Render SFX bus in batches of 20 so large projects stay stable & cool
        batch_files: List[Path] = []
        batch_size = 20
        for b_idx in range(0, len(valid_items), batch_size):
            batch = valid_items[b_idx : b_idx + batch_size]
            batch_wav = tmp_dir / f"sfx_batch_{b_idx // batch_size}.wav"

            cmd: List[str] = [ffmpeg_bin, "-y", *thread_args, "-f", "lavfi", "-t", f"{narr_dur:.3f}", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"]
            filters: List[str] = ["[0:a]aformat=sample_rates=44100:channel_layouts=stereo[base]"]
            mix_labels = ["[base]"]

            for i, (pl, spath, gain) in enumerate(batch, start=1):
                delay_ms = max(0, int(round(float(pl.get("time_sec", 0.0)) * 1000)))
                cmd.extend(["-i", str(spath)])
                lbl = f"[sx{i}]"
                filters.append(
                    f"[{i}:a]aformat=sample_rates=44100:channel_layouts=stereo,"
                    f"volume={gain:.4f},adelay={delay_ms}|{delay_ms}{lbl}"
                )
                mix_labels.append(lbl)

            filters.append(
                f"{''.join(mix_labels)}amix=inputs={len(mix_labels)}:duration=first:dropout_transition=0:normalize=0,"
                f"alimiter=limit=0.80[bus]"
            )
            cmd.extend(["-filter_complex", ";".join(filters), "-map", "[bus]", "-c:a", "pcm_s16le", str(batch_wav)])
            res = subprocess.run(cmd, capture_output=True, text=True)
            if res.returncode != 0:
                raise RuntimeError(f"فشل تجميع مسار المؤثرات: {res.stderr[-400:]}")
            batch_files.append(batch_wav)
            if prof["rest_delay"] > 0 and b_idx + batch_size < len(valid_items):
                time.sleep(min(0.25, prof["rest_delay"] * 0.5))

        # Merge SFX batches if > 1
        if len(batch_files) == 1:
            sfx_bus_path = batch_files[0]
        else:
            sfx_bus_path = tmp_dir / "sfx_bus_all.wav"
            cmd_b = [ffmpeg_bin, "-y", *thread_args]
            b_labels = []
            for i, bf in enumerate(batch_files):
                cmd_b.extend(["-i", str(bf)])
                b_labels.append(f"[{i}:a]")
            cmd_b.extend([
                "-filter_complex",
                f"{''.join(b_labels)}amix=inputs={len(batch_files)}:duration=first:normalize=0,alimiter=limit=0.80[busall]",
                "-map", "[busall]", "-c:a", "pcm_s16le", str(sfx_bus_path),
            ])
            res_b = subprocess.run(cmd_b, capture_output=True, text=True)
            if res_b.returncode != 0:
                raise RuntimeError(f"فشل دمج دفعات المؤثرات: {res_b.stderr[-400:]}")

        # Final mix: narration (untouched voice clarity) + SFX bus (with optional sidechain auto-ducking)
        if ducking:
            # Map duck_depth 10..85 -> sidechain ratio 2.5..10
            sc_ratio = round(2.0 + (duck_depth / 100.0) * 8.0, 2)
            filter_final = (
                "[0:a]aformat=sample_rates=44100:channel_layouts=stereo,asplit=2[narr][sc];"
                "[1:a]aformat=sample_rates=44100:channel_layouts=stereo[sfx];"
                f"[sfx][sc]sidechaincompress=threshold=0.02:ratio={sc_ratio}:attack=30:release=320:makeup=1[sfx_ducked];"
                "[narr][sfx_ducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]"
            )
        else:
            filter_final = (
                "[0:a]aformat=sample_rates=44100:channel_layouts=stereo[narr];"
                "[1:a]aformat=sample_rates=44100:channel_layouts=stereo[sfx];"
                "[narr][sfx]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]"
            )

        tmp_out = out_audio_path.with_suffix(".tmp.m4a")
        cmd_mix = [
            ffmpeg_bin, "-y", *thread_args,
            "-i", str(narration_path),
            "-i", str(sfx_bus_path),
            "-filter_complex", filter_final,
            "-map", "[aout]",
            "-c:a", "aac", "-b:a", "192k",
            str(tmp_out),
        ]
        res_m = subprocess.run(cmd_mix, capture_output=True, text=True)
        if res_m.returncode != 0:
            raise RuntimeError(f"فشل دمج صوت الراوي مع المؤثرات: {res_m.stderr[-400:]}")
        os.replace(tmp_out, out_audio_path)

        return {
            "mixed_count": len(valid_items),
            "ducking": ducking,
            "max_sfx_pct": max_pct,
            "master_volume_pct": master_pct,
            "output": str(out_audio_path),
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
