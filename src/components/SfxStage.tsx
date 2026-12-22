import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Plus,
  Search,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  ActiveSfxPlaybackEngine,
  startWebAudioSfxMix,
} from '../utils/sfxAudioEngine';
import {
  aiAutoPlanWithFallback,
  suggestSfxNamesWithFallback,
  testAiConnectionWithFallback,
} from '../utils/aiClient';
import {
  addSfxBatchFiles,
  clampSfxPlan,
  deleteSfxItemIDB,
  getSfxBlobIDB,
  HARD_MAX_SFX_PCT,
  listAllSfxMeta,
  loadSfxAiSettings,
  renameSfxItemIDB,
  saveSfxAiSettings,
  SfxAiSettings,
  SfxLibraryItem,
  SfxPlacement,
  SfxPlan,
} from '../utils/sfxStore';

export interface SfxStageSegment {
  id: number;
  text: string;
  start: number;
  end: number;
  sceneType: 'image' | 'video';
  sceneFile: string;
  color: string;
}

export interface SfxStageMotion {
  type: 'zoom_in' | 'zoom_out' | 'left' | 'right' | 'snap_zoom';
  x: number;
  y: number;
  strength: number;
  ease: boolean;
  duration?: number;
}

interface SfxStageProps {
  segments: SfxStageSegment[];
  assignments: Record<number, SfxStageMotion>;
  globalStrength: number;
  audioDuration: number;
  audioBuffer: AudioBuffer | null;
  sfxPlan: SfxPlan;
  setSfxPlan: React.Dispatch<React.SetStateAction<SfxPlan>>;
  onBackMotion: () => void;
  onProceedExport: () => void;
}

const PAGE_SIZE = 40;

