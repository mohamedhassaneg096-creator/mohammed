"""Stage 5 — Motion Graphics engine: pre-flight checks, Arabic date/word matcher, Remotion renderer, safe overlay compositing, and protected SFX sync."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import threading
import time
import uuid
import zlib
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from .project import (
    BASE_DIR,
    _atomic_write_json,
    _read_json,
    get_project_dir,
    logger,
)
from .settings_store import load_global_settings, redact_secrets
from .sfx import _load_library_manifest, load_sfx_plan, save_sfx_plan
from .sfx_ai import (
    _call_llm_text,
    _call_llm_vision,
    _strip_json_fences,
    normalize_provider,
    test_ai_connection,
    test_ai_vision_capability,
)
from .tools_discovery import get_ffmpeg_bin

REMOTION_DIR = BASE_DIR / "remotion"
MIN_VISIBLE_SECONDS = 2.0
DEFAULT_DURATION_SECONDS = 2.8
SAFE_EDGE_MIN = 0.12
SAFE_EDGE_MAX = 0.88

# ---------------- Arabic / Multilingual Normalization & Spoken Dates ----------------

_AR_DIACRITICS_RE = re.compile(r"[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]")
_PUNCT_RE = re.compile(r"[^\w\s\u0600-\u06FF]+", re.UNICODE)
_DIGITS_MAP = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")

_AR_MONTHS: Dict[str, int] = {
    "يناير": 1, "كانون الثاني": 1, "january": 1, "jan": 1,
    "فبراير": 2, "شباط": 2, "february": 2, "feb": 2,
    "مارس": 3, "اذار": 3, "march": 3, "mar": 3,
    "ابريل": 4, "نيسان": 4, "april": 4, "apr": 4,
    "مايو": 5, "ايار": 5, "may": 5,
    "يونيو": 6, "حزيران": 6, "june": 6, "jun": 6,
    "يوليو": 7, "تموز": 7, "july": 7, "jul": 7,
    "اغسطس": 8, "اب": 8, "august": 8, "aug": 8,
    "سبتمبر": 9, "ايلول": 9, "september": 9, "sep": 9, "sept": 9,
    "اكتوبر": 10, "تشرين الاول": 10, "october": 10, "oct": 10,
    "نوفمبر": 11, "تشرين الثاني": 11, "november": 11, "nov": 11,
    "ديسمبر": 12, "كانون الاول": 12, "december": 12, "dec": 12,
}

_AR_UNITS: Dict[str, int] = {
    "صفر": 0,
    "واحد": 1, "واحده": 1, "احد": 1, "احدى": 1, "اول": 1, "الاول": 1,
    "اثنان": 2, "اثنين": 2, "اثنتان": 2, "اثنتين": 2, "ثاني": 2,
    "ثلاثه": 3, "ثلاث": 3, "ثالث": 3,
    "اربعه": 4, "اربع": 4, "رابع": 4,
    "خمسه": 5, "خمس": 5, "خامس": 5,
    "سته": 6, "ست": 6, "سادس": 6,
    "سبعه": 7, "سبع": 7, "سابع": 7,
    "ثمانيه": 8, "ثماني": 8, "ثمان": 8, "ثامن": 8,
    "تسعه": 9, "تسع": 9, "تاسع": 9,
    "عشره": 10, "عشر": 10,
    "احد عشر": 11, "احدى عشره": 11,
    "اثنا عشر": 12, "اثني عشر": 12,
    "ثلاثه عشر": 13, "ثلاث عشره": 13,
    "اربعه عشر": 14, "اربع عشره": 14,
    "خمسه عشر": 15, "خمس عشره": 15,
    "سته عشر": 16, "ست عشره": 16,
    "سبعه عشر": 17, "سبع عشره": 17,
    "ثمانيه عشر": 18, "ثماني عشره": 18,
    "تسعه عشر": 19, "تسع عشره": 19,
}

_AR_TENS: Dict[str, int] = {
    "عشرون": 20, "عشرين": 20,
    "ثلاثون": 30, "ثلاثين": 30,
    "اربعون": 40, "اربعين": 40,
    "خمسون": 50, "خمسين": 50,
    "ستون": 60, "ستين": 60,
    "سبعون": 70, "سبعين": 70,
    "ثمانون": 80, "ثمانين": 80,
    "تسعون": 90, "تسعين": 90,
}

_AR_HUNDREDS: Dict[str, int] = {
    "مئه": 100, "مائه": 100, "ميه": 100, "مايه": 100,
    "مئتان": 200, "مئتين": 200, "مائتان": 200, "مائتين": 200, "ميتان": 200, "ميتين": 200, "مايتان": 200, "مايتين": 200,
    "ثلاثمئه": 300, "ثلاثمائه": 300, "ثلاثميه": 300, "ثلاثمايه": 300, "تلتميه": 300,
    "اربعمئه": 400, "اربعمائه": 400, "اربعميه": 400, "اربعمايه": 400,
    "خمسمئه": 500, "خمسمائه": 500, "خمسميه": 500, "خمسمايه": 500,
    "ستمئه": 600, "ستمائه": 600, "ستميه": 600, "ستمايه": 600,
    "سبعمئه": 700, "سبعمائه": 700, "سبعميه": 700, "سبعمايه": 700,
    "ثمانمئه": 800, "ثمانمائه": 800, "ثمنمئه": 800, "ثمانميه": 800, "ثمانمايه": 800, "ثمنميه": 800,
    "تسعمئه": 900, "تسعمائه": 900, "تسعميه": 900, "تسعمايه": 900,
}

_AR_THOUSANDS: Dict[str, int] = {
    "الف": 1000,
    "الفان": 2000, "الفين": 2000,
}

_EN_WORDS: Dict[str, int] = {
    "zero": 0, "oh": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5,
    "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11,
    "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16,
    "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20, "thirty": 30,
    "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
}


def normalize_for_match(text: str) -> str:
    """Normalize Arabic diacritics, tatweel, hamzas, digits, and punctuation for resilient matching."""
    s = str(text or "").translate(_DIGITS_MAP).lower()
    s = _AR_DIACRITICS_RE.sub("", s)
    s = re.sub(r"[أإآٱ]", "ا", s)
    s = s.replace("ة", "ه").replace("ى", "ي").replace("ؤ", "و").replace("ئ", "ي")
    s = _PUNCT_RE.sub(" ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _extract_digits(text: str) -> List[str]:
    norm = str(text or "").translate(_DIGITS_MAP)
    return re.findall(r"\d{1,4}", norm)


def _strip_ar_waw(token: str) -> str:
    if token.startswith("و") and len(token) > 2:
        stripped = token[1:]
        if (
            stripped in _AR_UNITS
            or stripped in _AR_TENS
            or stripped in _AR_HUNDREDS
            or stripped in _AR_THOUSANDS
            or stripped in ("مئه", "مائه", "ميه", "مايه", "الف", "عشر", "عشره")
        ):
            return stripped
    return token


def _parse_ar_number_span(tokens: List[str]) -> Optional[int]:
    """Parse an Arabic spoken number token list like ['الف', 'وتسعمئه', 'وواحد', 'واربعين'] -> 1941."""
    if not tokens:
        return None
    total = 0
    current = 0
    matched_any = False
    i = 0
    while i < len(tokens):
        tok = _strip_ar_waw(tokens[i])
        nxt = _strip_ar_waw(tokens[i + 1]) if i + 1 < len(tokens) else ""
        if tok in _AR_THOUSANDS:
            total += _AR_THOUSANDS[tok]
            matched_any = True
            i += 1
            continue
        if tok in _AR_HUNDREDS:
            current += _AR_HUNDREDS[tok]
            matched_any = True
            i += 1
            continue
        # Handle separated "تسع مئه" / "ثلاث الف"
        if tok in _AR_UNITS and nxt in ("مئه", "مائه", "ميه", "مايه"):
            current += _AR_UNITS[tok] * 100
            matched_any = True
            i += 2
            continue
        if tok in _AR_UNITS and nxt in ("الف", "الاف"):
            total += _AR_UNITS[tok] * 1000
            matched_any = True
            i += 2
            continue
        if tok in _AR_TENS:
            current += _AR_TENS[tok]
            matched_any = True
            i += 1
            continue
        if tok in _AR_UNITS:
            current += _AR_UNITS[tok]
            matched_any = True
            i += 1
            continue
        break
    if not matched_any:
        return None
    return total + current


def _parse_en_number_span(tokens: List[str]) -> Optional[int]:
    """Parse English spoken years like ['nineteen', 'forty', 'one'] -> 1941 or ['two', 'thousand', 'twenty'] -> 2020."""
    if not tokens:
        return None
    nums: List[int] = []
    i = 0
    has_thousand = False
    total = 0
    while i < len(tokens):
        t = tokens[i]
        if t == "and":
            i += 1
            continue
        if t == "thousand":
            base = sum(nums) if nums else 1
            total += base * 1000
            nums = []
            has_thousand = True
            i += 1
            continue
        if t == "hundred":
            base = sum(nums) if nums else 1
            nums = [base * 100]
            i += 1
            continue
        if t in _EN_WORDS:
            nums.append(_EN_WORDS[t])
            i += 1
            continue
        break
    if not has_thousand and not nums:
        return None
    # Handle "nineteen forty one" => 19 * 100 + 41 = 1941
    if not has_thousand and len(nums) >= 2 and 10 <= nums[0] <= 20 and nums[1] >= 10:
        return nums[0] * 100 + sum(nums[1:])
    if not has_thousand and len(nums) == 2 and 10 <= nums[0] <= 20 and nums[1] < 10:
        return nums[0] * 100 + nums[1]
    return total + sum(nums)


def _flatten_transcript_words(transcript: Optional[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], bool]:
    """Return normalized list of word dicts with {word, norm, start, end} and whether they are word-level."""
    if not isinstance(transcript, dict):
        return [], False
    words: List[Dict[str, Any]] = []
    raw_words = transcript.get("words")
    if isinstance(raw_words, list) and raw_words:
        for w in raw_words:
            if not isinstance(w, dict):
                continue
            txt = str(w.get("word") or w.get("text") or "").strip()
            if not txt:
                continue
            try:
                s = float(w.get("start", 0.0))
                e = float(w.get("end", s))
            except (TypeError, ValueError):
                continue
            words.append({"word": txt, "norm": normalize_for_match(txt), "start": s, "end": e})
        return words, True

    # Fallback: read words inside segments if present
    segs = transcript.get("segments") or []
    found_nested = False
    for seg in segs:
        if not isinstance(seg, dict):
            continue
        sw = seg.get("words")
        if isinstance(sw, list) and sw:
            found_nested = True
            for w in sw:
                if not isinstance(w, dict):
                    continue
                txt = str(w.get("word") or w.get("text") or "").strip()
                if not txt:
                    continue
                try:
                    s = float(w.get("start", seg.get("start", 0.0)))
                    e = float(w.get("end", s))
                except (TypeError, ValueError):
                    continue
                words.append({"word": txt, "norm": normalize_for_match(txt), "start": s, "end": e})
    if found_nested and words:
        return words, True

    # Sentence-level only: distribute words proportionally inside segment strictly flagged as non-word-level
    for seg in segs:
        if not isinstance(seg, dict):
            continue
        txt = str(seg.get("text") or "").strip()
        toks = txt.split()
        if not toks:
            continue
        try:
            s = float(seg.get("start", 0.0))
            e = float(seg.get("end", s))
        except (TypeError, ValueError):
            continue
        step = max(0.05, (e - s) / max(1, len(toks)))
        for idx, tok in enumerate(toks):
            words.append({
                "word": tok,
                "norm": normalize_for_match(tok),
                "start": round(s + idx * step, 3),
                "end": round(min(e, s + (idx + 1) * step), 3),
            })
    return words, False


def find_trigger_timestamp(
    trigger_text: str,
    date_text: str,
    transcript: Optional[Dict[str, Any]],
    scene_start: float,
    scene_end: float,
) -> Dict[str, Any]:
    """
    Locate the exact timestamp of a date/trigger word inside the scene's transcript window.
    Supports Arabic diacritics/hamzas, Arabic-Indic digits, and spoken Arabic/English number/month words.
    NEVER silently guesses: returns found=False and status='not_found' if absent.
    """
    all_words, is_word_level = _flatten_transcript_words(transcript)
    window_words = [
        w for w in all_words
        if w["end"] >= scene_start - 0.25 and w["start"] <= scene_end + 0.25 and w["norm"]
    ]
    if not window_words:
        return {
            "found": False,
            "match_status": "not_found",
            "word_abs_sec": None,
            "matched_text": "",
            "is_word_level": is_word_level,
            "warning": "لم أجد كلمات للتفريغ داخل توقيت هذا المشهد — حدد توقيت الظهور يدوياً.",
        }

    # Build candidate query phrases & numeric year targets
    queries: List[str] = []
    for raw_q in (trigger_text, date_text):
        nq = normalize_for_match(raw_q)
        if nq and nq not in queries:
            queries.append(nq)

    target_numbers = set()
    for raw_q in (date_text, trigger_text):
        for d in _extract_digits(raw_q):
            try:
                target_numbers.add(int(d))
            except ValueError:
                pass
        toks = normalize_for_match(raw_q).split()
        ar_val = _parse_ar_number_span(toks)
        if ar_val is not None:
            target_numbers.add(ar_val)
        en_val = _parse_en_number_span(toks)
        if en_val is not None:
            target_numbers.add(en_val)

    # 1. Exact phrase / normalized token-sequence match
    norm_tokens = [w["norm"] for w in window_words]
    for q in queries:
        q_toks = q.split()
        if not q_toks:
            continue
        q_len = len(q_toks)
        for i in range(len(norm_tokens) - q_len + 1):
            if norm_tokens[i : i + q_len] == q_toks:
                hit = window_words[i]
                return {
                    "found": True,
                    "match_status": "exact",
                    "word_abs_sec": round(max(scene_start, min(scene_end, hit["start"])), 3),
                    "matched_text": " ".join(w["word"] for w in window_words[i : i + q_len]),
                    "is_word_level": is_word_level,
                    "warning": "" if is_word_level else "ملف التفريغ على مستوى الجملة فقط — التوقيت تقريبي داخل الجملة.",
                }

    # 2. Spoken numeric value match (e.g. "ألف وتسعمئة وواحد وأربعين" <-> "1941", or "١٩٤١" <-> "1941")
    if target_numbers:
        for i in range(len(window_words)):
            w_tok = norm_tokens[i]
            # Direct digit inside word token (handles "سنة1941" or "1941م")
            for d in _extract_digits(w_tok):
                if int(d) in target_numbers:
                    return {
                        "found": True,
                        "match_status": "exact",
                        "word_abs_sec": round(max(scene_start, min(scene_end, window_words[i]["start"])), 3),
                        "matched_text": window_words[i]["word"],
                        "is_word_level": is_word_level,
                        "warning": "" if is_word_level else "ملف التفريغ على مستوى الجملة فقط — التوقيت تقريبي داخل الجملة.",
                    }
            # Arabic spoken span (up to 6 tokens, expanded for multi-word items)
            ar_span = [part for tok in norm_tokens[i : i + 6] for part in tok.split() if part]
            ar_val = _parse_ar_number_span(ar_span)
            if ar_val is not None and ar_val in target_numbers:
                return {
                    "found": True,
                    "match_status": "spoken_words",
                    "word_abs_sec": round(max(scene_start, min(scene_end, window_words[i]["start"])), 3),
                    "matched_text": " ".join(w["word"] for w in window_words[i : min(len(window_words), i + 4)]),
                    "is_word_level": is_word_level,
                    "warning": (
                        "تمت مطابقة التاريخ المنطوق بالحروف مع التوقيت بنجاح."
                        + ("" if is_word_level else " (التفريغ على مستوى الجملة فقط)")
                    ),
                }
            # English spoken span (up to 6 tokens, expanded for hyphenated words like "forty-one")
            en_span = [part for tok in norm_tokens[i : i + 6] for part in tok.split() if part]
            en_val = _parse_en_number_span(en_span)
            if en_val is not None and en_val in target_numbers:
                return {
                    "found": True,
                    "match_status": "spoken_words",
                    "word_abs_sec": round(max(scene_start, min(scene_end, window_words[i]["start"])), 3),
                    "matched_text": " ".join(w["word"] for w in window_words[i : min(len(window_words), i + 3)]),
                    "is_word_level": is_word_level,
                    "warning": (
                        "تمت مطابقة التاريخ المنطوق بالحروف مع التوقيت بنجاح."
                        + ("" if is_word_level else " (التفريغ على مستوى الجملة فقط)")
                    ),
                }

    # 3. Month-name match if query mentions a month
    target_months = {m_num for m_name, m_num in _AR_MONTHS.items() if any(m_name in q for q in queries)}
    if target_months:
        for i, wt in enumerate(norm_tokens):
            if _AR_MONTHS.get(wt) in target_months:
                return {
                    "found": True,
                    "match_status": "spoken_words",
                    "word_abs_sec": round(max(scene_start, min(scene_end, window_words[i]["start"])), 3),
                    "matched_text": window_words[i]["word"],
                    "is_word_level": is_word_level,
                    "warning": "تمت مطابقة اسم الشهر داخل التفريغ — راجع الثانية لو أردت ضبطاً أدق.",
                }

    # 4. NEVER silently guess!
    return {
        "found": False,
        "match_status": "not_found",
        "word_abs_sec": None,
        "matched_text": "",
        "is_word_level": is_word_level,
        "warning": f"لم أجد الكلمة/التاريخ «{trigger_text or date_text}» داخل التفريغ — حدد التوقيت يدوياً.",
    }


def enforce_timing_window(
    word_offset_sec: float,
    scene_duration: float,
    requested_duration: float = DEFAULT_DURATION_SECONDS,
    has_prev_transition: bool = False,
    has_next_transition: bool = False,
    transition_duration: float = 0.4,
) -> Dict[str, Any]:
    """
    Guarantee minimum 2.0s visibility and protect against cross-scene transition clipping.
    Shifts start_offset_sec earlier with an explicit Arabic warning if the word lands near the scene end.
    """
    dur_total = max(0.2, float(scene_duration or 0.0))
    lead_guard = min(0.35, max(0.0, float(transition_duration) * 0.6)) if has_prev_transition else 0.0
    tail_guard = min(0.35, max(0.0, float(transition_duration) * 0.6)) if has_next_transition else 0.0

    safe_start = lead_guard
    safe_end = dur_total - tail_guard
    if safe_end - safe_start < 0.2:
        safe_start = 0.0
        safe_end = dur_total

    safe_span = max(0.2, safe_end - safe_start)
    target_dur = max(MIN_VISIBLE_SECONDS, min(6.0, float(requested_duration or DEFAULT_DURATION_SECONDS)))
    warnings: List[str] = []
    adjusted = False

    if safe_span < MIN_VISIBLE_SECONDS:
        warnings.append(
            f"المشهد قصير جداً ({dur_total:.1f} ث) — أقل من ثانيتين، سيتم عرضه بكامل طول المشهد الآمن ({safe_span:.1f} ث)."
        )
        return {
            "start_offset_sec": round(safe_start, 3),
            "duration_sec": round(safe_span, 3),
            "timing_adjusted": True,
            "timing_warning": " ".join(warnings),
            "shifted_by_sec": round(max(0.0, float(word_offset_sec) - safe_start), 3),
        }

    eff_dur = min(target_dur, safe_span)
    eff_start = max(safe_start, float(word_offset_sec or 0.0))
    if safe_end - eff_start < MIN_VISIBLE_SECONDS:
        new_start = max(safe_start, safe_end - MIN_VISIBLE_SECONDS)
        shifted = round(max(0.0, eff_start - new_start), 2)
        eff_start = new_start
        eff_dur = min(safe_end - eff_start, max(MIN_VISIBLE_SECONDS, eff_dur))
        adjusted = True
        if shifted > 0.05:
            warnings.append(
                f"تم تبدير ظهور الموشن بمقدار {shifted:.1f} ث لأن الكلمة قريبة من آخر المشهد لضمان بقائه ظاهراً ثانيتين على الأقل."
            )
    else:
        eff_dur = min(eff_dur, safe_end - eff_start)

    if has_prev_transition and eff_start <= lead_guard + 0.01 and float(word_offset_sec or 0.0) < lead_guard:
        adjusted = True
        warnings.append("تم تأخير بداية الظهور جزءاً من الثانية لتفادي تداخله مع انتقال بداية المشهد.")

    return {
        "start_offset_sec": round(eff_start, 3),
        "duration_sec": round(max(0.2, eff_dur), 3),
        "timing_adjusted": adjusted,
        "timing_warning": " ".join(warnings),
        "shifted_by_sec": round(max(0.0, float(word_offset_sec or 0.0) - eff_start), 3),
    }


# ---------------- Persistence ----------------

def default_motion_graphics_data() -> Dict[str, Any]:
    return {
        "version": 1,
        "template_scope": "date_badge",
        "items": [],
        "last_scan_at": "",
    }


def load_motion_graphics(project_id: str, projects_root: Optional[Path] = None) -> Dict[str, Any]:
    pdir = get_project_dir(project_id, projects_root)
    raw = _read_json(pdir / "motion_graphics.json")
    data = default_motion_graphics_data()
    if isinstance(raw, dict):
        if isinstance(raw.get("items"), list):
            data["items"] = raw["items"]
        data["last_scan_at"] = str(raw.get("last_scan_at") or "")
        data["template_scope"] = str(raw.get("template_scope") or "date_badge")
    return data


def save_motion_graphics(
    project_id: str,
    data: Dict[str, Any],
    projects_root: Optional[Path] = None,
) -> Dict[str, Any]:
    pdir = get_project_dir(project_id, projects_root)
    clean = default_motion_graphics_data()
    clean["items"] = list(data.get("items") or [])
    clean["last_scan_at"] = str(data.get("last_scan_at") or "")
    clean["template_scope"] = str(data.get("template_scope") or "date_badge")
    _atomic_write_json(pdir / "motion_graphics.json", clean)
    return clean


def has_approved_motion_graphic(
    project_id: str,
    segment_id: int,
    projects_root: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    data = load_motion_graphics(project_id, projects_root=projects_root)
    for it in data.get("items") or []:
        if (
            int(it.get("scene_id") or 0) == int(segment_id)
            and it.get("enabled", True)
            and it.get("status") == "approved"
            and it.get("overlay_path")
            and Path(str(it["overlay_path"])).exists()
        ):
            return it
    return None


# ---------------- Protected SFX Sync (Condition 4) ----------------

def sync_motion_graphic_sfx(
    project_id: str,
    item: Dict[str, Any],
    scene_start_sec: float,
    audio_duration: float = 0.0,
    projects_root: Optional[Path] = None,
    library_root: Optional[Path] = None,
    settings_file: Optional[Path] = None,
) -> Dict[str, Any]:
    """
    Upsert or remove ONLY this motion item's protected SFX placement (source='motion_graphics').
    NEVER deletes or modifies manual or AI SFX entries.
    """
    plan = load_sfx_plan(project_id, projects_root=projects_root)
    placements = [
        p for p in (plan.get("placements") or [])
        if str(p.get("motion_item_id") or "") != str(item.get("id") or "")
    ]

    if item.get("status") == "approved" and item.get("enabled", True):
        gs = load_global_settings(settings_file=settings_file)
        tpl = str(item.get("template") or "date_badge")
        tpl_cfg = (gs.get("motion_graphics_sfx") or {}).get(tpl) or {}
        sfx_id = str(item.get("sfx_id") or tpl_cfg.get("sfx_id") or "").strip()
        vol_pct = float(tpl_cfg.get("volume_pct", 25.0))
        if sfx_id:
            lib_items = _load_library_manifest(library_root=library_root)
            lib_entry = next((x for x in lib_items if x.get("id") == sfx_id), None)
            if lib_entry:
                t_abs = round(max(0.0, float(scene_start_sec) + float(item.get("start_offset_sec") or 0.0)), 2)
                if audio_duration > 0:
                    t_abs = min(round(audio_duration, 2), t_abs)
                placements.append({
                    "id": f"mg_sfx_{item['id']}",
                    "sfx_id": sfx_id,
                    "sfx_name": str(lib_entry.get("name") or sfx_id),
                    "time_sec": t_abs,
                    "after_word": str(item.get("word_trigger") or (item.get("fields") or {}).get("date_text") or ""),
                    "volume_pct": vol_pct,
                    "duration": float(lib_entry.get("duration") or 1.2),
                    "source": "motion_graphics",
                    "motion_item_id": str(item["id"]),
                    "locked": True,
                    "reason": f"تلقائي من مرحلة الموشن — مشهد #{item.get('scene_id')}",
                })

    plan["placements"] = placements
    saved = save_sfx_plan(
        project_id,
        plan,
        audio_duration=audio_duration or None,
        projects_root=projects_root,
        library_root=library_root,
    )
    return saved


def merge_ai_sfx_preserving_motion(
    existing_placements: List[Dict[str, Any]],
    new_ai_placements: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """
    When re-running AI SFX planning in Stage 6, ALWAYS keep all 'motion_graphics'
    (and 'manual') placements untouched!
    """
    kept = [
        p for p in (existing_placements or [])
        if str(p.get("source") or "manual") in ("motion_graphics", "manual")
    ]
    merged = list(kept) + [
        p for p in (new_ai_placements or [])
        if str(p.get("source") or "ai") == "ai"
    ]
    merged.sort(key=lambda x: float(x.get("time_sec") or 0.0))
    return merged


# ---------------- Remotion Environment Discovery & Install ----------------

def _find_node_bin() -> Optional[str]:
    node = shutil.which("node")
    if node:
        return node
    # Common Windows paths
    for candidate in (
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
    ):
        if Path(candidate).exists():
            return candidate
    return None


def _find_npm_bin() -> Optional[str]:
    npm = shutil.which("npm") or shutil.which("npm.cmd")
    if npm:
        return npm
    for candidate in (
        r"C:\Program Files\nodejs\npm.cmd",
        r"C:\Program Files (x86)\nodejs\npm.cmd",
    ):
        if Path(candidate).exists():
            return candidate
    return None


def check_remotion_status(run_render_probe: bool = False) -> Dict[str, Any]:
    node = _find_node_bin()
    npm = _find_npm_bin()
    has_dir = (REMOTION_DIR / "package.json").exists() and (REMOTION_DIR / "render.mjs").exists()
    has_modules = (REMOTION_DIR / "node_modules" / "@remotion" / "renderer").exists()

    if not node or not npm:
        return {
            "ok": False,
            "node_ok": False,
            "modules_ok": has_modules,
            "probe_ok": False,
            "problem": "برنامج Node.js غير مثبت على الجهاز.",
            "reason": "Remotion يحتاج Node.js لتصيير قوالب الموشن جرافيك بخط عربي متصل وخلفية شفافة.",
            "action": "ثبّت Node.js (نسخة LTS من nodejs.org) ثم أعد فتح الأداة واضغط «أعد الفحص».",
        }
    if not has_dir:
        return {
            "ok": False,
            "node_ok": True,
            "modules_ok": False,
            "probe_ok": False,
            "problem": "ملفات قالب Remotion المدمجة غير مكتملة داخل الأداة.",
            "reason": "مجلد autocut/remotion غير موجود أو ناقص.",
            "action": "أعد تحديث الأداة أو فك ضغط حزمة AutoCut بالكامل ثم اضغط «أعد الفحص».",
        }
    if not has_modules:
        return {
            "ok": False,
            "node_ok": True,
            "modules_ok": False,
            "probe_ok": False,
            "problem": "مكتبة Remotion لم تُثبَّت بعد (تُثبّت مرة واحدة فقط).",
            "reason": "مجلد الحزمة المدمجة موجود لكن الحزم لم تُحمَّل بعد.",
            "action": "اضغط زر «تثبيت Remotion الآن (مرة واحدة)» وانتظر دقيقة حتى يكتمل التثبيت.",
        }

    if not run_render_probe:
        return {"ok": True, "node_ok": True, "modules_ok": True, "probe_ok": True, "problem": "", "reason": "", "action": ""}

    try:
        res = subprocess.run(
            [node, str(REMOTION_DIR / "render.mjs"), "--probe"],
            cwd=str(REMOTION_DIR),
            capture_output=True,
            text=True,
            timeout=90,
        )
        if res.returncode == 0 and '"probe_ok":true' in (res.stdout or ""):
            return {"ok": True, "node_ok": True, "modules_ok": True, "probe_ok": True, "problem": "", "reason": "", "action": ""}
        err_tail = (res.stderr or res.stdout or "").strip()[-320:]
        return {
            "ok": False,
            "node_ok": True,
            "modules_ok": True,
            "probe_ok": False,
            "problem": "فشل اختبار الرندر الفعلي داخل Remotion.",
            "reason": err_tail or "تعذر تشغيل متصفح Chromium المدمج لإخراج إطار الاختبار.",
            "action": "جرّب الضغط على «تثبيت Remotion الآن» لإعادة تنزيل Chromium أو انسخ تقرير الخطأ.",
        }
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "node_ok": True,
            "modules_ok": True,
            "probe_ok": False,
            "problem": "انتهت مهلة اختبار الرندر داخل Remotion.",
            "reason": "قد يكون الجهاز مشغولاً أو يحتاج Chromium للتحميل لأول مرة.",
            "action": "أغلق البرامج الثقيلة ثم اضغط «أعد الفحص».",
        }


def install_remotion_once() -> Dict[str, Any]:
    node = _find_node_bin()
    npm = _find_npm_bin()
    if not node or not npm:
        return {
            "ok": False,
            "error": "يرجى تثبيت Node.js (LTS) أولاً من nodejs.org ثم إعادة المحاولة.",
        }
    if not (REMOTION_DIR / "package.json").exists():
        return {"ok": False, "error": "مجلد autocut/remotion غير موجود."}
    try:
        res = subprocess.run(
            [npm, "install", "--no-audit", "--no-fund"],
            cwd=str(REMOTION_DIR),
            capture_output=True,
            text=True,
            timeout=420,
        )
        if res.returncode != 0:
            return {"ok": False, "error": f"فشل تثبيت Remotion: {(res.stderr or res.stdout)[-400:]}"}
        return {"ok": True, "message": "تم تثبيت Remotion بنجاح ✓"}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "انتهت مهلة تثبيت Remotion — تحقق من سرعة الإنترنت ثم أعد المحاولة."}


# ---------------- Pre-flight Check (All Readiness Items) ----------------

def run_preflight_check(
    project_id: str,
    meta: Dict[str, Any],
    cuts: Optional[Dict[str, Any]],
    transcript: Optional[Dict[str, Any]],
    ai_cfg: Dict[str, Any],
    run_remote_probes: bool = True,
    projects_root: Optional[Path] = None,
) -> Dict[str, Any]:
    checks: List[Dict[str, Any]] = []

    # 1. AI Connection
    if run_remote_probes:
        ai_res = test_ai_connection(
            api_key=ai_cfg.get("api_key", ""),
            model=ai_cfg.get("model", ""),
            provider=ai_cfg.get("provider", "gemini"),
            base_url=ai_cfg.get("base_url", ""),
        )
        if ai_res.get("ok"):
            checks.append({
                "id": "ai_connection",
                "label": "اتصال الـ AI",
                "ok": True,
                "detail": ai_res.get("message") or "متصل ويعمل ✓",
                "problem": "", "reason": "", "action": "",
            })
        else:
            checks.append({
                "id": "ai_connection",
                "label": "اتصال الـ AI",
                "ok": False,
                "detail": "",
                "problem": "فشل الاتصال بخدمة الذكاء الاصطناعي.",
                "reason": str(ai_res.get("error") or "المفتاح غير محفوظ أو الخادم غير متاح."),
                "action": "افتح إعدادات الـ API من مرحلة الحركات أو المؤثرات، تأكد من المفتاح/الرابط واختبر الاتصال ثم احفظه.",
            })
    else:
        has_cfg = bool(ai_cfg.get("api_key")) or normalize_provider(ai_cfg.get("provider")) == "freellm"
        checks.append({
            "id": "ai_connection",
            "label": "اتصال الـ AI",
            "ok": has_cfg,
            "detail": "تم العثور على إعداد محفوظ." if has_cfg else "",
            "problem": "" if has_cfg else "لا يوجد اتصال AI محفوظ.",
            "reason": "" if has_cfg else "لم يتم إدخال مفتاح Google AI Studio أو رابط FreeLLM بعد.",
            "action": "" if has_cfg else "أضف اتصال الـ AI من إعدادات الحركات أو المؤثرات ثم أعد الفحص.",
        })

    # 2. AI Vision Capability (accepts images?)
    if run_remote_probes and checks[-1]["ok"]:
        vis_res = test_ai_vision_capability(
            api_key=ai_cfg.get("api_key", ""),
            model=ai_cfg.get("model", ""),
            provider=ai_cfg.get("provider", "gemini"),
            base_url=ai_cfg.get("base_url", ""),
        )
        checks.append({
            "id": "ai_vision",
            "label": "قبول الصور في الـ AI",
            "ok": bool(vis_res.get("ok")),
            "detail": vis_res.get("message") if vis_res.get("ok") else "",
            "problem": "" if vis_res.get("ok") else "الـ AI المتصل لا يقبل قراءة الصور.",
            "reason": "" if vis_res.get("ok") else str(vis_res.get("error") or "النموذج الحالي نصي فقط أو رفض الصورة."),
            "action": "" if vis_res.get("ok") else "بدّل المزوّد إلى Google AI Studio (يدعم الصور) أو اختر نموذج Vision في FreeLLM.",
        })
    else:
        checks.append({
            "id": "ai_vision",
            "label": "قبول الصور في الـ AI",
            "ok": False,
            "detail": "",
            "problem": "تعذر اختبار الصور قبل نجاح اتصال الـ AI.",
            "reason": "الاتصال الأساسي بالـ AI غير جاهز بعد.",
            "action": "أصلح اتصال الـ AI أولاً ثم اضغط «أعد الفحص».",
        })

    # 3. Remotion installed & renders
    rem = check_remotion_status(run_render_probe=run_remote_probes)
    checks.append({
        "id": "remotion",
        "label": "جاهزية Remotion للرندر",
        "ok": bool(rem.get("ok")),
        "detail": "Remotion جاهز وبيرندر شفاف ✓" if rem.get("ok") else "",
        "problem": rem.get("problem", ""),
        "reason": rem.get("reason", ""),
        "action": rem.get("action", ""),
        "needs_install": bool(rem.get("node_ok") and not rem.get("modules_ok")),
    })

    # 4. Transcript + word timestamps
    has_tr = bool(transcript)
    is_word = bool(transcript and (transcript.get("precision") == "word" or bool(transcript.get("words"))))
    if not has_tr:
        checks.append({
            "id": "transcript",
            "label": "ملف التفريغ",
            "ok": False,
            "detail": "",
            "problem": "ملف التفريغ غير موجود.",
            "reason": "المشروع لا يحتوي على تفريغ صوتي مرتبط.",
            "action": "ارجع لمرحلة المدخلات وارفع ملف التفريغ (JSON/SRT/VTT) ثم أعد الفحص.",
        })
    elif not is_word:
        checks.append({
            "id": "transcript",
            "label": "ملف التفريغ (تحذير دقة)",
            "ok": True,
            "warning": True,
            "detail": "موجود لكن على مستوى الجملة فقط — لتوقيت أدق على نطق الكلمة صدّر JSON مع Word timestamps.",
            "problem": "", "reason": "", "action": "",
        })
    else:
        checks.append({
            "id": "transcript",
            "label": "ملف التفريغ (توقيت الكلمات)",
            "ok": True,
            "detail": "موجود ويدعم توقيت كل كلمة ✓",
            "problem": "", "reason": "", "action": "",
        })

    # 5. Numbered script + matched scenes
    segments = (cuts or {}).get("segments") or []
    has_script = bool((meta.get("raw_text") or "").strip()) and len(segments) > 0
    has_scenes = bool((meta.get("scenes_scan") or {}).get("scenes"))
    checks.append({
        "id": "script",
        "label": "النص المرقّم",
        "ok": has_script,
        "detail": f"{len(segments)} مقطع جاهز ✓" if has_script else "",
        "problem": "" if has_script else "النص المرقّم غير جاهز أو لم يُطابق مع الصوت.",
        "reason": "" if has_script else "لا توجد مقاطع مقصوصة/مطابقة في المشروع.",
        "action": "" if has_script else "تأكد من إدخال النص المرقّم ثم نفّذ المطابقة من مرحلة المدخلات أو التفريغ.",
    })
    checks.append({
        "id": "scenes",
        "label": "ملفات المشاهد",
        "ok": has_scenes,
        "detail": "المشاهد مرتبطة وجاهزة ✓" if has_scenes else "",
        "problem": "" if has_scenes else "لم يتم ربط مجلد المشاهد بالمشروع.",
        "reason": "" if has_scenes else "لا توجد صور أو مقاطع مفحوصة.",
        "action": "" if has_scenes else "ارجع لمرحلة المدخلات واضغط «فحص» على مجلد المشاهد.",
    })

    # 6. SFX template default (advisory, does not block testing)
    gs = load_global_settings()
    tpl_sfx = ((gs.get("motion_graphics_sfx") or {}).get("date_badge") or {}).get("sfx_id", "")
    lib_items = _load_library_manifest()
    sfx_ok = bool(tpl_sfx and any(x.get("id") == tpl_sfx for x in lib_items))
    checks.append({
        "id": "template_sfx",
        "label": "صوت قالب التاريخ",
        "ok": True,
        "warning": not sfx_ok,
        "detail": "مرتبط بصوت من مكتبتك ✓" if sfx_ok else "لم تختر صوتاً افتراضياً بعد — اختره بالأعلى ليُرسل تلقائياً لمرحلة المؤثرات.",
        "problem": "", "reason": "", "action": "",
    })

    all_blocking_ok = all(c["ok"] for c in checks)
    report_lines = [
        "=== AutoCut Motion Graphics Pre-flight Report ===",
        f"Project: {meta.get('name', project_id)} ({project_id})",
        f"All Ready: {all_blocking_ok}",
    ]
    for c in checks:
        status = "OK" if c["ok"] else "FAIL"
        report_lines.append(f"[{status}] {c['label']}: {c.get('detail') or c.get('problem')} | {c.get('reason','')}")
    return {
        "ok": True,
        "ready": all_blocking_ok,
        "checks": checks,
        "report_text": redact_secrets("\n".join(report_lines)),
    }


# ---------------- Scene Snapshot + AI Analysis ----------------

def extract_scene_snapshot_bytes(scene_path: Path, scene_type: str = "image", scene_duration: float = 2.0) -> Tuple[bytes, str]:
    """Return JPEG bytes & mime type for a scene image or representative video frame."""
    if scene_type == "video":
        tmp_jpg = scene_path.parent / f".mg_snap_{uuid.uuid4().hex[:8]}.jpg"
        try:
            seek = max(0.0, round(float(scene_duration or 2.0) * 0.35, 2))
            subprocess.run(
                [
                    get_ffmpeg_bin(), "-y",
                    "-ss", f"{seek:.2f}",
                    "-i", str(scene_path),
                    "-frames:v", "1",
                    "-vf", "scale='min(960,iw)':-2",
                    "-q:v", "4",
                    str(tmp_jpg),
                ],
                capture_output=True,
                timeout=20,
                check=False,
            )
            if tmp_jpg.exists() and tmp_jpg.stat().st_size > 100:
                return tmp_jpg.read_bytes(), "image/jpeg"
        finally:
            try:
                tmp_jpg.unlink(missing_ok=True)
            except Exception:
                pass
        raise RuntimeError(f"تعذر استخراج لقطة من فيديو المشهد: {scene_path.name}")

    # Compress image cleanly via Pillow if available, else read raw bytes
    try:
        from PIL import Image
        import io
        with Image.open(scene_path) as im:
            rgb = im.convert("RGB")
            rgb.thumbnail((960, 960))
            buf = io.BytesIO()
            rgb.save(buf, format="JPEG", quality=80)
            return buf.getvalue(), "image/jpeg"
    except Exception:
        ext = scene_path.suffix.lower()
        mime = "image/png" if ext == ".png" else ("image/webp" if ext == ".webp" else "image/jpeg")
        return scene_path.read_bytes(), mime


def ask_ai_for_empty_spot(
    image_bytes: bytes,
    mime_type: str,
    date_text: str,
    ai_cfg: Dict[str, Any],
) -> Tuple[float, float, str]:
    prompt = (
        "أنت مصمم موشن جرافيك محترف. انظر إلى هذه اللقطة من فيديو وثائقي.\n"
        f"سنضع عليها بطاقة تاريخ صغيرة تعرض: «{date_text}».\n"
        "اختر أكثر مكان فاضٍ ومريح بصرياً بعيداً عن الوجوه أو النصوص أو العناصر الرئيسية.\n"
        "أعد JSON فقط بهذا الشكل بدون أي كلام إضافي:\n"
        '{"x": 0.22, "y": 0.22, "reason": "سبب اختيار المكان بالعربية في جملة قصيرة"}\n'
        "حيث x و y أرقام عشرية بين 0.14 و 0.86 (0.0 أعلى اليسار، 1.0 أسفل اليمين)."
    )
    try:
        raw = _call_llm_vision(
            provider=ai_cfg.get("provider", "gemini"),
            api_key=ai_cfg.get("api_key", ""),
            model=ai_cfg.get("model", ""),
            base_url=ai_cfg.get("base_url", ""),
            prompt=prompt,
            image_bytes=image_bytes,
            mime_type=mime_type,
            json_mode=True,
            timeout=35.0,
        )
        parsed = json.loads(_strip_json_fences(raw))
        x = max(SAFE_EDGE_MIN, min(SAFE_EDGE_MAX, float(parsed.get("x", 0.22))))
        y = max(SAFE_EDGE_MIN, min(SAFE_EDGE_MAX, float(parsed.get("y", 0.22))))
        reason = str(parsed.get("reason") or "مساحة هادئة مناسبة لوضع بطاقة التاريخ.").strip()
        return round(x, 3), round(y, 3), reason
    except Exception as exc:
        logger.warning("Vision spot fallback for date badge: %s", exc)
        return 0.22, 0.22, "تم اقتراح أعلى اليسار كوضع افتراضي — يمكنك سحب الدائرة بحرية."


def analyze_scenes_for_date_badge(
    project_id: str,
    meta: Dict[str, Any],
    cuts: Dict[str, Any],
    transcript: Optional[Dict[str, Any]],
    ai_cfg: Dict[str, Any],
    timeline: Optional[Dict[str, Any]] = None,
    single_scene_mode: bool = True,
    projects_root: Optional[Path] = None,
) -> Dict[str, Any]:
    """
    Ask AI to scan the full numbered script, pick scenes mentioning a date/year
    (first milestone: DateBadge template, optionally limiting initial selection to 1 best scene),
    inspect a real frame for an empty spot, and resolve exact trigger timing with ZERO silent guessing.
    """
    segments = cuts.get("segments") or []
    if not segments:
        raise ValueError("لا توجد مقاطع مطابقة في المشروع لتحليلها.")

    scenes_map = (meta.get("scenes_scan") or {}).get("scenes") or {}
    tl_by_id = {int(it["segment_id"]): it for it in ((timeline or {}).get("items") or [])}
    motions = _read_json(get_project_dir(project_id, projects_root) / "motions.json") or {}
    assignments = motions.get("assignments") or {}
    tr_dur = float(motions.get("transition_duration") or 0.4)

    lines_for_ai = []
    for s in segments:
        sid = int(s["id"])
        txt = str(s.get("text") or "").strip()
        if txt:
            lines_for_ai.append(f"#{sid}: {txt}")

    prompt = (
        "أنت محرر وثائقيات محترف. اقرأ النص المرقّم التالي بالكامل.\n"
        "مهمتك: اختيار المشاهد التي تذكر **تاريخاً أو سنة أو شهراً تاريخياً واضحاً** فقط (مثل 1941، عام ألف وتسعمئة وأربعين، أكتوبر 1973، القرن التاسع عشر).\n"
        "لا تختر مشاهد لا تحتوي على تاريخ أو سنة. اختر المشاهد التي تستاهل فقط (خفيف وليس على كل المشاهد).\n"
        "أعد JSON فقط بهذا الشكل:\n"
        '{"items":[{"scene_id":1,"date_text":"1941","label_text":"وصف قصير اختياري من كلمتين","word_trigger":"الكلمة أو التاريخ كما ورد في الجملة","reason":"لماذا هذا المشهد يستاهل بطاقة تاريخ"}]}'
        "\n\nالنص المرقّم:\n" + "\n".join(lines_for_ai)
    )

    raw_resp = _call_llm_text(
        provider=ai_cfg.get("provider", "gemini"),
        api_key=ai_cfg.get("api_key", ""),
        model=ai_cfg.get("model", ""),
        base_url=ai_cfg.get("base_url", ""),
        prompt=prompt,
        json_mode=True,
        timeout=45.0,
    )
    parsed = json.loads(_strip_json_fences(raw_resp))
    raw_items = parsed.get("items") if isinstance(parsed, dict) else []
    if not isinstance(raw_items, list):
        raw_items = []

    seg_by_id = {int(s["id"]): s for s in segments}
    existing = load_motion_graphics(project_id, projects_root=projects_root)
    existing_by_scene = {int(it["scene_id"]): it for it in (existing.get("items") or [])}

    built: List[Dict[str, Any]] = []
    for idx, entry in enumerate(raw_items):
        if not isinstance(entry, dict):
            continue
        try:
            sid = int(entry.get("scene_id"))
        except (TypeError, ValueError):
            continue
        seg = seg_by_id.get(sid)
        if not seg:
            continue
        date_text = str(entry.get("date_text") or "").strip()
        if not date_text:
            continue
        label_text = str(entry.get("label_text") or "").strip()
        trigger = str(entry.get("word_trigger") or date_text).strip()
        reason = str(entry.get("reason") or "يذكر المشهد تاريخاً واضحاً يساعد المشاهد على المتابعة.").strip()

        s_start = float(seg.get("start") or 0.0)
        s_end = float(seg.get("end") or (s_start + 3.0))
        s_dur = max(0.2, s_end - s_start)

        match_info = find_trigger_timestamp(trigger, date_text, transcript, s_start, s_end)
        if match_info["found"] and match_info["word_abs_sec"] is not None:
            raw_offset = max(0.0, float(match_info["word_abs_sec"]) - s_start)
        else:
            raw_offset = 0.0

        # Check transitions before/after scene for safe clipping guard (Condition 3)
        prev_sid = sid - 1
        has_prev_tr = bool((assignments.get(str(prev_sid)) or {}).get("transition_after", "cut") not in ("", "cut", "none"))
        has_next_tr = bool((assignments.get(str(sid)) or {}).get("transition_after", "cut") not in ("", "cut", "none"))
        win = enforce_timing_window(
            raw_offset,
            s_dur,
            requested_duration=DEFAULT_DURATION_SECONDS,
            has_prev_transition=has_prev_tr,
            has_next_transition=has_next_tr,
            transition_duration=tr_dur,
        )

        combined_warnings = [w for w in (match_info.get("warning"), win.get("timing_warning")) if w]

        # Inspect real scene snapshot with AI vision (for the top candidates; in single_scene_mode only inspect first 1)
        x_pos, y_pos, spot_reason = 0.22, 0.22, "مساحة افتراضية — اسحب الدائرة لضبط المكان."
        sc_entry = scenes_map.get(str(sid)) or tl_by_id.get(sid) or {}
        sc_path_str = sc_entry.get("path") or sc_entry.get("scene_path") or ""
        sc_type = sc_entry.get("type") or sc_entry.get("scene_type") or "image"
        should_inspect = (idx == 0) if single_scene_mode else (idx < 8)
        if should_inspect and sc_path_str and Path(sc_path_str).exists():
            try:
                img_bytes, mime = extract_scene_snapshot_bytes(Path(sc_path_str), scene_type=sc_type, scene_duration=s_dur)
                x_pos, y_pos, spot_reason = ask_ai_for_empty_spot(img_bytes, mime, date_text, ai_cfg)
            except Exception as exc:
                logger.warning("Snapshot inspect failed for scene %s: %s", sid, exc)

        # Preserve approved items if already locked
        old = existing_by_scene.get(sid)
        if old and old.get("status") == "approved":
            built.append(old)
            continue

        item_id = (old or {}).get("id") or f"mg_{sid}_{uuid.uuid4().hex[:6]}"
        built.append({
            "id": item_id,
            "scene_id": sid,
            "sentence": str(seg.get("text") or ""),
            "template": "date_badge",
            "enabled": (idx == 0) if single_scene_mode else True,
            "fields": {
                "date_text": date_text,
                "label_text": label_text,
                "accent_color": "#6C9BFF",
            },
            "word_trigger": trigger,
            "matched_word_text": match_info.get("matched_text", ""),
            "trigger_match_status": match_info["match_status"],
            "word_abs_sec": match_info["word_abs_sec"],
            "start_offset_sec": win["start_offset_sec"],
            "duration_sec": win["duration_sec"],
            "scene_start_sec": round(s_start, 3),
            "scene_duration": round(s_dur, 3),
            "timing_adjusted": bool(win["timing_adjusted"]),
            "timing_warning": " | ".join(combined_warnings),
            "x": x_pos,
            "y": y_pos,
            "reason": f"{reason} ({spot_reason})",
            "status": "suggested",
            "error_message": "",
            "overlay_path": "",
            "preview_path": "",
            "comp_cache_path": "",
        })

    existing["items"] = built
    existing["last_scan_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    save_motion_graphics(project_id, existing, projects_root=projects_root)
    return {
        "ok": True,
        "items": built,
        "total_suggested": len(built),
        "single_scene_mode": single_scene_mode,
    }


# ---------------- Render Remotion Overlay + Composite onto Motion Clip ----------------

def render_item_overlay_and_preview(
    project_id: str,
    item: Dict[str, Any],
    base_clip_path: Path,
    audio_path: Optional[Path],
    settings: Dict[str, Any],
    progress_cb: Optional[Callable[[int, str], None]] = None,
    projects_root: Optional[Path] = None,
) -> Dict[str, Any]:
    """
    1) Render transparent VP9 alpha WebM overlay via bundled Remotion.
    2) Composite overlay onto base_clip_path (which ALREADY has camera motion baked in!),
       producing BOTH cached final clip (`comp_cache_path`) and review preview MP4 with audio.
    """
    node = _find_node_bin()
    if not node:
        raise RuntimeError("برنامج Node.js غير موجود على الجهاز. ثبّته ثم أعد المحاولة.")
    if not (REMOTION_DIR / "node_modules" / "@remotion" / "renderer").exists():
        raise RuntimeError("مكتبة Remotion غير مثبتة بعد. اضغط زر «تثبيت Remotion الآن».")

    pdir = get_project_dir(project_id, projects_root)
    mg_dir = pdir / "cache" / "motion_graphics"
    prev_dir = pdir / "previews"
    mg_dir.mkdir(parents=True, exist_ok=True)
    prev_dir.mkdir(parents=True, exist_ok=True)

    width = int(settings.get("width", 1920))
    height = int(settings.get("height", 1080))
    fps = int(settings.get("fps", 30))

    dur_sec = max(0.5, float(item.get("duration_sec") or DEFAULT_DURATION_SECONDS))
    dur_frames = max(15, int(round(dur_sec * fps)))
    start_off = max(0.0, float(item.get("start_offset_sec") or 0.0))
    fields = item.get("fields") or {}

    props = {
        "dateText": str(fields.get("date_text") or "").strip() or "—",
        "labelText": str(fields.get("label_text") or "").strip(),
        "x": round(max(SAFE_EDGE_MIN, min(SAFE_EDGE_MAX, float(item.get("x", 0.22)))), 4),
        "y": round(max(SAFE_EDGE_MIN, min(SAFE_EDGE_MAX, float(item.get("y", 0.22)))), 4),
        "accentColor": str(fields.get("accent_color") or "#6C9BFF"),
        "scale": float(fields.get("scale") or 1.0),
        "fps": fps,
        "durationInFrames": dur_frames,
        "width": width,
        "height": height,
    }
    prop_hash = hashlib.sha256(
        json.dumps({"v": 1, "tpl": item.get("template"), "props": props, "off": round(start_off, 3)}, sort_keys=True).encode("utf-8")
    ).hexdigest()[:14]

    overlay_webm = mg_dir / f"ov_{item['scene_id']}_{prop_hash}.webm"
    props_file = mg_dir / f"props_{item['id']}.json"
    props_file.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

    if not (overlay_webm.exists() and overlay_webm.stat().st_size > 1000):
        if progress_cb:
            progress_cb(5, f"تصيير الموشن الشفاف للمشهد #{item['scene_id']}...")
        proc = subprocess.Popen(
            [
                node,
                str(REMOTION_DIR / "render.mjs"),
                "--comp", "DateBadge",
                "--props", str(props_file),
                "--output", str(overlay_webm),
            ],
            cwd=str(REMOTION_DIR),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        stderr_lines: List[str] = []
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
                if msg.get("type") == "progress" and progress_cb:
                    progress_cb(int(msg.get("pct") or 10), f"تصيير الموشن للمشهد #{item['scene_id']}...")
                elif msg.get("type") == "status" and progress_cb:
                    progress_cb(15, str(msg.get("message") or ""))
            except Exception:
                pass
        if proc.stderr:
            stderr_lines.append(proc.stderr.read())
        rc = proc.wait()
        if rc != 0 or not overlay_webm.exists():
            err_txt = "".join(stderr_lines).strip()[-350:]
            raise RuntimeError(f"فشل تصيير قالب Remotion: {err_txt or 'خطأ غير معروف'}")

    if progress_cb:
        progress_cb(85, f"دمج الموشن فوق حركة المشهد #{item['scene_id']}...")

    comp_mp4 = mg_dir / f"comp_{item['scene_id']}_{prop_hash}.mp4"
    composite_overlay_onto_clip(
        base_clip_path=base_clip_path,
        overlay_webm_path=overlay_webm,
        out_mp4_path=comp_mp4,
        start_offset_sec=start_off,
        duration_sec=dur_sec,
        ffmpeg_threads=2,
    )

    preview_mp4 = prev_dir / f"mg_preview_{item['scene_id']}.mp4"
    s_start = max(0.0, float(item.get("scene_start_sec") or 0.0))
    s_dur = max(0.2, float(item.get("scene_duration") or dur_sec))
    if audio_path and audio_path.exists():
        cmd = [
            get_ffmpeg_bin(), "-y",
            "-threads", "2",
            "-i", str(comp_mp4),
            "-ss", f"{s_start:.3f}",
            "-t", f"{s_dur:.3f}",
            "-i", str(audio_path),
            "-map", "0:v:0",
            "-map", "1:a:0",
            "-c:v", "copy",
            "-c:a", "aac",
            "-b:a", "128k",
            "-shortest",
            "-movflags", "+faststart",
            str(preview_mp4),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            shutil.copy2(comp_mp4, preview_mp4)
    else:
        shutil.copy2(comp_mp4, preview_mp4)

    if progress_cb:
        progress_cb(100, f"اكتمل تركيب الموشن للمشهد #{item['scene_id']} ✓")

    return {
        "overlay_path": str(overlay_webm.resolve()),
        "comp_cache_path": str(comp_mp4.resolve()),
        "preview_path": str(preview_mp4.resolve()),
        "preview_url": f"/api/projects/{project_id}/previews/{preview_mp4.name}?t={int(time.time())}",
    }


def composite_overlay_onto_clip(
    base_clip_path: Path,
    overlay_webm_path: Path,
    out_mp4_path: Path,
    start_offset_sec: float = 0.0,
    duration_sec: float = 2.8,
    ffmpeg_threads: Optional[int] = None,
) -> Path:
    """
    Composite a transparent VP9 alpha overlay WebM onto an already-motion-rendered clip.
    Uses `-c:v libvpx-vp9` before `-i overlay` so FFmpeg ALWAYS decodes the alpha channel cleanly!
    """
    out_mp4_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = out_mp4_path.with_suffix(".tmp.mp4")
    off = max(0.0, float(start_offset_sec or 0.0))
    end_t = off + max(0.2, float(duration_sec or 2.8))
    thread_args = ["-threads", str(ffmpeg_threads)] if ffmpeg_threads and ffmpeg_threads > 0 else []

    filter_complex = (
        f"[1:v]setpts=PTS-STARTPTS+{off:.3f}/TB,format=yuva420p[ov];"
        f"[0:v][ov]overlay=0:0:eof_action=pass:enable='between(t,{off:.3f},{end_t:.3f})':format=auto,"
        f"format=yuv420p[v]"
    )
    cmd = [
        get_ffmpeg_bin(), "-y",
        *thread_args,
        "-i", str(base_clip_path),
        "-c:v", "libvpx-vp9",
        "-i", str(overlay_webm_path),
        "-filter_complex", filter_complex,
        "-map", "[v]",
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "18",
        "-pix_fmt", "yuv420p",
        "-an",
        "-movflags", "+faststart",
        str(tmp_out),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        # Fallback without explicit decoder flag if overlay is PNG/MOV alpha or non-VP9
        cmd_fb = [
            get_ffmpeg_bin(), "-y",
            *thread_args,
            "-i", str(base_clip_path),
            "-i", str(overlay_webm_path),
            "-filter_complex", filter_complex,
            "-map", "[v]",
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "18",
            "-pix_fmt", "yuv420p",
            "-an",
            "-movflags", "+faststart",
            str(tmp_out),
        ]
        res2 = subprocess.run(cmd_fb, capture_output=True, text=True)
        if res2.returncode != 0:
            raise RuntimeError(f"فشل دمج طبقة الموشن فوق المشهد: {(res2.stderr or res.stderr)[-400:]}")
    os.replace(tmp_out, out_mp4_path)
    return out_mp4_path
