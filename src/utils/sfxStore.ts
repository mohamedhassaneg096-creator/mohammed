export const HARD_MAX_SFX_PCT = 45;

export interface SfxLibraryItem {
  id: string;
  name: string;
  filename: string;
  duration: number;
  sizeBytes: number;
  createdAt: number;
}

export interface SfxPlacement {
  id: string;
  sfxId: string;
  sfxName: string;
  timeSec: number;
  duration: number;
  volumePct: number;
  afterWord?: string;
  reason?: string;
  source?: 'manual' | 'ai' | 'motion_graphics';
  motionItemId?: string;
  locked?: boolean;
}

export interface SfxPlan {
  masterSfxPct: number;
  maxSfxPct: number;
  duckingEnabled: boolean;
  placements: SfxPlacement[];
}

export type AiProvider = 'gemini' | 'freellm';

export const DEFAULT_FREELLM_BASE_URL = 'http://127.0.0.1:31415/v1';

export interface SfxAiSettings {
  provider?: AiProvider;
  baseUrl?: string;
  apiKey: string;
  model: string;
  connected: boolean;
}

const DB_NAME = 'autocut_sfx_idb';
const DB_VERSION = 1;
const STORE_META = 'sfx_meta';
const STORE_BLOBS = 'sfx_blobs';
const AI_SETTINGS_STORAGE_KEY = 'autocut_sfx_ai_settings_v1';

function openSfxDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function cleanStem(filename: string): string {
  const base = filename.replace(/\.[^/.]+$/, '');
  const cleaned = base.replace(/[_\-]+/g, ' ').trim();
  return cleaned || 'مؤثر صوتي';
}

async function probeFileDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (val: number) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(val) && val > 0.1 ? Number(val.toFixed(2)) : 1.5);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(1.5);
    audio.src = url;
  });
}

export async function listAllSfxMeta(): Promise<SfxLibraryItem[]> {
  try {
    const db = await openSfxDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).getAll();
      req.onsuccess = () => {
        const list = (req.result || []) as SfxLibraryItem[];
        list.sort((a, b) => a.createdAt - b.createdAt);
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function addSfxBatchFiles(
  files: File[],
  onProgress?: (done: number, total: number) => void
): Promise<SfxLibraryItem[]> {
  const db = await openSfxDb();
  const added: SfxLibraryItem[] = [];
  const audioFiles = files.filter(
    (f) => f.type.startsWith('audio/') || /\.(wav|mp3|m4a|aac|ogg|flac|opus|webm)$/i.test(f.name)
  );

  // Process in small batches so importing 1,000-2,000 files never freezes the UI thread
  const chunkSize = 15;
  for (let i = 0; i < audioFiles.length; i += chunkSize) {
    const slice = audioFiles.slice(i, i + chunkSize);
    const entries = await Promise.all(
      slice.map(async (f, idx) => {
        const dur = await probeFileDuration(f);
        const item: SfxLibraryItem = {
          id: `sfx_${Date.now().toString(36)}_${(i + idx).toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          name: cleanStem(f.name),
          filename: f.name,
          duration: dur,
          sizeBytes: f.size,
          createdAt: Date.now() + i + idx,
        };
        return { item, blob: f };
      })
    );

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_META, STORE_BLOBS], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      const blobStore = tx.objectStore(STORE_BLOBS);
      for (const { item, blob } of entries) {
        metaStore.put(item);
        blobStore.put(blob, item.id);
        added.push(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    if (onProgress) onProgress(Math.min(audioFiles.length, i + slice.length), audioFiles.length);
  }
  return added;
}

export async function renameSfxItemIDB(id: string, name: string): Promise<void> {
  const clean = name.trim();
  if (!clean) return;
  const db = await openSfxDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite');
    const store = tx.objectStore(STORE_META);
    const req = store.get(id);
    req.onsuccess = () => {
      const row = req.result as SfxLibraryItem | undefined;
      if (row) {
        row.name = clean;
        store.put(row);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteSfxItemIDB(id: string): Promise<void> {
  const db = await openSfxDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_META).delete(id);
    tx.objectStore(STORE_BLOBS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getSfxBlobIDB(id: string): Promise<Blob | null> {
  try {
    const db = await openSfxDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const req = tx.objectStore(STORE_BLOBS).get(id);
      req.onsuccess = () => resolve((req.result as Blob) || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export function loadSfxAiSettings(): SfxAiSettings {
  try {
    const raw = localStorage.getItem(AI_SETTINGS_STORAGE_KEY);
    if (!raw) {
      return {
        provider: 'gemini',
        baseUrl: DEFAULT_FREELLM_BASE_URL,
        apiKey: '',
        model: 'gemini-4-hydrogen',
        connected: false,
      };
    }
    const p = JSON.parse(raw);
    const provider: AiProvider = p?.provider === 'freellm' ? 'freellm' : 'gemini';
    const rawKey = typeof p?.apiKey === 'string' && p.apiKey !== '__KEEP__' ? p.apiKey : '';
    const baseUrl =
      typeof p?.baseUrl === 'string' && p.baseUrl.trim() ? p.baseUrl.trim() : DEFAULT_FREELLM_BASE_URL;
    const rawModel = typeof p?.model === 'string' ? p.model.trim() : '';
    const model =
      provider === 'freellm'
        ? rawModel
        : rawModel === 'gemini-3.1-flash-lite'
          ? 'gemini-3.1-flash-lite'
          : 'gemini-4-hydrogen';
    return {
      provider,
      baseUrl,
      apiKey: rawKey,
      model,
      connected: Boolean(p?.connected),
    };
  } catch {
    return {
      provider: 'gemini',
      baseUrl: DEFAULT_FREELLM_BASE_URL,
      apiKey: '',
      model: 'gemini-4-hydrogen',
      connected: false,
    };
  }
}

export function saveSfxAiSettings(settings: SfxAiSettings): void {
  try {
    const normalized: SfxAiSettings = {
      provider: settings.provider === 'freellm' ? 'freellm' : 'gemini',
      baseUrl: (settings.baseUrl || DEFAULT_FREELLM_BASE_URL).trim() || DEFAULT_FREELLM_BASE_URL,
      apiKey: settings.apiKey === '__KEEP__' ? '' : (settings.apiKey || '').trim(),
      model: (settings.model || '').trim(),
      connected: Boolean(settings.connected),
    };
    localStorage.setItem(AI_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // non-blocking
  }
}

export function defaultSfxPlan(): SfxPlan {
  return {
    masterSfxPct: 25,
    maxSfxPct: 35,
    duckingEnabled: true,
    placements: [],
  };
}

export function clampSfxPlan(plan: SfxPlan): SfxPlan {
  const maxSfxPct = Math.min(HARD_MAX_SFX_PCT, Math.max(5, Number(plan.maxSfxPct || 35)));
  const masterSfxPct = Math.min(100, Math.max(0, Number(plan.masterSfxPct ?? 25)));
  return {
    masterSfxPct,
    maxSfxPct,
    duckingEnabled: plan.duckingEnabled !== false,
    placements: (plan.placements || []).map((pl) => ({
      ...pl,
      timeSec: Math.max(0, Number(pl.timeSec || 0)),
      volumePct: Math.min(maxSfxPct, Math.max(1, Number(pl.volumePct ?? 25))),
    })),
  };
}
