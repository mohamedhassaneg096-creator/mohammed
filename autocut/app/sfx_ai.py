"""Free LLM (Gemini API via stdlib HTTP) client for SFX name suggestion and structured SFX timeline placement."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional

from .sfx import DEFAULT_MAX_SFX_PCT, validate_and_apply_ai_commands

# Active free-tier eligible models matching system guidelines (never use deprecated 1.5 / 2.0 models)
FREE_LLM_MODELS: List[Dict[str, str]] = [
    {"id": "gemini-4-hydrogen", "label": "Gemini 4 Hydrogen (مجاني — متوازن للتفكير واللغة العربية)"},
    {"id": "gemini-3.1-flash-lite", "label": "Gemini 3.1 Flash Lite (مجاني — فائق السرعة والخفة)"},
]

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"


def _clean_model_id(model: str) -> str:
    m = (model or "gemini-4-hydrogen").strip()
    valid = {item["id"] for item in FREE_LLM_MODELS}
    return m if m in valid else "gemini-4-hydrogen"


def _http_json(
    url: str,
    method: str = "GET",
    headers: Optional[Dict[str, str]] = None,
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 20.0,
) -> Dict[str, Any]:
    body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=body_bytes, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    if payload is not None:
        req.add_header("Content-Type", "application/json; charset=utf-8")

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        err_text = exc.read().decode("utf-8", errors="replace")
        try:
            err_json = json.loads(err_text)
            msg = ((err_json.get("error") or {}).get("message") or err_text).strip()
        except Exception:
            msg = err_text.strip() or f"HTTP {exc.code}"
        if exc.code in (400, 401, 403):
            raise ValueError("مفتاح الـ API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.") from exc
        if exc.code == 429:
            raise RuntimeError("تم تجاوز حد الطلبات المجاني مؤقتاً (429). انتظر قليلاً ثم أعد المحاولة.") from exc
        raise RuntimeError(f"فشل الاتصال بخدمة الذكاء الاصطناعي ({exc.code}): {msg[:180]}") from exc
    except urllib.error.URLError as exc:
        raise ConnectionError("تعذر الاتصال بالإنترنت. أداة المونتاج تعمل أوفلاين، والذكاء الاصطناعي فقط يحتاج اتصالاً.") from exc


def test_ai_connection(api_key: str, model: str = "gemini-4-hydrogen") -> Dict[str, Any]:
    """
    Lightweight connectivity & key check using `models?pageSize=1` so ZERO generation quota is consumed.
    """
    key = (api_key or "").strip()
    if not key:
        raise ValueError("يرجى إدخال مفتاح الـ API أولاً.")

    chosen = _clean_model_id(model)
    url = f"{GEMINI_API_BASE}/models?pageSize=1"
    data = _http_json(url, method="GET", headers={"x-goog-api-key": key}, timeout=12.0)
    models = data.get("models") or []
    return {
        "ok": True,
        "connected": True,
        "model": chosen,
        "available_models_count": len(models),
        "message": "تم التحقق من المفتاح والاتصال بنجاح دون استهلاك رصيد التوليد ✓",
    }


def _extract_gemini_json_text(resp: Dict[str, Any]) -> str:
    cands = resp.get("candidates") or []
    if not cands:
        return "[]"
    parts = ((cands[0].get("content") or {}).get("parts") or [])
    text = "".join(str(p.get("text") or "") for p in parts).strip()
    # Strip markdown fences if model wraps JSON
    text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\s*```$", "", text)
    return text.strip() or "[]"


def suggest_sfx_names_ai(
    api_key: str,
    items: List[Dict[str, Any]],
    model: str = "gemini-4-hydrogen",
) -> Dict[str, str]:
    """Ask LLM to suggest descriptive short Arabic sound names for unclear filenames."""
    key = (api_key or "").strip()
    if not key:
        raise ValueError("يرجى إدخال وحفظ مفتاح الـ API أولاً لاستخدام اقتراح الأسماء.")

    batch = [{"id": str(it["id"]), "filename": str(it.get("filename") or it.get("name") or "")} for it in items[:40]]
    if not batch:
        return {}

    chosen = _clean_model_id(model)
    prompt = (
        "أمامك أسماء ملفات لمؤثرات صوتية بعضها غير واضح. اقترح اسماً عربياً قصيراً ومعبّراً "
        "(كلمة أو كلمتين مثل: رعد، موج بحر، صفارة إنذار، نقرة زر، وقع خطوات) لكل ملف بناءً على اسمه الإنجليزي أو رموزه.\n"
        "أعد JSON فقط كمصفوفة كائنات: [{\"id\": \"...\", \"suggested_name\": \"...\"}].\n"
        f"الملفات:\n{json.dumps(batch, ensure_ascii=False)}"
    )
    url = f"{GEMINI_API_BASE}/models/{chosen}:generateContent"
    resp = _http_json(
        url,
        method="POST",
        headers={"x-goog-api-key": key},
        payload={
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json"},
        },
        timeout=25.0,
    )
    raw_txt = _extract_gemini_json_text(resp)
    try:
        parsed = json.loads(raw_txt)
    except Exception:
        return {}

    out: Dict[str, str] = {}
    if isinstance(parsed, list):
        for entry in parsed:
            if isinstance(entry, dict) and entry.get("id") and entry.get("suggested_name"):
                out[str(entry["id"])] = str(entry["suggested_name"]).strip()[:60]
    return out


def plan_sfx_placements_ai(
    api_key: str,
    model: str,
    segments: List[Dict[str, Any]],
    transcript: Optional[Dict[str, Any]],
    library_items: List[Dict[str, Any]],
    audio_duration: float,
    max_sfx_pct: float = DEFAULT_MAX_SFX_PCT,
) -> Dict[str, Any]:
    """
    Send script + timestamps + SFX library names to Gemini LLM, receive structured placement commands,
    and validate them strictly through `validate_and_apply_ai_commands`.
    """
    key = (api_key or "").strip()
    if not key:
        raise ValueError("يرجى إدخال وحفظ مفتاح الـ API أولاً لتوزيع المؤثرات بالذكاء الاصطناعي.")
    if not library_items:
        raise ValueError("مكتبة المؤثرات الصوتية فارغة. أضف مؤثرات أولاً.")

    chosen = _clean_model_id(model)

    # Compact script + timing lines
    script_summary = [
        {
            "segment_id": s.get("id"),
            "start": round(float(s.get("start", 0.0)), 2),
            "end": round(float(s.get("end", 0.0)), 2),
            "text": str(s.get("text") or ""),
        }
        for s in (segments or [])[:180]
    ]

    # Compact library catalog (supports large libraries cleanly by capping prompt size to 350 diverse entries)
    lib_catalog = [
        {"id": it["id"], "name": it["name"], "duration": it.get("duration", 1.5)}
        for it in library_items[:350]
    ]

    words_sample = []
    if transcript and isinstance(transcript.get("words"), list):
        words_sample = [
            {"w": w.get("text"), "t": round(float(w.get("start", 0.0)), 2)}
            for w in transcript["words"][:450]
        ]

    system_rules = (
        "أنت مهندس صوت مساعد لبرنامج مونتاج. مهمتك قراءة نص الفيلم وتوقيت الكلام، واختيار الأماكن "
        "التي تستحق فعلاً إضافة مؤثر صوتي من المكتبة فقط.\n"
        "- لا يوجد عدد ثابت للمؤثرات، وليس كل مشهد بحاجة لمؤثر.\n"
        "- اختر فقط مؤثرات موجودة حرفياً في قائمة المكتبة باستخدام sfx_id و sfx_name.\n"
        f"- توقيت time_sec يجب أن يكون بين 0 و {audio_duration:.2f} ثانية.\n"
        f"- نسبة الصوت volume_pct يجب ألا تتعدى {max_sfx_pct:.0f} (لعدم تغطية صوت الراوي).\n"
        "- أعد مصفوفة JSON فقط بالشكل التالي:\n"
        "[{\"sfx_id\": \"...\", \"sfx_name\": \"...\", \"time_sec\": 4.2, \"after_word\": \"كلمة\", \"volume_pct\": 25, \"reason\": \"سبب قصير\"}]"
    )

    user_payload = {
        "audio_duration": round(float(audio_duration), 2),
        "segments": script_summary,
        "words": words_sample,
        "sfx_library": lib_catalog,
    }

    url = f"{GEMINI_API_BASE}/models/{chosen}:generateContent"
    resp = _http_json(
        url,
        method="POST",
        headers={"x-goog-api-key": key},
        payload={
            "systemInstruction": {"parts": [{"text": system_rules}]},
            "contents": [{"parts": [{"text": json.dumps(user_payload, ensure_ascii=False)}]}],
            "generationConfig": {"responseMimeType": "application/json"},
        },
        timeout=35.0,
    )

    raw_txt = _extract_gemini_json_text(resp)
    try:
        commands = json.loads(raw_txt)
    except Exception:
        return {
            "placements": [],
            "ignored_warnings": ["تعذر قراءة أوامر الذكاء الاصطناعي بصيغة JSON صالحة."],
        }

    return validate_and_apply_ai_commands(
        commands=commands,
        library_items=library_items,
        audio_duration=audio_duration,
        max_sfx_pct=max_sfx_pct,
        transcript=transcript,
    )


_ARABIC_CHAR_RE = re.compile(r"[\u0600-\u06FF]")
_OTHER_LETTER_RE = re.compile(r"[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]")


def is_mostly_arabic(text: str) -> bool:
    """Return True if the text is predominantly Arabic script and should not be translated."""
    s = (text or "").strip()
    if not s:
        return False
    ar_count = len(_ARABIC_CHAR_RE.findall(s))
    other_count = len(_OTHER_LETTER_RE.findall(s))
    return ar_count > 0 and ar_count >= other_count


def translate_scene_to_arabic_ai(
    api_key: str,
    text: str,
    model: str = "gemini-4-hydrogen",
) -> str:
    """Translate a single non-Arabic scene line into natural, plain Arabic with no commentary."""
    src = (text or "").strip()
    if not src or is_mostly_arabic(src):
        return src

    key = (api_key or "").strip()
    if not key:
        raise ValueError("يرجى إدخال وحفظ مفتاح الـ API لترجمة نصوص المشاهد.")

    chosen = _clean_model_id(model)
    prompt = (
        "ترجم النص التالي إلى اللغة العربية ترجمة طبيعية وسليمة، "
        "وأعد الترجمة العربية فقط من غير أي شرح أو مقدمات أو علامات تنصيص أو إضافات:\n\n"
        f"{src}"
    )
    url = f"{GEMINI_API_BASE}/models/{chosen}:generateContent"
    resp = _http_json(
        url,
        method="POST",
        headers={"x-goog-api-key": key},
        payload={"contents": [{"parts": [{"text": prompt}]}]},
        timeout=30.0,
    )
    candidates = resp.get("candidates") or []
    parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
    raw_txt = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
    cleaned = raw_txt.strip(" \t\r\n\"'«»“”")
    return cleaned or src


def _parse_batch_translation_json(raw_txt: str) -> Dict[str, str]:
    cleaned = (raw_txt or "").strip()
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.IGNORECASE | re.DOTALL).strip()
    if not cleaned:
        return {}
    try:
        parsed = json.loads(cleaned)
    except Exception:
        return {}
    out: Dict[str, str] = {}
    if isinstance(parsed, list):
        for row in parsed:
            if isinstance(row, dict) and row.get("id") is not None and row.get("ar"):
                val = str(row["ar"]).strip(" \t\r\n\"'«»“”")
                if val:
                    out[str(row["id"])] = val
    elif isinstance(parsed, dict):
        for k, v in parsed.items():
            if v:
                val = str(v).strip(" \t\r\n\"'«»“”")
                if val:
                    out[str(k)] = val
    return out


def translate_scenes_ai(
    api_key: str,
    scenes: List[Dict[str, Any]],
    model: str = "gemini-4-hydrogen",
) -> Dict[str, Dict[str, str]]:
    """
    Translate the full script in ONE fast batch API call and split cleanly per scene ID
    (skips predominantly Arabic lines locally with zero API calls).
    Returns { seg_id: {"ar": "...", "en": original_text} }.
    """
    out: Dict[str, Dict[str, str]] = {}
    batch = [
        {"id": str(s.get("id")), "text": str(s.get("text") or "").strip()}
        for s in (scenes or [])[:250]
        if str(s.get("text") or "").strip()
    ]
    if not batch:
        return out

    non_arabic: List[Dict[str, str]] = []
    for item in batch:
        sid = item["id"]
        src = item["text"]
        if is_mostly_arabic(src):
            out[sid] = {"ar": src, "en": ""}
        else:
            non_arabic.append(item)

    if not non_arabic:
        return out

    if len(non_arabic) == 1:
        item = non_arabic[0]
        ar = translate_scene_to_arabic_ai(api_key=api_key, text=item["text"], model=model)
        out[item["id"]] = {"ar": ar, "en": item["text"]}
        return out

    key = (api_key or "").strip()
    if not key:
        raise ValueError("يرجى إدخال وحفظ مفتاح الـ API لترجمة النصوص.")

    chosen = _clean_model_id(model)
    url = f"{GEMINI_API_BASE}/models/{chosen}:generateContent"

    chunk_size = 120
    for start in range(0, len(non_arabic), chunk_size):
        chunk = non_arabic[start : start + chunk_size]
        prompt = (
            "ترجم كامل النص المرقّم التالي إلى العربية الفصحى الطبيعية السليمة دفعة واحدة كقصة مترابطة، "
            "وأعد مصفوفة JSON فقط تحتوي لكل عنصر على نفس المعرف id والترجمة العربية ar فقط بدون أي شرح أو إضافات:\n\n"
            f"{json.dumps(chunk, ensure_ascii=False)}"
        )
        payload = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "responseMimeType": "application/json",
                "responseSchema": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "id": {"type": "STRING"},
                            "ar": {"type": "STRING"},
                        },
                        "required": ["id", "ar"],
                    },
                },
            },
        }
        resp = _http_json(
            url,
            method="POST",
            headers={"x-goog-api-key": key},
            payload=payload,
            timeout=60.0,
        )
        candidates = resp.get("candidates") or []
        parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
        raw_txt = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
        by_id = _parse_batch_translation_json(raw_txt)

        for item in chunk:
            sid = item["id"]
            src = item["text"]
            ar = by_id.get(sid)
            if not ar:
                ar = translate_scene_to_arabic_ai(api_key=key, text=src, model=chosen)
            out[sid] = {"ar": ar or src, "en": src}

    return out


