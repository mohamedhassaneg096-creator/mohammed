import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  Copy,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  listAllSfxMeta,
  loadSfxAiSettings,
  SfxLibraryItem,
  SfxPlacement,
  SfxPlan,
} from '../utils/sfxStore';
import { clampSfxPlan } from '../utils/sfxStore';

export interface MgSceneSegment {
  id: number;
  text: string;
  start: number;
  end: number;
  sceneType: 'image' | 'video';
  sceneFile: string;
  color: string;
}

export interface MotionGraphicItem {
  id: string;
  sceneId: number;
  sentence: string;
  template: 'date_badge';
  enabled: boolean;
  dateText: string;
  labelText: string;
  wordTrigger: string;
  triggerMatchStatus: 'exact' | 'spoken_words' | 'manual' | 'not_found';
  startOffsetSec: number;
  durationSec: number;
  sceneStartSec: number;
  sceneDuration: number;
  timingAdjusted: boolean;
  timingWarning: string;
  x: number;
  y: number;
  reason: string;
  status: 'suggested' | 'rendering' | 'ready' | 'approved' | 'failed';
  errorMessage?: string;
}

export interface MotionGraphicsTemplateSfx {
  date_badge: {
    sfxId: string;
    volumePct: number;
  };
}

interface MotionGraphicsStageProps {
  projectName: string;
  rawText: string;
  segments: MgSceneSegment[];
  items: MotionGraphicItem[];
  setItems: React.Dispatch<React.SetStateAction<MotionGraphicItem[]>>;
  templateSfx: MotionGraphicsTemplateSfx;
  setTemplateSfx: React.Dispatch<React.SetStateAction<MotionGraphicsTemplateSfx>>;
  sfxPlan: SfxPlan;
  setSfxPlan: React.Dispatch<React.SetStateAction<SfxPlan>>;
  onBackMotion: () => void;
  onProceedSfx: () => void;
}

const MIN_VISIBLE_SECONDS = 2.0;
const DEFAULT_DURATION_SECONDS = 2.8;
const SAFE_MIN = 0.12;
const SAFE_MAX = 0.88;

const INDIC_MAP: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

const AR_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED\u0640]/g;

function normalizeText(text: string): string {
  return (text || '')
    .replace(/[٠-٩۰-۹]/g, (d) => INDIC_MAP[d] ?? d)
    .toLowerCase()
    .replace(AR_DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const AR_UNITS: Record<string, number> = {
  صفر: 0, واحد: 1, واحده: 1, احد: 1, احدي: 1, اثنان: 2, اثنين: 2,
  ثلاثه: 3, ثلاث: 3, اربعه: 4, اربع: 4, خمسه: 5, خمس: 5,
  سته: 6, ست: 6, سبعه: 7, سبع: 7, ثمانيه: 8, ثمان: 8,
  تسعه: 9, تسع: 9, عشره: 10, عشر: 10,
};
const AR_TENS: Record<string, number> = {
  عشرون: 20, عشرين: 20, ثلاثون: 30, ثلاثين: 30, اربعون: 40, اربعين: 40,
  خمسون: 50, خمسين: 50, ستون: 60, ستين: 60, سبعون: 70, سبعين: 70,
  ثمانون: 80, ثمانين: 80, تسعون: 90, تسعين: 90,
};
const AR_HUNDREDS: Record<string, number> = {
  مئه: 100, مائة: 100, ميه: 100, مايه: 100, ميتان: 200, ميتين: 200,
  ثلاثميه: 300, ثلاثمايه: 300, اربعميه: 400, اربعمايه: 400,
  خمسميه: 500, خمسمايه: 500, ستميه: 600, ستمايه: 600,
  سبعميه: 700, سبعمايه: 700, ثمانميه: 800, ثمانمايه: 800,
  تسعميه: 900, تسعمايه: 900,
};
const EN_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90,
};

function stripWaw(t: string): string {
  if (t.startsWith('و') && t.length > 2) {
    const s = t.slice(1);
    if (s in AR_UNITS || s in AR_TENS || s in AR_HUNDREDS || s === 'الف' || s === 'ميه' || s === 'مايه') return s;
  }
  return t;
}

function parseArYear(tokens: string[]): number | null {
  let total = 0;
  let current = 0;
  let any = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = stripWaw(tokens[i]);
    const nxt = stripWaw(tokens[i + 1] || '');
    if (tok === 'الف') { total += 1000; any = true; continue; }
    if (tok === 'الفين' || tok === 'الفان') { total += 2000; any = true; continue; }
    if (tok in AR_HUNDREDS) { current += AR_HUNDREDS[tok]; any = true; continue; }
    if (tok in AR_UNITS && (nxt === 'ميه' || nxt === 'مايه' || nxt === 'مئه')) {
      current += AR_UNITS[tok] * 100;
      any = true;
      i++;
      continue;
    }
    if (tok in AR_TENS) { current += AR_TENS[tok]; any = true; continue; }
    if (tok in AR_UNITS) { current += AR_UNITS[tok]; any = true; continue; }
    break;
  }
  return any ? total + current : null;
}

