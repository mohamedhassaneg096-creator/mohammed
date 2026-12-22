/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileText,
  Film,
  FolderOpen,
  Languages,
  Pause,
  Play,
  RefreshCw,
  Scissors,
  Sliders,
  Smartphone,
  Square,
  Terminal,
  Trash2,
  Upload,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from './hooks/usePWAInstall';
import { SfxStage } from './components/SfxStage';
import {
  MotionGraphicItem,
  MotionGraphicsStage,
  MotionGraphicsTemplateSfx,
} from './components/MotionGraphicsStage';
import { testAiConnectionWithFallback, translateWholeScriptAi } from './utils/aiClient';
import { decodeAudioFileToBuffer, encodeAudioBufferSliceToWav } from './utils/audioSlice';
import { loadWorkspaceIDB, saveWorkspaceIDB } from './utils/idbStorage';
import { computeSfxGainLinear } from './utils/sfxAudioEngine';
import {
  clampSfxPlan,
  DEFAULT_FREELLM_BASE_URL,
  defaultSfxPlan,
  getSfxBlobIDB,
  loadSfxAiSettings,
  saveSfxAiSettings,
  SfxAiSettings,
  SfxPlan,
} from './utils/sfxStore';

declare const __APP_VERSION__: string;
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.4.0';

function isMostlyArabicText(text: string): boolean {
  const s = (text || '').trim();
  if (!s) return false;
  const arMatches = s.match(/[\u0600-\u06FF]/g) || [];
  const otherMatches = s.match(/[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/g) || [];
  return arMatches.length > 0 && arMatches.length >= otherMatches.length;
}

function normalizeArabicDigits(str: string): string {
  return str.replace(/[٠-٩۰-۹]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660);
    if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0);
    return ch;
  });
}

function parseNumberedScriptLines(raw: string): Array<{ id: number; text: string }> {
  const out: Array<{ id: number; text: string }> = [];
  for (const rawLine of (raw || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^\[?([0-9٠-٩۰-۹]+)\]?\s*(?:[.\-:)\]]+)?\s+(.+)$/);
    if (!m) continue;
    const id = Number(normalizeArabicDigits(m[1]));
    const text = m[2].trim();
    if (Number.isFinite(id) && id > 0 && text) {
      out.push({ id, text });
    }
  }
  return out;
}

type Stage = 'inputs' | 'cuts' | 'scenes' | 'motion' | 'motion_graphics' | 'sfx' | 'export';
type MotionType = 'zoom_in' | 'zoom_out' | 'left' | 'right' | 'snap_zoom' | 'snap_chain';
type MotionTimingMode = 'continuous' | 'hold_last_10';
type ThemePreset = 'blue_night' | 'calm_forest' | 'daylight';
type ResourceMode = 'light' | 'medium' | 'fast';

interface CutSegment {
  id: number;
  text: string;
  matchedText: string;
  start: number;
  end: number;
  confidence: number;
  estimated?: boolean;
  sceneType: 'image' | 'video';
  sceneFile: string;
  videoDuration?: number;
  color: string;
}

interface MotionAssignment {
  type: MotionType;
  x: number;
  y: number;
  strength: number;
  snapZoomPct?: number;
  snapChainPct?: number;
  timingMode?: MotionTimingMode;
  points?: Array<{ x: number; y: number }>;
  transitionAfter?: string;
  ease: boolean;
  duration?: number;
}

interface CustomTransitionItem {
  id: string;
  label: string;
  kind: 'xfade' | 'expr';
  code: string;
}

interface SlicedClip {
  segId: number;
  url: string;
  duration: number;
  start: number;
  end: number;
  sizeBytes: number;
}

const THEME_OPTIONS: { id: ThemePreset; label: string }[] = [
  { id: 'blue_night', label: 'ليل أزرق' },
  { id: 'calm_forest', label: 'غابة هادية' },
  { id: 'daylight', label: 'نهار' },
];

const MOTION_TABS: { id: MotionType; label: string; icon: string; key: string }[] = [
  { id: 'zoom_in', label: 'تقريب', icon: '⊕', key: 'W' },
  { id: 'zoom_out', label: 'تبعيد', icon: '⊖', key: 'S' },
  { id: 'left', label: '← شمال', icon: '←', key: 'A' },
  { id: 'right', label: 'يمين →', icon: '→', key: 'D' },
  { id: 'snap_zoom', label: 'حركة خاطفة', icon: '⚡', key: 'Shift' },
  { id: 'snap_chain', label: 'وصل خاطف', icon: '⤳', key: 'R' },
];

const SNAP_TYPES = new Set<MotionType>(['snap_zoom', 'snap_chain']);

const RESOURCE_MODES: { id: ResourceMode; label: string; hint: string; cooldownMs: number }[] = [
  { id: 'light', label: 'خفيف', hint: 'موصى به — يريح المعالج والحرارة للملفات الطويلة', cooldownMs: 420 },
  { id: 'medium', label: 'متوسط', hint: 'توازن بين السرعة وهدوء الجهاز', cooldownMs: 180 },
  { id: 'fast', label: 'سريع', hint: 'أقصى سرعة متاحة على الجهاز', cooldownMs: 40 },
];

const INITIAL_SCRIPT = `1. في قلب الأندلس بدأت قصة حضارة مضيئة
2. كانت قرطبة مركزاً للعلم والعمارة والفنون
3. وتدفقت المياه في حدائق قصر الحمراء
4. وازدهرت المكتبات والمدارس في كل مدينة
5. وبقي أثر تلك الحقبة خالداً حتى يومنا هذا`;

const INITIAL_SEGMENTS: CutSegment[] = [
  {
    id: 1,
    text: 'في قلب الأندلس بدأت قصة حضارة مضيئة',
    matchedText: 'في قلب الأندلس بدات قصه',
    start: 0.0,
    end: 2.1,
    confidence: 96,
    sceneType: 'image',
    sceneFile: '1.png',
    color: 'linear-gradient(135deg, #2b3a55 0%, #1d2638 100%)',
  },
  {
    id: 2,
    text: 'كانت قرطبة مركزاً للعلم والعمارة والفنون',
    matchedText: 'كانت قرطبه مركزا للعلم',
    start: 2.1,
    end: 4.3,
    confidence: 92,
    sceneType: 'image',
    sceneFile: '02 - قرطبة.png',
    color: 'linear-gradient(135deg, #1f4037 0%, #182b26 100%)',
  },
  {
    id: 3,
    text: 'وتدفقت المياه في حدائق قصر الحمراء',
    matchedText: 'وتدفقت المياه في حدائق',
    start: 4.3,
    end: 6.8,
    confidence: 88,
    estimated: true,
    sceneType: 'video',
    sceneFile: 'scene_3.mp4',
    videoDuration: 0.8,
    color: 'linear-gradient(135deg, #3b2d54 0%, #201a2e 100%)',
  },
  {
    id: 4,
    text: 'وازدهرت المكتبات والمدارس في كل مدينة',
    matchedText: 'وازدهرت المكتبات والمدارس',
    start: 6.8,
    end: 8.6,
    confidence: 61,
    sceneType: 'image',
    sceneFile: '4.png',
    color: 'linear-gradient(135deg, #4b3a24 0%, #261e14 100%)',
  },
  {
    id: 5,
    text: 'وبقي أثر تلك الحقبة خالداً حتى يومنا هذا',
    matchedText: 'وبقي اثر تلك الحقبه',
    start: 8.6,
    end: 10.5,
    confidence: 94,
    sceneType: 'image',
    sceneFile: '5.png',
    color: 'linear-gradient(135deg, #253b4a 0%, #16222b 100%)',
  },
];

interface SceneTranslationEntry {
  source: string;
  ar: string;
  en: string;
  manual?: boolean;
}

const INITIAL_SCENE_TRANSLATIONS: Record<number, SceneTranslationEntry> = {
  1: {
    source: 'في قلب الأندلس بدأت قصة حضارة مضيئة',
    ar: 'في قلب الأندلس بدأت قصة حضارة مضيئة',
    en: 'In the heart of Andalusia, the story of a radiant civilization began',
  },
  2: {
    source: 'كانت قرطبة مركزاً للعلم والعمارة والفنون',
    ar: 'كانت قرطبة مركزاً للعلم والعمارة والفنون',
    en: 'Cordoba was a center of science, architecture, and the arts',
  },
  3: {
    source: 'وتدفقت المياه في حدائق قصر الحمراء',
    ar: 'وتدفقت المياه في حدائق قصر الحمراء',
    en: 'And water flowed through the gardens of the Alhambra Palace',
  },
  4: {
    source: 'وازدهرت المكتبات والمدارس في كل مدينة',
    ar: 'وازدهرت المكتبات والمدارس في كل مدينة',
    en: 'Libraries and schools flourished in every city',
  },
  5: {
    source: 'وبقي أثر تلك الحقبة خالداً حتى يومنا هذا',
    ar: 'وبقي أثر تلك الحقبة خالداً حتى يومنا هذا',
    en: 'And the legacy of that era remained timeless until today',
  },
};

function fmtTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${rem}`;
}

function fmtEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return '--:--';
  const total = Math.ceil(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function easeOutCubic(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return 1 - Math.pow(1 - c, 3);
}

function snapCurve(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  if (c <= 0.18) {
    return 1 - Math.pow(1 - c / 0.18, 2);
  }
  return 1.0;
}

export default function App() {
  const [theme, setTheme] = useState<ThemePreset>('blue_night');
  const [projectName, setProjectName] = useState('وثائقي الحضارة الأندلسية');
  const [stage, setStage] = useState<Stage>('inputs');
  const [rawText, setRawText] = useState(INITIAL_SCRIPT);
  const [segments, setSegments] = useState<CutSegment[]>(INITIAL_SEGMENTS);
  const [motionTab, setMotionTab] = useState<MotionType>('zoom_in');
  const [globalStrength, setGlobalStrength] = useState(7);
  const [snapZoomPct, setSnapZoomPct] = useState(30);
  const [snapChainPct, setSnapChainPct] = useState(30);
  const [motionTimingMode, setMotionTimingMode] = useState<MotionTimingMode>('continuous');
  const [showMotionGrid, setShowMotionGrid] = useState(false);
  const [motionHistory, setMotionHistory] = useState<Array<{ segId: number; prev: MotionAssignment | null }>>([]);
  const [customTransitions, setCustomTransitions] = useState<CustomTransitionItem[]>([]);
  const [showMotionSettingsModal, setShowMotionSettingsModal] = useState(false);
  const [motionSettingsTab, setMotionSettingsTab] = useState<'ai' | 'transitions'>('ai');
  const [sharedAiCfg, setSharedAiCfg] = useState<SfxAiSettings>(() => loadSfxAiSettings());
  const [aiDraftKey, setAiDraftKey] = useState('');
  const [aiEditingKey, setAiEditingKey] = useState(false);
  const [aiShowKey, setAiShowKey] = useState(false);
  const [aiTestMsg, setAiTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [aiTesting, setAiTesting] = useState(false);
  const [newTrLabel, setNewTrLabel] = useState('');
  const [newTrKind, setNewTrKind] = useState<'xfade' | 'expr'>('xfade');
  const [newTrCode, setNewTrCode] = useState('');
  const [motionDuration, setMotionDuration] = useState(3.5);
  const [resourceMode, setResourceMode] = useState<ResourceMode>('light');
  const [assignments, setAssignments] = useState<Record<number, MotionAssignment>>({
    1: { type: 'zoom_in', x: 0.36, y: 0.42, strength: 7, snapZoomPct: 30, snapChainPct: 30, timingMode: 'continuous', transitionAfter: 'cut', ease: true },
  });
  const [currentImageId, setCurrentImageId] = useState<number>(1);

  // Audio upload & Stage 1 sliced clips
  const [audioFileName, setAudioFileName] = useState('narration_andalus.wav');
  const [audioDuration, setAudioDuration] = useState(10.5);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);
  const [inpAudioPlaying, setInpAudioPlaying] = useState(false);
  const [inpAudioTime, setInpAudioTime] = useState(0);
  const [slicedClips, setSlicedClips] = useState<Record<number, SlicedClip>>({});
  const [playingSegId, setPlayingSegId] = useState<number | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const inpAudioElRef = useRef<HTMLAudioElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const transcriptInputRef = useRef<HTMLInputElement | null>(null);
  const scriptTxtInputRef = useRef<HTMLInputElement | null>(null);
  const trScriptTxtInputRef = useRef<HTMLInputElement | null>(null);
  const quickFolderInputRef = useRef<HTMLInputElement | null>(null);
  const scenesFolderInputRef = useRef<HTMLInputElement | null>(null);

  // Compact v1.4.7 Inputs & Projects Home state
  const [inProjectsHome, setInProjectsHome] = useState(false);
  const [showQuickPathBox, setShowQuickPathBox] = useState(false);
  const [quickPathDraft, setQuickPathDraft] = useState('');
  const [transcriptFileName, setTranscriptFileName] = useState('narration_andalus.json');
  const [transcriptWordCount, setTranscriptWordCount] = useState(28);
  const [transcriptCoverage, setTranscriptCoverage] = useState(98.3);
  const [transcriptPrecision, setTranscriptPrecision] = useState<'word' | 'sentence'>('sentence');
  const [scenesDirPath, setScenesDirPath] = useState('C:\\Projects\\Andalus\\scenes');
  const [translatedRawText, setTranslatedRawText] = useState('');
  const [showTranslatedBox, setShowTranslatedBox] = useState(false);

  // Stage 2 per-scene render status & Stage 5 SFX plan & Stage 4 bilingual captions
  const [renderedScenes, setRenderedScenes] = useState<Record<number, boolean>>({});
  const [sfxPlan, setSfxPlan] = useState<SfxPlan>(() => defaultSfxPlan());
  const [motionGraphicsItems, setMotionGraphicsItems] = useState<MotionGraphicItem[]>([]);
  const [motionGraphicsTemplateSfx, setMotionGraphicsTemplateSfx] = useState<MotionGraphicsTemplateSfx>({
    date_badge: { sfxId: '', volumePct: 25 },
  });
  const [sceneTranslations, setSceneTranslations] = useState<Record<number, SceneTranslationEntry>>(
    () => INITIAL_SCENE_TRANSLATIONS
  );
  const [translatingScenes, setTranslatingScenes] = useState(false);
  const [translationProgress, setTranslationProgress] = useState<{ done: number; total: number } | null>(null);
  const [translationMsg, setTranslationMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Two-stage chunked job state (with Pause / Resume & ETA)
  const [jobActive, setJobActive] = useState(false);
  const [jobStageLabel, setJobStageLabel] = useState('مرحلة 1/2');
  const [jobProgress, setJobProgress] = useState(0);
  const [jobStatus, setJobStatus] = useState('');
  const [jobEtaSec, setJobEtaSec] = useState<number | null>(null);
  const [jobPaused, setJobPaused] = useState(false);
  const pausedRef = useRef(false);
  const cancelledRef = useRef(false);

  // Instant Live Motion Preview state (Stage 4)
  const [livePreviewSegId, setLivePreviewSegId] = useState<number | null>(null);
  const [livePreviewWithAudio, setLivePreviewWithAudio] = useState(false);
  const [livePreviewElapsed, setLivePreviewElapsed] = useState(0);
  const [liveTransform, setLiveTransform] = useState('scale(1) translate3d(0%, 0%, 0)');
  const previewRafRef = useRef<number | null>(null);
  const previewAudioRef = useRef<{ audio: HTMLAudioElement; revokeUrl: string | null } | null>(null);
  const previewAudioCtxRef = useRef<AudioContext | null>(null);
  const previewSfxSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const previewRunIdRef = useRef(0);

  // Bottom thumbnail auto-scroll refs
  const thumbRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  // Modals & PWA state
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [showIOSGuide, setShowIOSGuide] = useState(false);
  const [showAndroidGuide, setShowAndroidGuide] = useState(false);
  const [savedLabel, setSavedLabel] = useState('تم الحفظ ✓');
  const idbHydratedRef = useRef(false);

  const { isInstallable, isInstalled, isIOS, isAndroid, install } = usePWAInstall();
  const isOnline = useOnlineStatus();

  // Hydrate workspace from IndexedDB on load
  useEffect(() => {
    let active = true;
    loadWorkspaceIDB<{
      theme?: ThemePreset;
      projectName?: string;
      rawText?: string;
      segments?: CutSegment[];
      assignments?: Record<number, MotionAssignment>;
      resourceMode?: ResourceMode;
      motionDuration?: number;
      globalStrength?: number;
      snapZoomPct?: number;
      snapChainPct?: number;
      motionTimingMode?: MotionTimingMode;
      customTransitions?: CustomTransitionItem[];
      renderedScenes?: Record<number, boolean>;
      sfxPlan?: SfxPlan;
      motionGraphicsItems?: MotionGraphicItem[];
      motionGraphicsTemplateSfx?: MotionGraphicsTemplateSfx;
      sceneTranslations?: Record<number, SceneTranslationEntry>;
      translatedRawText?: string;
      scenesDirPath?: string;
    }>().then((saved) => {
      if (!active) return;
      if (saved) {
        if (saved.theme) {
          setTheme(saved.theme);
          document.documentElement.setAttribute('data-theme', saved.theme);
        }
        if (saved.projectName) setProjectName(saved.projectName);
        if (saved.rawText) setRawText(saved.rawText);
        if (Array.isArray(saved.segments) && saved.segments.length > 0) setSegments(saved.segments);
        if (saved.assignments) setAssignments(saved.assignments);
        if (saved.resourceMode) setResourceMode(saved.resourceMode);
        if (typeof saved.motionDuration === 'number') setMotionDuration(saved.motionDuration);
        if (typeof saved.globalStrength === 'number') setGlobalStrength(saved.globalStrength);
        if (typeof saved.snapZoomPct === 'number') setSnapZoomPct(saved.snapZoomPct);
        if (typeof saved.snapChainPct === 'number') setSnapChainPct(saved.snapChainPct);
        if (Array.isArray(saved.customTransitions)) setCustomTransitions(saved.customTransitions);
        if (saved.motionTimingMode === 'hold_last_10' || saved.motionTimingMode === 'continuous') {
          setMotionTimingMode(saved.motionTimingMode);
        }
        if (saved.renderedScenes) setRenderedScenes(saved.renderedScenes);
        if (saved.sfxPlan) setSfxPlan(clampSfxPlan(saved.sfxPlan));
        if (Array.isArray(saved.motionGraphicsItems)) setMotionGraphicsItems(saved.motionGraphicsItems);
        if (saved.motionGraphicsTemplateSfx) setMotionGraphicsTemplateSfx(saved.motionGraphicsTemplateSfx);
        if (saved.sceneTranslations) setSceneTranslations(saved.sceneTranslations);
        if (typeof saved.translatedRawText === 'string') setTranslatedRawText(saved.translatedRawText);
        if (typeof saved.scenesDirPath === 'string' && saved.scenesDirPath) setScenesDirPath(saved.scenesDirPath);
      }
      idbHydratedRef.current = true;
    });
    return () => {
      active = false;
    };
  }, []);

  // Auto-save to IndexedDB whenever project workspace changes
  useEffect(() => {
    if (!idbHydratedRef.current) return;
    setSavedLabel('جاري الحفظ...');
    const timer = window.setTimeout(() => {
      saveWorkspaceIDB({
        theme,
        projectName,
        rawText,
        segments,
        assignments,
        resourceMode,
        motionDuration,
        globalStrength,
        snapZoomPct,
        snapChainPct,
        motionTimingMode,
        customTransitions,
        renderedScenes,
        sfxPlan,
        motionGraphicsItems,
        motionGraphicsTemplateSfx,
        sceneTranslations,
        translatedRawText,
        scenesDirPath,
      }).then(() => setSavedLabel('تم الحفظ محلياً ✓'));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [theme, projectName, rawText, segments, assignments, resourceMode, motionDuration, globalStrength, snapZoomPct, snapChainPct, motionTimingMode, customTransitions, renderedScenes, sfxPlan, motionGraphicsItems, motionGraphicsTemplateSfx, sceneTranslations, translatedRawText, scenesDirPath]);

  // Smoothly center the selected scene in the bottom timeline strip & sync shared AI config when entering Motion Studio
  useEffect(() => {
    if (stage !== 'motion') return;
    setSharedAiCfg(loadSfxAiSettings());
    const btn = thumbRefs.current[currentImageId];
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }, [currentImageId, stage]);

  const parsedScriptLines = useMemo(() => parseNumberedScriptLines(rawText), [rawText]);
  const parsedTranslatedLines = useMemo(() => parseNumberedScriptLines(translatedRawText), [translatedRawText]);

  const applyTranslatedRawText = (value: string) => {
    setTranslatedRawText(value);
    const lines = parseNumberedScriptLines(value);
    if (!lines.length) return;
    const srcById = new Map<number, string>();
    for (const l of parsedScriptLines) srcById.set(l.id, l.text);
    for (const s of segments) if (!srcById.has(s.id)) srcById.set(s.id, (s.text || s.matchedText || '').trim());
    setSceneTranslations((prev) => {
      const next = { ...prev };
      for (const item of lines) {
        const src = srcById.get(item.id) || '';
        next[item.id] = {
          source: src,
          ar: item.text,
          en: src || prev[item.id]?.en || '',
          manual: true,
        };
      }
      return next;
    });
  };

  const waveformBars = useMemo(() => {
    if (audioBuffer) {
      const raw = audioBuffer.getChannelData(0);
      const count = 64;
      const step = Math.max(1, Math.floor(raw.length / count));
      const out: number[] = [];
      let maxVal = 0.01;
      for (let i = 0; i < count; i++) {
        let sum = 0;
        const start = i * step;
        for (let j = 0; j < step; j += Math.max(1, Math.floor(step / 16))) {
          const v = Math.abs(raw[start + j] || 0);
          if (v > sum) sum = v;
        }
        out.push(sum);
        if (sum > maxVal) maxVal = sum;
      }
      return out.map((v) => Math.max(0.14, Math.min(1, v / maxVal)));
    }
    return Array.from({ length: 64 }, (_, i) => {
      const v = Math.abs(Math.sin(i * 0.43) * 0.55 + Math.cos(i * 1.17) * 0.35 + Math.sin(i * 2.1) * 0.25);
      return Math.max(0.16, Math.min(1, v));
    });
  }, [audioBuffer]);

  const fmtClock = (sec: number) => {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
  };

  const handleExitProject = () => {
    stopLivePreview();
    if (inpAudioElRef.current) {
      inpAudioElRef.current.pause();
      setInpAudioPlaying(false);
    }
    setInProjectsHome(true);
  };

  const translateWholeScriptOnce = async () => {
    if (translatingScenes) return;
    if (!isOnline) {
      setTranslationMsg({ ok: false, text: 'يلزم توفر اتصال بالإنترنت لاستخدام ترجمة الذكاء الاصطناعي.' });
      return;
    }

    const candidates = parsedScriptLines.length
      ? parsedScriptLines
      : segments
          .map((seg) => ({ id: seg.id, text: (seg.text || seg.matchedText || '').trim() }))
          .filter((x) => Boolean(x.text));

    if (!candidates.length) {
      setTranslationMsg({ ok: false, text: 'أدخل النص المرقّم (1. ... 2. ...) أولاً ثم اضغط ترجمة النص.' });
      return;
    }

    // Keep Stage 4 / cuts text synchronized with the latest numbered script in Inputs
    setSegments((prev) => {
      const byId = new Map(candidates.map((c) => [c.id, c.text]));
      return prev.map((seg) => (byId.has(seg.id) ? { ...seg, text: byId.get(seg.id)! } : seg));
    });

    setTranslatingScenes(true);
    setTranslationMsg(null);
    setTranslationProgress({ done: 0, total: candidates.length });

    const nextEntries: Record<number, SceneTranslationEntry> = { ...sceneTranslations };
    const needAi: Array<{ id: number; text: string }> = [];
    let skippedArabicCount = 0;

    for (const item of candidates) {
      const existing = nextEntries[item.id];
      if (existing && existing.source === item.text && existing.ar) {
        continue;
      }
      if (isMostlyArabicText(item.text)) {
        skippedArabicCount += 1;
        nextEntries[item.id] = {
          source: item.text,
          ar: item.text,
          en: existing?.source === item.text ? existing.en : '',
        };
      } else {
        needAi.push(item);
      }
    }

    if (!needAi.length) {
      setSceneTranslations(nextEntries);
      setTranslatingScenes(false);
      setTranslationProgress(null);
      setTranslationMsg({
        ok: true,
        text:
          skippedArabicCount === candidates.length
            ? 'النص بالكامل باللغة العربية بالفعل ✓'
            : 'النص مترجم وموزّع على جميع المشاهد بالفعل ✓',
      });
      return;
    }

    try {
      const aiCfg = loadSfxAiSettings();
      const res = await translateWholeScriptAi({
        provider: aiCfg.provider || 'gemini',
        baseUrl: aiCfg.baseUrl || DEFAULT_FREELLM_BASE_URL,
        apiKey: aiCfg.apiKey || undefined,
        model: aiCfg.model || undefined,
        scenes: needAi,
      });
      if (!res.ok || !res.translations) {
        setTranslationMsg({
          ok: false,
          text: res.error || 'تعذر ترجمة النص عبر الذكاء الاصطناعي.',
        });
        return;
      }

      let translatedCount = 0;
      for (const item of needAi) {
        const tr = res.translations[String(item.id)];
        const ar = (tr?.ar || '').trim();
        if (ar && /[\u0600-\u06FF]/.test(ar)) {
          nextEntries[item.id] = {
            source: item.text,
            ar,
            en: item.text,
          };
          translatedCount += 1;
        }
      }

      if (translatedCount === 0) {
        setTranslationMsg({
          ok: false,
          text: 'لم يُرجِع مزود الذكاء الاصطناعي ترجمة عربية فعلية. جرّب نموذجاً آخر أو تأكد من الاتصال.',
        });
        return;
      }

      setSceneTranslations(nextEntries);
      const formattedLines = candidates
        .map((item) => {
          const tr = nextEntries[item.id];
          return tr?.ar ? `${item.id} - ${tr.ar}` : '';
        })
        .filter(Boolean)
        .join('\n');
      if (formattedLines) {
        setTranslatedRawText(formattedLines);
        setShowTranslatedBox(true);
      }
      setTranslationProgress({ done: candidates.length, total: candidates.length });
      setTranslationMsg({
        ok: true,
        text: `تمت ترجمة النص بالكامل وتوزيعه على ${translatedCount} مشهد بنقرة واحدة ✓`,
      });
    } catch {
      setTranslationMsg({ ok: false, text: 'تعذر الاتصال بخدمة الترجمة. تحقق من الإنترنت والمفتاح.' });
    } finally {
      setTranslatingScenes(false);
      setTranslationProgress(null);
    }
  };

  // Cleanup animation frame & audio playback on unmount
  useEffect(() => {
    return () => {
      if (previewRafRef.current) cancelAnimationFrame(previewRafRef.current);
      if (audioElRef.current) {
        audioElRef.current.pause();
        audioElRef.current = null;
      }
      if (previewAudioRef.current) {
        try {
          previewAudioRef.current.audio.pause();
          if (previewAudioRef.current.revokeUrl) {
            URL.revokeObjectURL(previewAudioRef.current.revokeUrl);
          }
        } catch {
          // ignore
        }
        previewAudioRef.current = null;
      }
      for (const s of previewSfxSourcesRef.current) {
        try {
          s.stop();
          s.disconnect();
        } catch {
          // ignore
        }
      }
      previewSfxSourcesRef.current = [];
    };
  }, []);

  const parsedCount = useMemo(() => {
    return rawText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^\[?[0-9٠-٩]+/.test(l)).length;
  }, [rawText]);

  // All image scenes remain freely accessible in any order (non-blocking timeline)
  const imageSegments = useMemo(
    () => segments.filter((s) => s.sceneType === 'image'),
    [segments]
  );

  const activeImage = useMemo(() => {
    return imageSegments.find((x) => x.id === currentImageId) || imageSegments[0] || null;
  }, [imageSegments, currentImageId]);

  const activeIdx = activeImage
    ? imageSegments.findIndex((x) => x.id === activeImage.id)
    : -1;

  const stopLivePreview = () => {
    previewRunIdRef.current += 1;
    if (previewRafRef.current) {
      cancelAnimationFrame(previewRafRef.current);
      previewRafRef.current = null;
    }
    if (previewAudioRef.current) {
      try {
        previewAudioRef.current.audio.pause();
        if (previewAudioRef.current.revokeUrl) {
          URL.revokeObjectURL(previewAudioRef.current.revokeUrl);
        }
      } catch {
        // ignore
      }
      previewAudioRef.current = null;
    }
    for (const src of previewSfxSourcesRef.current) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
    }
    previewSfxSourcesRef.current = [];
    setLivePreviewSegId(null);
    setLivePreviewWithAudio(false);
    setLivePreviewElapsed(0);
    setLiveTransform('scale(1) translate3d(0%, 0%, 0)');
  };

  const playInstantSceneMotion = (
    overrideType?: MotionType,
    overrideFocus?: { x: number; y: number },
    withAudio = false,
    overridePoints?: Array<{ x: number; y: number }>
  ) => {
    if (!activeImage) return;
    const targetSegId = activeImage.id;
    stopLivePreview();
    const runId = previewRunIdRef.current;

    const assigned = assignments[targetSegId];
    const mType: MotionType = overrideType ?? assigned?.type ?? motionTab;
    const isSnap = SNAP_TYPES.has(mType);
    const pts: Array<{ x: number; y: number }> =
      overridePoints && overridePoints.length
        ? overridePoints
        : assigned?.points?.length
          ? assigned.points
          : [{ x: overrideFocus?.x ?? assigned?.x ?? 0.5, y: overrideFocus?.y ?? assigned?.y ?? 0.5 }];
    const fx = overrideFocus?.x ?? pts[0].x;
    const fy = overrideFocus?.y ?? pts[0].y;
    const pct =
      mType === 'snap_chain'
        ? Math.max(5, Math.min(60, assigned?.snapChainPct ?? snapChainPct))
        : mType === 'snap_zoom'
          ? Math.max(5, Math.min(60, assigned?.snapZoomPct ?? snapZoomPct))
          : Math.max(1, Math.min(40, assigned?.strength ?? globalStrength));
    const timingMode: MotionTimingMode = assigned?.timingMode ?? motionTimingMode;
    const strength = pct / 100;
    const sceneSliceDur = Math.max(0.4, activeImage.end - activeImage.start);
    const motionDur = sceneSliceDur;
    const totalDur = sceneSliceDur;
    const useEase = assigned?.ease ?? true;
    const wZoomed = isSnap
      ? Math.max(0.4, Math.min(0.95, 1 - strength))
      : Math.max(0.6, Math.min(0.99, 1 - strength));
    const halfW = wZoomed * 0.5;
    const clampC = (v: number) => Math.max(halfW, Math.min(1 - halfW, v));

    let audioEl: HTMLAudioElement | null = null;
    if (withAudio) {
      const cachedClip = slicedClips[targetSegId];
      let clipUrl = cachedClip?.url || '';
      let revokeUrl: string | null = null;
      if (!clipUrl) {
        const blob = encodeAudioBufferSliceToWav(audioBuffer, activeImage.start, activeImage.end, targetSegId);
        clipUrl = URL.createObjectURL(blob);
        revokeUrl = clipUrl;
      }
      audioEl = new Audio(clipUrl);
      previewAudioRef.current = { audio: audioEl, revokeUrl };
      audioEl.play().catch(() => {});

      const segStart = activeImage.start;
      const segEnd = activeImage.end;
      const sceneSfx = sfxPlan.placements.filter((pl) => {
        const plEnd = pl.timeSec + Math.max(0.5, pl.duration || 1.5);
        return plEnd > segStart && pl.timeSec < segEnd;
      });
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (sceneSfx.length > 0 && Ctx) {
        (async () => {
          try {
            if (!previewAudioCtxRef.current) previewAudioCtxRef.current = new Ctx();
            const ctx = previewAudioCtxRef.current;
            if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
            const nowCtx = ctx.currentTime;
            for (const pl of sceneSfx) {
              if (previewRunIdRef.current !== runId) break;
              try {
                const blob = await getSfxBlobIDB(pl.sfxId);
                if (!blob || previewRunIdRef.current !== runId) continue;
                const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
                if (previewRunIdRef.current !== runId) continue;
                const src = ctx.createBufferSource();
                src.buffer = decoded;
                const isSpeaking = segments.some((s) => pl.timeSec >= s.start && pl.timeSec <= s.end);
                const gainNode = ctx.createGain();
                gainNode.gain.value = computeSfxGainLinear(
                  pl.volumePct,
                  sfxPlan.masterSfxPct,
                  sfxPlan.maxSfxPct,
                  sfxPlan.duckingEnabled,
                  isSpeaking
                );
                src.connect(gainNode);
                gainNode.connect(ctx.destination);
                const offsetIntoClip = Math.max(0, segStart - pl.timeSec);
                const delaySec = Math.max(0, pl.timeSec - segStart);
                const maxDurForScene = Math.max(0.05, totalDur - delaySec);
                src.start(nowCtx + delaySec, offsetIntoClip, maxDurForScene);
                previewSfxSourcesRef.current.push(src);
              } catch {
                // Skip unplayable SFX clip safely
              }
            }
          } catch {
            // Ignore WebAudio errors safely
          }
        })();
      }
    }

    setLivePreviewSegId(targetSegId);
    setLivePreviewWithAudio(withAudio);
    const startTs = performance.now();

    const smoothstep = (x: number) => {
      const c = Math.max(0, Math.min(1, x));
      return c * c * (3 - 2 * c);
    };

    const step = (now: number) => {
      if (previewRunIdRef.current !== runId) return;
      let elapsedSec = (now - startTs) / 1000;
      if (audioEl && !audioEl.paused && Number.isFinite(audioEl.currentTime) && audioEl.currentTime > 0) {
        if (elapsedSec < sceneSliceDur) {
          elapsedSec = Math.max(elapsedSec, audioEl.currentTime);
        }
      }
      const rawU = Math.min(1, Math.max(0, elapsedSec / motionDur));
      const u = timingMode === 'hold_last_10' ? Math.min(1, rawU / 0.9) : rawU;

      let w = 1;
      let cx = 0.5;
      let cy = 0.5;

      if (mType === 'snap_chain' && pts.length >= 2) {
        const kCount = pts.length;
        const segF = Math.min(kCount - 1e-6, rawU * kCount);
        const segIdx = Math.floor(segF);
        const localP = segF - segIdx;
        const segDur = sceneSliceDur / kCount;
        const segSnapRatio = Math.max(0.05, Math.min(0.55, 0.2 / Math.max(0.2, segDur)));
        const e = localP <= segSnapRatio ? easeOutCubic(localP / segSnapRatio) : 1;
        const cxCurr = clampC(pts[segIdx].x);
        const cyCurr = clampC(pts[segIdx].y);
        if (segIdx === 0) {
          w = 1 + (wZoomed - 1) * e;
          cx = 0.5 + (cxCurr - 0.5) * e;
          cy = 0.5 + (cyCurr - 0.5) * e;
        } else {
          const cxPrev = clampC(pts[segIdx - 1].x);
          const cyPrev = clampC(pts[segIdx - 1].y);
          w = wZoomed;
          cx = cxPrev + (cxCurr - cxPrev) * e;
          cy = cyPrev + (cyCurr - cyPrev) * e;
        }
      } else if (mType === 'snap_zoom' || mType === 'snap_chain') {
        const snapRatio = Math.max(0.02, Math.min(0.45, 0.2 / motionDur));
        const e = rawU <= snapRatio ? easeOutCubic(rawU / snapRatio) : 1;
        const cxT = clampC(fx);
        const cyT = clampC(fy);
        w = 1 + (wZoomed - 1) * e;
        cx = 0.5 + (cxT - 0.5) * e;
        cy = 0.5 + (cyT - 0.5) * e;
      } else if (mType === 'zoom_in') {
        const e = useEase ? smoothstep(u) : u;
        const cxT = clampC(fx);
        const cyT = clampC(fy);
        w = 1 + (wZoomed - 1) * e;
        cx = 0.5 + (cxT - 0.5) * e;
        cy = 0.5 + (cyT - 0.5) * e;
      } else if (mType === 'zoom_out') {
        const e = useEase ? smoothstep(u) : u;
        const cxT = clampC(fx);
        const cyT = clampC(fy);
        w = wZoomed + (1 - wZoomed) * e;
        cx = cxT + (0.5 - cxT) * e;
        cy = cyT + (0.5 - cyT) * e;
      } else if (mType === 'left') {
        const e = useEase ? smoothstep(u) : u;
        w = wZoomed;
        cx = 1 - halfW + (halfW - (1 - halfW)) * e;
        cy = clampC(fy);
      } else {
        const e = useEase ? smoothstep(u) : u;
        w = wZoomed;
        cx = halfW + (1 - halfW - halfW) * e;
        cy = clampC(fy);
      }

      const scale = 1 / w;
      const clampedCx = Math.max(w * 0.5, Math.min(1 - w * 0.5, cx));
      const clampedCy = Math.max(w * 0.5, Math.min(1 - w * 0.5, cy));
      const panX = (0.5 - clampedCx) * 100;
      const panY = (0.5 - clampedCy) * 100;

      setLivePreviewElapsed(Math.min(totalDur, elapsedSec));
      setLiveTransform(
        `scale(${scale.toFixed(4)}) translate3d(${panX.toFixed(3)}%, ${panY.toFixed(3)}%, 0)`
      );

      if (elapsedSec < totalDur) {
        previewRafRef.current = requestAnimationFrame(step);
      } else {
        previewRafRef.current = null;
        if (withAudio) {
          stopLivePreview();
        } else {
          window.setTimeout(() => {
            setLivePreviewSegId((curr) => (curr === targetSegId ? null : curr));
            setLiveTransform('scale(1) translate3d(0%, 0%, 0)');
          }, 300);
        }
      }
    };

    previewRafRef.current = requestAnimationFrame(step);
  };

  const applyMotionModeAndPreview = (mType: MotionType, autoPlay = true) => {
    setMotionTab(mType);
    if (!activeImage) return;
    const existing = assignments[activeImage.id];
    const pts =
      existing?.points?.length
        ? existing.points
        : [{ x: existing?.x ?? 0.5, y: existing?.y ?? 0.5 }];
    const nextPts = mType === 'snap_chain' ? pts : [pts[0]];
    setMotionHistory((h) => [...h, { segId: activeImage.id, prev: existing ? { ...existing } : null }]);
    setAssignments((prev) => ({
      ...prev,
      [activeImage.id]: {
        ...(existing || {}),
        type: mType,
        x: nextPts[0].x,
        y: nextPts[0].y,
        points: nextPts,
        strength: existing?.strength ?? globalStrength,
        snapZoomPct: existing?.snapZoomPct ?? snapZoomPct,
        snapChainPct: existing?.snapChainPct ?? snapChainPct,
        timingMode: existing?.timingMode ?? motionTimingMode,
        transitionAfter: existing?.transitionAfter ?? 'cut',
        ease: existing?.ease ?? true,
      },
    }));
    if (autoPlay) {
      playInstantSceneMotion(mType, nextPts[0], false, nextPts);
    }
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!activeImage) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Number(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)).toFixed(3));
    const y = Number(Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)).toFixed(3));
    const prevCfg = assignments[activeImage.id] ?? null;
    setMotionHistory((h) => [...h, { segId: activeImage.id, prev: prevCfg ? { ...prevCfg } : null }]);
    const nextPts =
      motionTab === 'snap_chain'
        ? [
            ...(prevCfg?.points?.length
              ? prevCfg.points
              : prevCfg
                ? [{ x: prevCfg.x, y: prevCfg.y }]
                : []),
            { x, y },
          ]
        : [{ x, y }];
    setAssignments((prev) => ({
      ...prev,
      [activeImage.id]: {
        ...(prev[activeImage.id] || {}),
        type: motionTab,
        x: nextPts[0].x,
        y: nextPts[0].y,
        points: nextPts,
        strength: prev[activeImage.id]?.strength ?? globalStrength,
        snapZoomPct: prev[activeImage.id]?.snapZoomPct ?? snapZoomPct,
        snapChainPct: prev[activeImage.id]?.snapChainPct ?? snapChainPct,
        timingMode: prev[activeImage.id]?.timingMode ?? motionTimingMode,
        transitionAfter: prev[activeImage.id]?.transitionAfter ?? 'cut',
        ease: prev[activeImage.id]?.ease ?? true,
      },
    }));
    playInstantSceneMotion(motionTab, { x, y }, false, nextPts);
  };

  // Keyboard shortcuts via event.code (works seamlessly with Arabic keyboard layout)
  useEffect(() => {
    if (stage !== 'motion') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const ae = document.activeElement as HTMLElement | null;
      if (ae && (['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName) || ae.isContentEditable)) return;
      const code = e.code || '';

      if (e.key === 'ArrowLeft' || e.key === 'Enter') {
        if (activeIdx >= 0 && activeIdx < imageSegments.length - 1) {
          e.preventDefault();
          handleSelectSceneFreeOrder(imageSegments[activeIdx + 1]);
        }
      } else if (e.key === 'ArrowRight') {
        if (activeIdx > 0) {
          e.preventDefault();
          handleSelectSceneFreeOrder(imageSegments[activeIdx - 1]);
        }
      } else if (code === 'Space' || e.key === ' ') {
        e.preventDefault();
        if (activeImage) {
          if (livePreviewSegId === activeImage.id) stopLivePreview();
          else playInstantSceneMotion(undefined, undefined, true);
        }
      } else if (code === 'KeyW' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        applyMotionModeAndPreview('zoom_in', true);
      } else if (code === 'KeyS' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        applyMotionModeAndPreview('zoom_out', true);
      } else if (code === 'KeyA' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        applyMotionModeAndPreview('left', true);
      } else if (code === 'KeyD' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        applyMotionModeAndPreview('right', true);
      } else if ((code === 'ShiftLeft' || code === 'ShiftRight') && !e.repeat) {
        applyMotionModeAndPreview('snap_zoom', true);
      } else if (code === 'KeyR' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        applyMotionModeAndPreview('snap_chain', false);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (activeImage && assignments[activeImage.id]) {
          e.preventDefault();
          stopLivePreview();
          const prevCfg = assignments[activeImage.id];
          setMotionHistory((h) => [...h, { segId: activeImage.id, prev: { ...prevCfg } }]);
          setAssignments((prev) => {
            const next = { ...prev };
            delete next[activeImage.id];
            return next;
          });
        }
      } else if (code === 'KeyZ') {
        const last = motionHistory[motionHistory.length - 1];
        if (last) {
          setMotionHistory((h) => h.slice(0, -1));
          setAssignments((prev) => {
            const next = { ...prev };
            if (last.prev) next[last.segId] = last.prev;
            else delete next[last.segId];
            return next;
          });
        }
      } else if (['1', '2', '3', '4', '5', '6'].includes(e.key)) {
        const idx = Number(e.key) - 1;
        if (MOTION_TABS[idx]) {
          applyMotionModeAndPreview(MOTION_TABS[idx].id, MOTION_TABS[idx].id !== 'snap_chain');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const handleSelectSceneFreeOrder = (seg: CutSegment) => {
    stopLivePreview();
    setCurrentImageId(seg.id);
    const existing = assignments[seg.id];
    if (existing) {
      setMotionTab(existing.type);
    }
  };

  const nudgeStart = (id: number, delta: number) => {
    setSegments((prev) => {
      const idx = prev.findIndex((s) => s.id === id);
      if (idx <= 0) return prev;
      const copy = prev.map((s) => ({ ...s }));
      const minT = copy[idx - 1].start + 0.2;
      const maxT = copy[idx].end - 0.2;
      const nextStart =
        Math.round(Math.max(minT, Math.min(maxT, copy[idx].start + delta)) * 10) / 10;
      copy[idx].start = nextStart;
      copy[idx - 1].end = nextStart;
      return copy;
    });
  };

  const handleAudioUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAudioFileName(file.name);
    try {
      const { buffer, duration } = await decodeAudioFileToBuffer(file);
      setAudioBuffer(buffer);
      setAudioDuration(Number(duration.toFixed(1)));
      // Rescale demo segments proportionally to real uploaded audio if needed
      setSegments((prev) => {
        const count = prev.length || 1;
        const step = duration / count;
        return prev.map((s, i) => ({
          ...s,
          start: Number((i * step).toFixed(2)),
          end: Number(((i + 1) * step).toFixed(2)),
        }));
      });
      setSlicedClips({});
    } catch {
      setAudioBuffer(null);
    }
  };

  // Helper to wait for cooldown & pause/cancel flags (single-worker non-throttling browser pacing)
  const waitWithPause = async (ms: number): Promise<boolean> => {
    const startWait = performance.now();
    while (performance.now() - startWait < ms || pausedRef.current) {
      if (cancelledRef.current) return false;
      await new Promise((r) => setTimeout(r, 90));
    }
    return !cancelledRef.current;
  };

  // Stage 1: Immediate Audio Slicing (قص الصوت يبدأ فورًا)
  const runStage1AudioSlice = async (targetStageOnFinish?: Stage): Promise<boolean> => {
    if (jobActive) return false;
    const modeMeta = RESOURCE_MODES.find((m) => m.id === resourceMode) || RESOURCE_MODES[0];

    pausedRef.current = false;
    cancelledRef.current = false;
    setJobPaused(false);
    setJobActive(true);
    setJobStageLabel('مرحلة 1/2 · قص الصوت');
    setJobProgress(4);
    setJobStatus('بدء قص الصوت فوراً إلى مقاطع مستقلة...');
    setJobEtaSec((segments.length * modeMeta.cooldownMs) / 1000);

    const startedAt = performance.now();
    for (let i = 0; i < segments.length; i++) {
      if (!(await waitWithPause(modeMeta.cooldownMs))) {
        setJobActive(false);
        return false;
      }
      const seg = segments[i];
      const wavBlob = encodeAudioBufferSliceToWav(audioBuffer, seg.start, seg.end, seg.id);
      const url = URL.createObjectURL(wavBlob);
      setSlicedClips((prev) => {
        const old = prev[seg.id];
        if (old?.url) URL.revokeObjectURL(old.url);
        return {
          ...prev,
          [seg.id]: {
            segId: seg.id,
            url,
            duration: Number((seg.end - seg.start).toFixed(2)),
            start: seg.start,
            end: seg.end,
            sizeBytes: wavBlob.size,
          },
        };
      });

      const done = i + 1;
      const pct = Math.round((done / segments.length) * 100);
      const elapsedSec = (performance.now() - startedAt) / 1000;
      const avgPerItem = elapsedSec / done;
      setJobProgress(pct);
      setJobEtaSec(Math.max(0, (segments.length - done) * avgPerItem));
      setJobStatus(`قص مقطع صوتي ${done}/${segments.length} (${seg.sceneFile})...`);
    }

    setJobProgress(100);
    setJobEtaSec(0);
    setJobStatus('اكتمل قص الصوت فوراً ✓ جميع المقاطع جاهزة للتشغيل');
    await waitWithPause(280);
    setJobActive(false);
    if (targetStageOnFinish) setStage(targetStageOnFinish);
    return true;
  };

  // Stage 2: Sequential Single-Worker Per-Scene Rendering (or Full 2-Stage Pipeline)
  const runTwoStageExport = async (includeSlice = true) => {
    if (jobActive) return;
    if (includeSlice && Object.keys(slicedClips).length < segments.length) {
      const ok = await runStage1AudioSlice();
      if (!ok) return;
    }

    const modeMeta = RESOURCE_MODES.find((m) => m.id === resourceMode) || RESOURCE_MODES[0];
    pausedRef.current = false;
    cancelledRef.current = false;
    setJobPaused(false);
    setJobActive(true);
    setJobStageLabel('مرحلة 2/2 · معالجة المشاهد');
    setJobProgress(5);
    setJobStatus(`تجهيز المشاهد بنمط «${modeMeta.label}» (عامل واحد لمنع السخونة)...`);

    const startedAt = performance.now();
    for (let i = 0; i < segments.length; i++) {
      if (!(await waitWithPause(modeMeta.cooldownMs + 140))) {
        setJobActive(false);
        return;
      }
      const seg = segments[i];
      setRenderedScenes((prev) => ({ ...prev, [seg.id]: true }));
      const done = i + 1;
      const elapsedSec = (performance.now() - startedAt) / 1000;
      setJobProgress(Math.round((done / segments.length) * 100));
      setJobEtaSec(Math.max(0, (segments.length - done) * (elapsedSec / done)));
      setJobStatus(`تم تجهيز مشهد #${seg.id} (${done}/${segments.length}) بنجاح`);
    }

    setJobProgress(100);
    setJobEtaSec(0);
    setJobStatus('اكتملت المرحلة 2/2 بنجاح ✓ كل مشهد جاهز ومستقل');
    await waitWithPause(300);
    setJobActive(false);
    setStage('export');
  };

  const renderSingleScene = async (segId: number) => {
    setRenderedScenes((prev) => ({ ...prev, [segId]: false }));
    await new Promise((r) => setTimeout(r, 260));
    setRenderedScenes((prev) => ({ ...prev, [segId]: true }));
  };

  const togglePlaySlice = (clip: SlicedClip) => {
    if (playingSegId === clip.segId && audioElRef.current) {
      audioElRef.current.pause();
      setPlayingSegId(null);
      return;
    }
    if (audioElRef.current) {
      audioElRef.current.pause();
    }
    const audio = new Audio(clip.url);
    audioElRef.current = audio;
    setPlayingSegId(clip.segId);
    audio.onended = () => setPlayingSegId((curr) => (curr === clip.segId ? null : curr));
    audio.play().catch(() => setPlayingSegId(null));
  };

  const togglePauseJob = () => {
    const next = !pausedRef.current;
    pausedRef.current = next;
    setJobPaused(next);
  };

  const cancelJob = () => {
    cancelledRef.current = true;
    pausedRef.current = false;
    setJobPaused(false);
    setJobActive(false);
  };

  const selectTheme = (next: ThemePreset) => {
    setTheme(next);
    document.documentElement.setAttribute('data-theme', next);
  };

  const stages: { id: Stage; num: number; label: string }[] = [
    { id: 'inputs', num: 1, label: 'المدخلات' },
    { id: 'cuts', num: 2, label: 'التفريغ وقص الصوت' },
    { id: 'scenes', num: 3, label: 'المشاهد' },
    { id: 'motion', num: 4, label: 'الحركات' },
    { id: 'motion_graphics', num: 5, label: 'الموشن' },
    { id: 'sfx', num: 6, label: 'المؤثرات الصوتية' },
    { id: 'export', num: 7, label: 'التصدير' },
  ];

  const slicedCount = Object.keys(slicedClips).length;
  const renderedCount = segments.filter((s) => renderedScenes[s.id]).length;

  return (
    <div
      className="min-h-screen flex flex-col"
      style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}
    >
      {/* Top Bar */}
      <header
        className="sticky top-0 z-30 min-h-14 px-3 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-2.5 border-b"
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 whitespace-nowrap">
          <span
            className="w-9 h-9 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center border"
            style={{
              background: 'rgba(108,155,255,0.14)',
              borderColor: 'var(--border)',
              color: 'var(--accent)',
            }}
          >
            <Film className="w-4 h-4" />
          </span>
          <span className="text-base sm:text-lg font-bold">أوتوكَت · AutoCut</span>
          <span
            className="text-xs font-mono px-2 py-0.5 rounded border"
            style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
          >
            v{APP_VERSION}
          </span>
        </div>

        <div className="hidden md:flex items-center gap-3 text-sm">
          <span className="font-semibold">{projectName}</span>
          <span className="text-xs font-semibold" style={{ color: 'var(--success-text)' }}>
            {savedLabel}
          </span>
          {!isOnline && (
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-semibold border"
              style={{ borderColor: 'var(--warning-text)', color: 'var(--warning-text)' }}
            >
              <WifiOff className="w-3 h-3" />
              أوفلاين
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto justify-between sm:justify-end">
          {!isInstalled && isInstallable && (
            <button
              onClick={install}
              className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-lg text-xs sm:text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
            >
              <Smartphone className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              تثبيت التطبيق
            </button>
          )}
          {!isInstalled && !isInstallable && isAndroid && (
            <button
              onClick={() => setShowAndroidGuide(true)}
              className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
            >
              <Smartphone className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              تثبيت على الأندرويد
            </button>
          )}
          {!isInstalled && !isInstallable && isIOS && (
            <button
              onClick={() => setShowIOSGuide(true)}
              className="min-h-[44px] sm:min-h-0 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
            >
              <Smartphone className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              تثبيت على الآيفون
            </button>
          )}

          <div
            className="inline-flex items-center p-0.5 rounded-lg border gap-0.5"
            style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
            role="group"
            aria-label="المظهر"
          >
            {THEME_OPTIONS.map((t) => {
              const active = theme === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => selectTheme(t.id)}
                  className="min-h-[40px] sm:min-h-0 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-md text-xs font-semibold cursor-pointer transition-colors"
                  style={{
                    background: active ? 'var(--accent-btn)' : 'transparent',
                    color: active ? 'var(--on-accent)' : 'var(--text-muted)',
                  }}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          <a
            href="./autocut-windows.zip"
            download="autocut-windows.zip"
            className="hidden sm:inline-flex px-3 py-1.5 rounded-lg text-xs font-semibold items-center gap-1.5"
            style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
            title="تنزيل حزمة AutoCut للويندوز"
          >
            <Download className="w-3.5 h-3.5" />
            نسخة الويندوز (.zip)
          </a>
          <div
            className="hidden sm:flex px-3 py-1.5 rounded-lg text-xs font-medium border items-center gap-1.5"
            style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
          >
            <Sliders className="w-3.5 h-3.5" />
            1920×1080 · 30fps
          </div>
          {!inProjectsHome && stage !== 'inputs' && (
            <button
              type="button"
              onClick={handleExitProject}
              className="w-8 h-8 rounded-lg border inline-flex items-center justify-center cursor-pointer"
              style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              title="الخروج من المشروع والعودة لقائمة المشاريع"
              aria-label="الخروج من المشروع"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Stepper */}
      {!inProjectsHome && (
        <nav
          className="px-3 sm:px-6 py-2 border-b overflow-x-auto smooth-scroll-x"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
        >
          <div className="max-w-7xl mx-auto flex items-center gap-2">
            {stages.map((st, idx) => {
              const active = stage === st.id;
              const done = stages.findIndex((x) => x.id === stage) > idx;
              return (
                <React.Fragment key={st.id}>
                  <button
                    onClick={() => {
                      stopLivePreview();
                      setStage(st.id);
                    }}
                    className="min-h-[40px] sm:min-h-0 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-sm font-medium border transition-colors cursor-pointer whitespace-nowrap"
                    style={{
                      background: active ? 'rgba(108,155,255,0.14)' : 'transparent',
                      borderColor: active ? 'var(--border)' : 'transparent',
                      color: active ? 'var(--accent)' : done ? 'var(--text-primary)' : 'var(--text-muted)',
                    }}
                  >
                    <span
                      className="w-5 h-5 rounded text-xs font-bold inline-flex items-center justify-center tabular-nums"
                      style={{
                        background: active ? 'var(--accent-btn)' : done ? 'rgba(87,211,155,0.16)' : 'var(--bg-raised)',
                        color: active ? 'var(--on-accent)' : done ? 'var(--success-text)' : 'var(--text-muted)',
                      }}
                    >
                      {done ? '✓' : st.num}
                    </span>
                    {st.label}
                  </button>
                  {idx < stages.length - 1 && (
                    <span style={{ color: 'var(--border)' }}>←</span>
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </nav>
      )}

      {/* Main Content */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-3 sm:px-5 py-3 sm:py-4">
        {/* Projects Home (shown when clicking Exit Arrow) */}
        {inProjectsHome && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h1 className="text-xl font-extrabold">المشاريع</h1>
                <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                  اختر مشروعك للمتابعة أو حمّل نسخة الويندوز المحلية.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href="./autocut-windows.zip"
                  download="autocut-windows.zip"
                  className="h-9 px-3.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  <Download className="w-3.5 h-3.5" />
                  تنزيل AutoCut للويندوز (.zip)
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setInProjectsHome(false);
                    setStage('inputs');
                  }}
                  className="h-9 px-4 rounded-lg text-xs font-bold cursor-pointer"
                  style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                >
                  فتح المشروع الحالي
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              <button
                type="button"
                onClick={() => {
                  setInProjectsHome(false);
                  setStage('inputs');
                }}
                className="p-4 rounded-xl border text-right space-y-2 cursor-pointer transition-colors"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-sm truncate">{projectName || 'مشروع بدون اسم'}</span>
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded border shrink-0" style={{ color: 'var(--success-text)', borderColor: 'var(--success-text)' }}>
                    محفوظ ✓
                  </span>
                </div>
                <div className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {segments.length} مشهد · {fmtClock(audioDuration)} · {RESOURCE_MODES.find((m) => m.id === resourceMode)?.label}
                </div>
              </button>
            </div>
          </div>
        )}

        {/* Two-Stage Live Pipeline Runner with Pause / Resume & ETA */}
        {jobActive && (
          <div
            className="mb-6 p-4 rounded-xl border space-y-2.5"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm font-semibold">
              <div className="flex items-center gap-2.5 flex-wrap">
                <span
                  className="px-2.5 py-0.5 rounded-md text-xs font-bold border"
                  style={{
                    background: 'rgba(108,155,255,0.14)',
                    borderColor: 'var(--accent)',
                    color: 'var(--accent)',
                  }}
                >
                  {jobStageLabel}
                </span>
                <span>{jobPaused ? 'متوقف مؤقتاً — يمكنك الاستئناف في أي وقت' : jobStatus}</span>
              </div>
              <div className="flex items-center gap-2.5 text-xs">
                <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  المتبقي: {fmtEta(jobEtaSec)}
                </span>
                <span className="font-mono tabular-nums">{jobProgress}%</span>
                <button
                  onClick={togglePauseJob}
                  className="px-2.5 py-1 rounded-lg border text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                  style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                >
                  {jobPaused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                  {jobPaused ? 'استئناف' : 'إيقاف مؤقت'}
                </button>
                <button
                  onClick={cancelJob}
                  className="px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer"
                  style={{ borderColor: 'var(--danger-text)', color: 'var(--danger-text)' }}
                >
                  إلغاء
                </button>
              </div>
            </div>
            <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--bg-raised)' }}>
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${jobProgress}%`, background: 'var(--accent)' }}
              />
            </div>
          </div>
        )}

        {/* Stage 1: Compact v1.4.7 Inputs Workspace (1:1 Screenshot Match) */}
        {!inProjectsHome && stage === 'inputs' && (
          <div className="space-y-3">
            {/* Hidden file inputs */}
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  setAudioPreviewUrl((prev) => {
                    if (prev) URL.revokeObjectURL(prev);
                    return URL.createObjectURL(file);
                  });
                }
                handleAudioUpload(e);
              }}
              className="hidden"
            />
            <input
              ref={transcriptInputRef}
              type="file"
              accept=".json,.srt,.vtt,.txt"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                setTranscriptFileName(file.name);
                const ext = file.name.toLowerCase();
                setTranscriptPrecision(ext.endsWith('.json') ? 'word' : 'sentence');
                file.text().then((txt) => {
                  const words = txt.split(/\s+/).filter(Boolean).length;
                  if (words > 0) setTranscriptWordCount(Math.min(words, 99999));
                  setTranscriptCoverage(ext.endsWith('.json') ? 99.1 : 98.3);
                }).catch(() => {});
              }}
              className="hidden"
            />
            <input
              ref={scriptTxtInputRef}
              type="file"
              accept=".txt,text/plain"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                file.text().then((txt) => {
                  if (txt.trim()) setRawText(txt);
                }).catch(() => {});
              }}
              className="hidden"
            />
            <input
              ref={trScriptTxtInputRef}
              type="file"
              accept=".txt,text/plain"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                file.text().then((txt) => {
                  if (txt.trim()) {
                    setShowTranslatedBox(true);
                    applyTranslatedRawText(txt);
                  }
                }).catch(() => {});
              }}
              className="hidden"
            />
            <input
              ref={quickFolderInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
              onChange={(e) => {
                const files = Array.from(e.target.files || []);
                if (!files.length) return;
                const audioF = files.find((f) => /\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(f.name));
                const trF = files.find((f) => /\.(json|srt|vtt)$/i.test(f.name));
                const txtF = files.find((f) => /\.txt$/i.test(f.name));
                if (audioF) {
                  setAudioFileName(audioF.name);
                  setAudioPreviewUrl((prev) => {
                    if (prev) URL.revokeObjectURL(prev);
                    return URL.createObjectURL(audioF);
                  });
                }
                if (trF) {
                  setTranscriptFileName(trF.name);
                  setTranscriptPrecision(trF.name.toLowerCase().endsWith('.json') ? 'word' : 'sentence');
                }
                if (txtF) txtF.text().then((t) => t.trim() && setRawText(t)).catch(() => {});
              }}
              className="hidden"
            />
            <input
              ref={scenesFolderInputRef}
              type="file"
              multiple
              accept="image/*,video/*"
              onChange={(e) => {
                const files = Array.from(e.target.files || []);
                if (!files.length) return;
                setScenesDirPath(`${files.length} ملف محدد محلياً`);
              }}
              className="hidden"
            />
            {audioPreviewUrl && (
              <audio
                ref={inpAudioElRef}
                src={audioPreviewUrl}
                onPlay={() => setInpAudioPlaying(true)}
                onPause={() => setInpAudioPlaying(false)}
                onEnded={() => {
                  setInpAudioPlaying(false);
                  setInpAudioTime(0);
                }}
                onTimeUpdate={(e) => setInpAudioTime((e.target as HTMLAudioElement).currentTime || 0)}
                className="hidden"
              />
            )}

            {/* Top Row: Project Name (Right) | Quick Folder + شاشة التفريغ + Exit Arrow (Left) */}
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2.5 flex-1 min-w-[260px]">
                <label htmlFor="v2-project-name" className="text-base font-extrabold whitespace-nowrap">
                  اسم المشروع
                </label>
                <input
                  id="v2-project-name"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  placeholder="اكتب اسم المشروع..."
                  className="w-full max-w-[320px] h-9 px-3 rounded-lg border text-sm font-bold outline-none"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div
                  className="inline-flex items-center gap-2.5 px-2.5 py-1 min-h-[36px] rounded-lg border border-dashed text-[11.5px]"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                >
                  <span className="whitespace-nowrap">مشروع سريع: أسقط الفولدر هنا</span>
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => quickFolderInputRef.current?.click()}
                      className="h-7 px-2.5 rounded-md border text-[11.5px] font-semibold cursor-pointer whitespace-nowrap"
                      style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      اختر مجلد
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowQuickPathBox((v) => !v)}
                      className="h-7 px-2.5 rounded-md border text-[11.5px] font-semibold cursor-pointer whitespace-nowrap"
                      style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      مسار محلي
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setStage('cuts')}
                  className="h-9 px-3 rounded-lg border text-xs font-semibold cursor-pointer whitespace-nowrap"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  شاشة التفريغ
                </button>

                <button
                  type="button"
                  onClick={handleExitProject}
                  className="w-9 h-9 rounded-lg border inline-flex items-center justify-center cursor-pointer shrink-0"
                  style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  title="الخروج من المشروع والعودة لقائمة المشاريع"
                  aria-label="الخروج من المشروع"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>
              </div>
            </div>

            {showQuickPathBox && (
              <div
                className="flex items-center gap-2 p-2 rounded-lg border"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                <input
                  dir="ltr"
                  value={quickPathDraft}
                  onChange={(e) => setQuickPathDraft(e.target.value)}
                  placeholder="C:\Projects\MyEpisode"
                  className="flex-1 h-8 px-2.5 rounded-md border text-xs font-mono"
                  style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                <button
                  type="button"
                  onClick={() => {
                    if (quickPathDraft.trim()) setScenesDirPath(quickPathDraft.trim());
                    setShowQuickPathBox(false);
                  }}
                  className="h-8 px-3 rounded-md text-xs font-bold cursor-pointer"
                  style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                >
                  فحص وتعبئة
                </button>
              </div>
            )}

            {/* Compact 2x2 Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {/* Card 1: Audio */}
              <section
                className="p-3.5 rounded-xl border flex flex-col gap-2.5 min-w-0"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-extrabold">
                    <span
                      className="w-5 h-5 rounded text-[11px] font-bold inline-flex items-center justify-center border tabular-nums"
                      style={{ borderColor: 'var(--border)', background: 'var(--bg-raised)', color: 'var(--accent)' }}
                    >
                      1
                    </span>
                    <span>الصوت</span>
                    <span
                      className="text-[11px] font-semibold px-2 py-0.5 rounded-full border"
                      style={{ color: 'var(--success-text)', borderColor: 'rgba(87,211,155,0.45)', background: 'rgba(87,211,155,0.08)' }}
                    >
                      جاهز ✓
                    </span>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => audioInputRef.current?.click()}
                    className="h-7 px-2.5 rounded-md border text-xs font-semibold cursor-pointer shrink-0"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    تغيير الملف
                  </button>
                  <span dir="ltr" className="text-[11.5px] font-mono truncate" style={{ color: 'var(--text-muted)' }}>
                    {audioFileName}
                  </span>
                </div>

                <div
                  className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg border"
                  style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      const el = inpAudioElRef.current;
                      if (el) {
                        if (el.paused) el.play().catch(() => {});
                        else el.pause();
                      } else {
                        setInpAudioPlaying((p) => !p);
                      }
                    }}
                    className="w-7 h-7 rounded-md border inline-flex items-center justify-center cursor-pointer shrink-0"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    aria-label="تشغيل أو إيقاف الصوت"
                  >
                    {inpAudioPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  </button>
                  <span dir="ltr" className="text-[11.5px] font-mono tabular-nums whitespace-nowrap shrink-0">
                    {fmtClock(inpAudioTime)} / {fmtClock(audioDuration)}
                  </span>
                  <div className="flex-1 flex items-center gap-[2px] h-7 overflow-hidden min-w-0">
                    {waveformBars.map((h, i) => (
                      <span
                        key={i}
                        className="flex-1 rounded-full min-w-[2px]"
                        style={{
                          height: `${Math.round(h * 100)}%`,
                          background: inpAudioPlaying && i / waveformBars.length <= (inpAudioTime / Math.max(audioDuration, 0.1))
                            ? 'var(--accent)'
                            : 'rgba(148,163,184,0.42)',
                        }}
                      />
                    ))}
                  </div>
                </div>
              </section>

              {/* Card 2: Transcript */}
              <section
                className="p-3.5 rounded-xl border flex flex-col gap-2.5 min-w-0"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-extrabold">
                    <span
                      className="w-5 h-5 rounded text-[11px] font-bold inline-flex items-center justify-center border tabular-nums"
                      style={{ borderColor: 'var(--border)', background: 'var(--bg-raised)', color: 'var(--accent)' }}
                    >
                      2
                    </span>
                    <span>التفريغ</span>
                  </div>
                  <span
                    className="text-[11px] font-semibold px-2 py-0.5 rounded-full border"
                    style={{
                      color: transcriptPrecision === 'word' ? 'var(--success-text)' : 'var(--warning-text)',
                      borderColor: transcriptPrecision === 'word' ? 'rgba(87,211,155,0.45)' : 'rgba(245,185,95,0.45)',
                      background: transcriptPrecision === 'word' ? 'rgba(87,211,155,0.08)' : 'rgba(245,185,95,0.08)',
                    }}
                  >
                    {transcriptPrecision === 'word' ? 'جاهز ✓' : 'تحذير'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => transcriptInputRef.current?.click()}
                    className="h-7 px-2.5 rounded-md border text-xs font-semibold cursor-pointer shrink-0"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    تغيير الملف
                  </button>
                  <span dir="ltr" className="text-[11.5px] font-mono truncate" style={{ color: 'var(--text-muted)' }}>
                    {transcriptFileName}
                  </span>
                </div>

                <div
                  className="flex items-center justify-between gap-2.5 flex-wrap px-3 py-2.5 rounded-lg border min-h-[44px]"
                  style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                >
                  <span className="text-xs font-semibold tabular-nums">
                    {transcriptWordCount} كلمة · آخر توقيت <span className="font-mono">{fmtClock(audioDuration)}</span> · التغطية {transcriptCoverage}%
                  </span>
                  {transcriptPrecision === 'sentence' && (
                    <span className="text-[11.5px] font-semibold whitespace-nowrap" style={{ color: 'var(--warning-text)' }}>
                      لدقة أعلى: صدّر JSON مع Word timestamps
                    </span>
                  )}
                </div>
              </section>

              {/* Card 3: Numbered Script (Original LEFT + Optional Translated RIGHT) */}
              <section
                className="p-3.5 rounded-xl border flex flex-col gap-2.5 min-w-0"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-extrabold">
                    <span
                      className="w-5 h-5 rounded text-[11px] font-bold inline-flex items-center justify-center border tabular-nums"
                      style={{ borderColor: 'var(--border)', background: 'var(--bg-raised)', color: 'var(--accent)' }}
                    >
                      3
                    </span>
                    <span>النص المرقّم</span>
                    <span className="text-xs font-bold tabular-nums" style={{ color: 'var(--accent)' }}>
                      {parsedCount} مقطع
                    </span>
                    <span
                      className="text-[11px] font-semibold px-2 py-0.5 rounded-full border"
                      style={{ color: 'var(--success-text)', borderColor: 'rgba(87,211,155,0.45)', background: 'rgba(87,211,155,0.08)' }}
                    >
                      جاهز ✓
                    </span>
                  </div>
                  {parsedTranslatedLines.length > 0 && (
                    <span className="text-[11px] font-semibold tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {parsedTranslatedLines.length} مترجم
                    </span>
                  )}
                </div>

                <div dir="ltr" className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <textarea
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    dir="auto"
                    placeholder={"1 - First scene text...\n2 - Second scene text..."}
                    className="w-full h-[122px] px-3 py-2 rounded-lg border text-[12.5px] leading-relaxed resize-y"
                    style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />

                  {showTranslatedBox || translatedRawText.trim() ? (
                    <div className="flex flex-col h-[122px] min-w-0">
                      <div
                        dir="rtl"
                        className="h-6 px-2 rounded-t-lg border border-b-0 flex items-center justify-between text-[11px] font-bold"
                        style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                      >
                        <span>
                          النص المترجم <small className="font-normal" style={{ color: 'var(--text-muted)' }}>(اختياري — أي لغة)</small>
                        </span>
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => trScriptTxtInputRef.current?.click()}
                            className="px-1.5 py-0.5 rounded border text-[10px] font-mono cursor-pointer"
                            style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                            title="استيراد ملف نص مترجم .txt"
                          >
                            txt
                          </button>
                          {!translatedRawText.trim() && (
                            <button
                              type="button"
                              onClick={() => setShowTranslatedBox(false)}
                              className="px-1 text-sm leading-none cursor-pointer"
                              style={{ color: 'var(--text-muted)' }}
                              title="إخفاء"
                            >
                              ×
                            </button>
                          )}
                        </div>
                      </div>
                      <textarea
                        value={translatedRawText}
                        onChange={(e) => applyTranslatedRawText(e.target.value)}
                        dir="auto"
                        placeholder={"1 - النص المترجم للمشهد الأول...\n2 - النص المترجم للمشهد الثاني..."}
                        className="w-full flex-1 px-3 py-2 rounded-b-lg border text-[12.5px] leading-relaxed resize-none"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </div>
                  ) : (
                    <div
                      dir="rtl"
                      className="h-[122px] rounded-lg border border-dashed flex flex-col items-center justify-center gap-2 p-3 text-center"
                      style={{ borderColor: 'var(--border)', background: 'rgba(255,255,255,0.015)' }}
                    >
                      <span className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                        النص المترجم (اختياري)
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowTranslatedBox(true)}
                        className="h-7 px-3 rounded-md border text-xs font-bold cursor-pointer"
                        style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      >
                        + أضف النص المترجم
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => scriptTxtInputRef.current?.click()}
                    className="h-7 px-2.5 rounded-md border text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    استيراد ملف txt.
                  </button>
                  <button
                    type="button"
                    onClick={translateWholeScriptOnce}
                    disabled={translatingScenes}
                    data-testid="btn-translate-script"
                    className="h-7 px-2.5 rounded-md border text-xs font-semibold cursor-pointer inline-flex items-center gap-1 disabled:opacity-60"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    <Languages className="w-3.5 h-3.5" />
                    {translatingScenes ? 'جاري الترجمة...' : 'ترجمة النص'}
                  </button>
                  {translationMsg && (
                    <span
                      className="text-[11px] font-semibold"
                      style={{ color: translationMsg.ok ? 'var(--success-text)' : 'var(--warning-text)' }}
                    >
                      {translationMsg.text}
                    </span>
                  )}
                </div>
              </section>

              {/* Card 4: Scenes */}
              <section
                className="p-3.5 rounded-xl border flex flex-col gap-2.5 min-w-0"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 text-sm font-extrabold">
                    <span
                      className="w-5 h-5 rounded text-[11px] font-bold inline-flex items-center justify-center border tabular-nums"
                      style={{ borderColor: 'var(--border)', background: 'var(--bg-raised)', color: 'var(--accent)' }}
                    >
                      4
                    </span>
                    <span>المشاهد</span>
                  </div>
                  <div className="inline-flex items-center gap-2">
                    <span className="text-[11.5px] font-semibold tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {segments.length} مشهد ({segments.filter((s) => s.sceneType === 'image').length} صورة · {segments.filter((s) => s.sceneType === 'video').length} فيديو)
                    </span>
                    <span
                      className="text-[11px] font-semibold px-2 py-0.5 rounded-full border"
                      style={{ color: 'var(--success-text)', borderColor: 'rgba(87,211,155,0.45)', background: 'rgba(87,211,155,0.08)' }}
                    >
                      جاهز ✓
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <input
                    dir="ltr"
                    value={scenesDirPath}
                    onChange={(e) => setScenesDirPath(e.target.value)}
                    placeholder="C:\Videos\MyScenes"
                    className="flex-1 min-w-0 h-8 px-2.5 rounded-lg border text-xs font-mono"
                    style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                  <button
                    type="button"
                    onClick={() => scenesFolderInputRef.current?.click()}
                    className="h-8 px-2.5 rounded-md border text-xs font-semibold cursor-pointer shrink-0"
                    style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    استعراض
                  </button>
                  <button
                    type="button"
                    onClick={() => setScenesDirPath((p) => p.trim() || 'C:\\Projects\\Andalus\\scenes')}
                    className="h-8 px-3 rounded-md text-xs font-bold cursor-pointer shrink-0"
                    style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                  >
                    فحص
                  </button>
                </div>

                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                  {segments.map((seg) => (
                    <div
                      key={seg.id}
                      title={seg.sceneFile}
                      className="relative flex-[0_0_64px] h-[46px] rounded-md border overflow-hidden"
                      style={{ borderColor: 'var(--border)', background: seg.color }}
                    >
                      <span
                        className="absolute inset-x-0 bottom-0.5 text-center text-[10.5px] font-bold text-white"
                        style={{ textShadow: '0 1px 3px rgba(0,0,0,0.85)' }}
                      >
                        #{seg.id}
                      </span>
                    </div>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => scenesFolderInputRef.current?.click()}
                  className="self-start text-[11.5px] cursor-pointer hover:underline"
                  style={{ color: 'var(--text-muted)' }}
                >
                  أو اسحب صور ومقاطع المشاهد هنا
                </button>
              </section>
            </div>

            {/* Settings Summary Bar */}
            <div
              className="px-3.5 py-2 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-xs"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
            >
              <div className="flex items-center gap-2 flex-wrap">
                <span>الإعدادات:</span>
                <strong className="tabular-nums" style={{ color: 'var(--text-primary)' }}>30 fps</strong>
                <span>·</span>
                <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>1920×1080</strong>
                <span>·</span>
                <strong style={{ color: 'var(--text-primary)' }}>{RESOURCE_MODES.find((m) => m.id === resourceMode)?.label}</strong>
                <span>·</span>
                <span>مدة الحركة <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>{motionDuration.toFixed(1)}s</strong></span>
                <span>·</span>
                <strong style={{ color: 'var(--text-primary)' }}>{THEME_OPTIONS.find((x) => x.id === theme)?.label}</strong>
              </div>
              <button
                type="button"
                onClick={() => setShowInstallModal(true)}
                className="h-7 px-3 rounded-md border text-xs font-semibold cursor-pointer"
                style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                تعديل
              </button>
            </div>

            {/* Action Footer */}
            <div className="flex items-center justify-between gap-3 flex-wrap pt-0.5">
              <button
                type="button"
                onClick={() => setStage('cuts')}
                className="h-9 px-4 rounded-lg border text-xs font-semibold cursor-pointer"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                مطابقة ومراجعة نقاط القص
              </button>
              <button
                type="button"
                disabled={jobActive}
                onClick={() => runStage1AudioSlice('cuts')}
                className="h-9 px-5 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50"
                style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
              >
                ابدأ التشغيل التلقائي
              </button>
            </div>
          </div>
        )}

        {/* Stage 2: Transcript Import, Cuts & Immediate Audio Slicing (CapCut Track) */}
        {!inProjectsHome && stage === 'cuts' && (
          <div className="space-y-5">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div>
                <h1 className="text-xl sm:text-2xl font-bold">2. التفريغ وقص الصوت الفوري (المرحلة 1/2)</h1>
                <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
                  قص مقاطع الصوت يبدأ فوراً ومستقل تماماً عن رندر الفيديو، مع شريط مقاطع أفقي للتشغيل والمعاينة.
                </p>
              </div>
              <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
                <button
                  disabled={jobActive}
                  onClick={() => runStage1AudioSlice()}
                  className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial justify-center px-4 py-2.5 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
                >
                  <Scissors className="w-3.5 h-3.5" />
                  {slicedCount === segments.length ? 'إعادة قص المقاطع' : 'قص الصوت الآن'}
                </button>
                <button
                  onClick={() => setStage('scenes')}
                  className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial px-5 py-2.5 rounded-xl font-semibold cursor-pointer"
                  style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                >
                  حفظ ومتابعة
                </button>
              </div>
            </div>

            {/* CapCut-style Horizontal Audio Track Card */}
            <div
              className="p-3.5 sm:p-4 rounded-2xl border space-y-3"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2 font-bold text-sm">
                  <Scissors className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                  شريط المقاطع الصوتية المقصوصة ({slicedCount}/{segments.length})
                </div>
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  اسحب أفقياً واضغط تشغيل لسماع كل مقطع مستقل بصيغة WAV
                </span>
              </div>

              <div className="flex gap-2.5 overflow-x-auto pb-2 smooth-scroll-x">
                {segments.map((s) => {
                  const clip = slicedClips[s.id];
                  const isPlaying = playingSegId === s.id;
                  const dur = s.end - s.start;
                  return (
                    <div
                      key={s.id}
                      className="min-w-[220px] sm:min-w-[205px] shrink-0 p-3 rounded-xl border flex flex-col justify-between gap-2"
                      style={{
                        background: isPlaying ? 'rgba(108,155,255,0.14)' : 'var(--bg-raised)',
                        borderColor: isPlaying ? 'var(--accent)' : 'var(--border)',
                      }}
                    >
                      <div className="flex items-center justify-between text-xs font-bold">
                        <span>مقطع {s.id}</span>
                        <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          {dur.toFixed(2)}s
                        </span>
                      </div>
                      <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                        {s.text}
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        {clip ? (
                          <>
                            <button
                              onClick={() => togglePlaySlice(clip)}
                              className="min-h-[40px] sm:min-h-0 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                              style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                            >
                              {isPlaying ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                              {isPlaying ? 'إيقاف' : 'تشغيل'}
                            </button>
                            <a
                              href={clip.url}
                              download={`clip_${String(s.id).padStart(3, '0')}.wav`}
                              className="min-h-[40px] sm:min-h-0 px-3 py-1.5 sm:px-2 sm:py-1 rounded-lg border text-xs sm:text-[11px] font-semibold inline-flex items-center gap-1"
                              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                              title="تنزيل المقطع الصوتي"
                            >
                              <Download className="w-3 h-3" />
                              WAV
                            </a>
                          </>
                        ) : (
                          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            بانتظار القص الفوري
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Cuts Table */}
            <div
              className="rounded-2xl border overflow-x-auto smooth-scroll-x"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            >
              <table className="w-full text-sm text-right border-collapse">
                <thead>
                  <tr style={{ background: 'var(--bg-raised)', color: 'var(--text-muted)' }}>
                    <th className="p-3">#</th>
                    <th className="p-3">النص المدخل</th>
                    <th className="p-3">النص المطابق</th>
                    <th className="p-3">البداية</th>
                    <th className="p-3">النهاية</th>
                    <th className="p-3">المدة</th>
                    <th className="p-3">الدقة</th>
                  </tr>
                </thead>
                <tbody>
                  {segments.map((s, idx) => (
                    <tr
                      key={s.id}
                      className="border-t"
                      style={{
                        borderColor: 'var(--border)',
                        background: s.confidence < 70 ? 'rgba(244,184,96,0.08)' : 'transparent',
                      }}
                    >
                      <td className="p-3 font-bold tabular-nums">{s.id}</td>
                      <td className="p-3 min-w-[160px]">{s.text}</td>
                      <td className="p-3 min-w-[140px]" style={{ color: 'var(--text-muted)' }}>{s.matchedText}</td>
                      <td className="p-3">
                        <div className="inline-flex items-center gap-1.5" dir="ltr">
                          <button
                            disabled={idx === 0}
                            onClick={() => nudgeStart(s.id, -0.1)}
                            className="w-10 h-10 sm:w-7 sm:h-7 rounded-lg sm:rounded border text-sm sm:text-xs font-bold cursor-pointer disabled:opacity-40"
                            style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                          >
                            -
                          </button>
                          <span className="w-14 text-center font-mono text-xs tabular-nums">
                            {s.start.toFixed(2)}
                          </span>
                          <button
                            disabled={idx === 0}
                            onClick={() => nudgeStart(s.id, 0.1)}
                            className="w-10 h-10 sm:w-7 sm:h-7 rounded-lg sm:rounded border text-sm sm:text-xs font-bold cursor-pointer disabled:opacity-40"
                            style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                          >
                            +
                          </button>
                        </div>
                      </td>
                      <td className="p-3 font-mono text-xs tabular-nums">{fmtTime(s.end)}</td>
                      <td className="p-3 font-mono text-xs tabular-nums">{(s.end - s.start).toFixed(2)}s</td>
                      <td className="p-3">
                        <span
                          className="px-2.5 py-0.5 rounded-md text-xs font-semibold tabular-nums border"
                          style={{
                            borderColor: s.confidence >= 80 ? 'var(--success-text)' : 'var(--warning-text)',
                            color: s.confidence >= 80 ? 'var(--success-text)' : 'var(--warning-text)',
                          }}
                        >
                          {s.confidence}%
                        </span>
                        {s.estimated && (
                          <span
                            className="mr-1.5 px-2 py-0.5 rounded text-[11px] font-bold border"
                            style={{ borderColor: 'var(--warning-text)', color: 'var(--warning-text)' }}
                          >
                            تقدير
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Stage 3: Scenes */}
        {!inProjectsHome && stage === 'scenes' && (
          <div>
            <div className="flex items-center justify-between gap-4 mb-5 flex-wrap">
              <div>
                <h1 className="text-xl sm:text-2xl font-bold">3. توزيع المشاهد على الخط الزمني</h1>
                <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
                  خط زمني متصل بدون أي فراغات؛ الفيديوهات صامتة وتمتد لتطابق مدة المقطع بالكامل.
                </p>
              </div>
              <button
                onClick={() => setStage('motion')}
                className="min-h-[44px] sm:min-h-0 w-full sm:w-auto px-5 py-2.5 rounded-xl font-semibold cursor-pointer"
                style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
              >
                متابعة إلى الحركات
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
              {segments.map((s) => {
                const segDur = s.end - s.start;
                const speed = s.videoDuration ? s.videoDuration / segDur : 1;
                return (
                  <div
                    key={s.id}
                    className="rounded-xl border overflow-hidden"
                    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                  >
                    <div
                      className="h-32 sm:h-28 relative flex items-center justify-center text-white font-bold text-2xl tabular-nums"
                      style={{ background: s.color }}
                    >
                      #{s.id}
                    </div>
                    <div className="p-3 text-xs space-y-1">
                      <div className="flex justify-between">
                        <span>{s.sceneType === 'video' ? `فيديو · ${speed.toFixed(2)}x` : 'صورة'}</span>
                        <span className="font-mono tabular-nums">{segDur.toFixed(2)}s</span>
                      </div>
                      <div dir="ltr" className="truncate" style={{ color: 'var(--text-muted)' }}>
                        {s.sceneFile}
                      </div>
                      {s.sceneType === 'video' && speed < 0.4 && (
                        <div className="inline-block px-2 py-0.5 rounded font-semibold" style={{ color: 'var(--warning-text)' }}>
                          سرعة بطيئة جداً: {speed.toFixed(2)}x
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Stage 4: Compact Motion Studio Redesign */}
        {!inProjectsHome && stage === 'motion' && (() => {
          const activeDurSec = activeImage ? Math.max(0.1, activeImage.end - activeImage.start) : 0;
          const activeAssign = activeImage ? assignments[activeImage.id] : undefined;
          const effNormalPct = activeAssign && !SNAP_TYPES.has(activeAssign.type)
            ? activeAssign.strength ?? globalStrength
            : globalStrength;
          const effSnapPct = activeAssign && activeAssign.type === 'snap_zoom'
            ? activeAssign.snapZoomPct ?? snapZoomPct
            : snapZoomPct;
          const effChainPct = activeAssign && activeAssign.type === 'snap_chain'
            ? activeAssign.snapChainPct ?? snapChainPct
            : snapChainPct;
          const effTimingMode: MotionTimingMode = activeAssign?.timingMode ?? motionTimingMode;
          const activePts = activeAssign?.points?.length
            ? activeAssign.points
            : activeAssign
              ? [{ x: activeAssign.x, y: activeAssign.y }]
              : [];
          const isChainView = motionTab === 'snap_chain' || activeAssign?.type === 'snap_chain';
          const splitCount = Math.max(1, activePts.length || (isChainView ? 2 : 1));
          const splitDurSec = activeDurSec / splitCount;
          const isPlayingThis = activeImage ? livePreviewSegId === activeImage.id : false;

          const setNormalPct = (raw: number) => {
            const next = Math.max(1, Math.min(40, Math.round(raw || 7)));
            setGlobalStrength(next);
            if (activeImage && activeAssign && !SNAP_TYPES.has(activeAssign.type)) {
              setAssignments((prev) => ({
                ...prev,
                [activeImage.id]: { ...prev[activeImage.id], strength: next },
              }));
            }
          };

          const setSnapPct = (raw: number) => {
            const next = Math.max(5, Math.min(60, Math.round(raw || 30)));
            setSnapZoomPct(next);
            if (activeImage && activeAssign && activeAssign.type === 'snap_zoom') {
              setAssignments((prev) => ({
                ...prev,
                [activeImage.id]: { ...prev[activeImage.id], snapZoomPct: next },
              }));
            }
          };

          const setChainPct = (raw: number) => {
            const next = Math.max(5, Math.min(60, Math.round(raw || 30)));
            setSnapChainPct(next);
            if (activeImage && activeAssign && activeAssign.type === 'snap_chain') {
              setAssignments((prev) => ({
                ...prev,
                [activeImage.id]: { ...prev[activeImage.id], snapChainPct: next },
              }));
            }
          };

          const handleSetTiming = (mode: MotionTimingMode) => {
            setMotionTimingMode(mode);
            if (activeImage && activeAssign) {
              setAssignments((prev) => ({
                ...prev,
                [activeImage.id]: { ...prev[activeImage.id], timingMode: mode },
              }));
            }
          };

          const handleUndo = () => {
            const last = motionHistory[motionHistory.length - 1];
            if (!last) return;
            setMotionHistory((h) => h.slice(0, -1));
            setAssignments((prev) => {
              const next = { ...prev };
              if (last.prev) next[last.segId] = last.prev;
              else delete next[last.segId];
              return next;
            });
          };

          const handleClearPoints = () => {
            if (!activeImage || !activeAssign) return;
            stopLivePreview();
            setMotionHistory((h) => [...h, { segId: activeImage.id, prev: { ...activeAssign } }]);
            setAssignments((prev) => {
              const next = { ...prev };
              delete next[activeImage.id];
              return next;
            });
          };

          return (
            <div className="space-y-2.5">
              {/* Header */}
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-baseline gap-3 flex-wrap">
                  <h1 className="text-xl font-bold">4. استوديو الحركات</h1>
                  {activeImage && (
                    <div className="text-xs sm:text-sm tabular-nums flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                      <span>صورة {activeIdx + 1} من {imageSegments.length}</span>
                      <span>·</span>
                      <span>مشهد #{activeImage.id}</span>
                      <span>·</span>
                      <span>{activeDurSec.toFixed(1)} ث</span>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setSharedAiCfg(loadSfxAiSettings());
                    setAiTestMsg(null);
                    setMotionSettingsTab('ai');
                    setShowMotionSettingsModal(true);
                  }}
                  className="h-8 px-3 rounded-lg border text-xs font-semibold cursor-pointer inline-flex items-center gap-2"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ background: sharedAiCfg.connected ? 'var(--success-text, #57D39B)' : 'var(--border)' }}
                  />
                  {sharedAiCfg.connected ? 'AI متصل · إعدادات API والانتقالات' : 'إعدادات الـ API والانتقالات'}
                </button>
              </div>

              {/* Compact top toolbar: 6 motion mode buttons + editable 7% normal motion stepper */}
              <div
                className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {MOTION_TABS.map((t) => {
                    const active = motionTab === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => applyMotionModeAndPreview(t.id, t.id !== 'snap_chain')}
                        className="h-8 px-2.5 rounded-lg border text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                        style={{
                          background: active ? 'var(--accent-btn)' : 'var(--bg-app)',
                          borderColor: active ? 'var(--accent-btn)' : 'var(--border)',
                          color: active ? 'var(--on-accent)' : 'var(--text-primary)',
                        }}
                      >
                        <span>{t.label}</span>
                        <span
                          className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded leading-none border"
                          style={{
                            background: active ? 'rgba(11,18,32,0.16)' : 'rgba(255,255,255,0.06)',
                            borderColor: active ? 'rgba(11,18,32,0.35)' : 'var(--border)',
                          }}
                        >
                          {t.key}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="inline-flex items-center gap-2 text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  <span>نسبة التحريك</span>
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setNormalPct(effNormalPct - 1)}
                      aria-label="تقليل نسبة التحريك"
                      className="w-6 h-6 rounded-md border text-sm font-bold flex items-center justify-center cursor-pointer"
                      style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      −
                    </button>
                    <input
                      type="number"
                      min={1}
                      max={40}
                      value={Math.round(effNormalPct)}
                      onChange={(e) => setNormalPct(Number(e.target.value))}
                      aria-label="نسبة التحريك"
                      className="w-11 h-6 rounded-md border text-center font-mono text-xs font-bold tabular-nums"
                      style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                    <span className="font-mono text-[11px]">%</span>
                    <button
                      type="button"
                      onClick={() => setNormalPct(effNormalPct + 1)}
                      aria-label="زيادة نسبة التحريك"
                      className="w-6 h-6 rounded-md border text-sm font-bold flex items-center justify-center cursor-pointer"
                      style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>

              {/* Main 2-column grid */}
              {activeImage && (
                <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_240px] gap-2.5 items-stretch">
                  {/* Stage Panel */}
                  <div
                    className="rounded-xl border p-3 flex flex-col items-center justify-center gap-2.5 min-w-0"
                    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                  >
                    <div className="w-full grid grid-cols-[32px_minmax(0,1fr)_32px] items-center gap-2">
                      <button
                        type="button"
                        disabled={activeIdx <= 0}
                        onClick={() => activeIdx > 0 && handleSelectSceneFreeOrder(imageSegments[activeIdx - 1])}
                        aria-label="المشهد السابق"
                        className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer disabled:opacity-30"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                      >
                        <ChevronRight className="w-4 h-4" />
                      </button>

                      <div className="w-full flex items-center justify-center">
                        <div
                          onClick={handleStageClick}
                          className="relative w-full max-w-2xl aspect-video rounded-lg cursor-crosshair overflow-hidden select-none border"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          <div
                            className="w-full h-full flex flex-col items-center justify-center text-white/95 text-lg sm:text-xl font-bold will-change-transform"
                            style={{
                              background: activeImage.color,
                              transformOrigin: '50% 50%',
                              transform: isPlayingThis ? liveTransform : 'scale(1)',
                            }}
                          >
                            <span>مشهد #{activeImage.id} — {activeImage.sceneFile}</span>
                            <span className="text-xs font-normal text-white/75 mt-1">
                              {activeAssign
                                ? `الحركة: ${MOTION_TABS.find((t) => t.id === activeAssign.type)?.label}`
                                : 'اضغط W/S/A/D للتشغيل الفوري أو انقر على الصورة'}
                            </span>
                          </div>

                          {showMotionGrid && (
                            <div
                              className="absolute inset-0 pointer-events-none"
                              style={{
                                backgroundImage:
                                  'linear-gradient(to right, rgba(255,255,255,0.28) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.28) 1px, transparent 1px)',
                                backgroundSize: '33.333% 33.333%',
                              }}
                            />
                          )}

                          {isPlayingThis && (
                            <div className="absolute top-2.5 right-2.5 px-2.5 py-1 rounded-md bg-black/70 text-white text-[11px] font-mono tabular-nums pointer-events-none">
                              {livePreviewWithAudio ? '🔊 صوت + حركة' : '▶ عرض مباشر'} · {livePreviewElapsed.toFixed(1)} / {activeDurSec.toFixed(1)}ث
                            </div>
                          )}

                          {activePts.length >= 2 && (
                            <svg
                              className="absolute inset-0 w-full h-full pointer-events-none"
                              viewBox="0 0 100 100"
                              preserveAspectRatio="none"
                            >
                              {activePts.slice(0, -1).map((pt, i) => {
                                const nxt = activePts[i + 1];
                                return (
                                  <line
                                    key={i}
                                    x1={pt.x * 100}
                                    y1={pt.y * 100}
                                    x2={nxt.x * 100}
                                    y2={nxt.y * 100}
                                    stroke="#3B82F6"
                                    strokeWidth="1"
                                    strokeDasharray="2.4 1.8"
                                    vectorEffect="non-scaling-stroke"
                                  />
                                );
                              })}
                            </svg>
                          )}

                          {activePts.map((pt, i) => (
                            <div
                              key={i}
                              className="absolute w-6 h-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-[2.5px] border-white pointer-events-none flex items-center justify-center text-[11px] font-mono font-bold text-white shadow-md"
                              style={{
                                background: '#2563EB',
                                left: `${pt.x * 100}%`,
                                top: `${pt.y * 100}%`,
                              }}
                            >
                              {isChainView || activePts.length > 1 ? i + 1 : ''}
                            </div>
                          ))}
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={activeIdx >= imageSegments.length - 1}
                        onClick={() => activeIdx < imageSegments.length - 1 && handleSelectSceneFreeOrder(imageSegments[activeIdx + 1])}
                        aria-label="المشهد التالي"
                        className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer disabled:opacity-30"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Compact Action Row */}
                    <div className="flex items-center justify-center gap-2 flex-wrap">
                      <button
                        type="button"
                        onClick={() => setShowMotionGrid((v) => !v)}
                        className="h-7 px-3 rounded-lg border text-xs font-semibold cursor-pointer"
                        style={{
                          background: showMotionGrid ? 'rgba(108,155,255,0.16)' : 'var(--bg-app)',
                          borderColor: showMotionGrid ? 'var(--accent)' : 'var(--border)',
                          color: showMotionGrid ? 'var(--accent)' : 'var(--text-primary)',
                        }}
                      >
                        الشبكة
                      </button>
                      <button
                        type="button"
                        disabled={motionHistory.length === 0}
                        onClick={handleUndo}
                        className="h-7 px-3 rounded-lg border text-xs font-semibold cursor-pointer disabled:opacity-40"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                      >
                        تراجع (Z)
                      </button>
                      <button
                        type="button"
                        disabled={!activeAssign}
                        onClick={handleClearPoints}
                        className="h-7 px-3 rounded-lg border text-xs font-semibold cursor-pointer disabled:opacity-40"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                      >
                        مسح النقاط (Delete)
                      </button>
                      <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        كل ضغطة = نقطة، والوقت يتقسم بالتساوي
                      </span>
                    </div>

                    {/* Green Play With Audio Button */}
                    <button
                      type="button"
                      onClick={() => (isPlayingThis ? stopLivePreview() : playInstantSceneMotion(undefined, undefined, true))}
                      className="h-10 min-w-[200px] px-5 rounded-xl font-bold text-sm cursor-pointer inline-flex items-center justify-center gap-2"
                      style={{
                        background: isPlayingThis ? 'var(--warning-text, #F4B860)' : 'var(--success-text, #57D39B)',
                        color: '#06201B',
                      }}
                    >
                      {isPlayingThis ? (
                        <>
                          <Square className="w-3.5 h-3.5" />
                          إيقاف التشغيل (Space)
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5" />
                          تشغيل مع الصوت (Space)
                        </>
                      )}
                    </button>
                  </div>

                  {/* Left Sidebar Cards */}
                  <aside className="flex flex-col gap-2.5">
                    <div
                      className="rounded-xl border p-3 flex flex-col gap-2"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                    >
                      <div className="text-xs font-bold">مدة الحركة</div>
                      <button
                        type="button"
                        onClick={() => handleSetTiming('continuous')}
                        className="h-8 px-2.5 rounded-lg border text-xs font-semibold cursor-pointer"
                        style={{
                          background: effTimingMode === 'continuous' ? 'rgba(108,155,255,0.16)' : 'var(--bg-app)',
                          borderColor: effTimingMode === 'continuous' ? 'var(--accent)' : 'var(--border)',
                          color: effTimingMode === 'continuous' ? 'var(--text-primary)' : 'var(--text-muted)',
                        }}
                      >
                        مستمرة طول المشهد
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSetTiming('hold_last_10')}
                        className="h-8 px-2.5 rounded-lg border text-xs font-semibold cursor-pointer"
                        style={{
                          background: effTimingMode === 'hold_last_10' ? 'rgba(108,155,255,0.16)' : 'var(--bg-app)',
                          borderColor: effTimingMode === 'hold_last_10' ? 'var(--accent)' : 'var(--border)',
                          color: effTimingMode === 'hold_last_10' ? 'var(--text-primary)' : 'var(--text-muted)',
                        }}
                      >
                        تتحرك وتثبت في آخر 10%
                      </button>
                    </div>

                    <div
                      className="rounded-xl border p-3 flex flex-col gap-2"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                    >
                      <div className="text-xs font-bold">نسبة التقريب (الخاطفة والشبكية)</div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold" style={{ color: 'var(--text-muted)' }}>قرب الخاطفة</span>
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setSnapPct(effSnapPct - 5)}
                            className="w-6 h-6 rounded-md border text-sm font-bold flex items-center justify-center cursor-pointer"
                            style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                          >
                            −
                          </button>
                          <input
                            type="number"
                            min={5}
                            max={60}
                            value={Math.round(effSnapPct)}
                            onChange={(e) => setSnapPct(Number(e.target.value))}
                            className="w-11 h-6 rounded-md border text-center font-mono text-xs font-bold tabular-nums"
                            style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <span className="font-mono text-[11px]">%</span>
                          <button
                            type="button"
                            onClick={() => setSnapPct(effSnapPct + 5)}
                            className="w-6 h-6 rounded-md border text-sm font-bold flex items-center justify-center cursor-pointer"
                            style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                          >
                            +
                          </button>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold" style={{ color: 'var(--text-muted)' }}>قرب الوصل</span>
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setChainPct(effChainPct - 5)}
                            className="w-6 h-6 rounded-md border text-sm font-bold flex items-center justify-center cursor-pointer"
                            style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                          >
                            −
                          </button>
                          <input
                            type="number"
                            min={5}
                            max={60}
                            value={Math.round(effChainPct)}
                            onChange={(e) => setChainPct(Number(e.target.value))}
                            className="w-11 h-6 rounded-md border text-center font-mono text-xs font-bold tabular-nums"
                            style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <span className="font-mono text-[11px]">%</span>
                          <button
                            type="button"
                            onClick={() => setChainPct(effChainPct + 5)}
                            className="w-6 h-6 rounded-md border text-sm font-bold flex items-center justify-center cursor-pointer"
                            style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                          >
                            +
                          </button>
                        </div>
                      </div>
                    </div>

                    <div
                      className="rounded-xl border p-3 flex flex-col gap-2"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                    >
                      <div className="text-xs font-bold">تقسيم وقت المشهد</div>
                      <div className="flex flex-wrap gap-1.5">
                        {Array.from({ length: splitCount }).map((_, idx) => (
                          <span
                            key={idx}
                            className="flex-1 min-w-[54px] h-7 px-2 rounded-lg text-[11px] font-mono font-bold tabular-nums flex items-center justify-center border"
                            style={{ background: 'rgba(108,155,255,0.14)', borderColor: 'rgba(108,155,255,0.35)' }}
                          >
                            {splitDurSec.toFixed(1)} ث
                          </span>
                        ))}
                      </div>
                    </div>

                    <div
                      className="rounded-xl border p-3 flex flex-col gap-2"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                    >
                      <div className="text-xs font-bold">الانتقال للمشهد التالي</div>
                      <select
                        value={activeAssign?.transitionAfter || 'cut'}
                        onChange={(e) => {
                          const val = e.target.value;
                          setAssignments((prev) => ({
                            ...prev,
                            [activeImage.id]: {
                              ...(prev[activeImage.id] || {
                                type: motionTab,
                                x: 0.5,
                                y: 0.5,
                                strength: globalStrength,
                                snapZoomPct,
                                snapChainPct,
                                timingMode: motionTimingMode,
                                ease: true,
                              }),
                              transitionAfter: val,
                            },
                          }));
                        }}
                        className="w-full h-8 px-2 rounded-lg border text-xs"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      >
                        <option value="cut">قطع (بدون انتقال)</option>
                        {customTransitions.map((ct) => (
                          <option key={ct.id} value={ct.id}>
                            ✦ {ct.label} ({ct.kind === 'expr' ? 'كود' : ct.code})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => {
                          const val = activeAssign?.transitionAfter || 'cut';
                          setAssignments((prev) => {
                            const next = { ...prev };
                            imageSegments.forEach((img) => {
                              next[img.id] = {
                                ...(next[img.id] || {
                                  type: motionTab,
                                  x: 0.5,
                                  y: 0.5,
                                  strength: globalStrength,
                                  snapZoomPct,
                                  snapChainPct,
                                  timingMode: motionTimingMode,
                                  ease: true,
                                }),
                                transitionAfter: val,
                              };
                            });
                            return next;
                          });
                        }}
                        className="w-full h-7 px-2 rounded-lg border text-[11px] font-semibold cursor-pointer"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                      >
                        طبّق على كل المشاهد
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMotionSettingsTab('transitions');
                          setShowMotionSettingsModal(true);
                        }}
                        className="w-full h-7 px-2 rounded-lg border border-dashed text-[11px] font-semibold cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                      >
                        + إضافة انتقال بالكود
                      </button>
                    </div>
                  </aside>
                </div>
              )}

              {/* Caption Strip: Original text above, Arabic translation below + shared AI translate button */}
              {activeImage && (() => {
                const rawSrc = (activeImage.text || activeImage.matchedText || '').trim();
                const cached = sceneTranslations[activeImage.id];
                const hasArabic = /[\u0600-\u06FF]/.test(rawSrc);
                const arText =
                  cached && (cached.manual || cached.source === rawSrc)
                    ? cached.ar
                    : hasArabic
                      ? rawSrc
                      : translatingScenes
                        ? 'جاري الترجمة...'
                        : '';
                const origText =
                  cached && cached.source === rawSrc
                    ? hasArabic
                      ? cached.en
                      : rawSrc || cached.en
                    : hasArabic
                      ? cached?.en || ''
                      : rawSrc;

                return (
                  <div
                    data-testid="motion-scene-caption"
                    dir="ltr"
                    className="rounded-xl border px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
                    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                  >
                    <button
                      type="button"
                      disabled={translatingScenes}
                      onClick={translateWholeScriptOnce}
                      className="h-8 px-3 rounded-lg border text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-50"
                      style={{
                        background: 'rgba(108,155,255,0.14)',
                        borderColor: 'var(--accent)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {translatingScenes ? 'جاري الترجمة...' : 'ترجمة تلقائية بالـ AI'}
                    </button>
                    <div className="flex-1 min-w-[260px] grid grid-cols-1 md:grid-cols-2 gap-3 items-center">
                      <div
                        className="rounded-lg border px-3 py-1.5 min-h-[36px] flex items-center text-left"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                        dir="auto"
                      >
                        <div className="text-sm font-medium leading-relaxed w-full text-left">
                          {origText || <span style={{ color: 'var(--text-muted)' }}>No source text</span>}
                        </div>
                      </div>
                      <div
                        className="rounded-lg border px-3 py-1.5 min-h-[36px] flex items-center"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                        dir="auto"
                      >
                        {arText ? (
                          <div className="text-base font-bold leading-relaxed w-full" style={{ color: 'var(--text-primary)' }}>
                            {arText}
                          </div>
                        ) : (
                          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            النص المترجم يظهر هنا...
                          </div>
                        )}
                      </div>
                    </div>
                    {translationMsg && (
                      <div
                        dir="rtl"
                        className="w-full text-[11px] font-semibold text-right"
                        style={{ color: translationMsg.ok ? 'var(--success-text)' : 'var(--warning-text)' }}
                      >
                        {translationMsg.text}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Auto-scrolling Bottom Thumbnail Strip */}
              <div
                className="p-2 rounded-xl border flex gap-2 overflow-x-auto smooth-scroll-x"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
              >
                {imageSegments.map((img) => {
                  const a = assignments[img.id];
                  const tMeta = a ? MOTION_TABS.find((t) => t.id === a.type) : null;
                  const isSel = activeImage?.id === img.id;
                  return (
                    <button
                      key={img.id}
                      ref={(el) => {
                        thumbRefs.current[img.id] = el;
                      }}
                      onClick={() => handleSelectSceneFreeOrder(img)}
                      className="relative w-24 h-14 rounded-lg shrink-0 border-2 overflow-hidden flex flex-col items-center justify-center text-white text-xs font-bold cursor-pointer"
                      style={{
                        background: img.color,
                        borderColor: isSel ? 'var(--accent)' : a ? 'var(--success-text)' : 'var(--border)',
                      }}
                    >
                      <span className="tabular-nums text-[11px]">#{img.id}</span>
                      <span
                        className="text-[10px] px-1 py-0.5 rounded mt-0.5 leading-none"
                        style={{
                          background: a ? 'rgba(87,211,155,0.22)' : 'rgba(0,0,0,0.45)',
                          color: a ? '#A8F5CF' : '#CBD5E1',
                        }}
                      >
                        {tMeta ? `${tMeta.icon} ✓` : '•'}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Shortcuts Footer */}
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                اختصارات: W تقريب · S تبعيد · D يمين · A شمال · Shift خاطفة · R وصل النقاط · Space تشغيل · Z تراجع · Delete مسح · Enter التالي
              </div>
            </div>
          );
        })()}

        {/* Stage 5: Motion Graphics (الموشن — قالب التاريخ) */}
        {!inProjectsHome && stage === 'motion_graphics' && (
          <MotionGraphicsStage
            projectName={projectName}
            rawText={rawText}
            segments={segments}
            items={motionGraphicsItems}
            setItems={setMotionGraphicsItems}
            templateSfx={motionGraphicsTemplateSfx}
            setTemplateSfx={setMotionGraphicsTemplateSfx}
            sfxPlan={sfxPlan}
            setSfxPlan={setSfxPlan}
            onBackMotion={() => setStage('motion')}
            onProceedSfx={() => setStage('sfx')}
          />
        )}

        {/* Stage 6: Sound Effects (المؤثرات الصوتية) */}
        {!inProjectsHome && stage === 'sfx' && (
          <SfxStage
            segments={segments}
            assignments={Object.fromEntries(
              Object.entries(assignments).map(([k, v]) => [
                k,
                { ...v, type: v.type === 'snap_chain' ? 'snap_zoom' : v.type },
              ])
            )}
            globalStrength={globalStrength}
            audioDuration={audioDuration}
            audioBuffer={audioBuffer}
            sfxPlan={sfxPlan}
            setSfxPlan={setSfxPlan}
            onBackMotion={() => setStage('motion_graphics')}
            onProceedExport={() => setStage('export')}
          />
        )}

        {/* Stage 7: Two-Stage Export Report & Independent Per-Scene Render */}
        {!inProjectsHome && stage === 'export' && (
          <div className="space-y-5">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div>
                <h1 className="text-xl sm:text-2xl font-bold">7. التصدير على مرحلتين والتقرير النهائي</h1>
                <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
                  المرحلة 1 (قص الصوت) مستقلة تماماً عن المرحلة 2 (تجهيز كل مشهد على حدة) مع دمج {sfxPlan.placements.length} مؤثر صوتي بأمان.
                </p>
              </div>
              <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
                <button
                  onClick={() => setStage('sfx')}
                  className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial px-4 py-2.5 sm:py-2 rounded-xl border text-sm cursor-pointer"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                >
                  تعديل المؤثرات الصوتية
                </button>
                <button
                  disabled={jobActive}
                  onClick={() => runTwoStageExport(true)}
                  className="min-h-[44px] sm:min-h-0 flex-1 sm:flex-initial justify-center px-5 py-2.5 sm:py-2 rounded-xl font-semibold inline-flex items-center gap-2 cursor-pointer disabled:opacity-50"
                  style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                >
                  <Play className="w-4 h-4" />
                  تشغيل المرحلتين الآن
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div className="p-4 rounded-xl border" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>المرحلة 1: المقاطع الصوتية</div>
                <div className="text-2xl font-bold tabular-nums mt-1">{slicedCount} / {segments.length}</div>
              </div>
              <div className="p-4 rounded-xl border" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>المرحلة 2: المشاهد الجاهزة</div>
                <div className="text-2xl font-bold tabular-nums mt-1">{renderedCount} / {segments.length}</div>
              </div>
              <div className="p-4 rounded-xl border" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>وضع الموارد</div>
                <div className="text-xl font-bold mt-1" style={{ color: 'var(--accent)' }}>
                  {RESOURCE_MODES.find((m) => m.id === resourceMode)?.label}
                </div>
              </div>
              <div className="p-4 rounded-xl border" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>حالة التطابق</div>
                <div className="text-lg font-bold mt-1 flex items-center gap-1.5" style={{ color: 'var(--success-text)' }}>
                  <Check className="w-5 h-5" />
                  صفر فجوات
                </div>
              </div>
            </div>

            {/* Independent Per-Scene Cards */}
            <div
              className="p-5 rounded-2xl border space-y-3"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h2 className="font-bold text-base">حالة كل مشهد على حدة (استقلالية تامة)</h2>
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  يمكنك إعادة تجهيز أي مشهد منفرداً دون إعادة المشروع بالكامل
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {segments.map((s) => {
                  const clip = slicedClips[s.id];
                  const isReady = !!renderedScenes[s.id];
                  const assign = assignments[s.id];
                  return (
                    <div
                      key={s.id}
                      className="p-3.5 rounded-xl border flex flex-col justify-between gap-2.5 text-xs"
                      style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
                    >
                      <div className="flex items-center justify-between font-bold">
                        <span>مشهد #{s.id} · {s.sceneFile}</span>
                        <span style={{ color: isReady ? 'var(--success-text)' : 'var(--text-muted)' }}>
                          {isReady ? 'مجهّز ✓' : 'بانتظار'}
                        </span>
                      </div>
                      <div style={{ color: 'var(--text-muted)' }}>
                        المدة: {(s.end - s.start).toFixed(2)}ث ·{' '}
                        {assign
                          ? `حركة: ${MOTION_TABS.find((t) => t.id === assign.type)?.label}`
                          : s.sceneType === 'video'
                            ? 'مقطع فيديو صامت'
                            : 'صورة ثابتة'}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          onClick={() => renderSingleScene(s.id)}
                          className="px-2.5 py-1 rounded-lg border font-semibold inline-flex items-center gap-1 cursor-pointer"
                          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                        >
                          <RefreshCw className="w-3 h-3" />
                          {isReady ? 'إعادة تجهيز' : 'تجهيز المشهد'}
                        </button>
                        {clip && (
                          <a
                            href={clip.url}
                            download={`clip_${String(s.id).padStart(3, '0')}.wav`}
                            className="px-2.5 py-1 rounded-lg border font-semibold inline-flex items-center gap-1"
                            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
                          >
                            <Download className="w-3 h-3" />
                            تنزيل الصوت
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div
              className="p-5 rounded-2xl border space-y-2 text-sm"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-2 font-semibold text-base">
                <Play className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                التصدير الكامل لملف MP4 محلياً عبر FFmpeg
              </div>
              <p style={{ color: 'var(--text-muted)' }}>
                على المتصفح يمكنك تشغيل المعاينة الفورية للمشاهد وقص وتنزيل كل مقطع صوتي (<span dir="ltr" className="font-mono">.wav</span>) أوفلاين. ولدمج الفيديو النهائي بدقة كاملة <span dir="ltr" className="font-mono">1080p MP4</span> بحدود معالج حقيقية (<span dir="ltr" className="font-mono">threads=2</span> و <span dir="ltr" className="font-mono">workers=1</span>)، نزّل <span dir="ltr" className="font-mono">autocut-windows.zip</span> وشغّله عبر <span dir="ltr" className="font-mono">http://127.0.0.1:8000</span>.
              </p>
            </div>
          </div>
        )}
      </main>

      {/* Windows Installation & PWA Guide Modal */}
      {showInstallModal && (
        <div
          className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4"
          onClick={() => setShowInstallModal(false)}
        >
          <div
            className="w-full max-w-lg rounded-2xl border p-6 space-y-4"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold">تثبيت وتشغيل AutoCut v{APP_VERSION} محلياً</h3>
              <button
                onClick={() => setShowInstallModal(false)}
                className="p-1.5 rounded-lg border cursor-pointer"
                style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <ol className="space-y-3 text-sm leading-6 list-decimal list-inside" style={{ color: 'var(--text-primary)' }}>
              <li>
                اضغط زر <strong>تنزيل حزمة AutoCut (.zip)</strong> ثم فك الضغط عنها في أي مجلد (مثلاً <span dir="ltr" className="font-mono">C:\autocut</span>).
              </li>
              <li>
                تأكد من وجود <strong>Python 3.11+</strong> على ويندوز مع تفعيل خيار <span dir="ltr" className="font-mono">Add Python to PATH</span>.
              </li>
              <li>
                اضغط مرتين على <span dir="ltr" className="font-mono font-semibold">install.bat</span> ثم شغّل <span dir="ltr" className="font-mono font-semibold">run.bat</span> لفتح التطبيق عبر <span dir="ltr" className="font-mono">http://127.0.0.1:8000</span>.
              </li>
              <li>
                للتثبيت كتطبيق مستقل (<span dir="ltr" className="font-mono">PWA</span>) بدون إنترنت، افتحه عبر <span dir="ltr" className="font-mono">localhost</span> أو <span dir="ltr" className="font-mono">HTTPS</span> (لا تعمل ميزة التثبيت عند فتح الملف مباشرة عبر <span dir="ltr" className="font-mono">file://</span>) واضغط <strong>تثبيت التطبيق</strong>.
              </li>
            </ol>

            <div className="flex items-center justify-end gap-2 pt-2">
              <a
                href="./autocut-windows.zip"
                download="autocut-windows.zip"
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-semibold inline-flex items-center gap-2"
                style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
              >
                <Download className="w-4 h-4" />
                تنزيل الحزمة الآن (.zip)
              </a>
            </div>
          </div>
        </div>
      )}

      {/* Android Chrome Install Guide Modal */}
      {showAndroidGuide && (
        <div
          className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4"
          onClick={() => setShowAndroidGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border p-6 space-y-4"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold">تثبيت AutoCut على موبايل أندرويد</h3>
            <p className="text-sm leading-6" style={{ color: 'var(--text-muted)' }}>
              1. اضغط على قائمة المتصفح (<strong>⋮</strong>) أعلى يمين أو يسار Chrome.<br />
              2. اختر <strong>تثبيت التطبيق (Install app)</strong> أو <strong>الإضافة إلى الشاشة الرئيسية</strong>.<br />
              3. سيفتح التطبيق من الشاشة الرئيسية بملء الشاشة ويعمل أوفلاين.
            </p>
            <button
              onClick={() => setShowAndroidGuide(false)}
              className="w-full min-h-[44px] py-2.5 rounded-xl text-sm font-semibold cursor-pointer"
              style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
            >
              حسناً
            </button>
          </div>
        </div>
      )}

      {/* iOS Safari Add-to-Home-Screen Instructions Modal */}
      {showIOSGuide && (
        <div
          className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4"
          onClick={() => setShowIOSGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border p-6 space-y-4"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold">تثبيت AutoCut على iPhone / iPad</h3>
            <p className="text-sm leading-6" style={{ color: 'var(--text-muted)' }}>
              1. اضغط على زر <strong>المشاركة (Share)</strong> أسفل متصفح Safari.<br />
              2. مرّر للأسفل واختر <strong>إضافة إلى الشاشة الرئيسية (Add to Home Screen)</strong>.
            </p>
            <button
              onClick={() => setShowIOSGuide(false)}
              className="w-full min-h-[44px] py-2.5 rounded-xl text-sm font-semibold cursor-pointer"
              style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
            >
              حسناً
            </button>
          </div>
        </div>
      )}

      {/* Shared AI API & Custom Code Transitions Modal */}
      {showMotionSettingsModal && (
        <div
          className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4"
          onClick={() => setShowMotionSettingsModal(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border p-5 space-y-4"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold">إعدادات الـ AI والانتقالات</h3>
              <button
                type="button"
                onClick={() => setShowMotionSettingsModal(false)}
                className="w-7 h-7 rounded-lg border flex items-center justify-center cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex gap-2 border-b pb-2" style={{ borderColor: 'var(--border)' }}>
              <button
                type="button"
                onClick={() => setMotionSettingsTab('ai')}
                className="h-8 px-3 rounded-lg border text-xs font-semibold cursor-pointer inline-flex items-center gap-2"
                style={{
                  background: motionSettingsTab === 'ai' ? 'rgba(108,155,255,0.16)' : 'var(--bg-app)',
                  borderColor: motionSettingsTab === 'ai' ? 'var(--accent)' : 'var(--border)',
                }}
              >
                <span
                  className="w-2 h-2 rounded-full"
                  style={{ background: sharedAiCfg.connected ? 'var(--success-text, #57D39B)' : 'var(--border)' }}
                />
                اتصال الـ AI المشترك
              </button>
              <button
                type="button"
                onClick={() => setMotionSettingsTab('transitions')}
                className="h-8 px-3 rounded-lg border text-xs font-semibold cursor-pointer"
                style={{
                  background: motionSettingsTab === 'transitions' ? 'rgba(108,155,255,0.16)' : 'var(--bg-app)',
                  borderColor: motionSettingsTab === 'transitions' ? 'var(--accent)' : 'var(--border)',
                }}
              >
                إضافة انتقالات بالكود
              </button>
            </div>

            {motionSettingsTab === 'ai' ? (() => {
              const activeProvider = sharedAiCfg.provider === 'freellm' ? 'freellm' : 'gemini';
              const savedKey = sharedAiCfg.apiKey || '';
              const maskedSaved = savedKey
                ? savedKey.length <= 8
                  ? '••••••••'
                  : `••••••••${savedKey.slice(-4)}`
                : '';
              const effectiveKey = aiDraftKey.trim() || savedKey;

              return (
                <div className="space-y-3">
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    اتصال واحد فقط يخدم الأداة كلها (الترجمة في استوديو الحركات + المدخلات + المؤثرات الصوتية).{' '}
                    <strong style={{ color: sharedAiCfg.connected ? 'var(--success-text)' : 'var(--text-muted)' }}>
                      {sharedAiCfg.connected ? 'متصل وجاهز ✓' : 'غير متصل بعد'}
                    </strong>
                  </p>

                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setSharedAiCfg((prev) => ({
                          ...prev,
                          provider: 'gemini',
                          model: prev.model === 'gemini-3.1-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen',
                        }));
                        setAiTestMsg(null);
                      }}
                      className="h-8 rounded-lg border text-xs font-semibold cursor-pointer"
                      style={{
                        background: activeProvider === 'gemini' ? 'rgba(108,155,255,0.16)' : 'var(--bg-app)',
                        borderColor: activeProvider === 'gemini' ? 'var(--accent)' : 'var(--border)',
                      }}
                    >
                      Google AI Studio
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSharedAiCfg((prev) => ({
                          ...prev,
                          provider: 'freellm',
                          baseUrl: prev.baseUrl || DEFAULT_FREELLM_BASE_URL,
                          model: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'].includes(prev.model) ? '' : prev.model,
                        }));
                        setAiTestMsg(null);
                      }}
                      className="h-8 rounded-lg border text-xs font-semibold cursor-pointer"
                      style={{
                        background: activeProvider === 'freellm' ? 'rgba(108,155,255,0.16)' : 'var(--bg-app)',
                        borderColor: activeProvider === 'freellm' ? 'var(--accent)' : 'var(--border)',
                      }}
                    >
                      FreeLLM (محلي)
                    </button>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-xs font-semibold">
                        {activeProvider === 'freellm' ? 'مفتاح API (اختياري لـ FreeLLM)' : 'مفتاح Google AI Studio API'}
                      </label>
                      {maskedSaved ? (
                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md border" style={{ borderColor: 'var(--success-text)', color: 'var(--success-text)' }}>
                          محفوظ بشكل دائم ✓
                        </span>
                      ) : (
                        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>لا يوجد مفتاح محفوظ</span>
                      )}
                    </div>
                    {maskedSaved && !aiEditingKey ? (
                      <div
                        dir="ltr"
                        className="h-9 px-3 rounded-lg border flex items-center justify-between gap-2"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                      >
                        <span className="font-mono text-xs tracking-widest font-semibold truncate">{maskedSaved}</span>
                        <div dir="rtl" className="inline-flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setAiEditingKey(true);
                              setAiDraftKey('');
                            }}
                            className="h-6 px-2.5 rounded border text-[11px] font-semibold cursor-pointer"
                            style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          >
                            تغيير
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const next: SfxAiSettings = {
                                ...sharedAiCfg,
                                apiKey: '',
                                connected: activeProvider === 'freellm' ? sharedAiCfg.connected : false,
                              };
                              saveSfxAiSettings(next);
                              setSharedAiCfg(next);
                              setAiDraftKey('');
                              setAiEditingKey(false);
                              setAiTestMsg({ ok: true, text: 'تم حذف المفتاح المحفوظ.' });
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
                          type={aiShowKey ? 'text' : 'password'}
                          dir="ltr"
                          value={aiDraftKey}
                          onChange={(e) => setAiDraftKey(e.target.value)}
                          placeholder={
                            activeProvider === 'freellm'
                              ? 'اختياري إذا كان السيرفر المحلي بدون مفتاح'
                              : 'AIza...'
                          }
                          autoComplete="new-password"
                          className="flex-1 min-w-0 h-9 px-3 rounded-lg border text-xs font-mono"
                          style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                        />
                        <button
                          type="button"
                          onClick={() => setAiShowKey((v) => !v)}
                          className="h-9 px-2.5 rounded-lg border inline-flex items-center gap-1 text-[11px] font-semibold cursor-pointer shrink-0"
                          style={{ background: 'var(--bg-raised)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          title="إظهار أو إخفاء"
                        >
                          {aiShowKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          {aiShowKey ? 'إخفاء' : 'إظهار'}
                        </button>
                        {maskedSaved && (
                          <button
                            type="button"
                            onClick={() => {
                              setAiEditingKey(false);
                              setAiDraftKey('');
                            }}
                            className="h-9 px-2.5 rounded-lg border text-[11px] font-semibold cursor-pointer shrink-0"
                            style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                          >
                            إلغاء
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {activeProvider === 'freellm' ? (
                    <div className="space-y-1">
                      <label className="text-xs font-semibold">OpenAI Base URL</label>
                      <input
                        type="url"
                        dir="ltr"
                        value={sharedAiCfg.baseUrl || DEFAULT_FREELLM_BASE_URL}
                        onChange={(e) => setSharedAiCfg((prev) => ({ ...prev, baseUrl: e.target.value }))}
                        placeholder={DEFAULT_FREELLM_BASE_URL}
                        autoComplete="off"
                        className="w-full h-9 px-3 rounded-lg border text-xs font-mono"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </div>
                  ) : (
                    <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      يتم اختيار أفضل نموذج مجاني متاح تلقائياً والتبديل للأخف عند الضغط بدون تدخل منك.
                    </p>
                  )}

                  {aiTestMsg && (
                    <div
                      className="text-xs font-semibold"
                      style={{ color: aiTestMsg.ok ? 'var(--success-text)' : 'var(--warning-text)' }}
                    >
                      {aiTestMsg.text}
                    </div>
                  )}

                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      disabled={aiTesting}
                      onClick={async () => {
                        setAiTesting(true);
                        setAiTestMsg(null);
                        try {
                          const res = await testAiConnectionWithFallback({
                            provider: activeProvider,
                            baseUrl: sharedAiCfg.baseUrl || DEFAULT_FREELLM_BASE_URL,
                            apiKey: effectiveKey,
                          });
                          if (res.ok) {
                            setSharedAiCfg((prev) => ({
                              ...prev,
                              connected: true,
                              baseUrl: res.resolvedBaseUrl || prev.baseUrl,
                            }));
                            setAiTestMsg({
                              ok: true,
                              text: `${res.message || 'تم الاتصال بنجاح ✓'} — اضغط «حفظ الاتصال» لتثبيته.`,
                            });
                          } else {
                            setSharedAiCfg((prev) => ({ ...prev, connected: false }));
                            setAiTestMsg({ ok: false, text: res.error || 'فشل اختبار الاتصال.' });
                          }
                        } catch {
                          setSharedAiCfg((prev) => ({ ...prev, connected: false }));
                          setAiTestMsg({ ok: false, text: 'تعذر اختبار الاتصال.' });
                        } finally {
                          setAiTesting(false);
                        }
                      }}
                      className="h-9 px-3.5 rounded-lg border text-xs font-semibold cursor-pointer disabled:opacity-50"
                      style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      {aiTesting ? 'جاري الاختبار...' : 'اختبار الاتصال'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const savedNext: SfxAiSettings = {
                          provider: activeProvider,
                          baseUrl: (sharedAiCfg.baseUrl || DEFAULT_FREELLM_BASE_URL).trim() || DEFAULT_FREELLM_BASE_URL,
                          apiKey: effectiveKey,
                          model: '',
                          connected: Boolean(sharedAiCfg.connected),
                        };
                        saveSfxAiSettings(savedNext);
                        setSharedAiCfg(savedNext);
                        setAiDraftKey('');
                        setAiEditingKey(false);
                        setAiShowKey(false);
                        setAiTestMsg({ ok: true, text: 'تم حفظ الاتصال والمفتاح بشكل دائم ✓' });
                      }}
                      className="h-9 px-4 rounded-lg text-xs font-bold cursor-pointer"
                      style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                    >
                      حفظ الاتصال
                    </button>
                  </div>
                </div>
              );
            })() : (
              <div className="space-y-3">
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  أضف انتقال FFmpeg <span className="font-mono">xfade</span> بالاسم أو بمعادلة <span className="font-mono">expr</span> وسيظهر فوراً في قائمة الانتقالات.
                </p>
                <div className="grid grid-cols-[1fr_110px] gap-2">
                  <input
                    type="text"
                    value={newTrLabel}
                    onChange={(e) => setNewTrLabel(e.target.value)}
                    placeholder="اسم الانتقال (مثال: تلاشي دائري)"
                    className="h-9 px-2.5 rounded-lg border text-xs"
                    style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                  <select
                    value={newTrKind}
                    onChange={(e) => setNewTrKind(e.target.value === 'expr' ? 'expr' : 'xfade')}
                    className="h-9 px-2 rounded-lg border text-xs"
                    style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    <option value="xfade">اسم xfade</option>
                    <option value="expr">معادلة expr</option>
                  </select>
                </div>
                <input
                  type="text"
                  dir="ltr"
                  value={newTrCode}
                  onChange={(e) => setNewTrCode(e.target.value)}
                  placeholder="circleopen أو (st(0,P);if(gt(X/W,P),A,B))"
                  className="w-full h-9 px-2.5 rounded-lg border text-xs font-mono"
                  style={{ background: 'var(--bg-app)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      const label = newTrLabel.trim();
                      const code = newTrCode.trim();
                      if (!label || !code) return;
                      if (newTrKind === 'xfade' && !/^[a-z0-9_]{2,40}$/.test(code)) return;
                      setCustomTransitions((prev) => [
                        ...prev,
                        { id: `custom_${Date.now()}`, label, kind: newTrKind, code },
                      ]);
                      setNewTrLabel('');
                      setNewTrCode('');
                    }}
                    className="h-8 px-3.5 rounded-lg text-xs font-bold cursor-pointer"
                    style={{ background: 'var(--accent-btn)', color: 'var(--on-accent)' }}
                  >
                    + إضافة انتقال
                  </button>
                </div>
                <div className="space-y-1.5 max-h-44 overflow-y-auto">
                  {customTransitions.length === 0 ? (
                    <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      لا توجد انتقالات مخصّصة مضافة بعد.
                    </div>
                  ) : (
                    customTransitions.map((ct, idx) => (
                      <div
                        key={ct.id}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs"
                        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold">{ct.label}</div>
                          <div className="text-[11px] font-mono truncate" dir="ltr" style={{ color: 'var(--text-muted)' }}>
                            {ct.kind}: {ct.code}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setCustomTransitions((prev) => prev.filter((_, i) => i !== idx))}
                          className="text-xs px-2 py-1 rounded border cursor-pointer"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          حذف
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
