import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HARD_MAX_SFX_PCT = 45;
const ALLOWED_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);

interface SfxCatalogItem {
  id: string;
  name: string;
  duration?: number;
}

interface SegmentSummary {
  id: number;
  start: number;
  end: number;
  text: string;
}

function cleanModel(raw?: string): string {
  const m = (raw || 'gemini-4-hydrogen').trim();
  return ALLOWED_MODELS.has(m) ? m : 'gemini-4-hydrogen';
}

function resolveApiKey(reqKey?: string): string {
  const trimmed = typeof reqKey === 'string' ? reqKey.trim() : '';
  return trimmed || (process.env.GEMINI_API_KEY || '').trim();
}

function makeAiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function mapAiErrorMessage(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err || '');
  if (/401|403|API_KEY_INVALID|permission/i.test(raw)) {
    return { status: 400, message: 'مفتاح الـ API غير صالح أو مرفوض. تأكد من المفتاح وحاول مجدداً.' };
  }
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(raw)) {
    return { status: 429, message: 'تم تجاوز حد الطلبات المجاني مؤقتاً (429). انتظر قليلاً ثم أعد المحاولة.' };
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(raw)) {
    return {
      status: 503,
      message: 'تعذر الاتصال بالإنترنت. الأداة تعمل أوفلاين، والذكاء الاصطناعي فقط يحتاج اتصالاً.',
    };
  }
  return { status: 500, message: 'تعذر إكمال طلب الذكاء الاصطناعي حالياً.' };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/version', (_req, res) => {
    try {
      const v = fs.readFileSync(path.join(__dirname, 'autocut', 'VERSION'), 'utf-8').trim().replace(/^v/i, '');
      res.json({ ok: true, version: v || '1.4.0' });
    } catch {
      res.json({ ok: true, version: '1.4.0' });
    }
  });

  app.post('/api/sfx/test-connection', async (req, res) => {
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = cleanModel(req.body?.model);
    if (!apiKey) {
      res.status(400).json({
        ok: false,
        connected: false,
        error: 'يرجى إدخال مفتاح الـ API أولاً (أو ضبط GEMINI_API_KEY).',
      });
      return;
    }

    try {
      const ai = makeAiClient(apiKey);
      // Lightweight metadata call consumes ZERO generation quota
      await ai.models.list({ config: { pageSize: 1 } });
      res.json({
        ok: true,
        connected: true,
        model,
        message: 'تم التحقق من المفتاح والاتصال بنجاح دون استهلاك رصيد التوليد ✓',
      });
    } catch (err) {
      const mapped = mapAiErrorMessage(err);
      res.status(mapped.status).json({ ok: false, connected: false, error: mapped.message });
    }
  });

  app.post('/api/sfx/suggest-names', async (req, res) => {
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = cleanModel(req.body?.model);
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 40) : [];
    if (!apiKey) {
      res.status(400).json({ ok: false, error: 'يرجى إدخال مفتاح الـ API أولاً لاقتراح الأسماء.' });
      return;
    }
    if (!items.length) {
      res.json({ ok: true, suggestions: {} });
      return;
    }

    try {
      const ai = makeAiClient(apiKey);
      const compact = items.map((it: { id?: string; filename?: string; name?: string }) => ({
        id: String(it.id || ''),
        filename: String(it.filename || it.name || ''),
      }));
      const resp = await ai.models.generateContent({
        model,
        contents: `اقترح اسماً عربياً قصيراً ومعبّراً (مثل: رعد، موج بحر، إنذار، نقرة زر) لكل ملف صوتي بناءً على اسمه:\n${JSON.stringify(compact)}`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                suggested_name: { type: Type.STRING },
              },
              required: ['id', 'suggested_name'],
            },
          },
        },
      });
      const suggestions: Record<string, string> = {};
      const parsed = JSON.parse(resp.text || '[]');
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (row?.id && row?.suggested_name) {
            suggestions[String(row.id)] = String(row.suggested_name).trim().slice(0, 60);
          }
        }
      }
      res.json({ ok: true, suggestions });
    } catch (err) {
      const mapped = mapAiErrorMessage(err);
      res.status(mapped.status).json({ ok: false, error: mapped.message });
    }
  });

  app.post('/api/sfx/ai-plan', async (req, res) => {
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = cleanModel(req.body?.model);
    const segments: SegmentSummary[] = Array.isArray(req.body?.segments) ? req.body.segments.slice(0, 180) : [];
    const libraryItems: SfxCatalogItem[] = Array.isArray(req.body?.libraryItems) ? req.body.libraryItems.slice(0, 350) : [];
    const audioDuration = Math.max(1, Number(req.body?.audioDuration || 10));
    const maxSfxPct = Math.min(HARD_MAX_SFX_PCT, Math.max(5, Number(req.body?.maxSfxPct || 35)));

    if (!apiKey) {
      res.status(400).json({ ok: false, error: 'يرجى إدخال مفتاح الـ API أولاً لتوزيع المؤثرات بالذكاء الاصطناعي.' });
      return;
    }
    if (!libraryItems.length) {
      res.status(400).json({ ok: false, error: 'مكتبة المؤثرات فارغة. أضف مؤثرات أولاً.' });
      return;
    }

    try {
      const ai = makeAiClient(apiKey);
      const systemInstruction = [
        'أنت مهندس صوت مساعد. اقرأ نص الفيلم وتوقيت المشاهد، واختر الأماكن المناسبة فقط لإضافة مؤثرات صوتية من المكتبة المرفقة.',
        'لا يوجد عدد ثابت للمؤثرات، ولا يجب إضافة مؤثر لكل مشهد.',
        'استخدم فقط المعرفات والأسماء الموجودة حرفياً في مكتبة المؤثرات.',
        `التوقيت time_sec يجب أن يكون بين 0 و ${audioDuration.toFixed(2)} ثانية.`,
        `مستوى الصوت volume_pct يجب ألا يتعدى ${Math.round(maxSfxPct)}%.`,
      ].join('\n');

      const resp = await ai.models.generateContent({
        model,
        contents: JSON.stringify({
          audio_duration: Number(audioDuration.toFixed(2)),
          segments: segments.map((s) => ({
            id: s.id,
            start: Number(Number(s.start || 0).toFixed(2)),
            end: Number(Number(s.end || 0).toFixed(2)),
            text: String(s.text || ''),
          })),
          sfx_library: libraryItems.map((it) => ({
            id: it.id,
            name: it.name,
            duration: Number(it.duration || 1.5),
          })),
        }),
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                sfx_id: { type: Type.STRING },
                sfx_name: { type: Type.STRING },
                time_sec: { type: Type.NUMBER },
                after_word: { type: Type.STRING },
                volume_pct: { type: Type.NUMBER },
                reason: { type: Type.STRING },
              },
              required: ['sfx_id', 'sfx_name', 'time_sec', 'volume_pct'],
            },
          },
        },
      });

      const rawList = JSON.parse(resp.text || '[]');
      const byId = new Map<string, SfxCatalogItem>();
      const byName = new Map<string, SfxCatalogItem>();
      for (const it of libraryItems) {
        byId.set(String(it.id), it);
        byName.set(String(it.name || '').trim().toLowerCase(), it);
      }

      const placements: Array<{
        id: string;
        sfxId: string;
        sfxName: string;
        timeSec: number;
        duration: number;
        volumePct: number;
        afterWord: string;
        reason: string;
      }> = [];
      const ignoredWarnings: string[] = [];

      if (Array.isArray(rawList)) {
        rawList.forEach((cmd, idx) => {
          const item =
            byId.get(String(cmd?.sfx_id || '')) ||
            byName.get(String(cmd?.sfx_name || '').trim().toLowerCase());
          if (!item) {
            ignoredWarnings.push(`تم تجاهل أمر #${idx + 1}: المؤثر «${String(cmd?.sfx_name || cmd?.sfx_id || 'غير معروف')}» غير موجود في المكتبة.`);
            return;
          }
          const t = Number(cmd?.time_sec);
          if (!Number.isFinite(t) || t < 0 || t > audioDuration + 0.5) {
            ignoredWarnings.push(`تم تجاهل «${item.name}»: التوقيت (${String(cmd?.time_sec)}) خارج مدة الفيديو.`);
            return;
          }
          const safeVol = Math.min(maxSfxPct, HARD_MAX_SFX_PCT, Math.max(1, Number(cmd?.volume_pct || 25)));
          placements.push({
            id: `pl_ai_${Date.now().toString(36)}_${idx}`,
            sfxId: item.id,
            sfxName: item.name,
            timeSec: Number(Math.min(audioDuration, Math.max(0, t)).toFixed(2)),
            duration: Number(item.duration || 1.5),
            volumePct: Math.round(safeVol),
            afterWord: String(cmd?.after_word || ''),
            reason: String(cmd?.reason || ''),
          });
        });
      }

      placements.sort((a, b) => a.timeSec - b.timeSec);
      res.json({ ok: true, placements, ignoredWarnings });
    } catch (err) {
      const mapped = mapAiErrorMessage(err);
      res.status(mapped.status).json({ ok: false, error: mapped.message });
    }
  });

  app.post('/api/motion/translate-scenes', async (req, res) => {
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = cleanModel(req.body?.model);
    const scenes = Array.isArray(req.body?.scenes) ? req.body.scenes.slice(0, 250) : [];

    if (!scenes.length) {
      res.json({ ok: true, translations: {} });
      return;
    }

    const isMostlyArabic = (txt: string): boolean => {
      const arMatches = txt.match(/[\u0600-\u06FF]/g) || [];
      const otherMatches = txt.match(/[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/g) || [];
      return arMatches.length > 0 && arMatches.length >= otherMatches.length;
    };

    const translations: Record<string, { ar: string; en: string }> = {};
    const nonArabicScenes: Array<{ id: string; text: string }> = [];

    for (const s of scenes as Array<{ id?: number | string; text?: string }>) {
      const sid = String(s.id ?? '');
      const txt = String(s.text || '').trim();
      if (!txt) continue;
      if (isMostlyArabic(txt)) {
        translations[sid] = { ar: txt, en: '' };
      } else {
        nonArabicScenes.push({ id: sid, text: txt });
      }
    }

    if (!nonArabicScenes.length) {
      res.json({ ok: true, translations });
      return;
    }

    if (!apiKey) {
      res.status(400).json({ ok: false, error: 'لا يوجد مفتاح API متاح لترجمة نصوص المشاهد.' });
      return;
    }

    try {
      const ai = makeAiClient(apiKey);
      // Translate the entire script in ONE single batch request (chunked only if >120 scenes)
      const chunkSize = 120;
      for (let offset = 0; offset < nonArabicScenes.length; offset += chunkSize) {
        const chunk = nonArabicScenes.slice(offset, offset + chunkSize);
        const resp = await ai.models.generateContent({
          model,
          contents: [
            'ترجم كل النصوص التالية إلى العربية الفصحى الطبيعية السليمة في سياق قصة واحدة مترابطة، مع إرجاع مصفوفة JSON تحتوي لكل عنصر على id نفسه و ar (الترجمة العربية فقط بدون شرح أو إضافات):',
            JSON.stringify(chunk),
          ].join('\n\n'),
          config: {
            systemInstruction:
              'أنت مترجم محترف. ترجم كامل النص المرقّم دفعة واحدة بدقة وسلاسة واحتفظ بكل id كما هو في JSON، دون أي شرح أو إضافات.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  ar: { type: Type.STRING },
                },
                required: ['id', 'ar'],
              },
            },
          },
        });

        const rawJson = String(resp.text || '[]').trim();
        let parsed: Array<{ id?: string | number; ar?: string }> = [];
        try {
          parsed = JSON.parse(rawJson);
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
          const ar = byId.get(item.id) || '';
          translations[item.id] = {
            ar: ar || item.text,
            en: item.text,
          };
        }
      }
      res.json({ ok: true, translations });
    } catch (err) {
      const mapped = mapAiErrorMessage(err);
      res.status(mapped.status).json({ ok: false, error: mapped.message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AutoCut server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Server boot failure:', err);
  process.exit(1);
});
