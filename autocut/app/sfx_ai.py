"""Dual-provider LLM client (Google AI Studio Gemini & local FreeLLM OpenAI-compatible) for translation and SFX."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

from .sfx import DEFAULT_MAX_SFX_PCT, validate_and_apply_ai_commands

FREE_LLM_MODELS: List[Dict[str, str]] = [
    {"id": "gemini-4-hydrogen", "label": "Gemini 4 Hydrogen (مجاني — متوازن للتفكير واللغة العربية)"},
    {"id": "gemini-3.1-flash-lite", "label": "Gemini 3.1 Flash Lite (مجاني — فائق السرعة والخفة)"},
]

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"
DEFAULT_FREELLM_BASE_URL = "http://127.0.0.1:31415/v1"


def normalize_provider(provider: Optional[str]) -> str:
    return "freellm" if str(provider or "").strip().lower() == "freellm" else "gemini"


def normalize_base_url(base_url: Optional[str]) -> str:
    raw = str(base_url or "").strip() or DEFAULT_FREELLM_BASE_URL
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("رابط OpenAI Base URL غير صالح. يجب أن يبدأ بـ http:// أو https:// (مثال: http://127.0.0.1:31415/v1).")
    cleaned = raw.rstrip("/")
    if not parsed.path or parsed.path == "/":
        cleaned = f"{cleaned}/v1"
    return cleaned


def _clean_gemini_model_id(model: str) -> str:
    m = (model or "gemini-4-hydrogen").strip()
    valid = {item["id"] for item in FREE_LLM_MODELS}
    return m if m in valid else "gemini-4-hydrogen"


def _clean_model_for_provider(model: str, provider: str) -> str:
    prov = normalize_provider(provider)
    if prov == "freellm":
        return (model or "").strip()
    return _clean_gemini_model_id(model)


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
            err_obj = err_json.get("error")
            if isinstance(err_obj, dict):
                msg = str(err_obj.get("message") or err_text).strip()
            else:
                msg = str(err_obj or err_text).strip()
        except Exception:
            msg = err_text.strip() or f"HTTP {exc.code}"
        if exc.code in (401, 403):
            raise ValueError("مفتاح الـ API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.") from exc
        if exc.code == 400 and "API_KEY_INVALID" in msg.upper():
            raise ValueError("مفتاح الـ API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.") from exc
        if exc.code == 404:
            raise RuntimeError(f"المسار أو النموذج غير موجود على الخادم (404): {msg[:160]}") from exc
        if exc.code == 429:
            raise RuntimeError("تم تجاوز حد الطلبات مؤقتاً (429). انتظر قليلاً ثم أعد المحاولة.") from exc
        raise RuntimeError(f"فشل الاتصال بخدمة الذكاء الاصطناعي ({exc.code}): {msg[:180]}") from exc
    except urllib.error.URLError as exc:
        raise ConnectionError(
            "تعذر الوصول إلى خادم الذكاء الاصطناعي. تأكد من تشغيل السيرفر أو اتصال الإنترنت ومن صحة الرابط."
        ) from exc
    except TimeoutError as exc:
        raise ConnectionError("انتهت مهلة انتظار الرد من خادم الذكاء الاصطناعي.") from exc


def _openai_headers(api_key: str) -> Dict[str, str]:
    headers: Dict[str, str] = {"Accept": "application/json"}
    key = (api_key or "").strip()
    if key:
        headers["Authorization"] = f"Bearer {key}"
    return headers


def _extract_gemini_text(resp: Dict[str, Any]) -> str:
    cands = resp.get("candidates") or []
    if not cands:
        return ""
    parts = ((cands[0].get("content") or {}).get("parts") or [])
    return "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()


def _extract_openai_text(resp: Dict[str, Any]) -> str:
    choices = resp.get("choices") or []
    if not choices:
        return ""
    msg = (choices[0] or {}).get("message") or {}
    content = msg.get("content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        return "".join(
            str(part.get("text") or "") for part in content if isinstance(part, dict)
        ).strip()
    return str((choices[0] or {}).get("text") or "").strip()


def _strip_json_fences(raw_txt: str) -> str:
    text = (raw_txt or "").strip()
    text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\s*```$", "", text)
    return text.strip()


def _get_freellm_first_model(endpoint: str, headers: Dict[str, str]) -> str:
    try:
        data = _http_json(f"{endpoint}/models", method="GET", headers=headers, timeout=8.0)
        raw_models = data.get("data") or data.get("models") or []
        if isinstance(raw_models, list):
            for m in raw_models:
                mid = str(m.get("id") or m.get("name") or "").strip() if isinstance(m, dict) else str(m).strip()
                if mid:
                    return mid
    except Exception:
        pass
    return ""


def _call_llm_text(
    *,
    provider: str = "gemini",
    api_key: str = "",
    model: str = "",
    base_url: str = "",
    prompt: str,
    system_instruction: Optional[str] = None,
    json_mode: bool = False,
    json_schema: Optional[Dict[str, Any]] = None,
    timeout: float = 45.0,
) -> str:
    prov = normalize_provider(provider)
    key = (api_key or "").strip()

    if prov == "freellm":
        endpoint = normalize_base_url(base_url)
        headers = _openai_headers(key)
        messages: List[Dict[str, str]] = []
        if system_instruction:
            messages.append({"role": "system", "content": system_instruction})
        messages.append({"role": "user", "content": prompt})
        payload: Dict[str, Any] = {
            "messages": messages,
            "temperature": 0.25,
        }
        if json_mode:
            payload["response_format"] = {"type": "json_object"}
        try:
            resp = _http_json(
                f"{endpoint}/chat/completions",
                method="POST",
                headers=headers,
                payload=payload,
                timeout=timeout,
            )
        except ValueError:
            raise
        except RuntimeError as first_err:
            # Retry once without response_format if local server rejects it
            if json_mode and "response_format" in payload:
                payload.pop("response_format", None)
                try:
                    resp = _http_json(
                        f"{endpoint}/chat/completions",
                        method="POST",
                        headers=headers,
                        payload=payload,
                        timeout=timeout,
                    )
                except ValueError:
                    raise
                except RuntimeError as second_err:
                    # Only attach first advertised model if server insists on a model parameter
                    if "model" in str(second_err).lower():
                        auto_m = _get_freellm_first_model(endpoint, headers)
                        if not auto_m:
                            raise
                        payload["model"] = auto_m
                        resp = _http_json(
                            f"{endpoint}/chat/completions",
                            method="POST",
                            headers=headers,
                            payload=payload,
                            timeout=timeout,
                        )
                    else:
                        raise
            elif "model" in str(first_err).lower():
                auto_m = _get_freellm_first_model(endpoint, headers)
                if not auto_m:
                    raise
                payload["model"] = auto_m
                resp = _http_json(
                    f"{endpoint}/chat/completions",
                    method="POST",
                    headers=headers,
                    payload=payload,
                    timeout=timeout,
                )
            else:
                raise
        return _extract_openai_text(resp)

    if not key:
        raise ValueError("يرجى إدخال وحفظ مفتاح Google AI Studio (Gemini) أولاً.")

    # Auto-cascade through free Gemini models from best to lightest
    candidates = [item["id"] for item in FREE_LLM_MODELS]
    req_model = (model or "").strip()
    if req_model in candidates:
        candidates.remove(req_model)
        candidates.insert(0, req_model)

    last_err: Optional[Exception] = None
    for chosen in candidates:
        payload = {"contents": [{"parts": [{"text": prompt}]}]}
        if system_instruction:
            payload["systemInstruction"] = {"parts": [{"text": system_instruction}]}
        if json_mode:
            gen_cfg: Dict[str, Any] = {"responseMimeType": "application/json"}
            if json_schema:
                gen_cfg["responseSchema"] = json_schema
            payload["generationConfig"] = gen_cfg
        try:
            resp = _http_json(
                f"{GEMINI_API_BASE}/models/{chosen}:generateContent",
                method="POST",
                headers={"x-goog-api-key": key},
                payload=payload,
                timeout=timeout,
            )
            return _extract_gemini_text(resp)
        except ValueError:
            # Invalid API key — do not waste retries on fallback models
            raise
        except (RuntimeError, ConnectionError) as exc:
            last_err = exc
            continue
    raise last_err or RuntimeError("تعذر إكمال طلب Google AI Studio عبر النماذج المجانية المتاحة.")


def test_ai_connection(
    api_key: str = "",
    model: str = "gemini-4-hydrogen",
    provider: str = "gemini",
    base_url: str = "",
) -> Dict[str, Any]:
    """
    Real connectivity & credential check for Google AI Studio (Gemini) or local FreeLLM (OpenAI-compatible).
    Never fakes success.
    """
    prov = normalize_provider(provider)
    key = (api_key or "").strip()

    if prov == "freellm":
        endpoint = normalize_base_url(base_url)
        headers = _openai_headers(key)
        models_count = 0
        models_error: Optional[Exception] = None
        try:
            data = _http_json(f"{endpoint}/models", method="GET", headers=headers, timeout=10.0)
            raw_models = data.get("data") or data.get("models") or []
            if isinstance(raw_models, list):
                models_count = len(raw_models)
        except (ValueError, ConnectionError) as exc:
            raise exc
        except RuntimeError as exc:
            models_error = exc

        if models_count == 0:
            try:
                resp = _http_json(
                    f"{endpoint}/chat/completions",
                    method="POST",
                    headers=headers,
                    payload={
                        "messages": [{"role": "user", "content": "ping"}],
                        "max_tokens": 4,
                    },
                    timeout=12.0,
                )
                reply = _extract_openai_text(resp)
                if not resp.get("choices") and not reply:
                    raise RuntimeError("استجاب خادم FreeLLM برد فارغ غير متوقع.")
            except Exception as exc:
                raise models_error or exc

        return {
            "ok": True,
            "connected": True,
            "provider": "freellm",
            "base_url": endpoint,
            "model": "",
            "models": [],
            "available_models_count": models_count,
            "message": "تم الاتصال بخادم FreeLLM بنجاح ✓",
        }

    # Google AI Studio (Gemini)
    if not key:
        raise ValueError("يرجى إدخال مفتاح Google AI Studio API أولاً.")

    url = f"{GEMINI_API_BASE}/models?pageSize=1"
    data = _http_json(url, method="GET", headers={"x-goog-api-key": key}, timeout=12.0)
    models = data.get("models") or []
    return {
        "ok": True,
        "connected": True,
        "provider": "gemini",
        "base_url": "",
        "model": "",
        "models": [],
        "available_models_count": len(models),
        "message": "تم التحقق من مفتاح Google AI Studio والاتصال بنجاح ✓",
    }


def suggest_sfx_names_ai(
    api_key: str,
    items: List[Dict[str, Any]],
    model: str = "gemini-4-hydrogen",
    provider: str = "gemini",
    base_url: str = "",
) -> Dict[str, str]:
    """Ask LLM to suggest descriptive short Arabic sound names for unclear filenames."""
    batch = [{"id": str(it["id"]), "filename": str(it.get("filename") or it.get("name") or "")} for it in items[:40]]
    if not batch:
        return {}

    prompt = (
        "أمامك أسماء ملفات لمؤثرات صوتية بعضها غير واضح. اقترح اسماً عربياً قصيراً ومعبّراً "
        "(كلمة أو كلمتين مثل: رعد، موج بحر، صفارة إنذار، نقرة زر، وقع خطوات) لكل ملف بناءً على اسمه الإنجليزي أو رموزه.\n"
        "أعد JSON فقط كمصفوفة كائنات: [{\"id\": \"...\", \"suggested_name\": \"...\"}].\n"
        f"الملفات:\n{json.dumps(batch, ensure_ascii=False)}"
    )
    raw_txt = _strip_json_fences(
        _call_llm_text(
            provider=provider,
            api_key=api_key,
            model=model,
            base_url=base_url,
            prompt=prompt,
            json_mode=True,
            timeout=30.0,
        )
    )
    try:
        parsed = json.loads(raw_txt or "[]")
    except Exception:
        return {}
    if isinstance(parsed, dict):
        for k in ("items", "suggestions", "data", "results"):
            if isinstance(parsed.get(k), list):
                parsed = parsed[k]
                break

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
    provider: str = "gemini",
    base_url: str = "",
) -> Dict[str, Any]:
    """
    Send script + timestamps + SFX library names to LLM, receive structured placement commands,
    and validate them strictly through `validate_and_apply_ai_commands`.
    """
    if not library_items:
        raise ValueError("مكتبة المؤثرات الصوتية فارغة. أضف مؤثرات أولاً.")

    script_summary = [
        {
            "segment_id": s.get("id"),
            "start": round(float(s.get("start", 0.0)), 2),
            "end": round(float(s.get("end", 0.0)), 2),
            "text": str(s.get("text") or ""),
        }
        for s in (segments or [])[:180]
    ]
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

    raw_txt = _strip_json_fences(
        _call_llm_text(
            provider=provider,
            api_key=api_key,
            model=model,
            base_url=base_url,
            prompt=json.dumps(user_payload, ensure_ascii=False),
            system_instruction=system_rules,
            json_mode=True,
            timeout=45.0,
        )
    )
    try:
        commands = json.loads(raw_txt or "[]")
        if isinstance(commands, dict):
            for k in ("placements", "commands", "items", "data"):
                if isinstance(commands.get(k), list):
                    commands = commands[k]
                    break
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
_NUMBERED_LINE_RE = re.compile(r"^\s*\[?#?(\d{1,5})\]?[\.\)\-:]\s*(.+?)\s*$")


def has_arabic_chars(text: str) -> bool:
    return bool(_ARABIC_CHAR_RE.search(str(text or "")))


def is_mostly_arabic(text: str) -> bool:
    """Return True if the text is predominantly Arabic script and should not be translated."""
    s = (text or "").strip()
    if not s:
        return False
    ar_count = len(_ARABIC_CHAR_RE.findall(s))
    other_count = len(_OTHER_LETTER_RE.findall(s))
    return ar_count > 0 and ar_count >= other_count


def _clean_translated_line(val: str) -> str:
    return str(val or "").strip(" \t\r\n\"'«»“”")


def translate_scene_to_arabic_ai(
    api_key: str,
    text: str,
    model: str = "gemini-4-hydrogen",
    provider: str = "gemini",
    base_url: str = "",
) -> str:
    """Translate a single non-Arabic scene line into natural documentary Arabic with no commentary."""
    src = (text or "").strip()
    if not src or is_mostly_arabic(src):
        return src

    prompt = (
        "ترجم النص التالي إلى عربية طبيعية سلسة بأسلوب وثائقي واضح (تجنّب الترجمة الحرفية الركيكة)، "
        "وأعد الترجمة العربية فقط من غير أي شرح أو مقدمات أو علامات تنصيص أو تكرار النص الأصلي:\n\n"
        f"{src}"
    )
    raw_txt = _call_llm_text(
        provider=provider,
        api_key=api_key,
        model=model,
        base_url=base_url,
        prompt=prompt,
        timeout=35.0,
    )
    cleaned = _clean_translated_line(raw_txt)
    if not cleaned or not has_arabic_chars(cleaned):
        return ""
    return cleaned


def _parse_batch_translation_json(raw_txt: str, expected_ids: Optional[List[str]] = None) -> Dict[str, str]:
    cleaned = _strip_json_fences(raw_txt)
    if not cleaned:
        return {}

    parsed: Any = None
    try:
        parsed = json.loads(cleaned)
    except Exception:
        # Try extracting outermost JSON array or object
        arr_match = re.search(r"(\[[\s\S]*\])", cleaned)
        obj_match = re.search(r"(\{[\s\S]*\})", cleaned)
        for cand in (arr_match.group(1) if arr_match else "", obj_match.group(1) if obj_match else ""):
            if not cand:
                continue
            try:
                parsed = json.loads(cand)
                break
            except Exception:
                continue

    out: Dict[str, str] = {}
    if isinstance(parsed, dict):
        for list_key in ("translations", "items", "data", "results"):
            if isinstance(parsed.get(list_key), list):
                parsed = parsed[list_key]
                break

    if isinstance(parsed, list):
        for row in parsed:
            if isinstance(row, dict) and row.get("id") is not None:
                val = _clean_translated_line(row.get("ar") or row.get("translation") or row.get("text") or "")
                if val and has_arabic_chars(val):
                    out[str(row["id"]).strip()] = val
    elif isinstance(parsed, dict):
        for k, v in parsed.items():
            if isinstance(v, dict):
                val = _clean_translated_line(v.get("ar") or v.get("translation") or "")
            else:
                val = _clean_translated_line(str(v or ""))
            if val and has_arabic_chars(val):
                out[str(k).strip()] = val

    if out:
        return out

    # Plain numbered-line fallback (common with local OpenAI-compatible FreeLLM models)
    expected_set = set(expected_ids or [])
    for line in cleaned.splitlines():
        m = _NUMBERED_LINE_RE.match(line)
        if not m:
            continue
        lid, val = m.group(1).strip(), _clean_translated_line(m.group(2))
        if val and has_arabic_chars(val):
            if not expected_set or lid in expected_set:
                out[lid] = val
    return out


def translate_scenes_ai(
    api_key: str,
    scenes: List[Dict[str, Any]],
    model: str = "gemini-4-hydrogen",
    provider: str = "gemini",
    base_url: str = "",
) -> Dict[str, Dict[str, str]]:
    """
    Translate the full numbered script in ONE smart batch call and distribute cleanly per scene ID.
    Raises RuntimeError if zero lines received a genuine Arabic translation (never silently echoes English!).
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
        ar = translate_scene_to_arabic_ai(
            api_key=api_key,
            text=item["text"],
            model=model,
            provider=provider,
            base_url=base_url,
        )
        if not ar or not has_arabic_chars(ar):
            raise RuntimeError("لم يُرجِع مزود الذكاء الاصطناعي ترجمة عربية فعلية. تأكد من النموذج أو الاتصال وحاول مجدداً.")
        out[item["id"]] = {"ar": ar, "en": item["text"]}
        return out

    prov = normalize_provider(provider)
    chunk_size = 120
    real_translated_total = 0

    system_prompt = (
        "أنت مترجم وثائقي محترف. اقرأ السكريبت المرقّم بالكامل لفهم السياق، "
        "وترجم كل جملة دفعة واحدة إلى عربية فصحى طبيعية سلسة وجذابة (ليست ترجمة حرفية ركيكة). "
        "أعد مصفوفة JSON فقط بالشكل: [{\"id\": \"1\", \"ar\": \"الترجمة العربية\"}] "
        "بنفس رقم id لكل مشهد بدون أي مقدمات أو شروحات أو تكرار للنص الإنجليزي."
    )
    json_schema = {
        "type": "ARRAY",
        "items": {
            "type": "OBJECT",
            "properties": {
                "id": {"type": "STRING"},
                "ar": {"type": "STRING"},
            },
            "required": ["id", "ar"],
        },
    }

    for start in range(0, len(non_arabic), chunk_size):
        chunk = non_arabic[start : start + chunk_size]
        expected_ids = [it["id"] for it in chunk]
        if prov == "freellm":
            numbered_lines = "\n".join(f"{it['id']}. {it['text']}" for it in chunk)
            prompt = (
                "ترجم السكريبت المرقّم التالي إلى العربية الفصحى الطبيعية السلسة كقصة مترابطة.\n"
                "أعد JSON فقط كمصفوفة: [{\"id\": \"...\", \"ar\": \"...\"}]:\n\n"
                f"{numbered_lines}"
            )
        else:
            prompt = (
                "ترجم كامل النص المرقّم التالي إلى العربية الفصحى الطبيعية السليمة دفعة واحدة كقصة مترابطة، "
                "وأعد مصفوفة JSON فقط تحتوي لكل عنصر على نفس المعرف id والترجمة العربية ar فقط بدون أي شرح أو إضافات:\n\n"
                f"{json.dumps(chunk, ensure_ascii=False)}"
            )

        raw_txt = _call_llm_text(
            provider=prov,
            api_key=api_key,
            model=model,
            base_url=base_url,
            prompt=prompt,
            system_instruction=system_prompt,
            json_mode=True,
            json_schema=json_schema if prov == "gemini" else None,
            timeout=60.0,
        )
        by_id = _parse_batch_translation_json(raw_txt, expected_ids=expected_ids)

        missing = [it for it in chunk if not by_id.get(it["id"])]
        if missing and len(missing) <= 5:
            for it in missing:
                retry_ar = translate_scene_to_arabic_ai(
                    api_key=api_key,
                    text=it["text"],
                    model=model,
                    provider=prov,
                    base_url=base_url,
                )
                if retry_ar and has_arabic_chars(retry_ar):
                    by_id[it["id"]] = retry_ar

        for item in chunk:
            sid = item["id"]
            src = item["text"]
            ar = by_id.get(sid, "")
            if ar and has_arabic_chars(ar):
                out[sid] = {"ar": ar, "en": src}
                real_translated_total += 1

    if real_translated_total == 0:
        raise RuntimeError(
            "لم يُرجِع مزود الذكاء الاصطناعي ترجمة عربية فعلية (أعاد النص الأصلي أو صيغة غير مفهومة). "
            "جرّب نموذجاً آخر أو تحقق من إعدادات الاتصال."
        )

    return out