function fmtSec(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${rem}`;
}

function computeSceneTransformAt(
  cfg: SfxStageMotion | undefined,
  globalStrength: number,
  localTime: number,
  dur: number
): { transform: string; transformOrigin: string } {
  if (!cfg) return { transform: 'scale(1)', transformOrigin: '50% 50%' };
  const p = dur > 0 ? Math.max(0, Math.min(1, localTime / dur)) : 0;
  const fx = Math.max(0, Math.min(1, cfg.x ?? 0.5));
  const fy = Math.max(0, Math.min(1, cfg.y ?? 0.5));
  const strength = Math.max(5, Math.min(45, cfg.strength ?? globalStrength)) / 100;
  const maxScale = cfg.type === 'snap_zoom' ? 1 + Math.min(0.85, strength * 2.2) : 1 + Math.min(0.6, strength * 1.6);
  const smoothstep = (t: number) => t * t * (3 - 2 * t);
  const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
  const eased = cfg.ease === false ? p : smoothstep(p);
  let s = 1;
  let tx = 0;

  if (cfg.type === 'snap_zoom') {
    const snapRatio = Math.min(0.4, 0.55 / Math.max(0.5, dur));
    const e = p <= snapRatio ? 0.92 * easeOut(p / snapRatio) : 0.92 + 0.08 * smoothstep((p - snapRatio) / Math.max(0.01, 1 - snapRatio));
    s = 1 + (maxScale - 1) * e;
  } else if (cfg.type === 'zoom_in') {
    s = 1 + (maxScale - 1) * eased;
  } else if (cfg.type === 'zoom_out') {
    s = maxScale - (maxScale - 1) * eased;
  } else if (cfg.type === 'left') {
    s = 1.18;
    tx = (0.5 - eased) * 10;
  } else {
    s = 1.18;
    tx = (-0.5 + eased) * 10;
  }

  return {
    transform: `translate3d(${tx.toFixed(2)}%, 0, 0) scale(${s.toFixed(4)})`,
    transformOrigin: `${(fx * 100).toFixed(1)}% ${(fy * 100).toFixed(1)}%`,
  };
}

export const SfxStage: React.FC<SfxStageProps> = ({
  segments,
  assignments,
  globalStrength,
  audioDuration,
  audioBuffer,
  sfxPlan,
  setSfxPlan,
  onBackMotion,
  onProceedExport,
}) => {
  const totalDur = useMemo(() => {
    const segEnd = segments.length ? Math.max(...segments.map((s) => s.end)) : 0;
    return Math.max(1, audioDuration || segEnd || 10);
  }, [segments, audioDuration]);

  // Library state (IndexedDB)
  const [library, setLibrary] = useState<SfxLibraryItem[]>([]);
  const [libSearch, setLibSearch] = useState('');
  const [libPage, setLibPage] = useState(0);
  const [uploadNotice, setUploadNotice] = useState('');
  const [auditionId, setAuditionId] = useState<string | null>(null);
  const auditionAudioRef = useRef<HTMLAudioElement | null>(null);

  // Playback & fullscreen preview
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [selectedPlacementId, setSelectedPlacementId] = useState<string | null>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const engineRef = useRef<ActiveSfxPlaybackEngine | null>(null);
  const rafRef = useRef<number | null>(null);
  const trackSfxRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const previewBoxRef = useRef<HTMLDivElement | null>(null);

  // AI settings & status
  const [aiSettings, setAiSettings] = useState<SfxAiSettings>(() => loadSfxAiSettings());
  const [editingAiKey, setEditingAiKey] = useState(false);
  const [showAiKey, setShowAiKey] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStatusMsg, setAiStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [aiWarnings, setAiWarnings] = useState<string[]>([]);

  useEffect(() => {
    listAllSfxMeta().then(setLibrary);
    return () => {
      stopPlayback();
      if (auditionAudioRef.current) {
        auditionAudioRef.current.pause();
        auditionAudioRef.current = null;
      }
    };
  }, []);

  const stopPlayback = () => {
    setIsPlaying(false);
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (engineRef.current) {
      engineRef.current.stop();
      engineRef.current = null;
    }
  };

  const startPlayback = async (fromSec = playheadSec) => {
    stopPlayback();
    const startFrom = fromSec >= totalDur - 0.1 ? 0 : fromSec;
    setPlayheadSec(startFrom);
    setIsPlaying(true);

    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (Ctx) {
      if (!audioCtxRef.current) audioCtxRef.current = new Ctx();
      engineRef.current = await startWebAudioSfxMix({
        audioCtx: audioCtxRef.current,
        startSec: startFrom,
        plan: sfxPlan,
        speechWindows: segments.map((s) => ({ start: s.start, end: s.end })),
        narrationBuffer: audioBuffer,
      });
    }

    const startWall = performance.now();
    const tick = (now: number) => {
      const nextT = startFrom + (now - startWall) / 1000;
      if (nextT >= totalDur) {
        setPlayheadSec(totalDur);
        stopPlayback();
        return;
      }
      setPlayheadSec(nextT);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const toggleFullscreen = async () => {
    const next = !isFullscreen;
    setIsFullscreen(next);
    if (next && previewBoxRef.current?.requestFullscreen) {
      try {
        await previewBoxRef.current.requestFullscreen();
      } catch {
        // CSS inset-0 fullscreen fallback works inside sandbox iframes cleanly
      }
    } else if (!next && document.fullscreenElement && document.exitFullscreen) {
      try {
        await document.exitFullscreen();
      } catch {
        // ignore
      }
    }
  };

  const filteredLibrary = useMemo(() => {
    const q = libSearch.trim().toLowerCase();
    if (!q) return library;
    return library.filter(
      (it) => it.name.toLowerCase().includes(q) || it.filename.toLowerCase().includes(q)
    );
  }, [library, libSearch]);

  const totalPages = Math.max(1, Math.ceil(filteredLibrary.length / PAGE_SIZE));
  const safePage = Math.min(libPage, totalPages - 1);
  const pageItems = filteredLibrary.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const activeSegment = useMemo(() => {
    return (
      segments.find((s) => playheadSec >= s.start && playheadSec <= s.end) ||
      segments[segments.length - 1] ||
      null
    );
  }, [segments, playheadSec]);

  const activeMotionStyle = useMemo(() => {
    if (!activeSegment || activeSegment.sceneType !== 'image') {
      return { transform: 'scale(1)', transformOrigin: '50% 50%' };
    }
    const localT = Math.max(0, playheadSec - activeSegment.start);
    const segDur = Math.max(0.5, activeSegment.end - activeSegment.start);
    return computeSceneTransformAt(assignments[activeSegment.id], globalStrength, localT, segDur);
  }, [activeSegment, assignments, globalStrength, playheadSec]);

  const activeSfxNow = useMemo(() => {
    return sfxPlan.placements.filter(
      (pl) => playheadSec >= pl.timeSec && playheadSec <= pl.timeSec + Math.max(0.5, pl.duration || 1.5)
    );
  }, [sfxPlan.placements, playheadSec]);

  const selectedPlacement = useMemo(
    () => sfxPlan.placements.find((pl) => pl.id === selectedPlacementId) || null,
    [sfxPlan.placements, selectedPlacementId]
  );

  const handleBatchUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    setUploadNotice(`جاري استيراد ${files.length} ملف صوتي...`);
    const added = await addSfxBatchFiles(files, (done, tot) => {
      setUploadNotice(`تم استيراد ${done} من ${tot} مؤثر...`);
    });
    const refreshed = await listAllSfxMeta();
    setLibrary(refreshed);
    setLibPage(0);
    setUploadNotice(`تمت إضافة ${added.length} مؤثر وحفظها على الجهاز ✓`);
    e.target.value = '';
  };

  const handleAudition = async (item: SfxLibraryItem) => {
    if (auditionAudioRef.current) {
      auditionAudioRef.current.pause();
      auditionAudioRef.current = null;
    }
    if (auditionId === item.id) {
      setAuditionId(null);
      return;
    }
    const blob = await getSfxBlobIDB(item.id);
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    auditionAudioRef.current = audio;
    setAuditionId(item.id);
    audio.onended = () => {
      URL.revokeObjectURL(url);
      setAuditionId(null);
    };
    audio.play().catch(() => setAuditionId(null));
  };

  const handleInsertAtPlayhead = (item: SfxLibraryItem) => {
    const pl: SfxPlacement = {
      id: `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      sfxId: item.id,
      sfxName: item.name,
      timeSec: Number(playheadSec.toFixed(2)),
      duration: item.duration || 1.5,
      volumePct: Math.min(sfxPlan.maxSfxPct, 25),
      reason: 'إضافة يدوية',
    };
    setSfxPlan((prev) =>
      clampSfxPlan({
        ...prev,
        placements: [...prev.placements, pl].sort((a, b) => a.timeSec - b.timeSec),
      })
    );
    setSelectedPlacementId(pl.id);
  };

  const handleTestAiConnection = async () => {
    saveSfxAiSettings(aiSettings);
    setAiBusy(true);
    setAiStatusMsg(null);
    try {
      const data = await testAiConnectionWithFallback({
        apiKey: aiSettings.apiKey,
        model: aiSettings.model,
      });
      if (!data.ok) {
        const next = { ...aiSettings, connected: false };
        setAiSettings(next);
        saveSfxAiSettings(next);
        setAiStatusMsg({ ok: false, text: data.error || 'فشل الاتصال بالذكاء الاصطناعي.' });
      } else {
        const next = { ...aiSettings, connected: true };
        setAiSettings(next);
        saveSfxAiSettings(next);
        setAiStatusMsg({ ok: true, text: data.message || 'تم الاتصال بنجاح ✓' });
      }
    } catch {
      setAiStatusMsg({ ok: false, text: 'تعذر الوصول للخدمة لاختبار الاتصال.' });
    } finally {
      setAiBusy(false);
    }
  };

  const handleAiSuggestNames = async () => {
    if (!pageItems.length) return;
    setAiBusy(true);
    setAiStatusMsg(null);
    try {
      const data = await suggestSfxNamesWithFallback({
        apiKey: aiSettings.apiKey,
        model: aiSettings.model,
        items: pageItems.map((it) => ({ id: it.id, filename: it.filename, name: it.name })),
      });
      if (!data.ok) {
        setAiStatusMsg({ ok: false, text: data.error || 'تعذر اقتراح الأسماء.' });
        return;
      }
      const sugg = (data.suggestions || {}) as Record<string, string>;
      for (const [id, newName] of Object.entries(sugg)) {
        await renameSfxItemIDB(id, newName);
      }
      setLibrary(await listAllSfxMeta());
      setAiStatusMsg({
        ok: true,
        text: `تم تحديث ${Object.keys(sugg).length} اسماً باقتراح الذكاء الاصطناعي ✓`,
      });
    } catch {
      setAiStatusMsg({ ok: false, text: 'حدث خطأ أثناء الاتصال بخدمة اقتراح الأسماء.' });
    } finally {
      setAiBusy(false);
    }
  };

  const handleAiAutoPlan = async () => {
    setAiBusy(true);
    setAiWarnings([]);
    setAiStatusMsg(null);
    try {
      const data = await aiAutoPlanWithFallback({
        apiKey: aiSettings.apiKey,
        model: aiSettings.model,
        audioDuration: totalDur,
        maxSfxPct: sfxPlan.maxSfxPct,
        segments: segments.map((s) => ({ id: s.id, start: s.start, end: s.end, text: s.text })),
        libraryItems: library.slice(0, 350).map((it) => ({ id: it.id, name: it.name, duration: it.duration })),
      });
      if (!data.ok) {
        setAiStatusMsg({ ok: false, text: data.error || 'تعذر توزيع المؤثرات.' });
        return;
      }
      const nextAiPlacements = ((data.placements || []) as SfxPlacement[]).map((p) => ({
        ...p,
        source: p.source || ('ai' as const),
      }));
      const keptMotion = sfxPlan.placements.filter((p) => p.source === 'motion_graphics' || p.locked);
      const merged = [...keptMotion, ...nextAiPlacements].sort((a, b) => a.timeSec - b.timeSec);
      setSfxPlan((prev) => clampSfxPlan({ ...prev, placements: merged }));
      setSelectedPlacementId(merged[0]?.id || null);
      setAiWarnings(Array.isArray(data.ignoredWarnings) ? data.ignoredWarnings : []);
      setAiStatusMsg({
        ok: true,
        text: keptMotion.length
          ? `تم توزيع ${merged.length} مؤثر (مع حماية ${keptMotion.length} من الموشن 🔒)`
          : `تم توزيع ${merged.length} مؤثر بالذكاء الاصطناعي ✓`,
      });
    } catch {
      setAiStatusMsg({ ok: false, text: 'تعذر إكمال التوزيع الذكي للمؤثرات.' });
    } finally {
      setAiBusy(false);
    }
  };

  const tickStep = totalDur <= 25 ? 2 : totalDur <= 90 ? 5 : 15;
  const ticks: number[] = [];
  for (let t = 0; t <= totalDur; t += tickStep) ticks.push(t);
  const canvasPxWidth = Math.max(760, Math.round(totalDur * 46));

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold">
            6. استوديو المؤثرات الصوتية ({sfxPlan.placements.length} مؤثر على الخط الزمني)
          </h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
            معاينة كاملة مع صوت الراوي والمؤثرات قبل الرندر، وتايم لاين متعدد المسارات مع خفض تلقائي لحماية وضوح الصوت.
          </p>
        </div>
        <div className="flex items-center gap-2.5 flex-wrap w-full sm:w-auto">
          <button
            onClick={() => {
              stopPlayback();
              onBackMotion();
            }}
            className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial px-4 py-2.5 sm:py-2 rounded-xl border text-sm font-medium cursor-pointer"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
          >
            → الموشن
          </button>
          <button
            onClick={() => {
              stopPlayback();
              onProceedExport();
            }}
            className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial px-6 py-2.5 rounded-xl font-semibold cursor-pointer"
            style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
          >
            المتابعة إلى الرندر والتصدير ←
          </button>
        </div>
      </div>

      {/* Top Row: Synchronized Live Preview (with Fullscreen) + Audio Safety Controls */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div
          ref={previewBoxRef}
          className={
            isFullscreen
              ? 'fixed inset-0 z-50 bg-[#05070B] p-5 flex flex-col gap-3'
              : 'lg:col-span-7 rounded-2xl border p-3.5 bg-[#08090C] flex flex-col gap-3'
          }
          style={!isFullscreen ? { borderColor: 'var(--border)' } : undefined}
        >
          <div
            className={`relative w-full rounded-xl overflow-hidden flex items-center justify-center bg-black ${
              isFullscreen ? 'flex-1' : 'aspect-video max-h-[42vh]'
            }`}
          >
            {activeSegment && (
              <div
                className="w-full h-full flex flex-col items-center justify-center text-white font-bold text-2xl will-change-transform"
                style={{
                  background: activeSegment.color,
                  ...activeMotionStyle,
                }}
              >
                <span>مشهد #{activeSegment.id}</span>
                <span className="text-xs font-normal text-white/75 mt-1">{activeSegment.sceneFile}</span>
              </div>
            )}

            <div className="absolute top-2.5 right-2.5 flex items-center gap-2 flex-wrap">
              <span className="px-2.5 py-1 rounded-md bg-black/75 border border-white/15 text-white text-xs font-semibold tabular-nums">
                {activeSegment ? `مشهد #${activeSegment.id}` : 'معاينة'}
              </span>
              {activeSfxNow.length > 0 && (
                <span
                  className="px-2.5 py-1 rounded-md bg-black/80 border text-xs font-semibold"
                  style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                >
                  🔊 {activeSfxNow.map((x) => x.sfxName).join(' + ')}
                </span>
              )}
            </div>

            {activeSegment && (
              <div className="absolute bottom-3 left-4 right-4 px-3 py-2 rounded-lg bg-black/75 text-white text-xs sm:text-sm text-center pointer-events-none">
                {activeSegment.text}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap text-slate-200">
            <div className="flex items-center gap-2 flex-wrap">
              <button
                onClick={() => (isPlaying ? stopPlayback() : startPlayback(playheadSec))}
                className="min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3.5 sm:py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
              >
                {isPlaying ? <Pause className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> : <Play className="w-4 h-4 sm:w-3.5 sm:h-3.5" />}
                {isPlaying ? 'إيقاف مؤقت' : 'تشغيل المعاينة'}
              </button>
              <button
                onClick={() => {
                  stopPlayback();
                  setPlayheadSec(0);
                }}
                className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-lg border border-white/15 bg-white/5 text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                من البداية
              </button>
              <span className="font-mono text-xs tabular-nums text-slate-300">
                {fmtSec(playheadSec)} / {fmtSec(totalDur)}
              </span>
            </div>

            <button
              onClick={toggleFullscreen}
              className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-lg border border-white/15 bg-white/10 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {isFullscreen ? <Minimize2 className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> : <Maximize2 className="w-4 h-4 sm:w-3.5 sm:h-3.5" />}
              {isFullscreen ? 'خروج من ملء الشاشة' : 'ملء الشاشة'}
            </button>
          </div>
        </div>

        <div
          className="lg:col-span-5 rounded-2xl border p-4 flex flex-col justify-between gap-4"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold text-sm">
              <Volume2 className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              حماية وضوح صوت الراوي
            </div>
            <span
              className="px-2.5 py-0.5 rounded-md text-xs font-bold border"
              style={{ borderColor: 'var(--success-text)', color: 'var(--success-text)' }}
            >
              السقف: {sfxPlan.maxSfxPct}%
            </span>
          </div>

          <div className="space-y-3 text-xs">
            <label className="flex items-center justify-between gap-3">
              <span className="shrink-0">مستوى المؤثرات كلها:</span>
              <input
                type="range"
                min={0}
                max={100}
                value={sfxPlan.masterSfxPct}
                onChange={(e) =>
                  setSfxPlan((prev) => clampSfxPlan({ ...prev, masterSfxPct: Number(e.target.value) }))
                }
                className="flex-1"
              />
              <span className="font-mono tabular-nums w-10 text-left">{sfxPlan.masterSfxPct}%</span>
            </label>

            <label className="flex items-center justify-between gap-3">
              <span className="shrink-0">الحد الأقصى (≤ 45%):</span>
              <input
                type="range"
                min={10}
                max={HARD_MAX_SFX_PCT}
                value={sfxPlan.maxSfxPct}
                onChange={(e) =>
                  setSfxPlan((prev) => clampSfxPlan({ ...prev, maxSfxPct: Number(e.target.value) }))
                }
                className="flex-1"
              />
              <span className="font-mono tabular-nums w-10 text-left">{sfxPlan.maxSfxPct}%</span>
            </label>

            <label className="flex items-center gap-2 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={sfxPlan.duckingEnabled}
                onChange={(e) =>
                  setSfxPlan((prev) => clampSfxPlan({ ...prev, duckingEnabled: e.target.checked }))
                }
              />
              <span className="font-semibold">خفض تلقائي للمؤثرات وقت كلام الراوي (Auto-Ducking)</span>
            </label>
          </div>

          <div className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            تُطبَّق هذه الحدود على المعاينة والتصدير معاً؛ ولا يستطيع الذكاء الاصطناعي تخطي سقف{' '}
            <span className="font-mono">{sfxPlan.maxSfxPct}%</span> مقارنة بالراوي.
          </div>
        </div>
      </div>

      {/* CapCut-Style 3-Track Timeline */}
      <div
        className="rounded-2xl border p-4 space-y-3"
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <h2 className="font-bold text-base">التايم لاين متعدد المسارات</h2>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              انقر على المسطرة للانتقال، واسحب أي مؤثر أفقياً على المسار الثالث لتحريكه يدوياً.
            </p>
          </div>
          {sfxPlan.placements.length > 0 && (
            <button
              onClick={() => {
                setSfxPlan((prev) => ({
                  ...prev,
                  placements: prev.placements.filter((p) => p.source === 'motion_graphics' || p.locked),
                }));
                setSelectedPlacementId(null);
              }}
              className="px-3 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer"
              style={{ borderColor: 'var(--danger-text)', color: 'var(--danger-text)' }}
            >
              مسح كل المؤثرات
            </button>
          )}
        </div>

        <div
          className="overflow-x-auto rounded-xl border p-2.5"
          style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
          dir="ltr"
        >
          <div className="relative space-y-2 select-none" style={{ width: `${canvasPxWidth}px` }}>
            {/* Playhead */}
            <div
              className="absolute top-0 bottom-0 w-0.5 z-20 pointer-events-none"
              style={{
                left: `${((playheadSec / totalDur) * 100).toFixed(3)}%`,
                background: '#4C8DFF',
              }}
            >
              <div
                className="w-3 h-3 rounded-full -ml-[5px] -mt-0.5 border-2 border-white"
                style={{ background: '#4C8DFF' }}
              />
            </div>

            {/* Ruler */}
            <div
              ref={rulerRef}
              onClick={(e) => {
                if (!rulerRef.current) return;
                const rect = rulerRef.current.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                const nextT = ratio * totalDur;
                if (isPlaying) startPlayback(nextT);
                else setPlayheadSec(nextT);
              }}
              className="relative h-5 border-b text-[11px] font-mono cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
            >
              {ticks.map((t) => (
                <span
                  key={t}
                  className="absolute top-0 bottom-0 border-l pl-1"
                  style={{ left: `${((t / totalDur) * 100).toFixed(3)}%`, borderColor: 'var(--border)' }}
                >
                  {t}s
                </span>
              ))}
            </div>

            {/* Track 1: Ordered Scenes */}
            <div
              className="relative h-11 rounded-lg border overflow-hidden"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            >
              <span className="sticky left-0 z-10 inline-flex items-center h-full px-2 bg-black/65 text-white text-[11px] font-bold">
                1. المشاهد
              </span>
              {segments.map((s) => {
                const dur = Math.max(0.2, s.end - s.start);
                const anim = assignments[s.id];
                return (
                  <div
                    key={s.id}
                    onClick={() => setPlayheadSec(s.start)}
                    className="absolute top-1 bottom-1 rounded border px-1.5 flex items-center justify-between text-[11px] cursor-pointer overflow-hidden whitespace-nowrap"
                    style={{
                      left: `${((s.start / totalDur) * 100).toFixed(3)}%`,
                      width: `${Math.max(2, (dur / totalDur) * 100).toFixed(3)}%`,
                      background: 'var(--bg-raised)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <span className="font-semibold">#{s.id} {anim ? '✨' : ''}</span>
                    <span className="font-mono text-[10px] opacity-75">{dur.toFixed(1)}s</span>
                  </div>
                );
              })}
            </div>

            {/* Track 2: Narration Audio */}
            <div
              className="relative h-11 rounded-lg border overflow-hidden"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            >
              <span className="sticky left-0 z-10 inline-flex items-center h-full px-2 bg-black/65 text-white text-[11px] font-bold">
                2. صوت الراوي
              </span>
              {segments.map((s) => {
                const dur = Math.max(0.2, s.end - s.start);
                return (
                  <div
                    key={s.id}
                    onClick={() => setPlayheadSec(s.start)}
                    className="absolute top-1 bottom-1 rounded border px-1.5 flex items-center gap-1 text-[11px] cursor-pointer overflow-hidden whitespace-nowrap"
                    style={{
                      left: `${((s.start / totalDur) * 100).toFixed(3)}%`,
                      width: `${Math.max(2, (dur / totalDur) * 100).toFixed(3)}%`,
                      background: 'rgba(87,211,155,0.14)',
                      borderColor: 'var(--success-text)',
                      color: 'var(--success-text)',
                    }}
                  >
                    <span>🎙️ {s.id}</span>
                    <span className="truncate">{s.text}</span>
                  </div>
                );
              })}
            </div>

            {/* Track 3: Sound Effects (Draggable) */}
            <div
              ref={trackSfxRef}
              className="relative h-11 rounded-lg border overflow-hidden"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            >
              <span className="sticky left-0 z-10 inline-flex items-center h-full px-2 bg-black/65 text-white text-[11px] font-bold">
                3. المؤثرات
              </span>
              {sfxPlan.placements.map((pl) => {
                const dur = Math.max(0.5, pl.duration || 1.5);
                const selected = pl.id === selectedPlacementId;
                return (
                  <div
                    key={pl.id}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      setSelectedPlacementId(pl.id);
                      const trackEl = trackSfxRef.current;
                      if (!trackEl) return;
                      const startX = e.clientX;
                      const origT = pl.timeSec;
                      const rect = trackEl.getBoundingClientRect();
                      const onMove = (mv: PointerEvent) => {
                        const dx = mv.clientX - startX;
                        const dt = (dx / Math.max(1, rect.width)) * totalDur;
                        const nextT = Math.max(0, Math.min(Math.max(0, totalDur - 0.1), origT + dt));
                        setSfxPlan((prev) => ({
                          ...prev,
                          placements: prev.placements.map((x) =>
                            x.id === pl.id ? { ...x, timeSec: Number(nextT.toFixed(2)) } : x
                          ),
                        }));
                      };
                      const onUp = () => {
                        window.removeEventListener('pointermove', onMove);
                        window.removeEventListener('pointerup', onUp);
                      };
                      window.addEventListener('pointermove', onMove);
                      window.addEventListener('pointerup', onUp);
                    }}
                    className="absolute top-1 bottom-1 rounded-md border-2 px-2 flex items-center justify-between gap-2 text-[11px] font-semibold cursor-grab active:cursor-grabbing overflow-hidden whitespace-nowrap touch-none"
                    style={{
                      left: `${((pl.timeSec / totalDur) * 100).toFixed(3)}%`,
                      width: `${Math.max(4.5, (dur / totalDur) * 100).toFixed(3)}%`,
                      background: 'rgba(108,155,255,0.2)',
                      borderColor: selected ? '#4C8DFF' : 'var(--accent)',
                      boxShadow: selected ? '0 0 0 2px rgba(76,141,255,0.35)' : undefined,
                      touchAction: 'none',
                    }}
                  >
                    <span className="truncate">{pl.source === 'motion_graphics' || pl.locked ? '🔒' : '🔊'} {pl.sfxName}</span>
                    <span className="font-mono text-[10px]">{pl.volumePct}%</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {selectedPlacement ? (
          <div
            className="p-3 rounded-xl border flex items-center justify-between gap-3 flex-wrap text-xs"
            style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-center gap-2 flex-wrap">
              <strong>المؤثر المحدد: {selectedPlacement.sfxName}</strong>
              {(selectedPlacement.source === 'motion_graphics' || selectedPlacement.locked) && (
                <span className="px-2 py-0.5 rounded-md font-semibold text-[11px]" style={{ background: 'rgba(108,155,255,0.18)', color: 'var(--accent)' }}>
                  🔒 من الموشن
                </span>
              )}
              <span className="font-mono">{selectedPlacement.timeSec.toFixed(2)}s</span>
              {selectedPlacement.reason && (
                <span style={{ color: 'var(--text-muted)' }}>({selectedPlacement.reason})</span>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
              <button
                onClick={() =>
                  setSfxPlan((prev) => ({
                    ...prev,
                    placements: prev.placements.map((x) =>
                      x.id === selectedPlacement.id
                        ? { ...x, timeSec: Math.max(0, Number((x.timeSec - 0.25).toFixed(2))) }
                        : x
                    ),
                  }))
                }
                className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-2.5 sm:py-1 rounded-lg border cursor-pointer"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                -0.25ث
              </button>
              <button
                onClick={() =>
                  setSfxPlan((prev) => ({
                    ...prev,
                    placements: prev.placements.map((x) =>
                      x.id === selectedPlacement.id
                        ? { ...x, timeSec: Math.min(totalDur, Number((x.timeSec + 0.25).toFixed(2))) }
                        : x
                    ),
                  }))
                }
                className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-2.5 sm:py-1 rounded-lg border cursor-pointer"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                +0.25ث
              </button>
              <label className="flex items-center gap-2 flex-1 sm:flex-initial min-w-[180px]">
                <span className="shrink-0">صوت المؤثر:</span>
                <input
                  type="range"
                  min={1}
                  max={sfxPlan.maxSfxPct}
                  value={Math.min(sfxPlan.maxSfxPct, selectedPlacement.volumePct)}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setSfxPlan((prev) =>
                      clampSfxPlan({
                        ...prev,
                        placements: prev.placements.map((x) =>
                          x.id === selectedPlacement.id ? { ...x, volumePct: v } : x
                        ),
                      })
                    );
                  }}
                  className="flex-1"
                />
                <span className="font-mono tabular-nums">{selectedPlacement.volumePct}%</span>
              </label>
              {selectedPlacement.source === 'motion_graphics' || selectedPlacement.locked ? (
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  محمي — لإزالته احذفه من مرحلة الموشن
                </span>
              ) : (
                <button
                  onClick={() => {
                    setSfxPlan((prev) => ({
                      ...prev,
                      placements: prev.placements.filter((x) => x.id !== selectedPlacement.id),
                    }));
                    setSelectedPlacementId(null);
                  }}
                  className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-2.5 sm:py-1 rounded-lg border text-red-400 cursor-pointer inline-flex items-center gap-1"
                  style={{ borderColor: 'var(--danger-text)' }}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  حذف
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
            انقر على أي مؤثر في المسار الثالث لتعديل مستواه أو تحريكه أو حذفه، أو أضف مؤثراً من المكتبة عند مؤشر التشغيل.
          </div>
        )}
      </div>

      {/* Bottom Row: Persistent Device SFX Library + AI Settings & Auto-Place */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div
          className="lg:col-span-7 rounded-2xl border p-4 space-y-3"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h2 className="font-bold text-base">
                مكتبة المؤثرات ({library.length} ملف محفوظ على الجهاز)
              </h2>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                أضف دفعات كبيرة من الملفات دفعة واحدة (حتى 1,000–2,000 مؤثر)، وعدّل الاسم أو اسمع الصوت قبل إضافته.
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
              <label
                className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial justify-center px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
              >
                <Upload className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                + إضافة دفعة ملفات
                <input type="file" accept="audio/*" multiple className="hidden" onChange={handleBatchUpload} />
              </label>
              <button
                disabled={aiBusy || !pageItems.length}
                onClick={handleAiSuggestNames}
                className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial justify-center px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
              >
                <Sparkles className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                اقتراح أسماء بالـ AI
              </button>
            </div>
          </div>

          {uploadNotice && (
            <div className="text-xs font-semibold" style={{ color: 'var(--success-text)' }}>
              {uploadNotice}
            </div>
          )}

          <div className="relative">
            <Search className="w-4 h-4 absolute right-3 top-3.5 sm:top-2.5 opacity-60" />
            <input
              type="text"
              value={libSearch}
              onChange={(e) => {
                setLibSearch(e.target.value);
                setLibPage(0);
              }}
              placeholder="ابحث باسم المؤثر (رعد، موج، إنذار...)"
              className="w-full min-h-[44px] sm:min-h-0 pr-9 pl-3 py-2 rounded-lg border text-sm sm:text-xs"
              style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
            />
          </div>

          <div className="space-y-2 max-h-80 overflow-y-auto pl-1">
            {pageItems.length ? (
              pageItems.map((it) => (
                <div
                  key={it.id}
                  className="p-2.5 sm:p-2 rounded-xl border flex items-center justify-between gap-2 flex-wrap"
                  style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                >
                  <input
                    type="text"
                    defaultValue={it.name}
                    onBlur={async (e) => {
                      const nextName = e.target.value.trim();
                      if (nextName && nextName !== it.name) {
                        await renameSfxItemIDB(it.id, nextName);
                        setLibrary(await listAllSfxMeta());
                        setSfxPlan((prev) => ({
                          ...prev,
                          placements: prev.placements.map((pl) =>
                            pl.sfxId === it.id ? { ...pl, sfxName: nextName } : pl
                          ),
                        }));
                      }
                    }}
                    title={`الملف الأصلي: ${it.filename}`}
                    className="flex-1 min-w-[140px] min-h-[42px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-md border text-sm sm:text-xs font-semibold"
                    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                  />
                  <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {it.duration.toFixed(1)}s
                  </span>
                  <button
                    onClick={() => handleAudition(it)}
                    className="min-h-[42px] min-w-[42px] sm:min-h-0 sm:min-w-0 px-3 py-1.5 sm:px-2 sm:py-1 rounded-md border text-xs cursor-pointer"
                    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                    title="استماع للمؤثر"
                  >
                    {auditionId === it.id ? '⏹' : '▶'}
                  </button>
                  <button
                    onClick={() => handleInsertAtPlayhead(it)}
                    className="min-h-[42px] sm:min-h-0 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-md text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                    style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                  >
                    <Plus className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                    عند {fmtSec(playheadSec)}
                  </button>
                  <button
                    onClick={async () => {
                      await deleteSfxItemIDB(it.id);
                      setLibrary(await listAllSfxMeta());
                      setSfxPlan((prev) => ({
                        ...prev,
                        placements: prev.placements.filter((pl) => pl.sfxId !== it.id),
                      }));
                    }}
                    className="min-h-[42px] min-w-[42px] sm:min-h-0 sm:min-w-0 px-2.5 py-1.5 sm:px-2 sm:py-1 rounded-md text-xs text-red-400 cursor-pointer"
                    title="حذف من المكتبة"
                  >
                    ✕
                  </button>
                </div>
              ))
            ) : (
              <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                المكتبة فارغة حالياً. اضغط «+ إضافة دفعة ملفات» لاختيار ملفات صوتية من جهازك.
              </div>
            )}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between text-xs pt-1">
              <button
                disabled={safePage <= 0}
                onClick={() => setLibPage((p) => Math.max(0, p - 1))}
                className="px-3 py-1 rounded-lg border disabled:opacity-40 cursor-pointer"
                style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
              >
                السابق
              </button>
              <span className="tabular-nums">
                صفحة {safePage + 1} من {totalPages} ({filteredLibrary.length} نتيجة)
              </span>
              <button
                disabled={safePage + 1 >= totalPages}
                onClick={() => setLibPage((p) => Math.min(totalPages - 1, p + 1))}
                className="px-3 py-1 rounded-lg border disabled:opacity-40 cursor-pointer"
                style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
              >
                التالي
              </button>
            </div>
          )}
        </div>

        {/* AI Settings & Auto-Place Card */}
        <div
          className="lg:col-span-5 rounded-2xl border p-4 space-y-3"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-bold text-base">مساعد الذكاء الاصطناعي (أونلاين فقط عند الطلب)</h2>
            <span
              className="inline-flex items-center gap-1.5 text-xs font-semibold"
              style={{ color: aiSettings.connected ? 'var(--success-text)' : 'var(--text-muted)' }}
            >
              {aiSettings.connected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
              {aiSettings.connected ? 'متصل' : 'غير مختبر'}
            </span>
          </div>

          <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            الأداة تعمل أوفلاين بالكامل. الـ AI يقرأ النص والتوقيت ويرسل أوامر منظمة فقط لاختيار أماكن المؤثرات المناسبة من مكتبتك.
          </p>

          <div className="space-y-2.5 text-xs">
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="font-semibold">مفتاح API (يُحفظ على جهازك)</label>
                {aiSettings.apiKey ? (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded border" style={{ borderColor: 'var(--success-text)', color: 'var(--success-text)' }}>
                    محفوظ بشكل دائم ✓
                  </span>
                ) : (
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>لا يوجد مفتاح محفوظ</span>
                )}
              </div>
              {aiSettings.apiKey && !editingAiKey ? (
                <div
                  dir="ltr"
                  className="h-9 px-3 rounded-lg border flex items-center justify-between gap-2"
                  style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                >
                  <span className="font-mono text-xs tracking-widest font-semibold truncate">
                    {aiSettings.apiKey.length <= 8 ? '••••••••' : `••••••••${aiSettings.apiKey.slice(-4)}`}
                  </span>
                  <div dir="rtl" className="inline-flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => setEditingAiKey(true)}
                      className="h-6 px-2.5 rounded border text-[11px] font-semibold cursor-pointer"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      تغيير
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = { ...aiSettings, apiKey: '', connected: false };
                        setAiSettings(next);
                        saveSfxAiSettings(next);
                        setEditingAiKey(false);
                      }}
                      className="h-6 px-2.5 rounded border text-[11px] font-semibold cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                    >
                      حذف
                    </button>
                  </div>
                </div>
              ) : (
                <div dir="ltr" className="flex items-center gap-1.5">
                  <input
                    type={showAiKey ? 'text' : 'password'}
                    value={aiSettings.apiKey}
                    onChange={(e) => {
                      const next = { ...aiSettings, apiKey: e.target.value };
                      setAiSettings(next);
                      saveSfxAiSettings(next);
                    }}
                    placeholder="أدخل مفتاح Gemini API (أو اتركه فارغاً لاستخدام مفتاح الخادم)"
                    className="flex-1 min-w-0 min-h-[38px] px-3 py-2 rounded-lg border text-xs font-mono"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowAiKey((v) => !v)}
                    className="h-[38px] px-2.5 rounded-lg border inline-flex items-center justify-center cursor-pointer shrink-0"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    title="إظهار أو إخفاء"
                  >
                    {showAiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  {aiSettings.apiKey && (
                    <button
                      type="button"
                      onClick={() => setEditingAiKey(false)}
                      className="h-[38px] px-2.5 rounded-lg border text-[11px] font-semibold cursor-pointer shrink-0"
                      style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      تم
                    </button>
                  )}
                </div>
              )}
            </div>

            <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              يتم اختيار أفضل نموذج مجاني متاح تلقائياً والتبديل للأخف عند الضغط بدون تدخل منك.
            </p>

            <div className="flex items-center gap-2 flex-wrap pt-1">
              <button
                disabled={aiBusy}
                onClick={handleTestAiConnection}
                className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial px-3.5 py-2 rounded-lg border font-semibold cursor-pointer disabled:opacity-50"
                style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
              >
                اختبار اتصال
              </button>
              <button
                disabled={aiBusy}
                onClick={handleAiAutoPlan}
                className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial justify-center px-4 py-2 rounded-lg font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
              >
                <Sparkles className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                {aiBusy ? 'جاري التنفيذ...' : 'توزيع المؤثرات بالـ AI'}
              </button>
            </div>

            {aiStatusMsg && (
              <div
                className="p-2.5 rounded-lg border text-xs"
                style={{
                  borderColor: aiStatusMsg.ok ? 'var(--success-text)' : 'var(--danger-text)',
                  color: aiStatusMsg.ok ? 'var(--success-text)' : 'var(--danger-text)',
                }}
              >
                {aiStatusMsg.text}
              </div>
            )}

            {aiWarnings.length > 0 && (
              <div
                className="p-2.5 rounded-lg border text-xs space-y-1"
                style={{ borderColor: 'var(--warning-text)', color: 'var(--warning-text)' }}
              >
                <div className="font-bold">تم تجاهل بعض الأوامر غير الصالحة بأمان:</div>
                <ul className="list-disc list-inside space-y-0.5">
                  {aiWarnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