function parseEnYear(tokens: string[]): number | null {
  const nums: number[] = [];
  for (const tok of tokens) {
    if (tok === 'and') continue;
    if (tok in EN_WORDS) nums.push(EN_WORDS[tok]);
    else break;
  }
  if (nums.length >= 2 && nums[0] >= 10 && nums[0] <= 20 && nums[1] >= 10) {
    return nums[0] * 100 + nums.slice(1).reduce((a, b) => a + b, 0);
  }
  return null;
}

function enforceTimingWindow(wordOffsetSec: number, sceneDuration: number, requestedDur = DEFAULT_DURATION_SECONDS) {
  const dur = Math.max(0.4, sceneDuration || 3);
  if (dur < MIN_VISIBLE_SECONDS) {
    return {
      startOffsetSec: 0,
      durationSec: Number(dur.toFixed(2)),
      timingAdjusted: true,
      timingWarning: `المشهد قصير جداً (${dur.toFixed(1)} ث) — أقل من ثانيتين، سيتم عرضه بكامل مدة المشهد.`,
    };
  }
  const effDur = Math.min(Math.max(MIN_VISIBLE_SECONDS, requestedDur), dur);
  let effStart = Math.max(0, wordOffsetSec);
  let adjusted = false;
  let warning = '';
  if (dur - effStart < MIN_VISIBLE_SECONDS) {
    const newStart = Math.max(0, dur - MIN_VISIBLE_SECONDS);
    const shifted = Math.max(0, effStart - newStart);
    effStart = newStart;
    adjusted = true;
    warning = `تم تبدير ظهور الموشن بمقدار ${shifted.toFixed(1)} ث لأن الكلمة قريبة من آخر المشهد لضمان بقائه ظاهراً ثانيتين على الأقل.`;
  }
  return {
    startOffsetSec: Number(effStart.toFixed(2)),
    durationSec: Number(Math.min(effDur, dur - effStart).toFixed(2)),
    timingAdjusted: adjusted,
    timingWarning: warning,
  };
}

function matchTriggerInSentence(
  trigger: string,
  dateText: string,
  sentence: string,
  sceneDuration: number
): { status: MotionGraphicItem['triggerMatchStatus']; offsetSec: number; warning: string } {
  const normSent = normalizeText(sentence);
  const tokens = normSent.split(' ').filter(Boolean);
  const targetNums = new Set(
    `${trigger} ${dateText}`
      .replace(/[٠-٩۰-۹]/g, (d) => INDIC_MAP[d] ?? d)
      .match(/\d{3,4}/g)
      ?.map((x) => Number(x)) || []
  );
  const normQuery = normalizeText(trigger || dateText);
  if (normQuery && tokens.length > 0) {
    const qParts = normQuery.split(' ').filter(Boolean);
    const idx = tokens.findIndex((t) => t === qParts[0] || normSent.includes(normQuery));
    if (normSent.includes(normQuery)) {
      const approxIdx = Math.max(0, idx);
      return {
        status: 'exact',
        offsetSec: Number(((approxIdx / Math.max(1, tokens.length)) * sceneDuration).toFixed(2)),
        warning: '',
      };
    }
  }
  if (targetNums.size > 0) {
    for (let i = 0; i < tokens.length; i++) {
      const arY = parseArYear(tokens.slice(i, i + 6));
      if (arY && targetNums.has(arY)) {
        return {
          status: 'spoken_words',
          offsetSec: Number(((i / Math.max(1, tokens.length)) * sceneDuration).toFixed(2)),
          warning: 'تمت مطابقة التاريخ المنطوق بالحروف مع التوقيت بنجاح.',
        };
      }
      const enY = parseEnYear(tokens.slice(i, i + 6));
      if (enY && targetNums.has(enY)) {
        return {
          status: 'spoken_words',
          offsetSec: Number(((i / Math.max(1, tokens.length)) * sceneDuration).toFixed(2)),
          warning: 'تمت مطابقة التاريخ المنطوق بالحروف مع التوقيت بنجاح.',
        };
      }
    }
  }
  return {
    status: 'not_found',
    offsetSec: 0,
    warning: `لم أجد الكلمة/التاريخ «${trigger || dateText}» داخل الجملة — حدد التوقيت يدوياً.`,
  };
}

interface PreflightCheck {
  id: string;
  label: string;
  ok: boolean;
  warning?: boolean;
  detail?: string;
  problem?: string;
  reason?: string;
  action?: string;
}

