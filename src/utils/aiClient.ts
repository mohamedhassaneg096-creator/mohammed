import { HARD_MAX_SFX_PCT, SfxPlacement } from './sfxStore';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function cleanModel(raw?: string): string {
  const m = (raw || 'gemini-4-hydrogen').trim();
  return m === 'gemini-3.1-flash-lite' ? m : 'gemini-4-hydrogen';
}

function isArabicText(txt: string): boolean {
  const arMatches = txt.match(/[\u0600-\u06FF]/g) || [];
  const otherMatches = txt.match(/[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/g) || [];
  return arMatches.length > 0 && arMatches.length >= otherMatches.length;
}

async function tryLocalApi<T>(relativePath: string, body: unknown): Promise<{ available: boolean; status: number; data: T | null }> {
  try {
    const resp = await fetch(relativePath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const contentType = resp.headers.get('content-type') || '';
    if (resp.status === 404 || resp.status === 405 || !contentType.includes('application/json')) {
      return { available: false, status: resp.status, data: null };
    }
    const data = (await resp.json().catch(() => null)) as T | null;
    if (!data) {
      return { available: false, status: resp.status, data: null };
    }
    return { available: true, status: resp.status, data };
  } catch {
    return { available: false, status: 0, data: null };
  }
}

async function callGeminiDirect(
  apiKey: string,
  model: string,
  contents: string,
  systemInstruction?: string,
  responseMimeType?: string
): Promise<string> {
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(cleanModel(model))}:generateContent`;
  const payload: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: contents }] }],
  };
  if (systemInstruction) {
    payload.systemInstruction = { parts: [{ text: systemInstruction }] };
  }
  if (responseMimeType) {
    payload.generationConfig = { responseMimeType };
  }
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => null);
  if (!resp.ok) {
    const msg = String(json?.error?.message || '');
    if (resp.status === 401 || resp.status === 403 || /API_KEY_INVALID/i.test(msg)) {
      throw new Error('مفتاح الـ API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.');
    }
    if (resp.status === 429) {
      throw new Error('تم تجاوز حد الطلبات المجاني مؤقتاً (429). انتظر قليلاً ثم أعد المحاولة.');
    }
    throw new Error('تعذر إكمال طلب الذكاء الاصطناعي حالياً.');
  }
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return String(text);
}

export async function translateWholeScriptAi(params: {
  apiKey?: string;
  model?: string;
  scenes: Array<{ id: number; text: string }>;
}): Promise<{ ok: boolean; translations?: Record<string, { ar: string; en: string }>; error?: string }> {
  const inputScenes = (params.scenes || [])
    .map((s) => ({ id: s.id, text: (s.text || '').trim() }))
    .filter((s) => Boolean(s.text));

  if (!inputScenes.length) {
    return { ok: true, translations: {} };
  }

  const translations: Record<string, { ar: string; en: string }> = {};
  const nonArabic: Array<{ id: string; text: string }> = [];

  for (const s of inputScenes) {
    const sid = String(s.id);
    if (isArabicText(s.text)) {
      translations[sid] = { ar: s.text, en: '' };
    } else {
      nonArabic.push({ id: sid, text: s.text });
    }
  }

  if (!nonArabic.length) {
    return { ok: true, translations };
  }

  const local = await tryLocalApi<{
    ok?: boolean;
    translations?: Record<string, { ar?: string; en?: string }>;
    error?: string;
  }>('./api/motion/translate-scenes', {
    apiKey: params.apiKey || undefined,
    model: params.model || undefined,
    scenes: nonArabic.map((x) => ({ id: Number(x.id) || x.id, text: x.text })),
  });

  if (local.available && local.data) {
    if (!local.data.ok) {
      return { ok: false, error: local.data.error || 'تعذر ترجمة النص عبر الذكاء الاصطناعي.' };
    }
    for (const item of nonArabic) {
      const row = local.data.translations?.[item.id];
      translations[item.id] = {
        ar: String(row?.ar || item.text).trim(),
        en: item.text,
      };
    }
    return { ok: true, translations };
  }

  const key = (params.apiKey || '').trim();
  if (!key) {
    return { ok: false, error: 'أدخل مفتاح Gemini API في إعدادات الذكاء الاصطناعي (المرحلة 5) للترجمة.' };
  }

  try {
    const chunkSize = 120;
    for (let offset = 0; offset < nonArabic.length; offset += chunkSize) {
      const chunk = nonArabic.slice(offset, offset + chunkSize);
      const raw = await callGeminiDirect(
        key,
        cleanModel(params.model),
        [
          'ترجم كامل النص المرقّم التالي إلى العربية الفصحى الطبيعية السليمة دفعة واحدة كقصة مترابطة، وأعد مصفوفة JSON فقط كل عنصر فيها يحتوي id (نفس الرقم تماماً) و ar (الترجمة العربية فقط من غير شرح أو إضافات):',
          JSON.stringify(chunk),
        ].join('\n\n'),
        'أنت مترجم محترف. ترجم النص الكامل دفعة واحدة مع تقسيمه في JSON حسب كل id بدقة تامة وبدون أي مقدمات أو تعليقات.',
        'application/json'
      );

      let parsed: Array<{ id?: string | number; ar?: string }> = [];
      try {
        const cleanedJson = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
        parsed = JSON.parse(cleanedJson || '[]');
      } catch {
        parsed = [];
      }

      const byId = new Map<string, string>();
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (row?.id !== undefined && row?.ar) {
            byId.set(
              String(row.id),
              String(row.ar).trim().replace(/^["«»""']+|["«»""']+$/g, '').trim()
            );
          }
        }
      }

      for (const item of chunk) {
        translations[item.id] = {
          ar: byId.get(item.id) || item.text,
          en: item.text,
        };
      }
    }
    return { ok: true, translations };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'تعذر ترجمة النص.' };
  }
}

export async function translateSingleSceneAi(params: {
  apiKey?: string;
  model?: string;
  id: number;
  text: string;
}): Promise<{ ok: boolean; ar?: string; error?: string }> {
  const src = (params.text || '').trim();
  if (!src) return { ok: true, ar: '' };
  if (isArabicText(src)) return { ok: true, ar: src };

  const batch = await translateWholeScriptAi({
    apiKey: params.apiKey,
    model: params.model,
    scenes: [{ id: params.id, text: src }],
  });
  if (!batch.ok) {
    return { ok: false, error: batch.error };
  }
  return { ok: true, ar: batch.translations?.[String(params.id)]?.ar || src };
}

export async function testAiConnectionWithFallback(params: {
  apiKey?: string;
  model?: string;
}): Promise<{ ok: boolean; message?: string; error?: string }> {
  const local = await tryLocalApi<{ ok?: boolean; message?: string; error?: string }>(
    './api/sfx/test-connection',
    { apiKey: params.apiKey, model: params.model }
  );
  if (local.available && local.data) {
    return {
      ok: Boolean(local.data.ok),
      message: local.data.message,
      error: local.data.error,
    };
  }
  const key = (params.apiKey || '').trim();
  if (!key) {
    return { ok: false, error: 'يرجى إدخال مفتاح الـ API أولاً لاختبار الاتصال.' };
  }
  try {
    const resp = await fetch(`${GEMINI_BASE}/models?pageSize=1`, {
      headers: { 'x-goog-api-key': key },
    });
    if (!resp.ok) {
      return { ok: false, error: 'مفتاح الـ API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.' };
    }
    return { ok: true, message: 'تم التحقق من المفتاح والاتصال بنجاح ✓' };
  } catch {
    return { ok: false, error: 'تعذر الاتصال بخدمة الذكاء الاصطناعي.' };
  }
}

export async function suggestSfxNamesWithFallback(params: {
  apiKey?: string;
  model?: string;
  items: Array<{ id: string; filename: string; name: string }>;
}): Promise<{ ok: boolean; suggestions?: Record<string, string>; error?: string }> {
  const local = await tryLocalApi<{ ok?: boolean; suggestions?: Record<string, string>; error?: string }>(
    './api/sfx/suggest-names',
    params
  );
  if (local.available && local.data) {
    return {
      ok: Boolean(local.data.ok),
      suggestions: local.data.suggestions,
      error: local.data.error,
    };
  }
  const key = (params.apiKey || '').trim();
  if (!key) {
    return { ok: false, error: 'يرجى إدخال مفتاح الـ API أولاً لاقتراح الأسماء.' };
  }
  try {
    const compact = params.items.slice(0, 40).map((it) => ({
      id: it.id,
      filename: it.filename || it.name,
    }));
    const raw = await callGeminiDirect(
      key,
      cleanModel(params.model),
      `اقترح اسماً عربياً قصيراً ومعبّراً (مثل: رعد، موج بحر، إنذار، نقرة زر) لكل ملف صوتي بناءً على اسمه. أعد JSON array فيه حقول id و suggested_name:\n${JSON.stringify(compact)}`,
      undefined,
      'application/json'
    );
    const parsed = JSON.parse(raw || '[]');
    const suggestions: Record<string, string> = {};
    if (Array.isArray(parsed)) {
      for (const row of parsed) {
        if (row?.id && row?.suggested_name) {
          suggestions[String(row.id)] = String(row.suggested_name).trim().slice(0, 60);
        }
      }
    }
    return { ok: true, suggestions };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'تعذر اقتراح الأسماء.' };
  }
}

export async function aiAutoPlanWithFallback(params: {
  apiKey?: string;
  model?: string;
  audioDuration: number;
  maxSfxPct: number;
  segments: Array<{ id: number; start: number; end: number; text: string }>;
  libraryItems: Array<{ id: string; name: string; duration: number }>;
}): Promise<{ ok: boolean; placements?: SfxPlacement[]; ignoredWarnings?: string[]; error?: string }> {
  const local = await tryLocalApi<{
    ok?: boolean;
    placements?: SfxPlacement[];
    ignoredWarnings?: string[];
    error?: string;
  }>('./api/sfx/ai-plan', params);
  if (local.available && local.data) {
    return {
      ok: Boolean(local.data.ok),
      placements: local.data.placements,
      ignoredWarnings: local.data.ignoredWarnings,
      error: local.data.error,
    };
  }
  const key = (params.apiKey || '').trim();
  if (!key) {
    return { ok: false, error: 'يرجى إدخال مفتاح الـ API أولاً لتوزيع المؤثرات بالذكاء الاصطناعي.' };
  }
  if (!params.libraryItems.length) {
    return { ok: false, error: 'مكتبة المؤثرات فارغة. أضف مؤثرات أولاً.' };
  }
  try {
    const safeMax = Math.min(HARD_MAX_SFX_PCT, Math.max(5, params.maxSfxPct));
    const systemInstruction = [
      'أنت مهندس صوت مساعد. اقرأ نص الفيلم وتوقيت المشاهد، واختر الأماكن المناسبة فقط لإضافة مؤثرات صوتية من المكتبة المرفقة.',
      'أعد مصفوفة JSON فقط كل عنصر فيها يحتوي: sfx_id, sfx_name, time_sec, after_word, volume_pct, reason.',
      `التوقيت time_sec يجب أن يكون بين 0 و ${params.audioDuration.toFixed(2)} ثانية.`,
      `مستوى الصوت volume_pct يجب ألا يتعدى ${Math.round(safeMax)}%.`,
    ].join('\n');
    const raw = await callGeminiDirect(
      key,
      cleanModel(params.model),
      JSON.stringify({
        audio_duration: Number(params.audioDuration.toFixed(2)),
        segments: params.segments,
        sfx_library: params.libraryItems,
      }),
      systemInstruction,
      'application/json'
    );
    const parsed = JSON.parse(raw || '[]');
    const byId = new Map(params.libraryItems.map((it) => [String(it.id), it]));
    const byName = new Map(params.libraryItems.map((it) => [String(it.name || '').trim().toLowerCase(), it]));
    const placements: SfxPlacement[] = [];
    const ignoredWarnings: string[] = [];
    if (Array.isArray(parsed)) {
      parsed.forEach((cmd, idx) => {
        const item =
          byId.get(String(cmd?.sfx_id || '')) ||
          byName.get(String(cmd?.sfx_name || '').trim().toLowerCase());
        if (!item) {
          ignoredWarnings.push(`تم تجاهل أمر #${idx + 1}: المؤثر غير موجود في المكتبة.`);
          return;
        }
        const t = Number(cmd?.time_sec);
        if (!Number.isFinite(t) || t < 0 || t > params.audioDuration + 0.5) {
          ignoredWarnings.push(`تم تجاهل «${item.name}»: التوقيت خارج مدة الفيديو.`);
          return;
        }
        placements.push({
          id: `pl_ai_${Date.now().toString(36)}_${idx}`,
          sfxId: item.id,
          sfxName: item.name,
          timeSec: Number(Math.min(params.audioDuration, Math.max(0, t)).toFixed(2)),
          duration: Number(item.duration || 1.5),
          volumePct: Math.round(Math.min(safeMax, HARD_MAX_SFX_PCT, Math.max(1, Number(cmd?.volume_pct || 25)))),
          afterWord: String(cmd?.after_word || ''),
          reason: String(cmd?.reason || ''),
        });
      });
    }
    placements.sort((a, b) => a.timeSec - b.timeSec);
    return { ok: true, placements, ignoredWarnings };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'تعذر إكمال التوزيع الذكي.' };
  }
}
