import { DEFAULT_FREELLM_BASE_URL, HARD_MAX_SFX_PCT, loadSfxAiSettings, SfxPlacement } from './sfxStore';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

type ProviderKind = 'gemini' | 'freellm';

function normalizeProvider(raw?: string): ProviderKind {
  return String(raw || '').trim().toLowerCase() === 'freellm' ? 'freellm' : 'gemini';
}

function normalizeBaseUrl(raw?: string): string {
  const candidate = String(raw || '').trim() || DEFAULT_FREELLM_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('رابط OpenAI Base URL غير صالح. مثال: http://127.0.0.1:31415/v1');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('يجب أن يبدأ رابط OpenAI Base URL بـ http:// أو https://');
  }
  const clean = candidate.replace(/\/+$/, '');
  if (!parsed.pathname || parsed.pathname === '/') {
    return `${clean}/v1`;
  }
  return clean;
}

function cleanGeminiModel(raw?: string): string {
  const m = (raw || 'gemini-4-hydrogen').trim();
  return m === 'gemini-3.1-flash-lite' ? m : 'gemini-4-hydrogen';
}

function hasArabicChars(txt: string): boolean {
  return /[\u0600-\u06FF]/.test(txt || '');
}

function isArabicText(txt: string): boolean {
  const arMatches = txt.match(/[\u0600-\u06FF]/g) || [];
  const otherMatches = txt.match(/[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/g) || [];
  return arMatches.length > 0 && arMatches.length >= otherMatches.length;
}

function stripFences(raw: string): string {
  return (raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

function cleanLine(val: unknown): string {
  return String(val ?? '')
    .trim()
    .replace(/^["«»“”']+|[""«»“”']+$/g, '')
    .trim();
}

function resolveSettings(params: { provider?: string; baseUrl?: string; apiKey?: string; model?: string }) {
  const saved = loadSfxAiSettings();
  const provider = normalizeProvider(params.provider ?? saved.provider);
  const baseUrl = String(params.baseUrl ?? saved.baseUrl ?? DEFAULT_FREELLM_BASE_URL).trim() || DEFAULT_FREELLM_BASE_URL;
  const apiKey = String(params.apiKey !== undefined ? params.apiKey : saved.apiKey || '').trim();
  const rawModel = String(params.model !== undefined ? params.model : saved.model || '').trim();
  const model = provider === 'gemini' ? cleanGeminiModel(rawModel) : rawModel;
  return { provider, baseUrl, apiKey, model };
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

const GEMINI_FREE_MODEL_CHAIN = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];

async function getFreeLlmFirstModel(endpoint: string, headers: Record<string, string>): Promise<string> {
  try {
    const resp = await fetch(`${endpoint}/models`, { method: 'GET', headers });
    if (!resp.ok) return '';
    const json = await resp.json().catch(() => null);
    const rawModels = json?.data || json?.models || [];
    if (Array.isArray(rawModels)) {
      for (const m of rawModels) {
        const id = typeof m === 'string' ? m.trim() : String(m?.id || m?.name || '').trim();
        if (id) return id;
      }
    }
  } catch {
    // ignore
  }
  return '';
}

async function callGeminiDirect(
  apiKey: string,
  contents: string,
  systemInstruction?: string,
  responseMimeType?: string
): Promise<string> {
  let lastError: Error | null = null;
  for (const modelId of GEMINI_FREE_MODEL_CHAIN) {
    const url = `${GEMINI_BASE}/models/${encodeURIComponent(modelId)}:generateContent`;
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
    if (resp.ok) {
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return String(text);
    }
    const msg = String(json?.error?.message || '');
    if (resp.status === 401 || resp.status === 403 || /API_KEY_INVALID/i.test(msg)) {
      throw new Error('مفتاح Google AI Studio API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.');
    }
    lastError =
      resp.status === 429
        ? new Error('تم تجاوز حد الطلبات المجاني مؤقتاً (429). انتظر قليلاً ثم أعد المحاولة.')
        : new Error(`تعذر إكمال طلب Google AI Studio (${resp.status})${msg ? `: ${msg.slice(0, 140)}` : ''}`);
  }
  throw lastError || new Error('تعذر إكمال طلب Google AI Studio عبر النماذج المجانية المتاحة.');
}

function openAiHeaders(apiKey: string): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (apiKey.trim()) h.Authorization = `Bearer ${apiKey.trim()}`;
  return h;
}

async function callFreeLlmDirect(
  baseUrl: string,
  apiKey: string,
  prompt: string,
  systemInstruction?: string,
  jsonMode = false
): Promise<string> {
  const endpoint = normalizeBaseUrl(baseUrl);
  const headers = openAiHeaders(apiKey);
  const messages: Array<{ role: string; content: string }> = [];
  if (systemInstruction) messages.push({ role: 'system', content: systemInstruction });
  messages.push({ role: 'user', content: prompt });
  const body: Record<string, unknown> = {
    messages,
    temperature: 0.25,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  let resp = await fetch(`${endpoint}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (!resp.ok && jsonMode) {
    delete body.response_format;
    resp = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }
  let json = await resp.json().catch(() => null);
  if (!resp.ok && resp.status !== 401 && resp.status !== 403) {
    const errTxt = String(json?.error?.message || json?.error || '');
    if (/model/i.test(errTxt)) {
      const autoModel = await getFreeLlmFirstModel(endpoint, headers);
      if (autoModel) {
        body.model = autoModel;
        resp = await fetch(`${endpoint}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        json = await resp.json().catch(() => null);
      }
    }
  }
  if (!resp.ok) {
    const msg = String(json?.error?.message || json?.error || '');
    if (resp.status === 401 || resp.status === 403) {
      throw new Error('مفتاح FreeLLM غير صالح أو مرفوض.');
    }
    throw new Error(`فشل الاتصال بـ FreeLLM (${resp.status})${msg ? `: ${msg.slice(0, 140)}` : ''}`);
  }
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content.map((p: { text?: string }) => p?.text || '').join('').trim();
  }
  return String(json?.choices?.[0]?.text || '').trim();
}

async function callLlmText(params: {
  provider: ProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  systemInstruction?: string;
  jsonMode?: boolean;
}): Promise<string> {
  if (params.provider === 'freellm') {
    return callFreeLlmDirect(
      params.baseUrl,
      params.apiKey,
      params.prompt,
      params.systemInstruction,
      params.jsonMode
    );
  }
  if (!params.apiKey.trim()) {
    throw new Error('أدخل مفتاح Google AI Studio API في إعدادات الذكاء الاصطناعي (أو بدّل إلى FreeLLM).');
  }
  return callGeminiDirect(
    params.apiKey,
    params.prompt,
    params.systemInstruction,
    params.jsonMode ? 'application/json' : undefined
  );
}

function parseBatchTranslations(raw: string, expectedIds: string[]): Map<string, string> {
  const byId = new Map<string, string>();
  const cleaned = stripFences(raw);
  if (!cleaned) return byId;

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const arrMatch = cleaned.match(/(\[[\s\S]*\])/);
    const objMatch = cleaned.match(/(\{[\s\S]*\})/);
    for (const cand of [arrMatch?.[1], objMatch?.[1]]) {
      if (!cand) continue;
      try {
        parsed = JSON.parse(cand);
        break;
      } catch {
        // continue
      }
    }
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    for (const key of ['translations', 'items', 'data', 'results']) {
      if (Array.isArray(rec[key])) {
        parsed = rec[key];
        break;
      }
    }
  }

  if (Array.isArray(parsed)) {
    for (const row of parsed) {
      if (row && typeof row === 'object') {
        const r = row as Record<string, unknown>;
        const id = r.id !== undefined ? String(r.id).trim() : '';
        const val = cleanLine(r.ar ?? r.translation ?? r.text);
        if (id && val && hasArabicChars(val)) {
          byId.set(id, val);
        }
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const val =
        v && typeof v === 'object'
          ? cleanLine((v as Record<string, unknown>).ar ?? (v as Record<string, unknown>).translation)
          : cleanLine(v);
      if (val && hasArabicChars(val)) {
        byId.set(String(k).trim(), val);
      }
    }
  }

  if (byId.size > 0) return byId;

  // Fallback for numbered plain lines (e.g. "1. ترجمة عربية") from local models
  const expectedSet = new Set(expectedIds);
  for (const line of cleaned.split(/\r?\n/)) {
    const m = line.match(/^\s*\[?#?(\d{1,5})\]?[.):\-]\s*(.+?)\s*$/);
    if (!m) continue;
    const lid = m[1].trim();
    const val = cleanLine(m[2]);
    if (val && hasArabicChars(val) && (!expectedSet.size || expectedSet.has(lid))) {
      byId.set(lid, val);
    }
  }
  return byId;
}

export async function translateWholeScriptAi(params: {
  provider?: string;
  baseUrl?: string;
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

  const cfg = resolveSettings(params);

  const local = await tryLocalApi<{
    ok?: boolean;
    translations?: Record<string, { ar?: string; en?: string }>;
    error?: string;
  }>('./api/motion/translate-scenes', {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey || undefined,
    model: cfg.model || undefined,
    scenes: nonArabic.map((x) => ({ id: Number(x.id) || x.id, text: x.text })),
  });

  if (local.available && local.data) {
    if (!local.data.ok) {
      return { ok: false, error: local.data.error || 'تعذر ترجمة النص عبر الذكاء الاصطناعي.' };
    }
    let realCount = 0;
    for (const item of nonArabic) {
      const ar = String(local.data.translations?.[item.id]?.ar || '').trim();
      if (ar && hasArabicChars(ar)) {
        translations[item.id] = { ar, en: item.text };
        realCount += 1;
      }
    }
    if (realCount === 0) {
      return { ok: false, error: 'لم يُرجِع مزود الذكاء الاصطناعي ترجمة عربية فعلية.' };
    }
    return { ok: true, translations };
  }

  if (cfg.provider === 'gemini' && !cfg.apiKey) {
    return { ok: false, error: 'أدخل مفتاح Google AI Studio API (أو بدّل إلى FreeLLM) من إعدادات الذكاء الاصطناعي.' };
  }

  try {
    const chunkSize = 120;
    let realTranslatedCount = 0;
    const sysInstruction =
      'أنت مترجم وثائقي محترف. اقرأ السكريبت المرقّم بالكامل لفهم السياق وترجم كل جملة دفعة واحدة إلى عربية فصحى طبيعية سلسة وجذابة (وليست ترجمة حرفية ركيكة). أعد مصفوفة JSON فقط بالشكل: [{"id": "1", "ar": "الترجمة العربية"}] بدون شرح أو تكرار للنص الإنجليزي.';

    for (let offset = 0; offset < nonArabic.length; offset += chunkSize) {
      const chunk = nonArabic.slice(offset, offset + chunkSize);
      const prompt =
        cfg.provider === 'freellm'
          ? `ترجم السكريبت المرقّم التالي إلى العربية الفصحى الطبيعية السلسة كقصة مترابطة.\nأعد JSON فقط كمصفوفة: [{"id": "...", "ar": "..."}]:\n\n${chunk.map((c) => `${c.id}. ${c.text}`).join('\n')}`
          : [
              'ترجم كامل النص المرقّم التالي إلى العربية الفصحى الطبيعية السليمة دفعة واحدة كقصة مترابطة، وأعد مصفوفة JSON فقط كل عنصر فيها يحتوي id (نفس الرقم تماماً) و ar (الترجمة العربية فقط من غير شرح أو إضافات):',
              JSON.stringify(chunk),
            ].join('\n\n');

      const raw = await callLlmText({
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        prompt,
        systemInstruction: sysInstruction,
        jsonMode: true,
      });

      const byId = parseBatchTranslations(
        raw,
        chunk.map((c) => c.id)
      );

      for (const item of chunk) {
        const ar = byId.get(item.id);
        if (ar && hasArabicChars(ar)) {
          translations[item.id] = { ar, en: item.text };
          realTranslatedCount += 1;
        }
      }
    }

    if (realTranslatedCount === 0) {
      return {
        ok: false,
        error:
          'لم يُرجِع مزود الذكاء الاصطناعي ترجمة عربية فعلية (أعاد النص الأصلي أو صيغة غير صالحة). جرّب نموذجاً آخر أو تأكد من الاتصال.',
      };
    }

    return { ok: true, translations };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'تعذر ترجمة النص.' };
  }
}

export async function translateSingleSceneAi(params: {
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  id: number;
  text: string;
}): Promise<{ ok: boolean; ar?: string; error?: string }> {
  const src = (params.text || '').trim();
  if (!src) return { ok: true, ar: '' };
  if (isArabicText(src)) return { ok: true, ar: src };

  const batch = await translateWholeScriptAi({
    provider: params.provider,
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    model: params.model,
    scenes: [{ id: params.id, text: src }],
  });
  if (!batch.ok) {
    return { ok: false, error: batch.error };
  }
  const ar = batch.translations?.[String(params.id)]?.ar || '';
  if (!ar || !hasArabicChars(ar)) {
    return { ok: false, error: 'لم تُرجِع الخدمة ترجمة عربية فعلية.' };
  }
  return { ok: true, ar };
}

export async function testAiConnectionWithFallback(params: {
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}): Promise<{ ok: boolean; message?: string; error?: string; models?: Array<{ id: string; label: string }>; resolvedModel?: string; resolvedBaseUrl?: string }> {
  const cfg = resolveSettings(params);
  const local = await tryLocalApi<{
    ok?: boolean;
    message?: string;
    error?: string;
    models?: Array<{ id: string; label: string }>;
    model?: string;
    base_url?: string;
  }>('./api/sfx/test-connection', {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
  if (local.available && local.data) {
    return {
      ok: Boolean(local.data.ok),
      message: local.data.message,
      error: local.data.error,
      models: local.data.models,
      resolvedModel: local.data.model,
      resolvedBaseUrl: local.data.base_url,
    };
  }

  if (cfg.provider === 'freellm') {
    let endpoint: string;
    try {
      endpoint = normalizeBaseUrl(cfg.baseUrl);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'رابط OpenAI Base URL غير صالح.' };
    }
    try {
      const headers = openAiHeaders(cfg.apiKey);
      let hasModelsEndpoint = false;
      try {
        const resp = await fetch(`${endpoint}/models`, { method: 'GET', headers });
        if (resp.status === 401 || resp.status === 403) {
          return { ok: false, error: 'مفتاح FreeLLM غير صالح أو مرفوض.' };
        }
        if (resp.ok) {
          hasModelsEndpoint = true;
        }
      } catch {
        return {
          ok: false,
          error: `تعذر الوصول إلى خادم FreeLLM على ${endpoint}. تأكد أن السيرفر يعمل وأنه يسمح بـ CORS أو استخدم نسخة الويندوز.`,
        };
      }

      if (!hasModelsEndpoint) {
        const ping = await fetch(`${endpoint}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 4,
          }),
        });
        if (ping.status === 401 || ping.status === 403) {
          return { ok: false, error: 'مفتاح FreeLLM غير صالح أو مرفوض.' };
        }
        if (!ping.ok) {
          return { ok: false, error: `رفض خادم FreeLLM الاختبار (HTTP ${ping.status}).` };
        }
      }

      return {
        ok: true,
        resolvedBaseUrl: endpoint,
        message: 'تم الاتصال بخادم FreeLLM بنجاح ✓',
      };
    } catch {
      return {
        ok: false,
        error: `تعذر الاتصال بخادم FreeLLM على ${endpoint}.`,
      };
    }
  }

  if (!cfg.apiKey) {
    return { ok: false, error: 'يرجى إدخال مفتاح Google AI Studio API أولاً لاختبار الاتصال.' };
  }
  try {
    const resp = await fetch(`${GEMINI_BASE}/models?pageSize=1`, {
      headers: { 'x-goog-api-key': cfg.apiKey },
    });
    if (!resp.ok) {
      return { ok: false, error: 'مفتاح Google AI Studio API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.' };
    }
    return {
      ok: true,
      resolvedModel: cleanGeminiModel(cfg.model),
      message: 'تم التحقق من مفتاح Google AI Studio والاتصال بنجاح ✓',
    };
  } catch {
    return { ok: false, error: 'تعذر الاتصال بخدمة Google AI Studio.' };
  }
}

export async function suggestSfxNamesWithFallback(params: {
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  items: Array<{ id: string; filename: string; name: string }>;
}): Promise<{ ok: boolean; suggestions?: Record<string, string>; error?: string }> {
  const cfg = resolveSettings(params);
  const local = await tryLocalApi<{ ok?: boolean; suggestions?: Record<string, string>; error?: string }>(
    './api/sfx/suggest-names',
    { ...params, provider: cfg.provider, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model }
  );
  if (local.available && local.data) {
    return {
      ok: Boolean(local.data.ok),
      suggestions: local.data.suggestions,
      error: local.data.error,
    };
  }
  if (cfg.provider === 'gemini' && !cfg.apiKey) {
    return { ok: false, error: 'يرجى إدخال مفتاح الـ API أولاً لاقتراح الأسماء.' };
  }
  try {
    const compact = params.items.slice(0, 40).map((it) => ({
      id: it.id,
      filename: it.filename || it.name,
    }));
    const raw = stripFences(
      await callLlmText({
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        prompt: `اقترح اسماً عربياً قصيراً ومعبّراً (مثل: رعد، موج بحر، إنذار، نقرة زر) لكل ملف صوتي بناءً على اسمه. أعد JSON array فيه حقول id و suggested_name:\n${JSON.stringify(compact)}`,
        jsonMode: true,
      })
    );
    let parsed = JSON.parse(raw || '[]');
    if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
      for (const k of ['items', 'suggestions', 'data', 'results']) {
        if (Array.isArray(parsed[k])) {
          parsed = parsed[k];
          break;
        }
      }
    }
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
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  audioDuration: number;
  maxSfxPct: number;
  segments: Array<{ id: number; start: number; end: number; text: string }>;
  libraryItems: Array<{ id: string; name: string; duration: number }>;
}): Promise<{ ok: boolean; placements?: SfxPlacement[]; ignoredWarnings?: string[]; error?: string }> {
  const cfg = resolveSettings(params);
  const local = await tryLocalApi<{
    ok?: boolean;
    placements?: SfxPlacement[];
    ignoredWarnings?: string[];
    error?: string;
  }>('./api/sfx/ai-plan', {
    ...params,
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
  if (local.available && local.data) {
    return {
      ok: Boolean(local.data.ok),
      placements: local.data.placements,
      ignoredWarnings: local.data.ignoredWarnings,
      error: local.data.error,
    };
  }
  if (cfg.provider === 'gemini' && !cfg.apiKey) {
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
    const raw = stripFences(
      await callLlmText({
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        prompt: JSON.stringify({
          audio_duration: Number(params.audioDuration.toFixed(2)),
          segments: params.segments,
          sfx_library: params.libraryItems,
        }),
        systemInstruction,
        jsonMode: true,
      })
    );
    let parsed = JSON.parse(raw || '[]');
    if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
      for (const k of ['placements', 'commands', 'items', 'data']) {
        if (Array.isArray(parsed[k])) {
          parsed = parsed[k];
          break;
        }
      }
    }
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