def _tiny_probe_png_bytes() -> bytes:
    """Create a valid 16x16 dark-blue PNG in pure stdlib Python for real AI vision testing."""
    import struct
    import zlib

    width, height = 16, 16
    raw_rows = b"".join(b"\x00" + (b"\x20\x60\xd0" * width) for _ in range(height))

    def chunk(ctype: bytes, data: bytes) -> bytes:
        c = ctype + data
        return struct.pack("!I", len(data)) + c + struct.pack("!I", zlib.crc32(c) & 0xFFFFFFFF)

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw_rows)) + chunk(b"IEND", b"")


def _call_llm_vision(
    *,
    provider: str = "gemini",
    api_key: str = "",
    model: str = "",
    base_url: str = "",
    prompt: str,
    image_bytes: bytes,
    mime_type: str = "image/jpeg",
    json_mode: bool = False,
    timeout: float = 40.0,
) -> str:
    """Send a single image + prompt to Google AI Studio (Gemini) or OpenAI-compatible FreeLLM."""
    import base64

    prov = normalize_provider(provider)
    key = (api_key or "").strip()
    b64 = base64.b64encode(image_bytes).decode("ascii")

    if prov == "freellm":
        endpoint = normalize_base_url(base_url)
        headers = _openai_headers(key)
        payload: Dict[str, Any] = {
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{b64}"}},
                    ],
                }
            ],
            "temperature": 0.2,
        }
        if json_mode:
            payload["response_format"] = {"type": "json_object"}
        try:
            resp = _http_json(
                f"{endpoint}/chat/completions",
                method="POST",
                headers=headers,
                payload=payload,
                timeout=timeout,
            )
        except RuntimeError:
            if json_mode and "response_format" in payload:
                payload.pop("response_format", None)
                resp = _http_json(
                    f"{endpoint}/chat/completions",
                    method="POST",
                    headers=headers,
                    payload=payload,
                    timeout=timeout,
                )
            else:
                raise
        return _extract_openai_text(resp)

    if not key:
        raise ValueError("يرجى إدخال وحفظ مفتاح Google AI Studio (Gemini) أولاً.")

    candidates = [item["id"] for item in FREE_LLM_MODELS]
    req_model = (model or "").strip()
    if req_model in candidates:
        candidates.remove(req_model)
        candidates.insert(0, req_model)

    last_err: Optional[Exception] = None
    for chosen in candidates:
        payload = {
            "contents": [
                {
                    "parts": [
                        {"text": prompt},
                        {"inline_data": {"mime_type": mime_type, "data": b64}},
                    ]
                }
            ]
        }
        if json_mode:
            payload["generationConfig"] = {"responseMimeType": "application/json"}
        try:
            resp = _http_json(
                f"{GEMINI_API_BASE}/models/{chosen}:generateContent",
                method="POST",
                headers={"x-goog-api-key": key},
                payload=payload,
                timeout=timeout,
            )
            return _extract_gemini_text(resp)
        except ValueError:
            raise
        except (RuntimeError, ConnectionError) as exc:
            last_err = exc
            continue
    raise last_err or RuntimeError("النموذج الحالي لم يستجب لطلب تحليل الصورة.")


def test_ai_vision_capability(
    api_key: str = "",
    model: str = "",
    provider: str = "gemini",
    base_url: str = "",
) -> Dict[str, Any]:
    """Actually test whether the configured AI endpoint accepts and responds to image input."""
    try:
        png_bytes = _tiny_probe_png_bytes()
        reply = _call_llm_vision(
            provider=provider,
            api_key=api_key,
            model=model,
            base_url=base_url,
            prompt="What dominant color is this tiny image? Reply with one short word only.",
            image_bytes=png_bytes,
            mime_type="image/png",
            json_mode=False,
            timeout=25.0,
        )
        if not (reply or "").strip():
            return {"ok": False, "error": "أعاد الخادم رداً فارغاً عند اختبار الصورة."}
        return {"ok": True, "message": "يقبل الصور ويرد بنجاح ✓"}
    except (ValueError, ConnectionError, RuntimeError) as exc:
        return {"ok": False, "error": str(exc)}