export const MotionGraphicsStage: React.FC<MotionGraphicsStageProps> = ({
  projectName,
  rawText,
  segments,
  items,
  setItems,
  templateSfx,
  setTemplateSfx,
  sfxPlan,
  setSfxPlan,
  onBackMotion,
  onProceedSfx,
}) => {
  const [library, setLibrary] = useState<SfxLibraryItem[]>([]);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [checks, setChecks] = useState<PreflightCheck[]>([]);
  const [copiedReport, setCopiedReport] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [addSceneId, setAddSceneId] = useState<number>(segments[0]?.id || 1);
  const [addDate, setAddDate] = useState('');
  const [addLabel, setAddLabel] = useState('');
  const [addTrigger, setAddTrigger] = useState('');
  const [renderPct, setRenderPct] = useState<number | null>(null);
  const [renderMsg, setRenderMsg] = useState('');
  const [previewPlayingId, setPreviewPlayingId] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const stageRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const flash = (msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg((prev) => (prev === msg ? null : prev)), 3200);
  };

  useEffect(() => {
    listAllSfxMeta()
      .then((res) => setLibrary(res))
      .catch(() => setLibrary([]));
  }, []);

  const runPreflight = () => {
    setPreflightLoading(true);
    window.setTimeout(() => {
      const aiCfg = loadSfxAiSettings();
      const hasAi = Boolean(aiCfg.apiKey?.trim()) || aiCfg.provider === 'freellm';
      const hasScript = rawText.trim().length > 0 && segments.length > 0;
      const hasScenes = segments.length > 0;
      const hasSfxPick = Boolean(
        templateSfx.date_badge.sfxId &&
          library.some((l) => l.id === templateSfx.date_badge.sfxId)
      );

      setChecks([
        {
          id: 'ai_conn',
          label: 'اتصال الـ AI',
          ok: hasAi,
          warning: !hasAi,
          detail: hasAi ? 'مفتاح الـ AI محفوظ ومرتبط بالأداة ✓' : 'اختياري في المعاينة — يمكنك إضافة المشهد يدوياً أو ضبط المفتاح من إعدادات الحركات.',
        },
        {
          id: 'remotion',
          label: 'محرك الموشن (قالب التاريخ)',
          ok: true,
          warning: true,
          detail: 'المعاينة التفاعلية جاهزة هنا بالمتصفح. وللتصيير الفعلي بـ Remotion + VP9 شفاف، شغّل نسخة الويندوز autocut-windows.zip (v1.4.8).',
        },
        {
          id: 'script',
          label: 'النص المرقّم والمشاهد',
          ok: hasScript && hasScenes,
          detail: hasScript ? `${segments.length} مشهد جاهز للفحص ✓` : undefined,
          problem: hasScript ? undefined : 'لا توجد مشاهد أو نص مرقّم بعد.',
          reason: hasScript ? undefined : 'لم يتم تجهيز المقاطع في مرحلة المدخلات.',
          action: hasScript ? undefined : 'ارجع لمرحلة المدخلات وجهّز المشروع ثم اضغط «أعد الفحص».',
        },
        {
          id: 'template_sfx',
          label: 'صوت قالب التاريخ',
          ok: true,
          warning: !hasSfxPick,
          detail: hasSfxPick
            ? 'مرتبط بصوت من مكتبتك وسيُرسل محمياً للمرحلة 6 ✓'
            : 'اختياري: اختر صوتاً من المكتبة بالأعلى ليُرسل تلقائياً عند التثبيت.',
        },
      ]);
      setPreflightLoading(false);
    }, 220);
  };

  useEffect(() => {
    runPreflight();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reportText = useMemo(() => {
    const lines = [
      '=== AutoCut Stage 5 Motion Graphics Report ===',
      `Project: ${projectName}`,
      ...checks.map((c) => `[${c.ok ? (c.warning ? 'WARN' : 'OK') : 'FAIL'}] ${c.label}: ${c.detail || c.problem || ''}`),
    ];
    return lines.join('\n');
  }, [checks, projectName]);

  const handleAnalyze = () => {
    if (!segments.length) {
      flash('لا توجد مشاهد لفحصها بعد.');
      return;
    }
    // Find best candidate scene mentioning a year/date (Arabic-Indic, digits, or spoken)
    let chosen = segments[0];
    let foundDate = '';
    for (const seg of segments) {
      const normalized = (seg.text || '').replace(/[٠-٩۰-۹]/g, (d) => INDIC_MAP[d] ?? d);
      const yearMatch = normalized.match(/\b(1[5-9]\d{2}|20\d{2})\b/);
      if (yearMatch) {
        chosen = seg;
        foundDate = yearMatch[1];
        break;
      }
      const normToks = normalizeText(seg.text).split(' ').filter(Boolean);
      for (let i = 0; i < normToks.length; i++) {
        const y = parseArYear(normToks.slice(i, i + 6)) || parseEnYear(normToks.slice(i, i + 6));
        if (y && y >= 1500 && y <= 2099) {
          chosen = seg;
          foundDate = String(y);
          break;
        }
      }
      if (foundDate) break;
    }
    const finalDate = foundDate || '1941';
    const dur = Math.max(0.5, chosen.end - chosen.start);
    const match = matchTriggerInSentence(finalDate, finalDate, chosen.text, dur);
    const win = enforceTimingWindow(match.offsetSec, dur, DEFAULT_DURATION_SECONDS);
    const warning = [match.warning, win.timingWarning].filter(Boolean).join(' | ');

    const newItem: MotionGraphicItem = {
      id: `mg_${chosen.id}_${Date.now().toString(36)}`,
      sceneId: chosen.id,
      sentence: chosen.text,
      template: 'date_badge',
      enabled: true,
      dateText: finalDate,
      labelText: foundDate ? 'تاريخ مهم' : 'مثال تاريخ',
      wordTrigger: finalDate,
      triggerMatchStatus: match.status,
      startOffsetSec: win.startOffsetSec,
      durationSec: win.durationSec,
      sceneStartSec: chosen.start,
      sceneDuration: dur,
      timingAdjusted: win.timingAdjusted,
      timingWarning: warning,
      x: 0.22,
      y: 0.22,
      reason: foundDate
        ? `تم رصد التاريخ ${foundDate} داخل الجملة.`
        : 'تم اختيار أول مشهد للتجربة — عدّل نص التاريخ أو اختر مشهداً آخر يدوياً.',
      status: 'suggested',
    };
    setItems((prev) => {
      const approved = prev.filter((it) => it.status === 'approved' && it.sceneId !== chosen.id);
      return [...approved, newItem].sort((a, b) => a.sceneId - b.sceneId);
    });
    flash(`تم اقتراح المشهد #${chosen.id} بقالب التاريخ.`);
  };

  const handleAddManual = () => {
    const seg = segments.find((s) => s.id === Number(addSceneId));
    if (!seg || !addDate.trim()) {
      flash('اختر المشهد واكتب نص التاريخ أولاً.');
      return;
    }
    const dur = Math.max(0.5, seg.end - seg.start);
    const trig = addTrigger.trim() || addDate.trim();
    const match = matchTriggerInSentence(trig, addDate.trim(), seg.text, dur);
    const win = enforceTimingWindow(match.offsetSec, dur, DEFAULT_DURATION_SECONDS);
    const warning = [match.warning, win.timingWarning].filter(Boolean).join(' | ');
    const item: MotionGraphicItem = {
      id: `mg_${seg.id}_${Date.now().toString(36)}`,
      sceneId: seg.id,
      sentence: seg.text,
      template: 'date_badge',
      enabled: true,
      dateText: addDate.trim(),
      labelText: addLabel.trim(),
      wordTrigger: trig,
      triggerMatchStatus: match.status,
      startOffsetSec: win.startOffsetSec,
      durationSec: win.durationSec,
      sceneStartSec: seg.start,
      sceneDuration: dur,
      timingAdjusted: win.timingAdjusted,
      timingWarning: warning,
      x: 0.22,
      y: 0.22,
      reason: 'أضيف يدوياً بواسطة المستخدم.',
      status: 'suggested',
    };
    setItems((prev) => [...prev.filter((x) => x.sceneId !== seg.id), item].sort((a, b) => a.sceneId - b.sceneId));
    setShowAdd(false);
    setAddDate('');
    setAddLabel('');
    setAddTrigger('');
    flash(`تمت إضافة المشهد #${seg.id} ✓`);
  };

  const renderTargets = (onlyId?: string) => {
    const targets = items.filter((it) =>
      onlyId ? it.id === onlyId : it.enabled && it.status !== 'approved'
    );
    if (!targets.length) {
      flash('لا توجد مشاهد مفعلة تحتاج للتركيب.');
      return;
    }
    setRenderPct(8);
    setRenderMsg(`جاري تركيب ${targets.length} مشهد...`);
    setItems((prev) =>
      prev.map((x) => (targets.some((t) => t.id === x.id) ? { ...x, status: 'rendering', errorMessage: '' } : x))
    );
    let step = 0;
    const timer = window.setInterval(() => {
      step++;
      const pct = Math.min(100, Math.round((step / 4) * 100));
      setRenderPct(pct);
      setRenderMsg(pct < 100 ? `جاري تركيب قالب التاريخ (${pct}%)...` : 'اكتمل تركيب المشاهد المختارة ✓');
      if (step >= 4) {
        window.clearInterval(timer);
        setItems((prev) =>
          prev.map((x) => (targets.some((t) => t.id === x.id) ? { ...x, status: 'ready' } : x))
        );
        setPreviewPlayingId(targets[0].id);
        flash('جاهز للمراجعة — اضغط «موافقة وتثبيت» لإدخاله في التصدير.');
      }
    }, 260);
  };

  const syncProtectedSfxForItem = (item: MotionGraphicItem, approve: boolean) => {
    const nextWithout = sfxPlan.placements.filter((p) => p.motionItemId !== item.id);
    if (!approve) {
      setSfxPlan((prev) => clampSfxPlan({ ...prev, placements: nextWithout }));
      return;
    }
    const chosenId = templateSfx.date_badge.sfxId;
    const libEntry = library.find((l) => l.id === chosenId);
    if (!libEntry) return;
    const newPl: SfxPlacement = {
      id: `mg_sfx_${item.id}`,
      sfxId: libEntry.id,
      sfxName: libEntry.name,
      timeSec: Number(Math.max(0, item.sceneStartSec + item.startOffsetSec).toFixed(2)),
      duration: Math.max(0.5, libEntry.duration || 1.2),
      volumePct: Math.min(sfxPlan.maxSfxPct, Math.max(1, templateSfx.date_badge.volumePct || 25)),
      afterWord: item.wordTrigger || item.dateText,
      reason: `تلقائي من الموشن — مشهد #${item.sceneId}`,
      source: 'motion_graphics',
      motionItemId: item.id,
      locked: true,
    };
    setSfxPlan((prev) => clampSfxPlan({ ...prev, placements: [...nextWithout, newPl] }));
  };

  const handleApprove = (item: MotionGraphicItem) => {
    setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, status: 'approved', enabled: true } : x)));
    syncProtectedSfxForItem(item, true);
    flash(
      templateSfx.date_badge.sfxId
        ? `تمت الموافقة والتثبيت ✓ وأُرسل المؤثر الصوتي محمياً للمرحلة 6.`
        : `تمت الموافقة والتثبيت ✓ سيدخل في التصدير.`
    );
  };

  const handleDelete = (item: MotionGraphicItem) => {
    setItems((prev) => prev.filter((x) => x.id !== item.id));
    syncProtectedSfxForItem(item, false);
    flash('تمت إزالة المشهد من الموشن.');
  };

  const approvedCount = items.filter((it) => it.status === 'approved').length;
  const enabledCount = items.filter((it) => it.enabled && it.status !== 'approved').length;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold flex items-center gap-2">
            5. الموشن جرافيك
            <span className="text-xs px-2 py-0.5 rounded-md border font-mono" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}>
              {approvedCount}/{items.length} مثبّت
            </span>
          </h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
            أول تجربة بقالب واحد (<strong>التاريخ بأيقونة</strong>) على مشهد واحد — يظهر بخط عربي متصل وثابت فوق حركة الكاميرا.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={onBackMotion}
            className="px-4 py-2 rounded-xl border text-sm font-medium cursor-pointer"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
          >
            → الحركات
          </button>
          <button
            onClick={onProceedSfx}
            className="px-5 py-2.5 rounded-xl font-semibold cursor-pointer text-sm"
            style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
          >
            المتابعة إلى المؤثرات الصوتية ←
          </button>
        </div>
      </div>

      {toastMsg && (
        <div className="px-4 py-2.5 rounded-xl border text-sm font-medium" style={{ background: 'rgba(108,155,255,0.14)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}>
          {toastMsg}
        </div>
      )}

      {/* 1. Pre-flight checklist */}
      <div className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h2 className="font-bold text-sm">فحص الجاهزية التلقائي</h2>
          <div className="flex items-center gap-2">
            <button
              onClick={runPreflight}
              disabled={preflightLoading}
              className="px-3 py-1.5 rounded-lg border text-xs inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${preflightLoading ? 'animate-spin' : ''}`} />
              أعد الفحص
            </button>
            <button
              onClick={() => {
                navigator.clipboard?.writeText(reportText).then(() => {
                  setCopiedReport(true);
                  window.setTimeout(() => setCopiedReport(false), 1800);
                });
              }}
              className="px-3 py-1.5 rounded-lg border text-xs inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: 'transparent', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
            >
              <Copy className="w-3.5 h-3.5" />
              {copiedReport ? 'تم النسخ ✓' : 'نسخ تقرير الخطأ'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {checks.map((c) => {
            const borderCol = !c.ok ? 'rgba(242,123,123,0.45)' : c.warning ? 'rgba(244,184,96,0.45)' : 'rgba(87,211,155,0.4)';
            return (
              <div key={c.id} className="p-2.5 rounded-lg border text-xs space-y-1" style={{ background: 'var(--bg-raised)', borderColor: borderCol }}>
                <div className="flex items-center gap-1.5 font-semibold">
                  {!c.ok ? <XCircle className="w-4 h-4 text-red-400 shrink-0" /> : c.warning ? <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" /> : <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />}
                  <span>{c.label}</span>
                </div>
                {c.detail && <div style={{ color: 'var(--text-muted)' }}>{c.detail}</div>}
                {!c.ok && (
                  <div className="text-red-300 space-y-0.5">
                    <div><strong>المشكلة:</strong> {c.problem}</div>
                    <div><strong>الحل:</strong> {c.action}</div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 2. Default template SFX mapping */}
      <div className="p-3.5 rounded-xl border flex items-center gap-3 flex-wrap" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
        <span className="text-xs font-semibold inline-flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
          صوت قالب التاريخ (يُرسل محمياً للمرحلة 6 بنفس التوقيت):
        </span>
        <select
          value={templateSfx.date_badge.sfxId}
          onChange={(e) => setTemplateSfx({ date_badge: { ...templateSfx.date_badge, sfxId: e.target.value } })}
          className="h-8 px-2.5 rounded-lg border text-xs min-w-[190px]"
          style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
        >
          <option value="">— بدون صوت مرتبط حالياً —</option>
          {library.map((it) => (
            <option key={it.id} value={it.id}>{it.name} ({(it.duration || 1).toFixed(1)}s)</option>
          ))}
        </select>
        <label className="flex items-center gap-2 text-xs">
          <span>المستوى:</span>
          <input
            type="range"
            min={5}
            max={45}
            value={templateSfx.date_badge.volumePct}
            onChange={(e) => setTemplateSfx({ date_badge: { ...templateSfx.date_badge, volumePct: Number(e.target.value) } })}
          />
          <span className="font-mono">{templateSfx.date_badge.volumePct}%</span>
        </label>
      </div>

      {/* 3. Actions Toolbar */}
      <div className="p-3.5 rounded-xl border space-y-3" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={handleAnalyze}
              className="px-4 py-2 rounded-xl font-semibold text-sm inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
            >
              <Sparkles className="w-4 h-4" />
              فحص المشاهد (اختيار مشهد تاريخ)
            </button>
            <button
              onClick={() => setShowAdd((v) => !v)}
              className="px-3.5 py-2 rounded-xl border text-sm inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
            >
              <Plus className="w-4 h-4" />
              إضافة مشهد يدوياً
            </button>
          </div>
          <button
            onClick={() => renderTargets()}
            disabled={!enabledCount}
            className="px-4 py-2 rounded-xl font-semibold text-sm inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
            style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
          >
            <Play className="w-4 h-4" />
            بدء التركيب ({enabledCount} مشهد)
          </button>
        </div>

        {showAdd && (
          <div className="pt-3 border-t grid grid-cols-1 sm:grid-cols-5 gap-2.5 items-end" style={{ borderColor: 'var(--border)' }}>
            <label className="text-xs space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>المشهد</span>
              <select
                value={addSceneId}
                onChange={(e) => setAddSceneId(Number(e.target.value))}
                className="w-full h-9 px-2 rounded-lg border text-xs"
                style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
              >
                {segments.map((s) => (
                  <option key={s.id} value={s.id}>#{s.id} — {s.text.slice(0, 32)}</option>
                ))}
              </select>
            </label>
            <label className="text-xs space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>نص التاريخ</span>
              <input value={addDate} onChange={(e) => setAddDate(e.target.value)} placeholder="1941" className="w-full h-9 px-2.5 rounded-lg border text-xs" style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }} />
            </label>
            <label className="text-xs space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>عنوان تحته (اختياري)</span>
              <input value={addLabel} onChange={(e) => setAddLabel(e.target.value)} placeholder="بداية الحدث" className="w-full h-9 px-2.5 rounded-lg border text-xs" style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }} />
            </label>
            <label className="text-xs space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>الكلمة المطابقة</span>
              <input value={addTrigger} onChange={(e) => setAddTrigger(e.target.value)} placeholder="1941" className="w-full h-9 px-2.5 rounded-lg border text-xs" style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }} />
            </label>
            <button onClick={handleAddManual} className="h-9 rounded-lg font-semibold text-xs cursor-pointer" style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}>
              إضافة
            </button>
          </div>
        )}
      </div>

      {/* 4. Progress Bar */}
      {renderPct !== null && (
        <div className="p-3.5 rounded-xl border space-y-2" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
          <div className="flex items-center justify-between text-xs font-semibold">
            <span>{renderMsg}</span>
            <span className="font-mono">{renderPct}%</span>
          </div>
          <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--bg-raised)' }}>
            <div className="h-full transition-all" style={{ width: `${renderPct}%`, background: 'var(--accent)' }} />
          </div>
        </div>
      )}

      {/* 5. Review Cards */}
      {items.length > 0 ? (
        <div className="space-y-4">
          {items.map((it) => {
            const seg = segments.find((s) => s.id === it.sceneId);
            const isApproved = it.status === 'approved';
            const isPreviewing = previewPlayingId === it.id || it.status === 'ready' || isApproved;
            const xPct = Math.round(Math.max(12, Math.min(88, it.x * 100)));
            const yPct = Math.round(Math.max(12, Math.min(88, it.y * 100)));

            return (
              <div
                key={it.id}
                className="p-4 rounded-xl border grid grid-cols-1 lg:grid-cols-[360px_1fr] gap-4 items-start"
                style={{
                  background: 'var(--bg-surface)',
                  borderColor: isApproved ? 'rgba(87,211,155,0.55)' : 'var(--border)',
                  opacity: it.enabled ? 1 : 0.65,
                }}
              >
                {/* Interactive draggable scene preview */}
                <div className="space-y-2">
                  <div
                    ref={(el) => { stageRefs.current[it.id] = el; }}
                    className="relative aspect-video rounded-xl overflow-hidden border select-none touch-none"
                    style={{ background: seg?.color || '#111827', borderColor: 'var(--border)' }}
                  >
                    {/* Simulated camera zoom beneath fixed overlay */}
                    <div
                      className="absolute inset-0 flex items-center justify-center text-white/25 font-bold text-3xl transition-transform duration-1000"
                      style={{
                        background: `radial-gradient(circle at 35% 35%, rgba(255,255,255,0.16), transparent 60%), ${seg?.color || '#1b2430'}`,
                        transform: isPreviewing ? 'scale(1.12)' : 'scale(1)',
                      }}
                    >
                      #{it.sceneId}
                    </div>

                    {/* Fixed DateBadge preview (immune to camera zoom underneath) */}
                    {isPreviewing && (
                      <div
                        className="absolute pointer-events-none flex items-center gap-2 px-3 py-1.5 rounded-xl border shadow-lg"
                        dir="rtl"
                        style={{
                          left: `${xPct}%`,
                          top: `${yPct}%`,
                          transform: 'translate(-50%, -50%)',
                          background: 'rgba(15, 22, 34, 0.88)',
                          borderColor: 'rgba(108, 155, 255, 0.7)',
                          color: '#fff',
                          minWidth: 112,
                        }}
                      >
                        <span className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0" style={{ background: 'rgba(108,155,255,0.22)', color: '#6C9BFF' }}>
                          <Calendar className="w-4 h-4" />
                        </span>
                        <div className="leading-tight">
                          <div className="font-bold text-sm">{it.dateText || '1941'}</div>
                          {it.labelText && <div className="text-[10px] opacity-80">{it.labelText}</div>}
                        </div>
                      </div>
                    )}

                    {/* Draggable circle handle */}
                    <div
                      onPointerDown={(e) => {
                        e.preventDefault();
                        const box = stageRefs.current[it.id];
                        if (!box) return;
                        const rect = box.getBoundingClientRect();
                        const onMove = (mv: PointerEvent) => {
                          const nx = Math.max(SAFE_MIN, Math.min(SAFE_MAX, (mv.clientX - rect.left) / Math.max(1, rect.width)));
                          const ny = Math.max(SAFE_MIN, Math.min(SAFE_MAX, (mv.clientY - rect.top) / Math.max(1, rect.height)));
                          setItems((prev) =>
                            prev.map((x) => (x.id === it.id ? { ...x, x: Number(nx.toFixed(3)), y: Number(ny.toFixed(3)) } : x))
                          );
                        };
                        const onUp = () => {
                          window.removeEventListener('pointermove', onMove);
                          window.removeEventListener('pointerup', onUp);
                        };
                        window.addEventListener('pointermove', onMove);
                        window.addEventListener('pointerup', onUp);
                      }}
                      className="absolute w-10 h-10 -ml-5 -mt-5 rounded-full border-2 flex items-center justify-center text-[10px] font-bold text-white cursor-grab active:cursor-grabbing"
                      style={{
                        left: `${xPct}%`,
                        top: `${yPct}%`,
                        borderColor: '#6C9BFF',
                        background: 'rgba(108,155,255,0.22)',
                      }}
                      title="اسحب الدايرة للمكان الفاضي"
                    >
                      {!isPreviewing ? 'تاريخ' : ''}
                    </div>
                  </div>
                  <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    <span>اسحب الدايرة للمكان الفاضي (ثابت فوق الزوم)</span>
                    <span className="font-mono">X:{xPct}% Y:{yPct}%</span>
                  </div>
                </div>

                {/* Details & actions */}
                <div className="space-y-3 min-w-0">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      <label className="inline-flex items-center gap-1.5 font-bold text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          checked={it.enabled}
                          onChange={(e) => setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, enabled: e.target.checked } : x)))}
                        />
                        مشهد #{it.sceneId}
                      </label>
                      <span className="text-[11px] px-2 py-0.5 rounded-md font-semibold" style={{ background: 'rgba(108,155,255,0.16)', color: 'var(--accent)' }}>
                        تاريخ بأيقونة
                      </span>
                      {it.triggerMatchStatus === 'exact' && (
                        <span className="text-[11px] px-2 py-0.5 rounded-md font-semibold text-emerald-300" style={{ background: 'rgba(87,211,155,0.14)' }}>دقيق ✓</span>
                      )}
                      {it.triggerMatchStatus === 'spoken_words' && (
                        <span className="text-[11px] px-2 py-0.5 rounded-md font-semibold text-emerald-300" style={{ background: 'rgba(87,211,155,0.14)' }}>منطوق بالحروف ✓</span>
                      )}
                      {it.triggerMatchStatus === 'manual' && (
                        <span className="text-[11px] px-2 py-0.5 rounded-md border" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}>توقيت يدوي</span>
                      )}
                      {it.triggerMatchStatus === 'not_found' && (
                        <span className="text-[11px] px-2 py-0.5 rounded-md font-semibold text-amber-300" style={{ background: 'rgba(244,184,96,0.16)' }}>⚠ لم أجد الكلمة — حدد التوقيت يدوياً</span>
                      )}
                      {isApproved && (
                        <span className="text-[11px] px-2 py-0.5 rounded-md font-semibold text-emerald-300" style={{ background: 'rgba(87,211,155,0.16)' }}>مثبّت ✓</span>
                      )}
                    </div>
                    <button onClick={() => handleDelete(it)} className="p-1.5 rounded-lg border text-xs cursor-pointer text-red-300" style={{ borderColor: 'var(--border)' }} title="حذف">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="p-2.5 rounded-lg border text-xs leading-relaxed" dir="auto" style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}>
                    {it.sentence}
                  </div>
                  {it.timingWarning && (
                    <div className="p-2.5 rounded-lg border text-xs text-amber-300" style={{ background: 'rgba(244,184,96,0.12)', borderColor: 'rgba(244,184,96,0.4)' }}>
                      ⚠ {it.timingWarning}
                    </div>
                  )}

                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                    <label className="text-[11px] space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>نص التاريخ</span>
                      <input
                        value={it.dateText}
                        onChange={(e) => setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, dateText: e.target.value, status: x.status === 'approved' ? 'suggested' : x.status } : x)))}
                        className="w-full h-8 px-2 rounded-lg border text-xs"
                        style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                      />
                    </label>
                    <label className="text-[11px] space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>عنوان تحته</span>
                      <input
                        value={it.labelText}
                        onChange={(e) => setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, labelText: e.target.value } : x)))}
                        className="w-full h-8 px-2 rounded-lg border text-xs"
                        style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                      />
                    </label>
                    <label className="text-[11px] space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>الكلمة المطابقة</span>
                      <input
                        value={it.wordTrigger}
                        onChange={(e) => setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, wordTrigger: e.target.value } : x)))}
                        className="w-full h-8 px-2 rounded-lg border text-xs"
                        style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                      />
                    </label>
                    <label className="text-[11px] space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>وقت الظهور (ث)</span>
                      <input
                        type="number"
                        step="0.1"
                        min={0}
                        value={it.startOffsetSec}
                        onChange={(e) => {
                          const win = enforceTimingWindow(Number(e.target.value || 0), it.sceneDuration, it.durationSec);
                          setItems((prev) =>
                            prev.map((x) =>
                              x.id === it.id
                                ? { ...x, startOffsetSec: win.startOffsetSec, durationSec: win.durationSec, timingAdjusted: win.timingAdjusted, timingWarning: win.timingWarning, triggerMatchStatus: 'manual' }
                                : x
                            )
                          );
                        }}
                        className="w-full h-8 px-2 rounded-lg border text-xs font-mono"
                        style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                      />
                    </label>
                    <label className="text-[11px] space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>المدة (أقل شي 2ث)</span>
                      <input
                        type="number"
                        step="0.1"
                        min={0.5}
                        max={6}
                        value={it.durationSec}
                        onChange={(e) => {
                          const win = enforceTimingWindow(it.startOffsetSec, it.sceneDuration, Number(e.target.value || 2));
                          setItems((prev) =>
                            prev.map((x) =>
                              x.id === it.id
                                ? { ...x, startOffsetSec: win.startOffsetSec, durationSec: win.durationSec, timingAdjusted: win.timingAdjusted, timingWarning: win.timingWarning }
                                : x
                            )
                          );
                        }}
                        className="w-full h-8 px-2 rounded-lg border text-xs font-mono"
                        style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                      />
                    </label>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap pt-1">
                    <button
                      onClick={() => renderTargets(it.id)}
                      className="px-3.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer"
                      style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                    >
                      تركيب / إعادة تركيب
                    </button>
                    <button
                      onClick={() => handleApprove(it)}
                      disabled={isApproved}
                      className="px-4 py-1.5 rounded-lg font-semibold text-xs inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                    >
                      <Check className="w-3.5 h-3.5" />
                      {isApproved ? 'تمت الموافقة والتثبيت ✓' : 'موافقة وتثبيت'}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="p-8 rounded-xl border text-center text-sm" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}>
          اضغط <strong>«فحص المشاهد»</strong> لاقتراح مشهد تاريخ تلقائياً، أو اضغط <strong>«+ إضافة مشهد يدوياً»</strong> لتجربة قالب التاريخ على أي مشهد.
        </div>
      )}
    </div>
  );
};
