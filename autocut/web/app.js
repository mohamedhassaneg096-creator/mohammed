/* AutoCut Frontend Application — v1.3.0 (Arabic RTL, Offline PWA, 2-Stage Pipeline, Live Motion) */

(() => {
  "use strict";

  const MOTION_TABS = [
    { id: "zoom_in", label: "تقريب", ar: "تقريب", icon: "⊕", key: "W" },
    { id: "zoom_out", label: "تبعيد", ar: "تبعيد", icon: "⊖", key: "S" },
    { id: "left", label: "← شمال", ar: "شمال", icon: "←", key: "A" },
    { id: "right", label: "يمين →", ar: "يمين", icon: "→", key: "D" },
    { id: "snap_zoom", label: "حركة خاطفة", ar: "حركة خاطفة", icon: "⚡", key: "Shift" },
    { id: "snap_chain", label: "وصل خاطف", ar: "وصل خاطف", icon: "⤳", key: "R" },
  ];

  const SNAP_MOTION_TYPES = new Set(["snap_zoom", "snap_chain"]);
  const TRANSITION_OPTIONS_FALLBACK = [
    { id: "cut", label: "قطع (بدون انتقال)" },
  ];

  const RESOURCE_MODES = {
    light: "خفيف",
    medium: "متوسط",
    fast: "سريع",
  };

  const THEMES = {
    blue_night: "ليل أزرق",
    calm_forest: "غابة هادية",
    daylight: "نهار",
  };

  const state = {
    view: "home", // home | inputs | cuts | scenes | motion | motion_graphics | sfx | export | review
    theme: "blue_night",
    health: null,
    projects: [],
    project: null,
    transcript: null,
    cuts: null,
    timeline: null,
    motions: { global_strength: 7, snap_zoom_pct: 30, snap_chain_pct: 30, timing_mode: "continuous", transition_duration: 0.4, custom_transitions: [], assignments: {} },
    ffmpegTransitions: [{ id: "cut", label: "قطع (بدون انتقال)" }],
    ffmpegTransitionsLoaded: false,
    sfxPlan: { master_sfx_pct: 25, max_sfx_pct: 35, ducking_enabled: true, placements: [] },
    sfxLibrary: [],
    sfxLibTotal: 0,
    sfxLibMatched: 0,
    sfxLibSearch: "",
    sfxLibPage: 0,
    sfxLibLoaded: false,
    sfxSelectedPlacementId: null,
    sfxPreviewPlaying: false,
    sfxPreviewTime: 0,
    sfxFullscreen: false,
    sfxAiLoading: false,
    sfxAiTestResult: null,
    sfxAiWarnings: [],
    sfxAuditionId: null,
    sfxAuditionAudio: null,
    parsedPreview: { segments: [], warnings: [] },
    companions: null,
    transcriptImportError: null,
    cutsSubTab: "preview", // preview | cuts
    transcriptFilter: "all", // all | suspicious
    showPasteBox: false,
    inputsMissingList: null,
    showQuickPathBox: false,
    showTranslatedScriptBox: false,
    sfxEditingAiKey: false,
    waveformCache: {}, // url -> number[] peaks
    activeJob: null,
    pollTimer: null,
    motionTab: "zoom_in",
    motionCurrentSegId: null,
    motionHistory: [],
    showMotionGrid: false,
    previewVideoUrl: null,
    liveAnimRaf: null,
    liveAnimatingSegId: null,
    liveAnimAudio: null,
    liveAnimSfxSources: [],
    liveAnimWithAudio: false,
    sceneTranslations: {},
    sceneTranslationsLoading: false,
    sceneTranslationsAttemptedPid: null,
    sceneOutputs: {}, // seg_id -> output url
    sliceClipPlayingId: null,
    deferredInstallPrompt: null,
    reviewSelectedSegId: null,
    globalSettings: null,
    updateModalTab: "updates",
    updatePlan: null,
    updatePlanError: null,
    stagedUpdate: null,
    updateJob: null,
    updatePollTimer: null,
    updateTestResult: null,
    backups: [],
    motionGraphics: { version: 1, template_scope: "date_badge", items: [], last_scan_at: "" },
    mgTemplateSfx: { date_badge: { sfx_id: "", volume_pct: 25 } },
    mgPreflight: null,
    mgPreflightLoading: false,
    mgPreflightRanPid: null,
    mgInstallingRemotion: false,
    mgAnalyzing: false,
    mgRenderJob: null,
    mgRenderPollTimer: null,
    mgShowAddBox: false,
    mgSfxPickerItems: [],
    mgSfxPickerLoaded: false,
  };

  // ---------- IndexedDB Local Auto-Save (preserves draft/motions/cuts offline) ----------
  const IDB_NAME = "autocut_local_db";
  const IDB_STORE = "project_snapshots";

  function openAutoCutIDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveSnapshotIDB() {
    if (!state.project?.id) return;
    try {
      const db = await openAutoCutIDB();
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({
        id: state.project.id,
        updatedAt: Date.now(),
        view: state.view,
        project: state.project,
        cuts: state.cuts,
        motions: state.motions,
      });
    } catch {
      // non-blocking IDB save
    }
  }

  // ---------- Helpers ----------
  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(s / 60);
    const rem = s - mins * 60;
    const mStr = String(mins).padStart(2, "0");
    const rStr = rem.toFixed(1).padStart(4, "0");
    return `${mStr}:${rStr}`;
  }

  function fmtDur(sec) {
    const s = Math.max(0, Number(sec) || 0);
    if (s < 60) return `${s.toFixed(1)} ث`;
    const m = Math.floor(s / 60);
    const r = Math.round(s % 60);
    return `${m} د ${String(r).padStart(2, "0")} ث`;
  }

  function fmtDate(iso) {
    if (!iso) return "";
    try {
      return new Date(iso).toLocaleDateString("ar-EG", {
        year: "numeric",
        month: "short",
        day: "numeric",
      });
    } catch {
      return iso.slice(0, 10);
    }
  }

  function toast(msg, kind = "info") {
    const stack = document.getElementById("toast-stack");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 200ms";
      setTimeout(() => el.remove(), 220);
    }, 3600);
  }

  function markSaved() {
    const ind = document.getElementById("top-save-status");
    if (ind) {
      ind.classList.remove("hidden");
      ind.textContent = "تم الحفظ ✓";
    }
    saveSnapshotIDB();
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("application/json") ? await res.json() : { ok: res.ok };
    if (!res.ok || data.ok === false) {
      const msg = data.error || data.detail || "حدث خطأ غير متوقع في الخادم.";
      const err = new Error(msg);
      err.hint = data.hint || "";
      err.code = data.code || "";
      err.preview_lines = data.preview_lines || [];
      throw err;
    }
    return data;
  }

  async function apiJson(url, method, body) {
    return api(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function openModal(html, wide = false) {
    const root = document.getElementById("modal-root");
    root.innerHTML = `<div class="modal-card ${wide ? "modal-wide" : ""}">${html}</div>`;
    root.classList.remove("hidden");
    root.onclick = (e) => {
      if (e.target === root) closeModal();
    };
  }

  function closeModal() {
    const root = document.getElementById("modal-root");
    root.classList.add("hidden");
    root.innerHTML = "";
  }

  function confirmDialog(title, message, onConfirm) {
    openModal(`
      <div class="modal-header">
        <h3 style="margin:0;font-size:18px">${esc(title)}</h3>
        <button class="btn btn-sm btn-ghost" id="m-close">✕</button>
      </div>
      <p style="color:var(--text-2);margin:0 0 20px">${esc(message)}</p>
      <div style="display:flex;justify-content:flex-end;gap:10px">
        <button class="btn" id="m-cancel">إلغاء</button>
        <button class="btn btn-danger" id="m-ok">تأكيد</button>
      </div>
    `);
    document.getElementById("m-close").onclick = closeModal;
    document.getElementById("m-cancel").onclick = closeModal;
    document.getElementById("m-ok").onclick = () => {
      closeModal();
      onConfirm();
    };
  }

  // ---------- 3-Theme Engine ----------
  function normalizeTheme(raw) {
    if (raw === "dark") return "blue_night";
    if (raw === "light") return "daylight";
    if (THEMES[raw]) return raw;
    return "blue_night";
  }

  async function applyTheme(rawTheme, persist = false) {
    const theme = normalizeTheme(rawTheme);
    state.theme = theme;
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("autocut_theme", theme);

    document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.themePick === theme);
    });

    if (persist) {
      try {
        const res = await apiJson("/api/settings/global", "PUT", { defaults: { theme } });
        state.globalSettings = res;
        if (state.project) {
          const pRes = await apiJson(`/api/projects/${state.project.id}`, "PATCH", { settings: { theme } });
          state.project = pRes.project;
        }
      } catch {
        // non-blocking theme save
      }
    }
  }

  // ---------- Lightweight Web Audio Waveform Renderer ----------
  function fallbackPeaks(count = 72) {
    const arr = [];
    for (let i = 0; i < count; i++) {
      arr.push(0.22 + 0.62 * Math.abs(Math.sin(i * 0.45) * Math.cos(i * 0.17)));
    }
    return arr;
  }

  async function loadPeaksForUrl(audioUrl) {
    if (state.waveformCache[audioUrl]) return state.waveformCache[audioUrl];
    try {
      const resp = await fetch(audioUrl);
      const buf = await resp.arrayBuffer();
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error("No AudioContext");
      const ctx = new Ctx();
      const decoded = await ctx.decodeAudioData(buf);
      const ch = decoded.getChannelData(0);
      const bars = 80;
      const step = Math.max(1, Math.floor(ch.length / bars));
      const peaks = [];
      let maxAmp = 0.01;
      for (let b = 0; b < bars; b++) {
        let sum = 0;
        const start = b * step;
        const end = Math.min(ch.length, start + step);
        for (let j = start; j < end; j += 8) {
          const v = Math.abs(ch[j]);
          if (v > sum) sum = v;
        }
        if (sum > maxAmp) maxAmp = sum;
        peaks.push(sum);
      }
      const norm = peaks.map((p) => Math.max(0.1, p / maxAmp));
      state.waveformCache[audioUrl] = norm;
      ctx.close().catch(() => {});
      return norm;
    } catch {
      const fb = fallbackPeaks(80);
      state.waveformCache[audioUrl] = fb;
      return fb;
    }
  }

  function paintWaveformCanvas(canvas, peaks, ratio = 0) {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(180, Math.floor(rect.width || 300));
    const h = Math.max(36, Math.floor(rect.height || 44));
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue("--accent").trim() || "#6C9BFF";
    const muted = cs.getPropertyValue("--border-strong").trim() || "#374354";

    const n = peaks.length;
    const barW = Math.max(2, (w - (n - 1) * 2) / n);
    const stepX = w / n;
    const playIdx = Math.floor(Math.max(0, Math.min(1, ratio)) * n);

    for (let i = 0; i < n; i++) {
      const amp = Math.max(0.12, Math.min(1, peaks[i]));
      const bh = Math.max(4, amp * (h - 8));
      const x = i * stepX;
      const y = (h - bh) / 2;
      ctx.fillStyle = i <= playIdx && ratio > 0 ? accent : muted;
      ctx.fillRect(x, y, Math.max(1.5, barW), bh);
    }
  }

  async function bindWaveform(canvasId, audioEl, audioUrl) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || !audioUrl) return;
    const peaks = await loadPeaksForUrl(audioUrl);
    const redraw = () => {
      const dur = (audioEl && audioEl.duration) || state.project?.audio_duration || 1;
      const cur = audioEl ? audioEl.currentTime : 0;
      paintWaveformCanvas(canvas, peaks, dur > 0 ? cur / dur : 0);
    };
    redraw();
    if (audioEl) {
      audioEl.addEventListener("timeupdate", redraw);
      canvas.onclick = (e) => {
        const rect = canvas.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const dur = audioEl.duration || state.project?.audio_duration || 0;
        if (dur > 0) {
          audioEl.currentTime = ratio * dur;
          audioEl.play().catch(() => {});
        }
      };
    }
  }

  // ---------- Health & Startup ----------
  async function loadHealth() {
    try {
      const h = await fetch("/api/health").then((r) => r.json());
      state.health = h;
      const verTag = document.getElementById("app-version-tag");
      if (verTag && h.version) verTag.textContent = `v${h.version}`;

      const banner = document.getElementById("system-error-banner");
      if (!h.ffmpeg_ok || !h.ffprobe_ok) {
        document.getElementById("system-error-title").textContent = "FFmpeg غير مثبت";
        document.getElementById("system-error-msg").textContent =
          "FFmpeg غير مثبت على الجهاز — شغّل install.bat أو ثبّته عبر: winget install Gyan.FFmpeg";
        banner.classList.remove("hidden");
      } else {
        banner.classList.add("hidden");
      }

      state.stagedUpdate = h.staged_update || null;
      updateReadyBadge(state.stagedUpdate);

      if (h.last_update_result) {
        const res = h.last_update_result;
        const uBanner = document.getElementById("update-result-banner");
        const uTitle = document.getElementById("update-result-title");
        const uBody = document.getElementById("update-result-body");
        if (uBanner && uTitle && uBody) {
          uBanner.classList.remove("hidden", "alert-success", "alert-error", "alert-warning");
          if (res.ok) {
            uBanner.classList.add("alert-success");
            uTitle.textContent = `تم التحديث إلى ${res.new_version}`;
            const cl = Array.isArray(res.changelog) ? res.changelog.slice(0, 5) : [];
            uBody.innerHTML = cl.length
              ? `<ul class="update-list">${cl.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`
              : res.frontend_only
                ? "تم تحديث الواجهة فوراً مع الحفاظ الكامل على مشاريعك وإعداداتك."
                : "تم التحقق من سلامة الملفات وتشغيل البرنامج بنجاح.";
            toast(`تم التحديث إلى ${res.new_version}`, "success");
          } else {
            uBanner.classList.add("alert-error");
            uTitle.textContent = res.rolled_back ? "فشل التحديث وتم التراجع تلقائياً" : "تنبيه التحديث";
            uBody.textContent = res.error || "تعذر إكمال التحديث وبقي الإصدار السابق كما هو.";
            toast(uBody.textContent, "error");
          }
        }
        fetch("/api/updates/ack-result", { method: "POST" }).catch(() => {});
      }
    } catch {
      // offline/startup ignore
    }
  }

  // ---------- Navigation & Topbar ----------
  function updateChrome() {
    const projName = document.getElementById("top-project-name");
    const saveStatus = document.getElementById("top-save-status");
    const stepper = document.getElementById("stepper-bar");
    const revBtn = document.getElementById("review-step-btn");
    const revArrow = document.getElementById("review-step-arrow");
    const exitBtn = document.getElementById("btn-exit-project");

    if (state.view === "home" || !state.project) {
      projName.classList.add("hidden");
      saveStatus.classList.add("hidden");
      stepper.classList.add("hidden");
      if (exitBtn) exitBtn.classList.add("hidden");
      return;
    }

    projName.textContent = state.project.name;
    projName.classList.remove("hidden");
    saveStatus.classList.remove("hidden");
    stepper.classList.remove("hidden");
    if (exitBtn) exitBtn.classList.toggle("hidden", state.view === "inputs");

    const hasOutput = Boolean(state.project.export_report || state.hasOutput);
    revBtn.classList.toggle("hidden", !hasOutput);
    revArrow.classList.toggle("hidden", !hasOutput);

    const order = ["inputs", "cuts", "scenes", "motion", "motion_graphics", "sfx", "export", "review"];
    const currIdx = order.indexOf(state.view);
    stepper.querySelectorAll(".step-btn").forEach((btn) => {
      const st = btn.dataset.stage;
      const idx = order.indexOf(st);
      btn.classList.toggle("active", st === state.view);
      btn.classList.toggle("done", idx < currIdx);
    });
  }

  async function navigate(view) {
    if (state.view === "motion" && view !== "motion") {
      stopLiveMotionPreview();
    }
    if (state.view === "motion_graphics" && view !== "motion_graphics") {
      stopMgPolling();
    }
    if (state.view === "sfx" && view !== "sfx") {
      stopSfxPreview();
      state.sfxFullscreen = false;
    }
    state.view = view;
    state.previewVideoUrl = null;
    updateChrome();
    render();
    if (state.project && view !== "home") {
      try {
        await apiJson(`/api/projects/${state.project.id}`, "PATCH", { stage: view });
      } catch {
        // non-blocking
      }
    }
  }

  // ---------- Project Loading ----------
  async function loadProjects() {
    const data = await api("/api/projects");
    state.projects = data.projects || [];
    render();
  }

  function defaultSfxPlan() {
    return { master_sfx_pct: 25, max_sfx_pct: 35, ducking_enabled: true, placements: [] };
  }

  async function openProject(pid) {
    stopSfxPreview();
    const data = await api(`/api/projects/${pid}`);
    state.project = data.project;
    state.transcript = data.transcript || null;
    state.cuts = data.cuts;
    state.timeline = data.timeline;
    const rawMotions = data.motions || {};
    state.motions = {
      global_strength: Number(rawMotions.global_strength ?? 7),
      snap_zoom_pct: Number(rawMotions.snap_zoom_pct ?? 30),
      snap_chain_pct: Number(rawMotions.snap_chain_pct ?? rawMotions.snap_zoom_pct ?? 30),
      timing_mode: rawMotions.timing_mode === "hold_last_10" ? "hold_last_10" : "continuous",
      transition_duration: Number(rawMotions.transition_duration ?? 0.4),
      custom_transitions: Array.isArray(rawMotions.custom_transitions) ? rawMotions.custom_transitions : [],
      assignments: rawMotions.assignments && typeof rawMotions.assignments === "object" ? rawMotions.assignments : {},
    };
    state.sfxPlan = data.sfx_plan || defaultSfxPlan();
    state.motionGraphics = data.motion_graphics || { version: 1, template_scope: "date_badge", items: [], last_scan_at: "" };
    state.mgPreflight = null;
    state.mgPreflightRanPid = null;
    state.mgPreflightLoading = false;
    state.mgInstallingRemotion = false;
    state.mgAnalyzing = false;
    state.mgRenderJob = null;
    if (state.mgRenderPollTimer) {
      clearInterval(state.mgRenderPollTimer);
      state.mgRenderPollTimer = null;
    }
    state.mgShowAddBox = false;
    state.sceneTranslations = data.scene_translations?.items || {};
    state.sceneTranslationsLoading = false;
    state.sceneTranslationsAttemptedPid = null;
    state.sfxSelectedPlacementId = null;
    state.sfxPreviewTime = 0;
    state.sfxFullscreen = false;
    state.sfxAiWarnings = [];
    state.hasOutput = Boolean(data.has_output);
    state.transcriptImportError = null;
    state.inputsMissingList = null;
    state.showTranslatedScriptBox = false;
    state.companions = null;
    try {
      state.globalSettings = await api("/api/settings/global");
      state.mgTemplateSfx = state.globalSettings?.motion_graphics_sfx || { date_badge: { sfx_id: "", volume_pct: 25 } };
    } catch {
      // ignore non-blocking settings fetch
    }

    if (state.project.settings?.theme) {
      applyTheme(state.project.settings.theme, false);
    }

    if (state.project.raw_text) {
      try {
        const parsed = await apiJson(`/api/projects/${pid}/parse-text`, "POST", {
          raw_text: state.project.raw_text,
        });
        state.parsedPreview = parsed;
      } catch {
        state.parsedPreview = { segments: [], warnings: [] };
      }
    } else {
      state.parsedPreview = { segments: [], warnings: [] };
    }

    const stage = state.project.stage || "inputs";
    await navigate(stage === "home" ? "inputs" : stage);
  }

  // ---------- Live Job Polling (Stage 1 Slicing + Stage 2 Export + Pause/Resume) ----------
  function renderLiveBanner() {
    const banner = document.getElementById("live-banner");
    const job = state.activeJob;
    if (!job || (job.status !== "running" && job.status !== "error")) {
      banner.classList.add("hidden");
      return;
    }

    banner.classList.remove("hidden");
    const stagePill = document.getElementById("live-stage-pill");
    if (stagePill) {
      stagePill.textContent = job.stage_num === 1 || job.type === "slice_audio"
        ? "المرحلة 1/2: قص الصوت"
        : "المرحلة 2/2: تركيب وتصدير";
    }
    const pauseBtn = document.getElementById("btn-pause-job");
    if (pauseBtn) {
      pauseBtn.textContent = job.paused ? "استئناف ▶" : "إيقاف مؤقت ⏸";
      pauseBtn.classList.toggle("btn-primary", Boolean(job.paused));
    }

    document.getElementById("live-status-text").textContent = job.message || "جاري التنفيذ...";
    document.getElementById("live-pct").textContent = `${Math.round(job.progress || 0)}%`;
    document.getElementById("live-elapsed").textContent = fmtTime(job.elapsed || 0);
    document.getElementById("live-eta").textContent =
      job.eta != null ? `المتبقي: ${fmtTime(job.eta)}` : "المتبقي: --:--";
    document.getElementById("live-progress-fill").style.width = `${Math.min(100, job.progress || 0)}%`;

    const strip = document.getElementById("live-timeline-strip");
    const items = (job.timeline?.items) || (state.timeline?.items) || (state.cuts?.segments) || [];
    if (items.length > 0) {
      strip.classList.remove("hidden");
      strip.innerHTML = items.slice(0, 60).map((it) => {
        const sid = it.segment_id || it.id;
        const cstate = job.clip_states ? job.clip_states[sid] || "waiting" : (it.thumbnail_url ? "done" : "waiting");
        const statusIcon = cstate === "done" ? "✓" : cstate === "rendering" ? "⏳" : "•";
        const thumb = it.thumbnail_url ? `<img src="${esc(it.thumbnail_url)}" alt="" />` : "";
        return `<div class="live-block ${cstate}">
          ${thumb}
          <span class="tabular">#${sid} ${statusIcon}</span>
        </div>`;
      }).join("");
    } else {
      strip.classList.add("hidden");
    }
  }

  function startJobPolling(jobId, onComplete) {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
      try {
        const data = await api(`/api/jobs/${jobId}`);
        const job = data.job;
        state.activeJob = job;
        if (job.type === "slice_audio" && Array.isArray(job.audio_clips) && state.project) {
          state.project.audio_clips = job.audio_clips;
        }
        renderLiveBanner();

        if (job.status === "done") {
          clearInterval(state.pollTimer);
          state.pollTimer = null;
          state.activeJob = null;
          renderLiveBanner();
          onComplete(job);
        } else if (job.status === "error" || job.status === "cancelled") {
          clearInterval(state.pollTimer);
          state.pollTimer = null;
          toast(job.error || "تم إيقاف العملية.", job.status === "error" ? "error" : "warning");
          if (job.status === "cancelled") {
            state.activeJob = null;
            renderLiveBanner();
          }
        }
      } catch (err) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        toast(err.message, "error");
      }
    }, 550);
  }

  async function triggerImmediateAudioSlice(showToast = true) {
    if (!state.project) return;
    try {
      const res = await apiJson(`/api/projects/${state.project.id}/slice-audio`, "POST", {});
      if (res.job_id) {
        state.activeJob = {
          id: res.job_id,
          type: "slice_audio",
          stage_num: 1,
          paused: false,
          status: "running",
          progress: 2,
          message: "المرحلة 1: جاري قص الصوت فوراً إلى مقاطع مرقمة...",
          clip_states: {},
        };
        renderLiveBanner();
        if (showToast) toast("بدأ قص الصوت فوراً (المرحلة 1)...", "info");
        startJobPolling(res.job_id, (job) => {
          if (state.project && job.audio_clips) {
            state.project.audio_clips = job.audio_clips;
          }
          markSaved();
          toast("اكتمل قص المقاطع الصوتية بنجاح!", "success");
          render();
        });
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // ---------- Transcript Import Shared Handlers ----------
  function renderImportErrorHtml(errObj) {
    if (!errObj) return "";
    const previewHtml = errObj.preview_lines?.length
      ? `
        <div style="margin-top:10px">
          <div class="field-label" style="margin-bottom:6px">أول 30 سطراً من الملف:</div>
          <div class="unknown-preview-box">${esc(errObj.preview_lines.slice(0, 30).join("\n"))}</div>
          <div style="margin-top:10px;display:flex;justify-content:flex-end">
            <button class="btn btn-sm" id="btn-unknown-copy-report">نسخ تقرير المشكلة</button>
          </div>
        </div>
      `
      : "";
    return `
      <div class="alert alert-error" style="display:block;margin-top:10px">
        <div><strong>${esc(errObj.message)}</strong></div>
        ${errObj.hint ? `<div class="field-hint" style="color:var(--text);margin-top:4px">${esc(errObj.hint)}</div>` : ""}
        ${previewHtml}
      </div>
    `;
  }

  async function performTranscriptUpload({ file, text, filename, localPath }) {
    if (!state.project) return;
    state.transcriptImportError = null;
    try {
      let res;
      if (file) {
        const fd = new FormData();
        fd.append("file", file);
        res = await api(`/api/projects/${state.project.id}/import-transcript`, { method: "POST", body: fd });
      } else {
        res = await apiJson(`/api/projects/${state.project.id}/import-transcript`, "POST", {
          text,
          filename: filename || "pasted_transcript.txt",
          local_path: localPath || "",
        });
      }
      state.transcript = res.transcript;
      if (res.project) state.project = res.project;
      state.inputsMissingList = null;
      markSaved();
      toast(`تم استيراد التفريغ (${res.transcript.format_label}).`, "success");
      render();
    } catch (err) {
      state.transcriptImportError = {
        message: err.message,
        hint: err.hint || "",
        code: err.code || "",
        preview_lines: err.preview_lines || [],
      };
      toast(err.message, "error");
      render();
    }
  }

  // Recursive file extraction from folder drag-and-drop
  async function extractFilesFromDataTransfer(dt) {
    const out = [];
    const items = Array.from(dt.items || []);
    const readEntry = (entry, prefix = "") => new Promise((resolve) => {
      if (!entry) return resolve();
      if (entry.isFile) {
        entry.file((file) => {
          out.push({ file, relpath: prefix + file.name });
          resolve();
        }, () => resolve());
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const readBatch = () => {
          reader.readEntries(async (entries) => {
            if (!entries.length) return resolve();
            await Promise.all(entries.map((en) => readEntry(en, `${prefix}${entry.name}/`)));
            readBatch();
          }, () => resolve());
        };
        readBatch();
      } else {
        resolve();
      }
    });

    const entries = items.map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
    if (entries.length) {
      await Promise.all(entries.map((en) => readEntry(en, "")));
      return out;
    }
    return Array.from(dt.files || []).map((file) => ({
      file,
      relpath: file.webkitRelativePath || file.name,
    }));
  }

  // ---------- Screen 0: Home ----------
  function renderHome(outlet) {
    const cardsHtml = state.projects.length
      ? `<div class="projects-grid">
          ${state.projects.map((p) => {
            const thumb = p.thumbnail_url
              ? `<img src="${esc(p.thumbnail_url)}" alt="${esc(p.name)}" />`
              : `<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>`;
            const stageNames = {
              inputs: "مشروع جديد / المدخلات",
              cuts: "التفريغ (استيراد)",
              scenes: "المشاهد",
              motion: "الحركات",
              export: "مكتمل للتصدير",
              review: "مراجعة وتعديل",
            };
            return `<article class="project-card">
              <div class="project-thumb">${thumb}</div>
              <div class="project-body">
                <h3 class="project-title">${esc(p.name)}</h3>
                <div class="meta-line">
                  <span>${esc(stageNames[p.stage] || "المدخلات")}</span>
                  <span>·</span>
                  <span class="tabular">${p.segment_count || 0} مقطع</span>
                  <span>·</span>
                  <span class="mono">${fmtDur(p.audio_duration || 0)}</span>
                </div>
                <div class="meta-line">
                  <span>آخر تحديث: ${esc(fmtDate(p.updated_at))}</span>
                  ${p.has_output ? `<span>·</span><span style="color:var(--success-text)">فيديو جاهز ✓</span>` : ""}
                </div>
                <div class="project-actions">
                  <button class="btn btn-primary btn-sm" data-open-proj="${esc(p.id)}">فتح المشروع</button>
                  <button class="btn btn-sm btn-ghost" data-del-proj="${esc(p.id)}" data-del-name="${esc(p.name)}" title="حذف">حذف</button>
                </div>
              </div>
            </article>`;
          }).join("")}
        </div>`
      : `<div class="empty-state">
          <div class="empty-icon">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>
          </div>
          <h3 style="margin:0 0 8px">لا توجد مشاريع بعد</h3>
          <p style="margin:0 0 20px;color:var(--text-2)">ابدأ بمشروع جديد وأضف ملفاتك، أو افتح مشروعاً تجريبياً جاهزاً للتجربة الفورية.</p>
          <div style="display:flex;justify-content:center;gap:10px;flex-wrap:wrap">
            <button class="btn btn-primary btn-lg" id="btn-empty-new">+ مشروع جديد</button>
            <button class="btn btn-lg" id="btn-empty-demo">مشروع تجريبي</button>
          </div>
        </div>`;

    outlet.innerHTML = `
      <div class="section-header">
        <div>
          <h1 class="section-title">مشاريع أوتوكَت</h1>
          <p class="section-subtitle">استورد ملف التفريغ (JSON / SRT / VTT من Vibe أو Whisper) واجمع الفيديو محلياً بالكامل.</p>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn btn-lg" id="btn-demo-project">مشروع تجريبي</button>
          <button class="btn btn-primary btn-lg" id="btn-new-project">+ مشروع جديد</button>
        </div>
      </div>
      ${cardsHtml}
    `;

    const createDemo = async () => {
      try {
        toast("جاري إنشاء المشروع التجريبي...", "info");
        const res = await apiJson("/api/projects/demo", "POST", {});
        await openProject(res.project.id);
        toast("تم إنشاء المشروع التجريبي جاهزاً للتجربة!", "success");
      } catch (err) {
        toast(err.message, "error");
      }
    };

    const openNewModal = () => {
      openModal(`
        <div class="modal-header">
          <h3 style="margin:0;font-size:18px">إنشاء مشروع جديد</h3>
          <button class="btn btn-sm btn-ghost" id="np-close">✕</button>
        </div>
        <div class="field">
          <label class="field-label" for="np-name">اسم المشروع</label>
          <input class="input" id="np-name" placeholder="مثال: وثائقي الحضارة الأندلسية" autofocus />
        </div>
        <div style="display:flex;justify-content:flex-end;gap:10px">
          <button class="btn" id="np-cancel">إلغاء</button>
          <button class="btn btn-primary" id="np-create">إنشاء وفتح شاشة المواد</button>
        </div>
      `);
      document.getElementById("np-close").onclick = closeModal;
      document.getElementById("np-cancel").onclick = closeModal;
      const submit = async () => {
        const name = document.getElementById("np-name").value.trim() || "مشروع جديد";
        closeModal();
        const res = await apiJson("/api/projects", "POST", { name });
        await openProject(res.project.id);
      };
      document.getElementById("np-create").onclick = submit;
      document.getElementById("np-name").onkeydown = (e) => {
        if (e.key === "Enter") submit();
      };
    };

    document.getElementById("btn-new-project").onclick = openNewModal;
    document.getElementById("btn-demo-project").onclick = createDemo;
    const emptyBtn = document.getElementById("btn-empty-new");
    if (emptyBtn) emptyBtn.onclick = openNewModal;
    const emptyDemo = document.getElementById("btn-empty-demo");
    if (emptyDemo) emptyDemo.onclick = createDemo;

    outlet.querySelectorAll("[data-open-proj]").forEach((btn) => {
      btn.onclick = () => openProject(btn.dataset.openProj);
    });
    outlet.querySelectorAll("[data-del-proj]").forEach((btn) => {
      btn.onclick = () => {
        confirmDialog(
          "حذف المشروع",
          `هل أنت متأكد من حذف المشروع «${btn.dataset.delName}»؟ لا يمكن التراجع عن هذا الإجراء.`,
          async () => {
            await api(`/api/projects/${btn.dataset.delProj}`, { method: "DELETE" });
            toast("تم حذف المشروع.", "success");
            loadProjects();
          }
        );
      };
    });
  }

  // ---------- Screen 1: "مشروع جديد" (2x2 Materials Grid + Quick Folder + Waveform) ----------
  function renderInputs(outlet) {
    const p = state.project;
    const tr = state.transcript;
    const scan = p.scenes_scan;
    const parsed = state.parsedPreview || { segments: [], warnings: [] };
    const segCount = parsed.segments?.length || 0;

    // Card 1: Audio status
    const hasAudio = Boolean(p.audio_path && p.audio_filename);
    const audioStatus = hasAudio ? `<span class="status-pill ready">جاهز ✓</span>` : `<span class="status-pill required">مطلوب</span>`;

    // Card 2: Transcript status
    const suspCount = tr?.stats?.suspicious_count || 0;
    const hasTr = Boolean(tr && tr.segments?.length);
    const trStatus = !hasTr
      ? `<span class="status-pill required">مطلوب</span>`
      : tr.precision === "sentence" || suspCount > 0
        ? `<span class="status-pill warn">تحذير</span>`
        : `<span class="status-pill ready">جاهز ✓</span>`;

    // Card 3: Numbered Script status
    const hasScript = segCount > 0;
    const scriptStatus = !hasScript
      ? `<span class="status-pill required">مطلوب</span>`
      : parsed.warnings?.length
        ? `<span class="status-pill warn">تحذير</span>`
        : `<span class="status-pill ready">جاهز ✓</span>`;

    // Card 4: Scenes status
    const sceneEntries = scan?.scenes ? Object.values(scan.scenes) : [];
    const sceneCount = sceneEntries.length;
    const imgCount = sceneEntries.filter((x) => x.type === "image").length;
    const vidCount = sceneEntries.filter((x) => x.type === "video").length;
    const hasSceneWarn = Boolean(
      scan && ((scan.ok === false && scan.error) || (scan.missing_numbers?.length) || (scan.extra_numbers?.length))
    );
    const scenesStatus = !scan || sceneCount === 0
      ? `<span class="status-pill required">مطلوب</span>`
      : hasSceneWarn
        ? `<span class="status-pill warn">تحذير</span>`
        : `<span class="status-pill ready">جاهز ✓</span>`;

    const companion = state.companions;
    const companionHtml = companion && (companion.transcript_name || companion.script_name)
      ? `<div class="alert alert-success" style="margin-top:8px;margin-bottom:0">
          <div>
            <strong>تم العثور على ملفات مجاورة:</strong>
            <div class="meta-line" style="color:inherit">
              ${companion.transcript_name ? `<span>تفريغ: <span class="ltr-name mono">${esc(companion.transcript_name)}</span></span>` : ""}
              ${companion.script_name ? `<span>نص: <span class="ltr-name mono">${esc(companion.script_name)}</span></span>` : ""}
            </div>
          </div>
          <button class="btn btn-sm btn-primary" id="btn-apply-companions">استيرادها الآن</button>
        </div>`
      : "";

    const trRawText = typeof p.translated_raw_text === "string" && p.translated_raw_text
      ? p.translated_raw_text
      : formatTranslationsAsNumberedText(state.sceneTranslations, parsed.segments || []);
    const parsedTr = parseNumberedPreviewClient(trRawText);
    const trSegCount = parsedTr.segments?.length || 0;
    const matchInfo = computeScriptMatchSummary(parsed.segments || [], parsedTr.segments || []);

    const showTrEditor = Boolean(state.showTranslatedScriptBox || trRawText.trim());

    const scenesThumbsHtml = sceneEntries.length
      ? `<div class="inp-sc2-thumbs">
          ${sceneEntries.slice(0, 14).map((sc) => `
            <div class="inp-sc2-chip" title="${esc(sc.filename)}">
              ${sc.thumbnail_url ? `<img src="${esc(sc.thumbnail_url)}" alt="#${sc.number}" />` : `<div class="inp-sc2-thumb-empty"></div>`}
              <span class="tabular">#${sc.number}</span>
            </div>
          `).join("")}
        </div>`
      : "";

    const bgLabel = p.settings.background_fill === "black" ? "خلفية سوداء" : "تمويه الخلفية";

    outlet.innerHTML = `
      <div class="inp-v2">
        <!-- Top Row: Project Name (Right) | Quick Folder + شاشة التفريغ + Exit Arrow (Left) -->
        <div class="inp-v2-topbar">
          <div class="inp-v2-name-group">
            <label class="inp-v2-name-label" for="proj-name-input">اسم المشروع</label>
            <input class="inp-v2-name-input" id="proj-name-input" value="${esc(p.name || "")}" placeholder="اكتب اسم المشروع هنا..." />
          </div>

          <div class="inp-v2-top-left">
            <div class="quick-folder-zone inp-v2-qf" id="quick-folder-dz" title="اسحب مجلد المشروع هنا لتعبئة الصوت والتفريغ والنص والمشاهد تلقائياً">
              <span class="inp-v2-qf-label">مشروع سريع: أسقط الفولدر هنا</span>
              <div class="inp-v2-qf-btns" onclick="event.stopPropagation()">
                <label class="btn btn-sm inp-v2-btn" style="cursor:pointer">
                  اختر مجلد
                  <input type="file" id="quick-folder-input" webkitdirectory directory multiple style="display:none" />
                </label>
                <button class="btn btn-sm inp-v2-btn" id="btn-toggle-quick-path" type="button">مسار محلي</button>
              </div>
            </div>
            <button class="btn btn-sm inp-v2-btn" id="btn-inputs-cuts-screen" type="button">شاشة التفريغ</button>
            <button class="btn btn-sm btn-exit-project inp-v2-exit" id="btn-exit-project-inline" type="button" title="الخروج من المشروع والعودة لقائمة المشاريع" aria-label="الخروج من المشروع">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
            </button>
          </div>
        </div>

        ${state.showQuickPathBox ? `
          <div class="inp-quick-path-bar">
            <input class="input mono inp-input-sm" style="direction:ltr;text-align:left" id="quick-folder-path-input" placeholder="C:\\Projects\\MyEpisode" />
            <button class="btn btn-primary btn-sm inp-v2-btn" id="btn-apply-quick-path">فحص وتعبئة</button>
          </div>
        ` : ""}

        <!-- Row 1: Card 1 (Audio) & Card 2 (Transcript) -->
        <div class="inp-v2-grid">
          <!-- Card 1: Audio -->
          <section class="inp-v2-card" id="audio-dropzone">
            <input type="file" id="audio-file-input" accept=".mp3,.wav,.m4a,.ogg,.aac,.flac,.mp4,audio/*" style="display:none" />
            <div class="inp-v2-card-head">
              <div class="inp-v2-card-title">
                <span class="card-step-num inp-step-num tabular">1</span>
                <span>الصوت</span>
                ${audioStatus}
              </div>
            </div>

            ${hasAudio ? `
              <div class="inp-v2-file-row">
                <label class="btn btn-sm inp-v2-btn" for="audio-file-input" style="cursor:pointer">تغيير الملف</label>
                <span class="ltr-name mono inp-v2-fname">${esc(p.audio_filename)}</span>
              </div>
              <div class="inp-v2-audio-strip">
                <button type="button" class="inp-v2-play-btn" id="inp-audio-play-btn" aria-label="تشغيل أو إيقاف الصوت">
                  <svg id="inp-play-icon" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                </button>
                <span class="mono tabular inp-v2-time" id="inp-audio-timer">0:00 / ${fmtDur(p.audio_duration)}</span>
                <canvas class="waveform-canvas inp-v2-wave" id="inputs-waveform-canvas"></canvas>
                <audio id="inputs-audio-player" src="/api/projects/${esc(p.id)}/audio" preload="metadata" style="display:none"></audio>
              </div>
            ` : `
              <label class="dropzone inp-v2-dz" for="audio-file-input">
                <div class="inp-dz-title">اسحب ملف الصوت هنا أو انقر للاختيار</div>
                <div class="inp-dz-hint">MP3 · WAV · M4A · OGG</div>
              </label>
            `}
            ${companionHtml}
          </section>

          <!-- Card 2: Transcript -->
          <section class="inp-v2-card" id="tr-card-dropzone">
            <input type="file" id="tr-card-file-input" accept=".json,.srt,.vtt,text/plain" style="display:none" />
            <div class="inp-v2-card-head">
              <div class="inp-v2-card-title">
                <span class="card-step-num inp-step-num tabular">2</span>
                <span>التفريغ</span>
              </div>
              ${trStatus}
            </div>

            ${hasTr ? `
              <div class="inp-v2-file-row">
                <label class="btn btn-sm inp-v2-btn" for="tr-card-file-input" style="cursor:pointer">تغيير الملف</label>
                <span class="ltr-name mono inp-v2-fname">${esc(tr.filename)}</span>
              </div>
              <div class="inp-v2-stats-strip">
                <span class="inp-v2-stats-text tabular">
                  ${tr.stats?.word_count || 0} كلمة · آخر توقيت <span class="mono">${fmtTime(tr.last_timestamp)}</span> · التغطية ${tr.coverage_pct}%
                  ${suspCount ? ` · <span style="color:var(--warning-text)">${suspCount} مشبوه</span>` : ""}
                </span>
                ${tr.precision === "sentence"
                  ? `<span class="inp-v2-precision-tip">لدقة أعلى: صدّر JSON مع Word timestamps</span>`
                  : `<span class="precision-badge precision-word">${esc(tr.format_label)}</span>`}
              </div>
            ` : `
              <label class="dropzone inp-v2-dz" for="tr-card-file-input">
                <div class="inp-dz-title">اسحب ملف التفريغ (<span class="mono">JSON / SRT / VTT</span>)</div>
                <div class="inp-dz-hint">من Vibe: فعّل Word timestamps ← صدّر JSON</div>
              </label>
            `}
            ${renderImportErrorHtml(state.transcriptImportError)}
          </section>

          <!-- Card 3: Numbered Script (Original LEFT + Optional Translated RIGHT) -->
          <section class="inp-v2-card inp-v2-script-card">
            <div class="inp-v2-card-head">
              <div class="inp-v2-card-title">
                <span class="card-step-num inp-step-num tabular">3</span>
                <span>النص المرقّم</span>
                <span class="tabular inp-v2-count" id="parsed-seg-count">${segCount} مقطع</span>
                ${scriptStatus}
              </div>
              ${trSegCount ? `<span class="tabular inp-count-optional" id="parsed-tr-count">${trSegCount} مترجم</span>` : `<span class="hidden" id="parsed-tr-count"></span>`}
            </div>

            <div class="inp-v2-dual" dir="ltr">
              <div class="inp-v2-col">
                <textarea class="textarea inp-v2-textarea" id="raw-text-input" dir="auto" placeholder="1 - First scene text...&#10;2 - Second scene text...">${esc(p.raw_text || "")}</textarea>
              </div>

              <div class="inp-v2-col">
                ${showTrEditor ? `
                  <div class="inp-v2-tr-editor">
                    <div class="inp-v2-tr-head" dir="rtl">
                      <span>النص المترجم <small>(اختياري — أي لغة)</small></span>
                      <div style="display:flex;gap:4px;align-items:center">
                        <label class="inp-mini-import" title="استيراد ملف النص المترجم .txt">
                          txt
                          <input type="file" id="translated-script-txt-input" accept=".txt,text/plain" style="display:none" />
                        </label>
                        ${!trRawText.trim() ? `<button type="button" class="inp-v2-tr-close" id="btn-hide-tr-box" title="إخفاء">×</button>` : ""}
                      </div>
                    </div>
                    <textarea class="textarea inp-v2-textarea inp-v2-textarea-tr" id="translated-raw-text-input" dir="auto" placeholder="1. النص المترجم للمشهد الأول...&#10;2. النص المترجم للمشهد الثاني...">${esc(trRawText)}</textarea>
                  </div>
                ` : `
                  <div class="inp-v2-tr-empty" dir="rtl">
                    <div class="inp-v2-tr-empty-label">النص المترجم (اختياري)</div>
                    <button type="button" class="btn btn-sm inp-v2-add-tr-btn" id="btn-show-tr-box">+ أضف النص المترجم</button>
                  </div>
                `}
              </div>
            </div>

            <div class="inp-v2-script-actions">
              <label class="btn btn-sm inp-v2-btn" style="cursor:pointer">
                استيراد ملف txt.
                <input type="file" id="script-txt-input" accept=".txt,text/plain" style="display:none" />
              </label>
              <button class="btn btn-sm inp-v2-btn" id="btn-translate-script" ${state.sceneTranslationsLoading ? "disabled" : ""}>
                ${state.sceneTranslationsLoading ? "جاري الترجمة..." : "ترجمة النص"}
              </button>
              <span class="inp-dz-hint inp-v2-match-note" id="script-match-hint">${matchInfo.matched ? esc(matchInfo.hint) : ""}</span>
            </div>

            <div id="text-warnings-box" class="inp-warnings-compact">
              ${(parsed.warnings || []).map((w) => `<div class="alert alert-warning inp-alert-xs">${esc(w)}</div>`).join("")}
            </div>
          </section>

          <!-- Card 4: Scenes -->
          <section class="inp-v2-card inp-v2-scenes-card">
            <div class="inp-v2-card-head">
              <div class="inp-v2-card-title">
                <span class="card-step-num inp-step-num tabular">4</span>
                <span>المشاهد</span>
              </div>
              <div class="inp-v2-scenes-meta">
                ${scan && sceneCount ? `<span class="tabular inp-v2-muted-strong">${sceneCount} مشهد (${imgCount} صورة · ${vidCount} فيديو)</span>` : ""}
                ${scenesStatus}
              </div>
            </div>

            <div class="inp-v2-scenes-row">
              <input class="input mono inp-input-sm" style="direction:ltr;text-align:left" id="scenes-dir-input" value="${esc(p.scenes_dir || "")}" placeholder="C:\\Videos\\MyScenes" />
              <button class="btn btn-sm inp-v2-btn" id="btn-pick-folder">استعراض</button>
              <button class="btn btn-sm btn-primary inp-v2-btn" id="btn-scan-scenes">فحص</button>
            </div>

            ${scan ? (
              !scan.ok && scan.error
                ? `<div class="alert alert-error inp-alert-xs">${esc(scan.error)}</div>`
                : `${scenesThumbsHtml}
                  ${scan.missing_numbers?.length ? `<div class="alert alert-warning inp-alert-xs"><strong>مفقودة:</strong> <span class="tabular">${esc(scan.missing_numbers.join("، "))}</span></div>` : ""}
                  ${scan.extra_numbers?.length ? `<div class="alert alert-warning inp-alert-xs"><strong>بدون نص:</strong> <span class="tabular">${esc(scan.extra_numbers.join("، "))}</span></div>` : ""}`
            ) : `<div class="inp-empty-line">لم يتم فحص مجلد المشاهد بعد.</div>`}

            <label class="inp-v2-scenes-drop" id="scenes-dropzone">
              <input type="file" id="scenes-files-input" multiple accept=".png,.jpg,.jpeg,.webp,.mp4,.mov,.mkv,.webm" style="display:none" />
              <span>أو اسحب صور ومقاطع المشاهد هنا</span>
            </label>
          </section>
        </div>

        <!-- Settings Summary Bar -->
        <div class="inp-v2-settings-bar">
          <div class="meta-line inp-meta-line" style="gap:8px">
            <span>الإعدادات:</span>
            <span><strong class="tabular">${p.settings.fps} fps</strong></span>
            <span>·</span>
            <span><strong class="mono">${esc(p.settings.resolution)}</strong></span>
            <span>·</span>
            <span><strong>${esc(RESOURCE_MODES[p.settings.resource_mode || "light"] || "خفيف")}</strong></span>
            <span>·</span>
            <span>مدة الحركة <strong class="mono">${Number(p.settings.default_motion_duration ?? 3.5).toFixed(1)}s</strong></span>
            <span>·</span>
            <span><strong>${esc(bgLabel)}</strong></span>
          </div>
          <button class="btn btn-sm inp-v2-btn" id="btn-inputs-settings">تعديل</button>
        </div>

        <div id="inputs-missing-callout">
          ${state.inputsMissingList ? `
            <div class="alert alert-warning inp-alert-xs">
              <div>
                <strong>ينقص لبدء التشغيل التلقائي:</strong>
                <span style="margin-inline-start:6px">${esc(state.inputsMissingList.join("، "))}</span>
              </div>
            </div>
          ` : ""}
        </div>

        <!-- Action Footer -->
        <div class="inp-v2-footer">
          <button class="btn inp-v2-footer-sec" id="btn-manual-match">مطابقة ومراجعة نقاط القص</button>
          <button class="btn btn-primary inp-v2-footer-pri" id="btn-auto-run">ابدأ التشغيل التلقائي</button>
        </div>
      </div>
    `;

    // Bind inline waveform + play/pause button on audio card
    if (hasAudio) {
      const aEl = document.getElementById("inputs-audio-player");
      const playBtn = document.getElementById("inp-audio-play-btn");
      const playIcon = document.getElementById("inp-play-icon");
      const timerEl = document.getElementById("inp-audio-timer");
      const durStr = fmtDur(p.audio_duration);
      const setPlayUi = (playing) => {
        if (!playIcon) return;
        playIcon.innerHTML = playing
          ? `<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>`
          : `<polygon points="6 4 20 12 6 20 6 4"/>`;
      };
      if (playBtn && aEl) {
        playBtn.onclick = () => {
          if (aEl.paused) aEl.play().catch(() => {});
          else aEl.pause();
        };
        aEl.addEventListener("play", () => setPlayUi(true));
        aEl.addEventListener("pause", () => setPlayUi(false));
        aEl.addEventListener("ended", () => setPlayUi(false));
        aEl.addEventListener("timeupdate", () => {
          if (timerEl) timerEl.textContent = `${fmtDur(aEl.currentTime || 0)} / ${fmtDur(aEl.duration || p.audio_duration)}`;
        });
        aEl.addEventListener("loadedmetadata", () => {
          if (timerEl && aEl.duration) timerEl.textContent = `0:00 / ${fmtDur(aEl.duration)}`;
        });
      }
      bindWaveform("inputs-waveform-canvas", aEl, `/api/projects/${p.id}/audio`);
      void durStr;
    }

    // Bind problem report inside unknown_format card if present
    const unkRepBtn = document.getElementById("btn-unknown-copy-report");
    if (unkRepBtn) unkRepBtn.onclick = copyProblemReport;

    document.getElementById("btn-inputs-settings").onclick = openSettingsModal;
    document.getElementById("btn-inputs-cuts-screen").onclick = () => navigate("cuts");
    const exitInlineBtn = document.getElementById("btn-exit-project-inline");
    if (exitInlineBtn) {
      exitInlineBtn.onclick = () => {
        const topExit = document.getElementById("btn-exit-project");
        if (topExit) topExit.click();
      };
    }

    const showTrBtn = document.getElementById("btn-show-tr-box");
    if (showTrBtn) {
      showTrBtn.onclick = () => {
        state.showTranslatedScriptBox = true;
        render();
        setTimeout(() => document.getElementById("translated-raw-text-input")?.focus(), 20);
      };
    }
    const hideTrBtn = document.getElementById("btn-hide-tr-box");
    if (hideTrBtn) {
      hideTrBtn.onclick = () => {
        state.showTranslatedScriptBox = false;
        render();
      };
    }

    // Editable Project Name
    const nameInp = document.getElementById("proj-name-input");
    let nameTimer = null;
    const saveName = async () => {
      const val = nameInp.value.trim();
      if (!val || val === p.name) return;
      const res = await apiJson(`/api/projects/${p.id}`, "PATCH", { name: val });
      state.project = res.project;
      updateChrome();
      markSaved();
    };
    nameInp.oninput = () => {
      clearTimeout(nameTimer);
      nameTimer = setTimeout(saveName, 450);
    };
    nameInp.onblur = saveName;

    // Quick Folder handlers
    const qfBtnPath = document.getElementById("btn-toggle-quick-path");
    qfBtnPath.onclick = () => {
      state.showQuickPathBox = !state.showQuickPathBox;
      render();
    };

    const applyPathBtn = document.getElementById("btn-apply-quick-path");
    if (applyPathBtn) {
      applyPathBtn.onclick = async () => {
        const fpath = document.getElementById("quick-folder-path-input").value.trim();
        if (!fpath) return;
        try {
          toast("جاري فحص المجلد وتعبئة المواد...", "info");
          const res = await apiJson(`/api/projects/${p.id}/quick-folder`, "POST", { folder_path: fpath });
          state.project = res.project;
          if (res.transcript) state.transcript = res.transcript;
          if (state.project.raw_text) {
            state.parsedPreview = await apiJson(`/api/projects/${p.id}/parse-text`, "POST", { raw_text: state.project.raw_text });
          }
          state.showQuickPathBox = false;
          markSaved();
          toast("تمت تعبئة المواد من المجلد بنجاح!", "success");
          render();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    }

    const runQuickUpload = async (entries) => {
      if (!entries.length) return;
      const fd = new FormData();
      entries.forEach(({ file, relpath }) => fd.append("files", file, relpath));
      toast("جاري فرز ملفات المجلد وتعبئة البطاقات...", "info");
      try {
        const res = await api(`/api/projects/${p.id}/quick-folder`, { method: "POST", body: fd });
        state.project = res.project;
        if (res.transcript) state.transcript = res.transcript;
        if (state.project.raw_text) {
          state.parsedPreview = await apiJson(`/api/projects/${p.id}/parse-text`, "POST", { raw_text: state.project.raw_text });
        }
        state.inputsMissingList = null;
        markSaved();
        toast("تم استيراد المواد من المجلد بنجاح ✓", "success");
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    const qfInput = document.getElementById("quick-folder-input");
    qfInput.onchange = (e) => {
      const files = Array.from(e.target.files || []).map((f) => ({ file: f, relpath: f.webkitRelativePath || f.name }));
      runQuickUpload(files);
    };
    const qfDz = document.getElementById("quick-folder-dz");
    qfDz.onclick = () => qfInput.click();
    qfDz.ondragover = (e) => { e.preventDefault(); qfDz.classList.add("dragover"); };
    qfDz.ondragleave = () => qfDz.classList.remove("dragover");
    qfDz.ondrop = async (e) => {
      e.preventDefault();
      qfDz.classList.remove("dragover");
      const items = await extractFilesFromDataTransfer(e.dataTransfer);
      runQuickUpload(items);
    };

    // Audio upload
    const audioDz = document.getElementById("audio-dropzone");
    const audioInput = document.getElementById("audio-file-input");
    const handleAudioFile = async (file) => {
      if (!file) return;
      const fd = new FormData();
      fd.append("file", file);
      toast("جاري نسخ ملف الصوت وفحصه...", "info");
      try {
        const res = await api(`/api/projects/${p.id}/audio`, { method: "POST", body: fd });
        state.project = res.project;
        state.companions = res.companions || null;
        state.inputsMissingList = null;
        markSaved();
        toast("تم تحميل ملف الصوت بنجاح.", "success");
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };
    audioInput.onchange = (e) => handleAudioFile(e.target.files[0]);
    audioDz.ondragover = (e) => { e.preventDefault(); audioDz.classList.add("dragover"); };
    audioDz.ondragleave = () => audioDz.classList.remove("dragover");
    audioDz.ondrop = (e) => {
      e.preventDefault();
      audioDz.classList.remove("dragover");
      if (e.dataTransfer.files[0]) handleAudioFile(e.dataTransfer.files[0]);
    };

    const applyCompBtn = document.getElementById("btn-apply-companions");
    if (applyCompBtn && companion) {
      applyCompBtn.onclick = async () => {
        try {
          if (companion.transcript_path) {
            await performTranscriptUpload({ localPath: companion.transcript_path });
          }
          if (companion.script_path) {
            const sRes = await apiJson(`/api/projects/${p.id}/import-script-file`, "POST", { local_path: companion.script_path });
            state.project = sRes.project;
            state.parsedPreview = sRes;
          }
          state.companions = null;
          markSaved();
          toast("تم تطبيق الملفات المجاورة.", "success");
          render();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    }

    // Transcript card upload
    const trDz = document.getElementById("tr-card-dropzone");
    const trInp = document.getElementById("tr-card-file-input");
    trInp.onchange = (e) => {
      if (e.target.files[0]) performTranscriptUpload({ file: e.target.files[0] });
    };
    trDz.ondragover = (e) => { e.preventDefault(); trDz.classList.add("dragover"); };
    trDz.ondragleave = () => trDz.classList.remove("dragover");
    trDz.ondrop = (e) => {
      e.preventDefault();
      trDz.classList.remove("dragover");
      if (e.dataTransfer.files[0]) performTranscriptUpload({ file: e.dataTransfer.files[0] });
    };

    // Script .txt loader + live parsing
    document.getElementById("script-txt-input").onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const fd = new FormData();
      fd.append("file", f);
      try {
        const res = await api(`/api/projects/${p.id}/import-script-file`, { method: "POST", body: fd });
        state.project = res.project;
        state.parsedPreview = res;
        state.inputsMissingList = null;
        markSaved();
        toast(`تم تحميل ${res.segments.length} مقطع من ملف النص.`, "success");
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    const trScriptFileInput = document.getElementById("translated-script-txt-input");
    if (trScriptFileInput) {
      trScriptFileInput.onchange = async (e) => {
        const f = e.target.files[0];
        if (!f) return;
        const fd = new FormData();
        fd.append("file", f);
        try {
          const res = await api(`/api/projects/${p.id}/import-translated-script-file`, { method: "POST", body: fd });
          state.project = res.project;
          if (res.scene_translations?.items) {
            state.sceneTranslations = res.scene_translations.items;
          }
          markSaved();
          toast(`تم تحميل ${res.segments.length} سطر مترجم وربطها بمرحلة الحركة ✓`, "success");
          render();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    }

    const updateScriptMatchUI = (origSegs, trSegs) => {
      const cntOrig = document.getElementById("parsed-seg-count");
      if (cntOrig) cntOrig.textContent = `${origSegs.length} مقطع`;
      const cntTr = document.getElementById("parsed-tr-count");
      if (cntTr) {
        if (trSegs.length) {
          cntTr.textContent = `${trSegs.length} مترجم`;
          cntTr.classList.remove("hidden");
        } else {
          cntTr.classList.add("hidden");
        }
      }
      const hintEl = document.getElementById("script-match-hint");
      if (hintEl) hintEl.textContent = trSegs.length ? computeScriptMatchSummary(origSegs, trSegs).hint : "";
    };

    let parseTimer = null;
    const rawTextEl = document.getElementById("raw-text-input");
    const trRawTextEl = document.getElementById("translated-raw-text-input");
    rawTextEl.oninput = () => {
      state.project.raw_text = rawTextEl.value;
      const curTrSegs = parseNumberedPreviewClient(trRawTextEl ? trRawTextEl.value : "").segments || [];
      clearTimeout(parseTimer);
      parseTimer = setTimeout(async () => {
        try {
          const res = await apiJson(`/api/projects/${p.id}/parse-text`, "POST", { raw_text: rawTextEl.value });
          state.parsedPreview = res;
          markSaved();
          updateScriptMatchUI(res.segments || [], curTrSegs);
          document.getElementById("text-warnings-box").innerHTML = (res.warnings || [])
            .map((w) => `<div class="alert alert-warning inp-alert-xs">${esc(w)}</div>`)
            .join("");
        } catch {
          // ignore typing transient
        }
      }, 320);
    };

    let trParseTimer = null;
    if (trRawTextEl) {
      trRawTextEl.oninput = () => {
        const val = trRawTextEl.value;
        state.project.translated_raw_text = val;
        const origSegs = parseNumberedPreviewClient(rawTextEl.value).segments || [];
        const localTrSegs = parseNumberedPreviewClient(val).segments || [];
        updateScriptMatchUI(origSegs, localTrSegs);
        clearTimeout(trParseTimer);
        trParseTimer = setTimeout(async () => {
          try {
            const res = await apiJson(`/api/projects/${p.id}/parse-translated-text`, "POST", {
              translated_raw_text: val,
              raw_text: rawTextEl.value,
            });
            if (res.project) state.project = res.project;
            if (res.scene_translations?.items) {
              state.sceneTranslations = res.scene_translations.items;
            }
            markSaved();
            updateScriptMatchUI(origSegs, res.segments || []);
          } catch {
            // ignore typing transient
          }
        }, 380);
      };
    }

    const trScriptBtn = document.getElementById("btn-translate-script");
    if (trScriptBtn) {
      trScriptBtn.onclick = translateWholeScriptOnce;
    }

    // Scenes folder scan & drop
    const scenesDirInput = document.getElementById("scenes-dir-input");
    document.getElementById("btn-pick-folder").onclick = async () => {
      try {
        const res = await apiJson("/api/system/pick-folder", "POST", {});
        if (res.path) {
          scenesDirInput.value = res.path;
          document.getElementById("btn-scan-scenes").click();
        } else if (res.error) {
          toast(res.error, "info");
        }
      } catch (err) {
        toast(err.message, "info");
      }
    };

    document.getElementById("btn-scan-scenes").onclick = async () => {
      try {
        const scanRes = await apiJson(`/api/projects/${p.id}/scan-scenes`, "POST", {
          scenes_dir: scenesDirInput.value.trim(),
          raw_text: rawTextEl.value,
        });
        state.project.scenes_dir = scenesDirInput.value.trim();
        state.project.scenes_scan = scanRes;
        markSaved();
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    const scenesDz = document.getElementById("scenes-dropzone");
    const scenesFilesInput = document.getElementById("scenes-files-input");
    const handleScenesFiles = async (fileList) => {
      if (!fileList || !fileList.length) return;
      const fd = new FormData();
      Array.from(fileList).forEach((f) => fd.append("files", f));
      toast("جاري استيراد المشاهد وفحص الأرقام...", "info");
      try {
        const scanRes = await api(`/api/projects/${p.id}/upload-scenes`, { method: "POST", body: fd });
        state.project.scenes_dir = scanRes.scenes_dir;
        state.project.scenes_scan = scanRes;
        markSaved();
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };
    scenesFilesInput.onchange = (e) => handleScenesFiles(e.target.files);
    scenesDz.ondragover = (e) => { e.preventDefault(); scenesDz.classList.add("dragover"); };
    scenesDz.ondragleave = () => scenesDz.classList.remove("dragover");
    scenesDz.ondrop = (e) => {
      e.preventDefault();
      scenesDz.classList.remove("dragover");
      handleScenesFiles(e.dataTransfer.files);
    };

    // Start Run (only on explicit button press)
    const runMatch = async (autoMode) => {
      const missing = [];
      if (!state.project.audio_path) missing.push("ملف الصوت");
      if (!state.transcript || !state.transcript.segments?.length) missing.push("ملف التفريغ (JSON / SRT / VTT)");
      if (!rawTextEl.value.trim()) missing.push("النص المرقّم (1..N)");
      if (state.project.scenes_scan?.ok === false && state.project.scenes_scan?.conflicts?.length) {
        missing.push("حل تعارض أرقام المشاهد");
      }
      if (missing.length) {
        state.inputsMissingList = missing;
        toast(`ينقص: ${missing.join("، ")}`, "warning");
        render();
        return;
      }
      state.inputsMissingList = null;

      try {
        const res = await apiJson(`/api/projects/${p.id}/match-cuts`, "POST", {
          raw_text: rawTextEl.value,
          scenes_dir: scenesDirInput.value.trim(),
          auto_mode: autoMode,
        });
        state.project = res.project;
        state.cuts = res.cuts;
        state.timeline = res.timeline;
        if (res.scenes_scan) state.project.scenes_scan = res.scenes_scan;
        markSaved();
        if (res.slice_job_id) {
          state.activeJob = {
            id: res.slice_job_id,
            type: "slice_audio",
            stage_num: 1,
            paused: false,
            status: "running",
            progress: 2,
            message: "المرحلة 1: بدء قص الصوت فوراً...",
            clip_states: {},
          };
          renderLiveBanner();
          startJobPolling(res.slice_job_id, (job) => {
            if (state.project && job.audio_clips) {
              state.project.audio_clips = job.audio_clips;
            }
            markSaved();
            toast("اكتمل قص المقاطع الصوتية (المرحلة 1)!", "success");
            render();
          });
        }
        if (autoMode) {
          toast("بدأ قص الصوت فوراً وتركيب المشاهد! حدد الحركات على الصور الآن.", "success");
          await navigate("motion");
        } else {
          toast("تم بناء نقاط القص وبدء قص الصوت (المرحلة 1)!", "success");
          state.cutsSubTab = "cuts";
          await navigate("cuts");
        }
      } catch (err) {
        toast(err.message, "error");
      }
    };

    document.getElementById("btn-auto-run").onclick = () => runMatch(true);
    document.getElementById("btn-manual-match").onclick = () => runMatch(false);
  }

  // ---------- Screen 2: "التفريغ (استيراد)" & Cuts Review ----------
  function renderCuts(outlet) {
    const p = state.project;
    const tr = state.transcript;
    const segs = state.cuts?.segments || [];
    const trSegs = tr?.segments || [];
    const suspiciousOnly = state.transcriptFilter === "suspicious";
    const visibleTrSegs = suspiciousOnly ? trSegs.filter((s) => s.suspicious_reasons?.length) : trSegs;

    const precisionBanner = tr
      ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:12px">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <strong class="ltr-name mono">${esc(tr.filename)}</strong>
            <span class="precision-badge ${tr.precision === "word" ? "precision-word" : "precision-sentence"}">${esc(tr.format_label)}</span>
          </div>
          ${tr.precision_hint ? `<span style="font-size:12.5px;color:var(--warning-text);font-weight:600">${esc(tr.precision_hint)}</span>` : ""}
        </div>`
      : "";

    const statsStripHtml = tr
      ? `<div class="stats-strip">
          <div class="stat-chip">
            <div class="stat-label">التغطية</div>
            <div class="stat-value tabular">${tr.coverage_pct ?? 0}%</div>
          </div>
          <div class="stat-chip">
            <div class="stat-label">السطور / الكلمات</div>
            <div class="stat-value tabular">${tr.stats?.segment_count || 0} <span style="font-size:13px;color:var(--text-2)">(${tr.stats?.word_count || 0} كلمة)</span></div>
          </div>
          <div class="stat-chip">
            <div class="stat-label">آخر توقيت / مدة الصوت</div>
            <div class="stat-value mono" style="font-size:17px">${fmtTime(tr.last_timestamp)} / ${fmtTime(p.audio_duration || tr.duration)}</div>
          </div>
          <div class="stat-chip">
            <div class="stat-label">سطور مشبوهة</div>
            <div class="stat-value tabular" style="color:${(tr.stats?.suspicious_count || 0) > 0 ? "var(--warning-text)" : "var(--success-text)"}">${tr.stats?.suspicious_count || 0}</div>
          </div>
        </div>`
      : "";

    let bodyHtml = "";
    if (!tr) {
      bodyHtml = `
        <div class="empty-state">
          <div class="empty-icon">📄</div>
          <h3>لم يتم استيراد ملف تفريغ بعد</h3>
          <p style="color:var(--text-2);margin-bottom:14px">اسحب ملف <span class="mono">JSON</span> أو <span class="mono">SRT</span> أو <span class="mono">VTT</span> من الأعلى، أو الصق المحتوى مباشرة.</p>
        </div>`;
    } else if (state.cutsSubTab === "preview") {
      bodyHtml = `
        <div class="transcript-toolbar">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-sm ${!suspiciousOnly ? "btn-primary" : ""}" id="btn-tr-filter-all">الكل (${trSegs.length})</button>
            <button class="btn btn-sm ${suspiciousOnly ? "btn-primary" : ""}" id="btn-tr-filter-susp">المشبوهة فقط (${tr.stats?.suspicious_count || 0})</button>
          </div>
          <div class="field-hint" style="margin:0">انقر على أي سطر لتشغيل الصوت من توقيته فوراً</div>
        </div>

        <div class="transcript-list">
          ${visibleTrSegs.length ? visibleTrSegs.map((s) => {
            const isSusp = Boolean(s.suspicious_reasons?.length);
            const isIgn = Boolean(s.ignored);
            const cls = `${isSusp ? "suspicious" : ""} ${isIgn ? "ignored" : ""}`.trim();
            return `<div class="transcript-row ${cls}" data-tr-play="${Number(s.start)}">
              <span class="mono" style="font-size:12px;color:var(--text-2)">#${s.index}</span>
              <span class="mono" style="font-size:12px">${fmtTime(s.start)} → ${fmtTime(s.end)}</span>
              <div>
                <div style="font-size:14px">${esc(s.text)}</div>
                ${isSusp ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px">${(s.suspicious_labels || []).map((lbl) => `<span class="est-badge">${esc(lbl)}</span>`).join("")}</div>` : ""}
              </div>
              <div onclick="event.stopPropagation()">
                ${isSusp || isIgn ? `
                  <button class="btn btn-sm ${isIgn ? "" : "btn-danger"}" data-toggle-ign="${s.index}">
                    ${isIgn ? "إلغاء التجاهل" : "تجاهل هذا السطر"}
                  </button>
                ` : ""}
              </div>
            </div>`;
          }).join("") : `<div style="padding:24px;text-align:center;color:var(--text-2)">لا توجد سطور مشبوهة ✓</div>`}
        </div>
      `;
    } else {
      bodyHtml = segs.length ? `
        <div class="table-wrap">
          <table class="cuts-table">
            <thead>
              <tr>
                <th>#</th>
                <th>النص المدخل</th>
                <th>النص المطابق</th>
                <th>البداية (ثانية)</th>
                <th>النهاية</th>
                <th>المدة</th>
                <th>الدقة</th>
                <th>تشغيل / ضبط</th>
              </tr>
            </thead>
            <tbody>
              ${segs.map((s, idx) => {
                const conf = Number(s.confidence || 0);
                const isUnmatched = !s.matched;
                const rowCls = isUnmatched ? "row-bad" : conf < 68 ? "row-warn" : "";
                const badgeCls = isUnmatched || conf < 55 ? "conf-low" : conf < 75 ? "conf-mid" : "conf-high";
                const badgeTxt = isUnmatched ? "غير متطابق" : `${Math.round(conf)}%`;
                const estTag = s.estimated ? `<span class="est-badge" title="مطابقة داخل سطر جملة بتقدير نسبي">تقدير</span>` : "";
                return `<tr class="${rowCls}" data-seg-row="${s.id}">
                  <td class="tabular" style="font-weight:700">${s.id}</td>
                  <td style="max-width:230px">${esc(s.text)}</td>
                  <td style="max-width:230px;color:var(--text-2)">${isUnmatched ? `<span style="color:var(--danger-text)">غير متطابق</span>` : esc(s.matched_text)}</td>
                  <td>
                    <div class="time-edit-group">
                      <button class="btn btn-sm btn-icon" data-nudge="-0.1" data-seg="${s.id}" ${idx === 0 ? "disabled" : ""} title="-0.1 ثانية">-</button>
                      <input class="time-input" type="number" step="0.1" min="0" value="${Number(s.start).toFixed(2)}" data-start-input="${s.id}" ${idx === 0 ? "disabled" : ""} />
                      <button class="btn btn-sm btn-icon" data-nudge="0.1" data-seg="${s.id}" ${idx === 0 ? "disabled" : ""} title="+0.1 ثانية">+</button>
                    </div>
                  </td>
                  <td class="mono">${fmtTime(s.end)}</td>
                  <td class="mono">${Number(s.duration).toFixed(2)}s</td>
                  <td><span class="conf-badge ${badgeCls} tabular">${badgeTxt}</span>${estTag}</td>
                  <td>
                    <div style="display:flex;gap:6px">
                      <button class="btn btn-sm" data-play-from="${Math.max(0, Number(s.start) - 1.0)}" title="تشغيل قبل البداية بثانية">▶ -1ث</button>
                      ${idx > 0 ? `<button class="btn btn-sm" data-stamp-here="${s.id}" title="ضبط البداية عند موضع الصوت الحالي">ابدأ هنا</button>` : ""}
                    </div>
                  </td>
                </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>
      ` : `
        <div class="empty-state">
          <h3>لم يتم حساب نقاط القص بعد</h3>
          <p style="color:var(--text-2);margin-bottom:16px">تأكد من كتابة النص المرقّم في المدخلات ثم اضغط «مطابقة وبناء نقاط القص».</p>
          <button class="btn btn-primary" id="btn-run-match-empty">مطابقة وبناء نقاط القص</button>
        </div>
      `;
    }

    const audioClips = p.audio_clips || [];
    const capcutTrackHtml = segs.length ? `
      <section class="capcut-timeline-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px">
          <div>
            <strong style="font-size:14.5px">المرحلة 1: خط الصوت المقصوص بأسلوب CapCut (<span class="tabular">${audioClips.length}/${segs.length}</span> مقطع جاهز)</strong>
            <div class="field-hint" style="margin-top:2px">يبدأ قص الصوت فورياً لتخفيف الرامات على الفيديوهات الطويلة. انقر على أي مقطع لتشغيله.</div>
          </div>
          <button class="btn btn-sm btn-primary" id="btn-slice-audio-now">قص الصوت الآن ✂</button>
        </div>
        <div class="capcut-track-scroll">
          ${segs.map((s) => {
            const clip = audioClips.find((c) => Number(c.segment_id) === Number(s.id));
            const widthPx = Math.max(108, Math.min(260, Math.round(Number(s.duration || 1.5) * 32)));
            return `<div class="capcut-clip-block ${clip ? "sliced" : ""}" style="width:${widthPx}px" data-play-slice="${s.id}" data-slice-start="${Number(s.start)}" title="تشغيل مقطع ${s.id}">
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px">
                <strong class="tabular">مقطع ${s.id}</strong>
                <span class="mono" style="font-size:11px">${Number(s.duration).toFixed(1)}s</span>
              </div>
              <div class="capcut-clip-bars">
                <span style="height:45%"></span><span style="height:85%"></span><span style="height:60%"></span><span style="height:95%"></span><span style="height:50%"></span><span style="height:75%"></span>
              </div>
              <div style="font-size:11px;color:${clip ? "var(--success-text)" : "var(--text-2)"};font-weight:600">
                ${clip ? "✓ مقصوص وجاهز" : "▶ استماع مباشر"}
              </div>
            </div>`;
          }).join("")}
        </div>
      </section>
    ` : "";

    outlet.innerHTML = `
      <div class="section-header">
        <div>
          <h1 class="section-title">2. التفريغ وقص الصوت (المرحلة 1)</h1>
          <p class="section-subtitle">استورد تفريغ Vibe أو Whisper، راجع السطور المشبوهة، ويبدأ قص الصوت فوراً على مقاطع خفيفة.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" id="btn-cuts-rematch">مطابقة وقص الصوت</button>
          <button class="btn btn-primary btn-lg" id="btn-save-cuts-next">حفظ ومتابعة</button>
        </div>
      </div>

      <!-- External Transcript Import Card -->
      <section class="card" style="margin-bottom:16px;padding:16px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div class="dropzone" id="cuts-tr-dropzone" style="flex:1;min-width:260px;padding:12px">
            <input type="file" id="cuts-tr-file-input" accept=".json,.srt,.vtt,text/plain" />
            <div style="font-weight:600;font-size:13.5px">استيراد ملف تفريغ جديد (<span class="mono">Vibe JSON / whisper.cpp JSON / OpenAI JSON / SRT / VTT</span>)</div>
          </div>
          <button class="btn btn-sm" id="btn-toggle-paste-tr">${state.showPasteBox ? "إخفاء صندوق اللصق" : "لصق النص مباشرة"}</button>
        </div>

        ${state.showPasteBox ? `
          <div style="margin-top:12px">
            <textarea class="textarea mono" id="paste-tr-textarea" style="min-height:140px;direction:ltr;text-align:left" placeholder="الصق محتوى JSON أو SRT أو VTT هنا..."></textarea>
            <div style="display:flex;justify-content:flex-end;margin-top:8px">
              <button class="btn btn-primary btn-sm" id="btn-submit-paste-tr">تحليل واستيراد النص</button>
            </div>
          </div>
        ` : ""}

        ${precisionBanner}
        ${renderImportErrorHtml(state.transcriptImportError)}
      </section>

      ${statsStripHtml}
      ${capcutTrackHtml}

      ${p.audio_path ? `
        <div class="audio-bar">
          <canvas class="waveform-canvas" id="cuts-waveform-canvas" height="42"></canvas>
          <div class="audio-bar-top">
            <audio id="cuts-audio-player" controls src="/api/projects/${esc(p.id)}/audio"></audio>
            <span class="mono" id="cuts-playhead" style="font-size:13px;color:var(--accent)">00:00.0</span>
          </div>
        </div>
      ` : ""}

      ${tr ? `
        <div class="segmented-tabs" style="margin-bottom:14px">
          <button class="seg-tab ${state.cutsSubTab === "preview" ? "active" : ""}" data-cutstab="preview">
            معاينة التفريغ (${trSegs.length})
          </button>
          <button class="seg-tab ${state.cutsSubTab === "cuts" ? "active" : ""}" data-cutstab="cuts">
            نقاط القص (${segs.length})
          </button>
        </div>
      ` : ""}

      ${bodyHtml}
    `;

    // Unknown format report button
    const unkBtn = document.getElementById("btn-unknown-copy-report");
    if (unkBtn) unkBtn.onclick = copyProblemReport;

    // Import dropzone & paste box
    const cutsDz = document.getElementById("cuts-tr-dropzone");
    const cutsInp = document.getElementById("cuts-tr-file-input");
    cutsInp.onchange = (e) => {
      if (e.target.files[0]) performTranscriptUpload({ file: e.target.files[0] });
    };
    cutsDz.ondragover = (e) => { e.preventDefault(); cutsDz.classList.add("dragover"); };
    cutsDz.ondragleave = () => cutsDz.classList.remove("dragover");
    cutsDz.ondrop = (e) => {
      e.preventDefault();
      cutsDz.classList.remove("dragover");
      if (e.dataTransfer.files[0]) performTranscriptUpload({ file: e.dataTransfer.files[0] });
    };

    document.getElementById("btn-toggle-paste-tr").onclick = () => {
      state.showPasteBox = !state.showPasteBox;
      render();
    };
    const subPasteBtn = document.getElementById("btn-submit-paste-tr");
    if (subPasteBtn) {
      subPasteBtn.onclick = () => {
        const txt = document.getElementById("paste-tr-textarea").value;
        performTranscriptUpload({ text: txt, filename: "pasted_transcript.txt" });
      };
    }

    // Subtabs & Filters
    outlet.querySelectorAll("[data-cutstab]").forEach((btn) => {
      btn.onclick = () => {
        state.cutsSubTab = btn.dataset.cutstab;
        render();
      };
    });

    const fAll = document.getElementById("btn-tr-filter-all");
    const fSusp = document.getElementById("btn-tr-filter-susp");
    if (fAll) fAll.onclick = () => { state.transcriptFilter = "all"; render(); };
    if (fSusp) fSusp.onclick = () => { state.transcriptFilter = "suspicious"; render(); };

    // Audio player + Waveform
    const audioEl = document.getElementById("cuts-audio-player");
    const playheadEl = document.getElementById("cuts-playhead");
    if (audioEl) {
      audioEl.ontimeupdate = () => {
        if (playheadEl) playheadEl.textContent = fmtTime(audioEl.currentTime);
      };
      bindWaveform("cuts-waveform-canvas", audioEl, `/api/projects/${p.id}/audio`);
    }

    // Transcript preview click-to-play & ignore toggle
    outlet.querySelectorAll("[data-tr-play]").forEach((row) => {
      row.onclick = () => {
        if (audioEl) {
          audioEl.currentTime = Number(row.dataset.trPlay) || 0;
          audioEl.play().catch(() => {});
        }
      };
    });

    outlet.querySelectorAll("[data-toggle-ign]").forEach((btn) => {
      btn.onclick = async () => {
        const idx = Number(btn.dataset.toggleIgn);
        const curIgn = new Set((tr.segments || []).filter((x) => x.ignored).map((x) => Number(x.index)));
        if (curIgn.has(idx)) curIgn.delete(idx);
        else curIgn.add(idx);
        try {
          const res = await apiJson(`/api/projects/${p.id}/transcript/ignored`, "POST", {
            ignored_indices: Array.from(curIgn),
          });
          state.transcript = res.transcript;
          if (res.cuts) state.cuts = res.cuts;
          if (res.timeline) state.timeline = res.timeline;
          markSaved();
          toast("تم تحديث حالة السطر.", "success");
          render();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    const sliceNowBtn = document.getElementById("btn-slice-audio-now");
    if (sliceNowBtn) sliceNowBtn.onclick = () => triggerImmediateAudioSlice(true);

    outlet.querySelectorAll("[data-play-slice]").forEach((card) => {
      card.onclick = () => {
        const sid = Number(card.dataset.playSlice);
        const clip = (p.audio_clips || []).find((c) => Number(c.segment_id) === sid);
        if (clip && clip.url) {
          const clipAudio = new Audio(`${clip.url}?t=${Date.now()}`);
          clipAudio.play().catch(() => {
            if (audioEl) {
              audioEl.currentTime = Number(card.dataset.sliceStart) || 0;
              audioEl.play().catch(() => {});
            }
          });
        } else if (audioEl) {
          audioEl.currentTime = Number(card.dataset.sliceStart) || 0;
          audioEl.play().catch(() => {});
        }
      };
    });

    // Rematch cuts action
    const doMatchCuts = async () => {
      try {
        const res = await apiJson(`/api/projects/${p.id}/match-cuts`, "POST", { auto_mode: false });
        state.project = res.project;
        state.cuts = res.cuts;
        state.timeline = res.timeline;
        state.cutsSubTab = "cuts";
        markSaved();
        if (res.slice_job_id) {
          triggerImmediateAudioSlice(false);
        }
        toast("تم بناء نقاط القص وبدء قص الصوت (المرحلة 1).", "success");
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };
    document.getElementById("btn-cuts-rematch").onclick = doMatchCuts;
    const emptyMatchBtn = document.getElementById("btn-run-match-empty");
    if (emptyMatchBtn) emptyMatchBtn.onclick = doMatchCuts;

    // Cuts table controls
    const applyNewStart = async (segId, newStart) => {
      try {
        const res = await apiJson(`/api/projects/${p.id}/cuts/${segId}/start`, "POST", { start: newStart });
        state.cuts = res.cuts;
        state.timeline = res.timeline;
        markSaved();
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    outlet.querySelectorAll("[data-play-from]").forEach((btn) => {
      btn.onclick = () => {
        if (audioEl) {
          audioEl.currentTime = Number(btn.dataset.playFrom) || 0;
          audioEl.play().catch(() => {});
        }
      };
    });

    outlet.querySelectorAll("[data-nudge]").forEach((btn) => {
      btn.onclick = () => {
        const sid = Number(btn.dataset.seg);
        const seg = segs.find((x) => Number(x.id) === sid);
        if (!seg) return;
        applyNewStart(sid, Number(seg.start) + Number(btn.dataset.nudge));
      };
    });

    outlet.querySelectorAll("[data-start-input]").forEach((inp) => {
      inp.onchange = () => {
        applyNewStart(Number(inp.dataset.startInput), Number(inp.value));
      };
    });

    outlet.querySelectorAll("[data-stamp-here]").forEach((btn) => {
      btn.onclick = () => {
        if (audioEl) applyNewStart(Number(btn.dataset.stampHere), audioEl.currentTime);
      };
    });

    document.getElementById("btn-save-cuts-next").onclick = async () => {
      if (!state.cuts) {
        await doMatchCuts();
        return;
      }
      try {
        const res = await apiJson(`/api/projects/${p.id}/cuts`, "PUT", { cuts: state.cuts, stage: "scenes" });
        state.cuts = res.cuts;
        state.timeline = res.timeline;
        markSaved();
        toast("تم حفظ نقاط القص.", "success");
        await navigate("scenes");
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  // ---------- Screen 3: Scenes ----------
  function renderScenes(outlet) {
    const p = state.project;
    const tl = state.timeline;
    const items = tl?.items || [];

    if (!items.length) {
      outlet.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">🎬</div>
          <h3>لم يتم تركيب المشاهد على الخط الزمني بعد</h3>
          <p style="color:var(--text-2);margin-bottom:18px">تأكد من اختيار مجلد المشاهد وإتمام استيراد التفريغ ونقاط القص أولاً.</p>
          <button class="btn btn-primary" id="btn-sc-inputs">الذهاب للمدخلات</button>
        </div>`;
      document.getElementById("btn-sc-inputs").onclick = () => navigate("inputs");
      return;
    }

    const imgCount = items.filter((i) => i.scene_type === "image").length;
    const vidCount = items.filter((i) => i.scene_type === "video").length;
    const missCount = items.filter((i) => i.scene_type === "missing").length;

    outlet.innerHTML = `
      <div class="section-header">
        <div>
          <h1 class="section-title">3. توزيع المشاهد على الخط الزمني</h1>
          <p class="section-subtitle">خط زمني متصل بدون أي فراغات أو إطارات سوداء. انقر على أي مشهد لمعاينته.</p>
        </div>
        <button class="btn btn-primary btn-lg" id="btn-scenes-next">متابعة إلى الحركات</button>
      </div>

      <div class="summary-grid">
        <div class="stat-card"><div class="stat-label">إجمالي المشاهد</div><div class="stat-value tabular">${items.length}</div></div>
        <div class="stat-card"><div class="stat-label">الصور</div><div class="stat-value tabular">${imgCount}</div></div>
        <div class="stat-card"><div class="stat-label">مقاطع الفيديو (صامتة)</div><div class="stat-value tabular">${vidCount}</div></div>
        <div class="stat-card"><div class="stat-label">المدة الكلية</div><div class="stat-value mono">${fmtDur(tl.video_duration)}</div></div>
        ${missCount ? `<div class="stat-card"><div class="stat-label" style="color:var(--warning-text)">مشاهد مفقودة</div><div class="stat-value tabular" style="color:var(--warning-text)">${missCount}</div></div>` : ""}
      </div>

      <div class="scenes-grid">
        ${items.map((it) => {
          const thumbHtml = it.thumbnail_url
            ? `<img src="${esc(it.thumbnail_url)}" alt="مشهد ${it.segment_id}" />`
            : `<span style="color:var(--text-2);font-size:12px">${it.scene_type === "missing" ? "مشهد مفقود" : "معاينة"}</span>`;
          const typeLabel = it.scene_type === "video" ? `فيديو · ${Number(it.speed).toFixed(2)}x` : it.scene_type === "image" ? "صورة" : "مفقود";
          return `<article class="scene-card" data-preview-seg="${it.segment_id}">
            <div class="scene-thumb-box">
              ${thumbHtml}
              <span class="scene-num-tag tabular">#${it.segment_id}</span>
            </div>
            <div class="scene-card-body">
              <div class="meta-line" style="justify-content:space-between">
                <span>${typeLabel}</span>
                <span class="mono">${Number(it.duration).toFixed(2)}s</span>
              </div>
              <div class="field-hint" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><span class="ltr-name">${esc(it.scene_filename || "بدون ملف")}</span></div>
              ${it.speed_badge ? `<span class="speed-warning-tag">${esc(it.speed_badge)}</span>` : ""}
            </div>
          </article>`;
        }).join("")}
      </div>
    `;

    outlet.querySelectorAll("[data-preview-seg]").forEach((card) => {
      card.onclick = () => {
        const sid = Number(card.dataset.previewSeg);
        const it = items.find((x) => Number(x.segment_id) === sid);
        if (!it) return;
        const mediaUrl = `/api/projects/${esc(p.id)}/scene-file/${sid}`;
        const mediaTag = it.scene_type === "video"
          ? `<video src="${mediaUrl}" controls muted autoplay style="width:100%;max-height:420px;border-radius:8px;background:#000"></video>`
          : it.scene_type === "image"
            ? `<img src="${mediaUrl}" alt="مشهد ${sid}" style="width:100%;max-height:420px;object-fit:contain;border-radius:8px;background:#000" />`
            : `<div class="alert alert-warning">هذا المشهد مفقود من مجلد المشاهد وسيظهر كإطار داكن محايد عند التصدير.</div>`;
        openModal(`
          <div class="modal-header">
            <h3 style="margin:0">معاينة المشهد #${sid}</h3>
            <button class="btn btn-sm btn-ghost" id="sc-prev-close">✕</button>
          </div>
          ${mediaTag}
          <div class="meta-line" style="margin-top:12px">
            <span>الفترة: <span class="mono">${fmtTime(it.start)} → ${fmtTime(it.end)}</span></span>
            <span>·</span>
            <span>المدة: <span class="mono">${Number(it.duration).toFixed(2)}s</span></span>
            <span>·</span>
            <span>الإطارات: <span class="tabular">${it.frame_count}</span></span>
          </div>
        `, true);
        document.getElementById("sc-prev-close").onclick = closeModal;
      };
    });

    document.getElementById("btn-scenes-next").onclick = () => navigate("motion");
  }

  // ---------- Screen 4: Motion Studio (Free-Order Non-Blocking + Live Instant Animation + حركة خاطفة) ----------
  function getImageItems() {
    return (state.timeline?.items || []).filter((it) => it.scene_type === "image");
  }

  function getTabIndex(tabId) {
    return MOTION_TABS.findIndex((t) => t.id === tabId);
  }

  // Non-blocking: all image scenes remain accessible in any tab and any order (no forced redirect)
  function getEligibleImagesForTab(_tabId) {
    return getImageItems();
  }

  function formatTranslationsAsNumberedText(items, segs) {
    const map = items && typeof items === "object" ? items : {};
    const keys = Object.keys(map);
    if (!keys.length) return "";
    const lines = [];
    const seen = new Set();
    if (Array.isArray(segs) && segs.length) {
      for (const s of segs) {
        const sid = String(s.id);
        const entry = map[sid];
        if (entry && entry.ar) {
          lines.push(`${sid}. ${String(entry.ar).trim()}`);
          seen.add(sid);
        }
      }
    }
    const rest = keys
      .filter((k) => !seen.has(k))
      .sort((a, b) => (Number(a) || 0) - (Number(b) || 0));
    for (const sid of rest) {
      const entry = map[sid];
      if (entry && entry.ar) {
        lines.push(`${sid}. ${String(entry.ar).trim()}`);
      }
    }
    return lines.join("\n");
  }

  function computeScriptMatchSummary(origSegs, trSegs) {
    const origIds = new Set((origSegs || []).map((s) => Number(s.id)));
    const trIds = new Set((trSegs || []).map((s) => Number(s.id)));
    if (!trIds.size) {
      return { matched: 0, missing: 0, extra: 0, hint: "الأصلي أساسي · المترجم اختياري ويظهر في مرحلة الحركة" };
    }
    let matched = 0;
    for (const id of origIds) {
      if (trIds.has(id)) matched += 1;
    }
    const missing = Math.max(0, origIds.size - matched);
    const extra = Math.max(0, trIds.size - matched);
    if (origIds.size && missing === 0 && extra === 0) {
      return { matched, missing, extra, hint: `متطابق بالكامل ✓ (${matched}/${origIds.size}) — مربوط بمرحلة الحركة` };
    }
    const parts = [`مطابق ${matched}`];
    if (missing) parts.push(`ناقص ${missing}`);
    if (extra) parts.push(`زيادة ${extra}`);
    return { matched, missing, extra, hint: `${parts.join(" · ")} (اختياري)` };
  }

  function getMotionSceneCaptionLines(segId) {
    const seg = (state.cuts?.segments || []).find((s) => Number(s.id) === Number(segId));
    const item = (state.timeline?.items || []).find((it) => Number(it.segment_id) === Number(segId));
    const rawSrc = String(seg?.text || seg?.matched_text || item?.text || "").trim();
    const cached = (state.sceneTranslations || {})[String(segId)];
    const hasArabic = /[\u0600-\u06FF]/.test(rawSrc);

    let arLine = "";
    let origLine = "";

    if (cached && cached.ar && (cached.manual || cached.source === rawSrc || !rawSrc)) {
      arLine = cached.ar;
      origLine = hasArabic ? (cached.en || "") : rawSrc;
    } else if (hasArabic) {
      arLine = rawSrc;
      origLine = cached?.en || "";
    } else if (rawSrc) {
      arLine = state.sceneTranslationsLoading ? "جاري الترجمة..." : "";
      origLine = rawSrc;
    }

    return { arLine, origLine, rawSrc };
  }

  function updateMotionCaptionDom(segId) {
    const box = document.getElementById("motion-scene-caption");
    if (!box) return;
    const { arLine, origLine } = getMotionSceneCaptionLines(segId);
    const enCol = box.querySelector(".ms2-caption-en");
    const arCol = box.querySelector(".ms2-caption-ar");
    if (enCol && arCol) {
      enCol.innerHTML = origLine
        ? `<div class="motion-caption-orig">${esc(origLine)}</div>`
        : `<div class="motion-caption-orig" style="color:var(--text-2)">No source text</div>`;
      arCol.innerHTML = arLine
        ? `<div class="motion-caption-ar" dir="auto">${esc(arLine)}</div>`
        : `<div class="motion-caption-ar ms2-caption-placeholder">الترجمة تظهر هنا (اختياري)...</div>`;
      return;
    }
    if (!arLine && !origLine) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML = `
      ${arLine ? `<div class="motion-caption-ar" dir="auto">${esc(arLine)}</div>` : ""}
      ${origLine ? `<div class="motion-caption-orig" dir="auto">${esc(origLine)}</div>` : ""}
    `;
  }

  function isMostlyArabicText(text) {
    const s = String(text || "").trim();
    if (!s) return false;
    const arMatches = s.match(/[\u0600-\u06FF]/g) || [];
    const otherMatches = s.match(/[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/g) || [];
    return arMatches.length > 0 && arMatches.length >= otherMatches.length;
  }

  function renderInputsTranslationPreviewHtml(segs) {
    const list = (segs || []).filter((seg) => {
      const sid = String(seg.id);
      const src = String(seg.text || "").trim();
      const tr = (state.sceneTranslations || {})[sid];
      return tr && tr.ar && (tr.manual || !src || tr.source === src);
    });
    if (!list.length) return "";
    return `
      <div class="inputs-translation-preview">
        <div class="inputs-trans-header">
          <span>الترجمة الموزّعة على المشاهد (تظهر تلقائياً في استوديو الحركات)</span>
          <span class="tabular">${list.length} مشهد</span>
        </div>
        <div class="inputs-trans-list">
          ${list.map((seg) => {
            const tr = state.sceneTranslations[String(seg.id)];
            return `
              <div class="inputs-trans-item">
                <span class="inputs-trans-num mono">#${seg.id}</span>
                <div style="flex:1;min-width:0">
                  <div class="inputs-trans-ar" dir="auto">${esc(tr.ar)}</div>
                  ${tr.en ? `<div class="inputs-trans-orig" dir="auto">${esc(tr.en)}</div>` : ""}
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    `;
  }

  async function translateWholeScriptOnce() {
    const p = state.project;
    if (!p || state.sceneTranslationsLoading) return;
    const rawEl = document.getElementById("raw-text-input");
    const rawVal = String(rawEl ? rawEl.value : (p.raw_text || "")).trim();
    const parsed = parseNumberedPreviewClient(rawVal);
    if (!parsed.segments.length && !(state.cuts?.segments || []).length) {
      toast("أدخل النص المرقّم الأصلي (1. ... 2. ...) أولاً ثم اضغط ترجمة النص.", "error");
      return;
    }

    const btn = document.getElementById("btn-translate-script");
    state.sceneTranslationsLoading = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "جاري الترجمة...";
    }

    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(p.id)}/translate-scenes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw_text: rawVal }),
      });
      const data = await res.json().catch(() => null);
      if (data?.scene_translations?.items) {
        state.sceneTranslations = data.scene_translations.items;
      }
      if (!res.ok || !data?.ok) {
        toast(data?.error || "تعذر ترجمة النص عبر الذكاء الاصطناعي.", "error");
        return;
      }
      const nextTrText = typeof data.translated_raw_text === "string" && data.translated_raw_text
        ? data.translated_raw_text
        : formatTranslationsAsNumberedText(state.sceneTranslations, parsed.segments.length ? parsed.segments : (state.cuts?.segments || []));
      state.project.translated_raw_text = nextTrText;
      state.showTranslatedScriptBox = Boolean(nextTrText.trim());
      if (state.view === "inputs") {
        render();
      } else {
        const trEl = document.getElementById("translated-raw-text-input");
        if (trEl) trEl.value = nextTrText;
      }
      const tCount = Number(data.translated_count || 0);
      if (tCount > 0) {
        toast(`تمت ترجمة النص بالكامل وتعبئة خانة المترجم (${tCount} مشهد) ✓`, "success");
      } else if (data.skipped_arabic) {
        toast("النص بالكامل باللغة العربية بالفعل ✓", "info");
      } else {
        toast("النص مترجم وموزّع على جميع المشاهد بالفعل ✓", "info");
      }
    } catch {
      toast("تعذر الاتصال بخدمة الترجمة. تحقق من الإنترنت ومفتاح الـ API.", "error");
    } finally {
      state.sceneTranslationsLoading = false;
      const b = document.getElementById("btn-translate-script");
      if (b) {
        b.disabled = false;
        b.textContent = "ترجمة النص بالـ AI";
      }
    }
  }

  function stopLiveMotionPreview() {
    if (state.liveAnimRaf) {
      cancelAnimationFrame(state.liveAnimRaf);
      state.liveAnimRaf = null;
    }
    if (state.liveAnimAudio) {
      try {
        state.liveAnimAudio.pause();
        state.liveAnimAudio.src = "";
      } catch {
        // ignore
      }
      state.liveAnimAudio = null;
    }
    if (Array.isArray(state.liveAnimSfxSources) && state.liveAnimSfxSources.length) {
      for (const s of state.liveAnimSfxSources) {
        try {
          s.stop();
          s.disconnect();
        } catch {
          // ignore
        }
      }
      state.liveAnimSfxSources = [];
    }
    state.liveAnimatingSegId = null;
    state.liveAnimWithAudio = false;
    const imgEl = document.getElementById("stage-preview-img");
    if (imgEl) {
      imgEl.style.transform = "none";
      imgEl.style.transformOrigin = "50% 50%";
    }
    const hud = document.getElementById("live-anim-hud");
    if (hud) hud.classList.add("hidden");
    const audioBtn = document.getElementById("btn-play-motion-audio");
    if (audioBtn) {
      audioBtn.textContent = "▶ تشغيل مع الصوت (Space)";
      audioBtn.classList.remove("is-playing");
    }
  }

  async function ensureFfmpegTransitionsLoaded() {
    if (state.ffmpegTransitionsLoaded) return;
    state.ffmpegTransitionsLoaded = true;
    try {
      const data = await api("/api/ffmpeg/transitions");
      if (data?.ok && Array.isArray(data.transitions) && data.transitions.length) {
        state.ffmpegTransitions = data.transitions;
        if (state.view === "motion") render();
      }
    } catch {
      // keep fallback cut
    }
  }

  function getMergedTransitionOptions() {
    const base = Array.isArray(state.ffmpegTransitions) && state.ffmpegTransitions.length
      ? state.ffmpegTransitions
      : TRANSITION_OPTIONS_FALLBACK;
    const customs = Array.isArray(state.motions.custom_transitions) ? state.motions.custom_transitions : [];
    const seen = new Set(base.map((x) => x.id));
    const merged = [...base];
    for (const c of customs) {
      if (c && c.id && !seen.has(c.id)) {
        seen.add(c.id);
        merged.push({ id: c.id, label: `✦ ${c.label} (${c.kind === "expr" ? "كود" : c.code})` });
      }
    }
    return merged;
  }

  function openMotionAiTransitionsModal(initialTab = "ai") {
    let activeTab = initialTab;
    const savedAi = state.globalSettings?.ai_sfx || {};
    let draftProvider = savedAi.provider === "freellm" ? "freellm" : "gemini";
    let draftBaseUrl = savedAi.base_url || "http://127.0.0.1:31415/v1";
    let draftKeyInput = "";
    let draftEditingKey = !savedAi.has_api_key;
    let draftShowKey = false;
    let draftConnected = Boolean(savedAi.connected);
    let draftTestMsg = null;

    const renderModalBody = () => {
      const aiCfg = state.globalSettings?.ai_sfx || {};
      const hasSavedKey = Boolean(aiCfg.has_api_key);
      const maskedSavedKey = aiCfg.api_key_masked || "";
      const customList = Array.isArray(state.motions.custom_transitions) ? state.motions.custom_transitions : [];

      openModal(`
        <div class="modal-header">
          <h3 style="margin:0;font-size:16px">إعدادات الـ AI والانتقالات</h3>
          <button class="btn btn-sm btn-ghost" id="ms2-modal-close">✕</button>
        </div>
        <div class="ms2-modal-tabs">
          <button type="button" class="ms2-small-btn ${activeTab === "ai" ? "active" : ""}" id="ms2-tab-ai">
            <span class="sfx-ai-status-dot ${draftConnected ? "online" : "offline"}"></span>
            اتصال الذكاء الاصطناعي المشترك
          </button>
          <button type="button" class="ms2-small-btn ${activeTab === "transitions" ? "active" : ""}" id="ms2-tab-tr">
            إضافة انتقالات بالكود
          </button>
        </div>

        ${activeTab === "ai" ? `
          <div style="display:flex;flex-direction:column;gap:10px">
            <div class="field-hint" style="margin:0">
              اتصال واحد فقط يخدم الأداة كلها (الترجمة في استوديو الحركات + المدخلات + المؤثرات الصوتية).
              <strong style="margin-inline-start:6px;color:${draftConnected ? "var(--success)" : "var(--text-2)"}">${draftConnected ? "متصل وجاهز ✓" : "غير متصل بعد"}</strong>
            </div>

            <div class="ms2-provider-switch">
              <button type="button" class="ms2-small-btn ${draftProvider === "gemini" ? "active" : ""}" id="ms2-prov-gemini">Google AI Studio</button>
              <button type="button" class="ms2-small-btn ${draftProvider === "freellm" ? "active" : ""}" id="ms2-prov-freellm">FreeLLM (محلي)</button>
            </div>

            <div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
                <label class="field-label" style="margin:0">${draftProvider === "freellm" ? "مفتاح API (اختياري لـ FreeLLM)" : "مفتاح Google AI Studio API"}</label>
                ${hasSavedKey ? `<span class="badge badge-ok" style="font-size:11px">محفوظ بشكل دائم ✓</span>` : `<span class="field-hint" style="margin:0;font-size:11px">لا يوجد مفتاح محفوظ</span>`}
              </div>
              ${hasSavedKey && !draftEditingKey ? `
                <div class="saved-key-box" dir="ltr">
                  <span class="saved-key-mask mono">${esc(maskedSavedKey || "••••••••")}</span>
                  <div class="saved-key-actions" dir="rtl">
                    <button type="button" class="btn btn-sm inp-v2-btn" id="ms2-ai-change-key">تغيير</button>
                    <button type="button" class="btn btn-sm btn-ghost inp-v2-btn" id="ms2-ai-delete-key">حذف</button>
                  </div>
                </div>
              ` : `
                <div class="key-input-row" dir="ltr">
                  <input
                    type="${draftShowKey ? "text" : "password"}"
                    class="input mono"
                    dir="ltr"
                    id="ms2-ai-key-input"
                    value="${esc(draftKeyInput)}"
                    placeholder="${draftProvider === "freellm" ? "اختياري إذا كان السيرفر المحلي بدون مفتاح" : "AIza..."}"
                    autocomplete="new-password"
                  />
                  <button type="button" class="btn btn-sm inp-v2-btn" id="ms2-ai-toggle-show" title="إظهار أو إخفاء">${draftShowKey ? "إخفاء" : "إظهار"}</button>
                  ${hasSavedKey ? `<button type="button" class="btn btn-sm btn-ghost inp-v2-btn" id="ms2-ai-cancel-key">إلغاء</button>` : ""}
                </div>
              `}
            </div>

            ${draftProvider === "freellm" ? `
              <div>
                <label class="field-label">OpenAI Base URL</label>
                <input type="url" class="input mono" dir="ltr" id="ms2-ai-base-url" value="${esc(draftBaseUrl)}" placeholder="http://127.0.0.1:31415/v1" autocomplete="off" />
              </div>
            ` : `
              <div class="field-hint" style="margin:0;font-size:11.5px">
                يتم اختيار أفضل نموذج مجاني متاح تلقائياً والتبديل للأخف عند الضغط بدون تدخل منك.
              </div>
            `}

            ${draftTestMsg ? `
              <div class="alert ${draftTestMsg.ok ? "alert-success" : "alert-error"}" style="padding:8px 12px;font-size:12.5px">
                ${esc(draftTestMsg.text)}
              </div>
            ` : `<div id="ms2-ai-test-msg" class="field-hint" style="margin:0"></div>`}

            <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
              <button type="button" class="btn btn-sm" id="ms2-ai-test-btn">اختبار الاتصال</button>
              <button type="button" class="btn btn-sm btn-primary" id="ms2-ai-save-btn">حفظ الاتصال</button>
            </div>
          </div>
        ` : `
          <div style="display:flex;flex-direction:column;gap:10px">
            <div class="field-hint" style="margin:0">
              أضف انتقال FFmpeg <span class="mono">xfade</span> مخصّص باسم أو معادلة <span class="mono">expr</span> وسيظهر فوراً في قائمة الانتقالات.
            </div>
            <div style="display:grid;grid-template-columns:1fr 120px;gap:8px">
              <input type="text" class="input" id="ms2-ctr-label" placeholder="اسم الانتقال (مثال: تلاشي دائري)" />
              <select class="select" id="ms2-ctr-kind">
                <option value="xfade">اسم xfade</option>
                <option value="expr">معادلة expr</option>
              </select>
            </div>
            <input type="text" class="input mono" dir="ltr" id="ms2-ctr-code" placeholder="circleopen أو (st(0,P);if(gt(X/W,P),A,B))" />
            <div style="display:flex;justify-content:flex-end">
              <button type="button" class="btn btn-sm btn-primary" id="ms2-ctr-add">+ إضافة انتقال</button>
            </div>
            <div class="ms2-custom-tr-list">
              ${customList.length ? customList.map((c, idx) => `
                <div class="ms2-custom-tr-row">
                  <div style="min-width:0;flex:1">
                    <strong>${esc(c.label)}</strong>
                    <div class="mono" dir="ltr" style="font-size:11px;color:var(--text-2);overflow:hidden;text-overflow:ellipsis">${esc(c.kind)}: ${esc(c.code)}</div>
                  </div>
                  <button type="button" class="btn btn-sm btn-ghost" data-del-ctr="${idx}">حذف</button>
                </div>
              `).join("") : `<div class="field-hint" style="margin:0">لا توجد انتقالات مخصّصة مضافة بعد.</div>`}
            </div>
          </div>
        `}
      `);

      document.getElementById("ms2-modal-close")?.addEventListener("click", closeModal);
      document.getElementById("ms2-tab-ai")?.addEventListener("click", () => { activeTab = "ai"; renderModalBody(); });
      document.getElementById("ms2-tab-tr")?.addEventListener("click", () => { activeTab = "transitions"; renderModalBody(); });

      const syncDraftFromDom = () => {
        const keyEl = document.getElementById("ms2-ai-key-input");
        if (keyEl) draftKeyInput = keyEl.value;
        const baseEl = document.getElementById("ms2-ai-base-url");
        if (baseEl) draftBaseUrl = baseEl.value.trim();
      };

      document.getElementById("ms2-prov-gemini")?.addEventListener("click", () => {
        syncDraftFromDom();
        draftProvider = "gemini";
        draftTestMsg = null;
        renderModalBody();
      });
      document.getElementById("ms2-prov-freellm")?.addEventListener("click", () => {
        syncDraftFromDom();
        draftProvider = "freellm";
        if (!draftBaseUrl) draftBaseUrl = "http://127.0.0.1:31415/v1";
        draftTestMsg = null;
        renderModalBody();
      });
      document.getElementById("ms2-ai-key-input")?.addEventListener("input", (ev) => { draftKeyInput = ev.target.value; });
      document.getElementById("ms2-ai-base-url")?.addEventListener("input", (ev) => { draftBaseUrl = ev.target.value; });
      document.getElementById("ms2-ai-change-key")?.addEventListener("click", () => {
        draftEditingKey = true;
        draftKeyInput = "";
        renderModalBody();
        setTimeout(() => document.getElementById("ms2-ai-key-input")?.focus(), 20);
      });
      document.getElementById("ms2-ai-cancel-key")?.addEventListener("click", () => {
        draftEditingKey = false;
        draftKeyInput = "";
        draftShowKey = false;
        renderModalBody();
      });
      document.getElementById("ms2-ai-toggle-show")?.addEventListener("click", () => {
        syncDraftFromDom();
        draftShowKey = !draftShowKey;
        renderModalBody();
      });
      document.getElementById("ms2-ai-delete-key")?.addEventListener("click", async () => {
        try {
          const res = await fetch("/api/sfx-ai/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: draftProvider, base_url: draftBaseUrl, clear_api_key: true, connected: false }),
          });
          const data = await res.json().catch(() => null);
          if (res.ok && data?.ai_sfx) {
            if (!state.globalSettings) state.globalSettings = {};
            state.globalSettings.ai_sfx = data.ai_sfx;
          }
          draftKeyInput = "";
          draftEditingKey = true;
          draftConnected = false;
          draftTestMsg = { ok: true, text: "تم حذف المفتاح المحفوظ." };
          renderModalBody();
        } catch {
          toast("تعذر حذف المفتاح حالياً.", "error");
        }
      });

      const testBtn = document.getElementById("ms2-ai-test-btn");
      if (testBtn) {
        testBtn.onclick = async () => {
          syncDraftFromDom();
          testBtn.disabled = true;
          testBtn.textContent = "جاري الاختبار...";
          try {
            const res = await fetch("/api/sfx-ai/test-connection", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                provider: draftProvider,
                base_url: draftBaseUrl || "http://127.0.0.1:31415/v1",
                api_key: draftKeyInput.trim() || "__KEEP__",
                save_on_success: false,
              }),
            });
            const data = await res.json().catch(() => null);
            if (res.ok && data?.ok) {
              draftConnected = true;
              if (data.base_url) draftBaseUrl = data.base_url;
              draftTestMsg = { ok: true, text: data.message || "نجح اختبار الاتصال الحقيقي ✓ — اضغط «حفظ الاتصال» لتثبيته." };
            } else {
              draftConnected = false;
              draftTestMsg = { ok: false, text: data?.error || "فشل اختبار الاتصال." };
            }
          } catch {
            draftConnected = false;
            draftTestMsg = { ok: false, text: "تعذر الاتصال بالخادم المحلي لاختبار الربط." };
          } finally {
            renderModalBody();
          }
        };
      }

      const saveBtn = document.getElementById("ms2-ai-save-btn");
      if (saveBtn) {
        saveBtn.onclick = async () => {
          syncDraftFromDom();
          const newKeyTyped = draftKeyInput.trim();
          saveBtn.disabled = true;
          saveBtn.textContent = "جاري الحفظ...";
          try {
            const res = await fetch("/api/sfx-ai/save", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                provider: draftProvider,
                base_url: draftBaseUrl || "http://127.0.0.1:31415/v1",
                api_key: newKeyTyped || "__KEEP__",
                connected: draftConnected,
              }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data?.ok) {
              draftTestMsg = { ok: false, text: data?.error || "تعذر حفظ الإعدادات." };
              renderModalBody();
              return;
            }
            if (!state.globalSettings) state.globalSettings = {};
            state.globalSettings.ai_sfx = data.ai_sfx || {
              provider: draftProvider,
              base_url: draftBaseUrl,
              connected: draftConnected,
              has_api_key: Boolean(newKeyTyped || aiCfg.has_api_key),
              api_key_masked: aiCfg.api_key_masked || (newKeyTyped ? `••••••••${newKeyTyped.slice(-4)}` : ""),
            };
            draftKeyInput = "";
            draftShowKey = false;
            draftEditingKey = !state.globalSettings.ai_sfx.has_api_key;
            draftTestMsg = {
              ok: true,
              text: state.globalSettings.ai_sfx.has_api_key
                ? `تم حفظ المفتاح (${state.globalSettings.ai_sfx.api_key_masked || "محفوظ"}) والإعدادات بشكل دائم ✓`
                : "تم حفظ إعدادات الاتصال بشكل دائم ✓",
            };
            toast("تم حفظ إعدادات الـ AI المشتركة بشكل دائم ✓", "success");
            render();
            renderModalBody();
          } catch {
            draftTestMsg = { ok: false, text: "تعذر حفظ الإعدادات حالياً." };
            renderModalBody();
          }
        };
      }

      const addCtrBtn = document.getElementById("ms2-ctr-add");
      if (addCtrBtn) {
        addCtrBtn.onclick = async () => {
          const label = (document.getElementById("ms2-ctr-label")?.value || "").trim();
          const kind = document.getElementById("ms2-ctr-kind")?.value === "expr" ? "expr" : "xfade";
          const code = (document.getElementById("ms2-ctr-code")?.value || "").trim();
          if (!label || !code) {
            toast("أدخل اسم الانتقال والكود أولاً.", "error");
            return;
          }
          if (kind === "xfade" && !/^[a-z0-9_]{2,40}$/.test(code)) {
            toast("اسم xfade يجب أن يكون بحروف إنجليزية صغيرة وأرقام أو _ فقط.", "error");
            return;
          }
          const cid = `custom_${Date.now()}`;
          state.motions.custom_transitions = [
            ...(Array.isArray(state.motions.custom_transitions) ? state.motions.custom_transitions : []),
            { id: cid, label, kind, code },
          ];
          await saveMotionsNow();
          toast("تم إضافة الانتقال المخصّص ✓", "success");
          render();
          renderModalBody();
        };
      }

      document.querySelectorAll("[data-del-ctr]").forEach((btn) => {
        btn.onclick = async () => {
          const idx = Number(btn.dataset.delCtr);
          state.motions.custom_transitions = (state.motions.custom_transitions || []).filter((_, i) => i !== idx);
          await saveMotionsNow();
          render();
          renderModalBody();
        };
      });
    };
    renderModalBody();
  }

  async function translateScenesFromMotion() {
    const p = state.project;
    if (!p || state.sceneTranslationsLoading) return;
    const btn = document.getElementById("btn-ms2-translate");
    state.sceneTranslationsLoading = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "جاري الترجمة...";
    }
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(p.id)}/translate-scenes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(p.raw_text ? { raw_text: p.raw_text } : {}),
      });
      const data = await res.json().catch(() => null);
      if (data?.scene_translations?.items) {
        state.sceneTranslations = data.scene_translations.items;
      }
      if (!res.ok || !data?.ok) {
        toast(data?.error || "تعذر الترجمة — تأكد من ربط مفتاح الـ AI المشترك.", "error");
        return;
      }
      const tCount = Number(data.translated_count || 0);
      if (tCount > 0) toast(`تمت ترجمة ${tCount} مشهد للعرض فقط ✓`, "success");
      else if (data.skipped_arabic) toast("النص بالعربية بالفعل ✓", "info");
      else toast("الترجمة محدّثة بالفعل ✓", "info");
      render();
    } catch {
      toast("تعذر الاتصال بخدمة الترجمة.", "error");
    } finally {
      state.sceneTranslationsLoading = false;
      const b = document.getElementById("btn-ms2-translate");
      if (b) {
        b.disabled = false;
        b.textContent = "ترجمة تلقائية بالـ AI";
      }
    }
  }

  async function playLiveMotionPreview(segId, motionCfg, durationSec, audioOpts = null) {
    stopLiveMotionPreview();
    const imgEl = document.getElementById("stage-preview-img");
    if (!imgEl) return;

    const withAudio = Boolean(audioOpts && audioOpts.withAudio);
    const dir = motionCfg?.type || state.motionTab || "zoom_in";
    const isSnap = SNAP_MOTION_TYPES.has(dir);
    const rawPts = Array.isArray(motionCfg?.points) && motionCfg.points.length
      ? motionCfg.points.map((pt) => ({
          x: Math.max(0, Math.min(1, Number(pt?.x ?? 0.5))),
          y: Math.max(0, Math.min(1, Number(pt?.y ?? 0.5))),
        }))
      : [{
          x: Math.max(0, Math.min(1, Number(motionCfg?.x ?? 0.5))),
          y: Math.max(0, Math.min(1, Number(motionCfg?.y ?? 0.5))),
        }];
    const fx = rawPts[0].x;
    const fy = rawPts[0].y;
    const strengthPct = dir === "snap_chain"
      ? Math.max(5, Math.min(60, Number(motionCfg?.snap_chain_pct ?? state.motions.snap_chain_pct ?? state.motions.snap_zoom_pct ?? 30)))
      : dir === "snap_zoom"
        ? Math.max(5, Math.min(60, Number(motionCfg?.snap_zoom_pct ?? state.motions.snap_zoom_pct ?? 30)))
        : Math.max(1, Math.min(40, Number(motionCfg?.strength ?? state.motions.global_strength ?? 7)));
    const timingMode = motionCfg?.timing_mode || state.motions.timing_mode || "continuous";
    const startSec = Math.max(0, Number(audioOpts?.startSec || 0));
    const endSec = Math.max(startSec, Number(audioOpts?.endSec || startSec));
    const sceneDurMs = Math.max(250, Number(durationSec || (endSec > startSec ? endSec - startSec : 3.5)) * 1000);
    const motionDurMs = sceneDurMs;
    const totalDurMs = sceneDurMs;

    const wZoomed = isSnap
      ? Math.max(0.4, Math.min(0.95, 1 - strengthPct / 100))
      : Math.max(0.6, Math.min(0.99, 1 - strengthPct / 100));
    const maxScale = 1 / wZoomed;
    const halfW = wZoomed * 0.5;
    const clampCenter = (v) => Math.max(halfW, Math.min(1 - halfW, v));

    state.liveAnimatingSegId = segId;
    state.liveAnimWithAudio = withAudio;

    const audioBtn = document.getElementById("btn-play-motion-audio");
    if (audioBtn) {
      audioBtn.textContent = "■ إيقاف التشغيل (Space)";
      audioBtn.classList.add("is-playing");
    }

    const hud = document.getElementById("live-anim-hud");
    const hudTxt = document.getElementById("live-anim-label");
    if (hud && hudTxt) {
      const mMeta = MOTION_TABS.find((t) => t.id === dir);
      const labelPrefix = withAudio ? "🔊 " : "";
      hudTxt.textContent = `${labelPrefix}${mMeta ? mMeta.icon + " " + mMeta.label : dir} · ${(sceneDurMs / 1000).toFixed(1)} ث`;
      hud.classList.remove("hidden");
    }

    let audioClipBaseOffset = 0;
    let audioReadyEl = null;
    let audioClipStopAtSec = null;

    if (withAudio && state.project) {
      const p = state.project;
      const clipUrl = `/api/projects/${encodeURIComponent(p.id)}/audio-clips/${segId}`;
      const fullUrl = `/api/projects/${encodeURIComponent(p.id)}/audio`;

      const tryPlayUrl = (url, seekTo) => new Promise((resolve) => {
        const a = new Audio(url);
        a.preload = "auto";
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          resolve(ok ? a : null);
        };
        a.onerror = () => finish(false);
        const startPlay = () => {
          if (seekTo > 0) {
            try { a.currentTime = seekTo; } catch { /* ignore */ }
          }
          a.play().then(() => finish(true)).catch(() => finish(false));
        };
        a.onloadedmetadata = startPlay;
        setTimeout(() => {
          if (!settled) startPlay();
        }, 350);
      });

      let played = await tryPlayUrl(clipUrl, 0);
      if (played && state.liveAnimatingSegId === segId) {
        audioClipBaseOffset = 0;
        audioReadyEl = played;
      } else if (state.liveAnimatingSegId === segId && p.audio_path) {
        played = await tryPlayUrl(fullUrl, startSec);
        if (played && state.liveAnimatingSegId === segId) {
          audioClipBaseOffset = startSec;
          audioClipStopAtSec = endSec > startSec ? endSec : startSec + motionDurMs / 1000;
          audioReadyEl = played;
        }
      }

      if (state.liveAnimatingSegId !== segId) {
        if (played) {
          try { played.pause(); } catch { /* ignore */ }
        }
        return;
      }
      if (audioReadyEl) {
        state.liveAnimAudio = audioReadyEl;
      } else if (!p.audio_path) {
        toast("لا يوجد ملف صوت مرفوع للمشروع — تم عرض الحركة على المدة المحددة.", "info");
      }

      const plan = state.sfxPlan || defaultSfxPlan();
      const sceneEndWindow = endSec > startSec ? endSec : startSec + totalDurMs / 1000;
      const sceneSfx = (plan.placements || []).filter((pl) => {
        const plStart = Number(pl.time_sec || 0);
        const plEnd = plStart + Math.max(0.5, Number(pl.duration || 1.5));
        return plEnd > startSec && plStart < sceneEndWindow;
      });
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (sceneSfx.length && Ctx) {
        try {
          if (!_sfxRuntime.ctx) _sfxRuntime.ctx = new Ctx();
          const ctx = _sfxRuntime.ctx;
          if (ctx.state === "suspended") await ctx.resume().catch(() => {});
          const nowCtx = ctx.currentTime;
          const hardCapPct = Math.min(SFX_HARD_MAX_PCT, Math.max(5, Number(plan.max_sfx_pct ?? 35)));
          const masterRatio = Math.max(0, Math.min(1, Number(plan.master_sfx_pct ?? 25) / 100));
          const duckRatio = plan.ducking_enabled !== false ? 0.55 : 1.0;
          const segs = state.cuts?.segments || [];

          for (const pl of sceneSfx) {
            if (state.liveAnimatingSegId !== segId) break;
            try {
              const buf = await decodeSfxBufferCached(ctx, pl.sfx_id);
              if (!buf || state.liveAnimatingSegId !== segId) continue;
              const src = ctx.createBufferSource();
              src.buffer = buf;
              const gainNode = ctx.createGain();
              const clipCap = Math.min(hardCapPct, Math.max(1, Number(pl.volume_pct ?? 25)));
              const effLinear = Math.min(hardCapPct / 100, (clipCap / 100) * (masterRatio / 0.25));
              const isNarrActive = segs.some(
                (s) => Number(pl.time_sec) >= Number(s.start) && Number(pl.time_sec) <= Number(s.end)
              );
              gainNode.gain.value = Math.max(0.02, Math.min(0.45, effLinear * (isNarrActive ? duckRatio : 1.0)));
              src.connect(gainNode);
              gainNode.connect(ctx.destination);

              const offsetIntoClip = Math.max(0, startSec - Number(pl.time_sec || 0));
              const delaySec = Math.max(0, Number(pl.time_sec || 0) - startSec);
              const maxDurForScene = Math.max(0.05, totalDurMs / 1000 - delaySec);
              src.start(nowCtx + delaySec, offsetIntoClip, maxDurForScene);
              state.liveAnimSfxSources.push(src);
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }
    }

    if (state.liveAnimatingSegId !== segId) return;

    const startTs = performance.now();
    const smoothstep = (t) => t * t * (3 - 2 * t);
    const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

    const tick = (now) => {
      if (state.liveAnimatingSegId !== segId) return;
      let elapsed = now - startTs;
      if (audioReadyEl && !audioReadyEl.paused && Number.isFinite(audioReadyEl.currentTime)) {
        const audioElapsedMs = (audioReadyEl.currentTime - audioClipBaseOffset) * 1000;
        if (audioElapsedMs >= 0 && elapsed < sceneDurMs) {
          elapsed = Math.max(elapsed, audioElapsedMs);
        }
        if (audioClipStopAtSec !== null && audioReadyEl.currentTime >= audioClipStopAtSec) {
          try { audioReadyEl.pause(); } catch { /* ignore */ }
        }
      }
      const rawP = Math.min(1, Math.max(0, elapsed / motionDurMs));
      const p = timingMode === "hold_last_10" ? Math.min(1, rawP / 0.9) : rawP;
      let w = 1;
      let cx = 0.5;
      let cy = 0.5;

      if (dir === "snap_chain" && rawPts.length >= 2) {
        const kCount = rawPts.length;
        const segF = Math.min(kCount - 1e-6, rawP * kCount);
        const segIdx = Math.floor(segF);
        const localP = segF - segIdx;
        const segDurMs = sceneDurMs / kCount;
        const segSnapRatio = Math.max(0.05, Math.min(0.55, 200 / Math.max(200, segDurMs)));
        const e = localP <= segSnapRatio ? easeOutCubic(localP / segSnapRatio) : 1;
        const cxCurr = clampCenter(rawPts[segIdx].x);
        const cyCurr = clampCenter(rawPts[segIdx].y);
        if (segIdx === 0) {
          w = 1 + (wZoomed - 1) * e;
          cx = 0.5 + (cxCurr - 0.5) * e;
          cy = 0.5 + (cyCurr - 0.5) * e;
        } else {
          const cxPrev = clampCenter(rawPts[segIdx - 1].x);
          const cyPrev = clampCenter(rawPts[segIdx - 1].y);
          w = wZoomed;
          cx = cxPrev + (cxCurr - cxPrev) * e;
          cy = cyPrev + (cyCurr - cyPrev) * e;
        }
      } else if (dir === "snap_zoom" || dir === "snap_chain") {
        const snapRatio = Math.max(0.02, Math.min(0.45, 200 / motionDurMs));
        const e = rawP <= snapRatio ? easeOutCubic(rawP / snapRatio) : 1;
        const cxT = clampCenter(fx);
        const cyT = clampCenter(fy);
        w = 1 + (wZoomed - 1) * e;
        cx = 0.5 + (cxT - 0.5) * e;
        cy = 0.5 + (cyT - 0.5) * e;
      } else if (dir === "zoom_in") {
        const e = motionCfg?.ease === false ? p : smoothstep(p);
        const cxT = clampCenter(fx);
        const cyT = clampCenter(fy);
        w = 1 + (wZoomed - 1) * e;
        cx = 0.5 + (cxT - 0.5) * e;
        cy = 0.5 + (cyT - 0.5) * e;
      } else if (dir === "zoom_out") {
        const e = motionCfg?.ease === false ? p : smoothstep(p);
        const cxT = clampCenter(fx);
        const cyT = clampCenter(fy);
        w = wZoomed + (1 - wZoomed) * e;
        cx = cxT + (0.5 - cxT) * e;
        cy = cyT + (0.5 - cyT) * e;
      } else if (dir === "left") {
        const e = motionCfg?.ease === false ? p : smoothstep(p);
        w = wZoomed;
        cx = (1 - halfW) + (halfW - (1 - halfW)) * e;
        cy = clampCenter(fy);
      } else {
        const e = motionCfg?.ease === false ? p : smoothstep(p);
        w = wZoomed;
        cx = halfW + ((1 - halfW) - halfW) * e;
        cy = clampCenter(fy);
      }

      // Clamp crop center strictly inside [w/2, 1-w/2] so ZERO black edges ever appear
      const s = 1 / w;
      const clampedCx = Math.max(w * 0.5, Math.min(1 - w * 0.5, cx));
      const clampedCy = Math.max(w * 0.5, Math.min(1 - w * 0.5, cy));
      const tx = (0.5 - clampedCx) * 100;
      const ty = (0.5 - clampedCy) * 100;

      imgEl.style.transformOrigin = "50% 50%";
      imgEl.style.transform = `scale(${s.toFixed(4)}) translate3d(${tx.toFixed(3)}%, ${ty.toFixed(3)}%, 0)`;

      if (elapsed < totalDurMs && state.liveAnimatingSegId === segId) {
        state.liveAnimRaf = requestAnimationFrame(tick);
      } else {
        stopLiveMotionPreview();
      }
    };

    state.liveAnimRaf = requestAnimationFrame(tick);
  }

  function clearPlayBtnPlayingClass() {
    const audioBtn = document.getElementById("btn-play-motion-audio");
    if (audioBtn) audioBtn.classList.remove("is-playing");
  }

  async function saveMotionsNow() {
    if (!state.project) return;
    try {
      await apiJson(`/api/projects/${state.project.id}/motions`, "PUT", state.motions);
      markSaved();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderMotion(outlet) {
    stopLiveMotionPreview();
    clearPlayBtnPlayingClass();
    ensureFfmpegTransitionsLoaded();
    const p = state.project;
    const allImages = getImageItems();
    if (!allImages.length) {
      outlet.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">✨</div>
          <h3>لا توجد صور لتطبيق الحركات عليها</h3>
          <p style="color:var(--text-2);margin-bottom:18px">المشاهد الحالية عبارة عن مقاطع فيديو فقط (أو لم يتم تركيب المشاهد بعد).</p>
        </div>`;
      return;
    }

    const assignments = state.motions.assignments || {};
    const globalStrength = Math.max(1, Math.min(40, Number(state.motions.global_strength ?? 7)));
    const globalSnapPct = Math.max(5, Math.min(60, Number(state.motions.snap_zoom_pct ?? 30)));
    const globalChainPct = Math.max(5, Math.min(60, Number(state.motions.snap_chain_pct ?? globalSnapPct)));
    const globalTimingMode = state.motions.timing_mode === "hold_last_10" ? "hold_last_10" : "continuous";
    const eligible = allImages;
    const aiConnected = Boolean(state.globalSettings?.ai_sfx?.connected);

    let currIdx = eligible.findIndex((x) => Number(x.segment_id) === Number(state.motionCurrentSegId));
    if (currIdx === -1 && eligible.length > 0) {
      currIdx = 0;
      state.motionCurrentSegId = eligible[0].segment_id;
    }
    const currItem = currIdx >= 0 ? eligible[currIdx] : null;
    const currAssign = currItem ? assignments[String(currItem.segment_id)] : null;
    const currDurSec = Math.max(0.1, Number(currItem?.duration || 3.5));
    const activeMode = state.motionTab || "zoom_in";
    const effNormalPct = Number(currAssign && !SNAP_MOTION_TYPES.has(currAssign.type) && currAssign.strength != null ? currAssign.strength : globalStrength);
    const effSnapPct = Number(currAssign && currAssign.type === "snap_zoom" && currAssign.snap_zoom_pct != null ? currAssign.snap_zoom_pct : globalSnapPct);
    const effChainPct = Number(currAssign && currAssign.type === "snap_chain" && currAssign.snap_chain_pct != null ? currAssign.snap_chain_pct : globalChainPct);
    const effTimingMode = currAssign?.timing_mode || globalTimingMode;
    const currTrans = String(currAssign?.transition_after || "cut");
    const currPoints = Array.isArray(currAssign?.points) && currAssign.points.length
      ? currAssign.points
      : (currAssign ? [{ x: currAssign.x ?? 0.5, y: currAssign.y ?? 0.5 }] : []);
    const isChainDisplay = activeMode === "snap_chain" || currAssign?.type === "snap_chain";
    const splitCount = Math.max(1, currPoints.length || (isChainDisplay ? 2 : 1));
    const splitDurSec = currDurSec / splitCount;

    const modeButtonsHtml = MOTION_TABS.map((t) => {
      const isAct = activeMode === t.id;
      return `<button type="button" class="ms2-mode-btn ${isAct ? "active" : ""}" data-mtab="${t.id}">
        <span>${esc(t.label)}</span>
        <span class="ms2-keycap">${esc(t.key)}</span>
      </button>`;
    }).join("");

    const capLines = currItem ? getMotionSceneCaptionLines(currItem.segment_id) : { arLine: "", origLine: "" };
    const splitChipsHtml = Array.from({ length: splitCount }).map(
      () => `<span class="ms2-split-chip tabular">${splitDurSec.toFixed(1)} ث</span>`
    ).join("");

    const transOptsHtml = getMergedTransitionOptions().map(
      (o) => `<option value="${esc(o.id)}" ${currTrans === o.id ? "selected" : ""}>${esc(o.label)}</option>`
    ).join("");

    const svgLinesHtml = currPoints.length >= 2
      ? `<svg class="ms2-points-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
          ${currPoints.slice(0, -1).map((pt, i) => {
            const nxt = currPoints[i + 1];
            return `<line x1="${(pt.x * 100).toFixed(2)}" y1="${(pt.y * 100).toFixed(2)}" x2="${(nxt.x * 100).toFixed(2)}" y2="${(nxt.y * 100).toFixed(2)}" stroke="#3B82F6" stroke-width="0.9" stroke-dasharray="2.4 1.8" vector-effect="non-scaling-stroke" />`;
          }).join("")}
        </svg>`
      : "";

    const dotsHtml = currPoints.map((pt, i) => {
      const showNum = isChainDisplay || currPoints.length > 1;
      return `<div class="ms2-point-badge" data-dot-idx="${i}" style="left:${(Number(pt.x ?? 0.5) * 100).toFixed(2)}%;top:${(Number(pt.y ?? 0.5) * 100).toFixed(2)}%" title="اسحب لتحريك النقطة">${showNum ? i + 1 : ""}</div>`;
    }).join("");

    outlet.innerHTML = `
      <div class="ms2-wrap">
        <div class="ms2-header">
          <div class="ms2-title-row">
            <h1 class="ms2-title">4. استوديو الحركات</h1>
            ${currItem ? `
              <div class="ms2-meta">
                <span class="tabular">صورة ${currIdx + 1} من ${eligible.length}</span>
                <span>·</span>
                <span class="tabular">مشهد #${currItem.segment_id}</span>
                <span>·</span>
                <span class="tabular">${currDurSec.toFixed(1)} ث</span>
              </div>
            ` : ""}
          </div>
          <button type="button" class="ms2-ai-btn" id="btn-ms2-ai-settings">
            <span class="sfx-ai-status-dot ${aiConnected ? "online" : "offline"}"></span>
            <span>${aiConnected ? "AI متصل · إعدادات API والانتقالات" : "إعدادات الـ API والانتقالات"}</span>
          </button>
        </div>

        <div class="ms2-toolbar">
          <div class="ms2-mode-group" role="tablist">${modeButtonsHtml}</div>
          <div class="ms2-top-pct" title="نسبة التحريك للزوم واليمين والشمال (الافتراضي 7% — اضغط على الرقم للكتابة مباشرة)">
            <span>نسبة التحريك</span>
            <div class="ms2-stepper">
              <button type="button" class="ms2-step-btn" id="btn-normal-pct-minus" aria-label="تقليل نسبة التحريك">−</button>
              <input type="number" class="ms2-step-input tabular" id="normal-pct-input" min="1" max="40" step="1" value="${Math.round(effNormalPct)}" aria-label="نسبة التحريك" />
              <span class="ms2-step-unit">%</span>
              <button type="button" class="ms2-step-btn" id="btn-normal-pct-plus" aria-label="زيادة نسبة التحريك">+</button>
            </div>
          </div>
        </div>

        ${currItem ? `
          <div class="ms2-main-grid">
            <div class="ms2-stage-panel">
              <div class="ms2-stage-row">
                <button type="button" class="ms2-nav-btn" id="btn-prev-img" ${currIdx <= 0 ? "disabled" : ""} title="الصورة السابقة (→)">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg>
                </button>

                <div class="ms2-viewport">
                  <div class="ms2-image-box" id="stage-image-box">
                    <img id="stage-preview-img" src="/api/projects/${esc(p.id)}/scene-file/${currItem.segment_id}" alt="مشهد ${currItem.segment_id}" />
                    <div class="ms2-grid-overlay ${state.showMotionGrid ? "" : "hidden"}" id="ms2-grid-overlay"></div>
                    <div id="live-anim-hud" class="live-anim-hud hidden">
                      <span>● تشغيل حي</span>
                      <span id="live-anim-label" class="mono"></span>
                    </div>
                    ${svgLinesHtml}
                    ${dotsHtml}
                  </div>
                </div>

                <button type="button" class="ms2-nav-btn" id="btn-next-img" ${currIdx >= eligible.length - 1 ? "disabled" : ""} title="الصورة التالية (←)">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg>
                </button>
              </div>

              <div class="ms2-action-row">
                <button type="button" class="ms2-small-btn ${state.showMotionGrid ? "active" : ""}" id="btn-toggle-grid">الشبكة</button>
                <button type="button" class="ms2-small-btn" id="btn-undo-motion" ${state.motionHistory.length ? "" : "disabled"}>تراجع (Z)</button>
                <button type="button" class="ms2-small-btn" id="btn-clear-dot" ${currAssign ? "" : "disabled"}>مسح النقاط (Delete)</button>
                <span class="ms2-hint-inline">كل ضغطة = نقطة، والوقت يتقسم بالتساوي</span>
              </div>

              <button type="button" class="ms2-play-btn" id="btn-play-motion-audio" title="تشغيل المشهد بالحركة المختارة مع الصوت">▶ تشغيل مع الصوت (Space)</button>
            </div>

            <aside class="ms2-sidebar">
              <div class="ms2-card">
                <div class="ms2-card-title">مدة الحركة</div>
                <button type="button" class="ms2-timing-btn ${effTimingMode === "continuous" ? "active" : ""}" data-timing="continuous">مستمرة طول المشهد</button>
                <button type="button" class="ms2-timing-btn ${effTimingMode === "hold_last_10" ? "active" : ""}" data-timing="hold_last_10">تتحرك وتثبت في آخر 10%</button>
              </div>

              <div class="ms2-card ms2-snap-rows">
                <div class="ms2-card-title">نسبة التقريب (الخاطفة والشبكية)</div>
                <div class="ms2-snap-row">
                  <span class="ms2-snap-row-label">قرب الخاطفة</span>
                  <div class="ms2-stepper">
                    <button type="button" class="ms2-step-btn" id="btn-snap-pct-minus" aria-label="تقليل قرب الخاطفة">−</button>
                    <input type="number" class="ms2-step-input tabular" id="snap-pct-input" min="5" max="60" step="1" value="${Math.round(effSnapPct)}" aria-label="قرب الخاطفة" />
                    <span class="ms2-step-unit">%</span>
                    <button type="button" class="ms2-step-btn" id="btn-snap-pct-plus" aria-label="زيادة قرب الخاطفة">+</button>
                  </div>
                </div>
                <div class="ms2-snap-row">
                  <span class="ms2-snap-row-label">قرب الوصل</span>
                  <div class="ms2-stepper">
                    <button type="button" class="ms2-step-btn" id="btn-chain-pct-minus" aria-label="تقليل قرب الوصل">−</button>
                    <input type="number" class="ms2-step-input tabular" id="chain-pct-input" min="5" max="60" step="1" value="${Math.round(effChainPct)}" aria-label="قرب الوصل" />
                    <span class="ms2-step-unit">%</span>
                    <button type="button" class="ms2-step-btn" id="btn-chain-pct-plus" aria-label="زيادة قرب الوصل">+</button>
                  </div>
                </div>
              </div>

              <div class="ms2-card">
                <div class="ms2-card-title">تقسيم وقت المشهد</div>
                <div class="ms2-split-chips">${splitChipsHtml}</div>
              </div>

              <div class="ms2-card">
                <div class="ms2-card-title">الانتقال للمشهد التالي</div>
                <select class="ms2-select" id="ms2-transition-select">${transOptsHtml}</select>
                <button type="button" class="ms2-apply-all-btn" id="btn-apply-transition-all">طبّق على كل المشاهد</button>
                <button type="button" class="ms2-trans-manage-btn" id="btn-ms2-add-trans-code">+ إضافة انتقال بالكود</button>
              </div>
            </aside>
          </div>

          <div class="ms2-caption-bar" id="motion-scene-caption" dir="ltr">
            <button type="button" class="ms2-translate-btn" id="btn-ms2-translate" ${state.sceneTranslationsLoading ? "disabled" : ""}>
              ${state.sceneTranslationsLoading ? "جاري الترجمة..." : "ترجمة تلقائية بالـ AI"}
            </button>
            <div class="ms2-caption-split">
              <div class="ms2-caption-col ms2-caption-en" dir="ltr">
                ${capLines.origLine ? `<div class="motion-caption-orig">${esc(capLines.origLine)}</div>` : `<div class="motion-caption-orig" style="color:var(--text-2)">No source text</div>`}
              </div>
              <div class="ms2-caption-col ms2-caption-ar" dir="auto">
                ${capLines.arLine ? `<div class="motion-caption-ar" dir="auto">${esc(capLines.arLine)}</div>` : `<div class="motion-caption-ar ms2-caption-placeholder">الترجمة تظهر هنا (اختياري)...</div>`}
              </div>
            </div>
          </div>
        ` : ""}

        <div class="thumb-strip ms2-thumb-strip" id="motion-thumb-strip">
          ${allImages.map((it) => {
            const a = assignments[String(it.segment_id)];
            const tabMeta = a ? MOTION_TABS.find((t) => t.id === a.type) : null;
            const isActive = currItem && Number(currItem.segment_id) === Number(it.segment_id);
            return `<div class="strip-item ${isActive ? "active" : ""} ${tabMeta ? "is-animated" : ""}" data-strip-seg="${it.segment_id}" title="مشهد #${it.segment_id}">
              <img src="${esc(it.thumbnail_url || `/api/projects/${p.id}/scene-file/${it.segment_id}`)}" alt="#${it.segment_id}" />
              <span class="strip-badge ${tabMeta ? "animated" : ""}">#${it.segment_id} ${tabMeta ? `✓ ${tabMeta.icon}` : "•"}</span>
            </div>`;
          }).join("")}
        </div>

        <div class="ms2-shortcut-bar">
          <span>اختصارات: W تقريب · S تبعيد · D يمين · A شمال · Shift خاطفة · R وصل النقاط · Space تشغيل · Z تراجع · Delete مسح · Enter التالي</span>
        </div>
      </div>
    `;

    const activeStripEl = outlet.querySelector(`[data-strip-seg="${state.motionCurrentSegId}"]`);
    if (activeStripEl && activeStripEl.scrollIntoView) {
      requestAnimationFrame(() => {
        activeStripEl.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
      });
    }

    document.getElementById("btn-ms2-ai-settings")?.addEventListener("click", () => openMotionAiTransitionsModal("ai"));
    document.getElementById("btn-ms2-add-trans-code")?.addEventListener("click", () => openMotionAiTransitionsModal("transitions"));
    document.getElementById("btn-ms2-translate")?.addEventListener("click", translateScenesFromMotion);

    const applyModeAndAutoPreview = async (mType, forcePlay = true) => {
      state.motionTab = mType;
      state.previewVideoUrl = null;
      if (currItem) {
        const k = String(currItem.segment_id);
        const existing = assignments[k] || {};
        const pts = Array.isArray(existing.points) && existing.points.length
          ? existing.points
          : [{ x: Number(existing.x ?? 0.5), y: Number(existing.y ?? 0.5) }];
        state.motionHistory.push({ segId: currItem.segment_id, sidKey: k, prev: assignments[k] ? JSON.parse(JSON.stringify(assignments[k])) : null });
        assignments[k] = {
          ...existing,
          type: mType,
          x: pts[0].x,
          y: pts[0].y,
          points: mType === "snap_chain" ? pts : [pts[0]],
          strength: existing.strength ?? globalStrength,
          snap_zoom_pct: existing.snap_zoom_pct ?? globalSnapPct,
          snap_chain_pct: existing.snap_chain_pct ?? globalChainPct,
          timing_mode: existing.timing_mode || globalTimingMode,
          ease: existing.ease !== false,
        };
        state.motions.assignments = assignments;
        render();
        await saveMotionsNow();
        if (forcePlay) {
          const freshAssign = state.motions.assignments[k];
          const shouldPlay = mType !== "snap_chain" || (Array.isArray(freshAssign?.points) && freshAssign.points.length >= 1);
          if (shouldPlay) playLiveMotionPreview(currItem.segment_id, freshAssign, currDurSec, { withAudio: false });
        }
      } else {
        render();
      }
    };

    outlet.querySelectorAll("[data-mtab]").forEach((btn) => {
      btn.onclick = () => applyModeAndAutoPreview(btn.dataset.mtab, btn.dataset.mtab !== "snap_chain");
    });

    const setNormalPct = async (rawVal) => {
      const next = Math.max(1, Math.min(40, Math.round(Number(rawVal) || 7)));
      state.motions.global_strength = next;
      if (currItem && assignments[String(currItem.segment_id)] && !SNAP_MOTION_TYPES.has(assignments[String(currItem.segment_id)].type)) {
        assignments[String(currItem.segment_id)].strength = next;
      }
      const inp = document.getElementById("normal-pct-input");
      if (inp) inp.value = String(next);
      await saveMotionsNow();
    };
    document.getElementById("btn-normal-pct-minus")?.addEventListener("click", () => setNormalPct(effNormalPct - 1));
    document.getElementById("btn-normal-pct-plus")?.addEventListener("click", () => setNormalPct(effNormalPct + 1));
    document.getElementById("normal-pct-input")?.addEventListener("change", (e) => setNormalPct(e.target.value));

    const setSnapPct = async (rawVal) => {
      const next = Math.max(5, Math.min(60, Math.round(Number(rawVal) || 30)));
      state.motions.snap_zoom_pct = next;
      if (currItem && assignments[String(currItem.segment_id)] && assignments[String(currItem.segment_id)].type === "snap_zoom") {
        assignments[String(currItem.segment_id)].snap_zoom_pct = next;
      }
      const inp = document.getElementById("snap-pct-input");
      if (inp) inp.value = String(next);
      await saveMotionsNow();
    };
    document.getElementById("btn-snap-pct-minus")?.addEventListener("click", () => setSnapPct(effSnapPct - 5));
    document.getElementById("btn-snap-pct-plus")?.addEventListener("click", () => setSnapPct(effSnapPct + 5));
    document.getElementById("snap-pct-input")?.addEventListener("change", (e) => setSnapPct(e.target.value));

    const setChainPct = async (rawVal) => {
      const next = Math.max(5, Math.min(60, Math.round(Number(rawVal) || 30)));
      state.motions.snap_chain_pct = next;
      if (currItem && assignments[String(currItem.segment_id)] && assignments[String(currItem.segment_id)].type === "snap_chain") {
        assignments[String(currItem.segment_id)].snap_chain_pct = next;
      }
      const inp = document.getElementById("chain-pct-input");
      if (inp) inp.value = String(next);
      await saveMotionsNow();
    };
    document.getElementById("btn-chain-pct-minus")?.addEventListener("click", () => setChainPct(effChainPct - 5));
    document.getElementById("btn-chain-pct-plus")?.addEventListener("click", () => setChainPct(effChainPct + 5));
    document.getElementById("chain-pct-input")?.addEventListener("change", (e) => setChainPct(e.target.value));

    outlet.querySelectorAll("[data-timing]").forEach((btn) => {
      btn.onclick = async () => {
        const mode = btn.dataset.timing === "hold_last_10" ? "hold_last_10" : "continuous";
        state.motions.timing_mode = mode;
        if (currItem && assignments[String(currItem.segment_id)]) {
          assignments[String(currItem.segment_id)].timing_mode = mode;
        }
        render();
        await saveMotionsNow();
      };
    });

    const gridBtn = document.getElementById("btn-toggle-grid");
    if (gridBtn) {
      gridBtn.onclick = () => {
        state.showMotionGrid = !state.showMotionGrid;
        gridBtn.classList.toggle("active", state.showMotionGrid);
        const ov = document.getElementById("ms2-grid-overlay");
        if (ov) ov.classList.toggle("hidden", !state.showMotionGrid);
      };
    }

    const undoBtn = document.getElementById("btn-undo-motion");
    if (undoBtn) {
      undoBtn.onclick = async () => {
        const last = state.motionHistory.pop();
        if (!last) return;
        if (last.prev) assignments[last.sidKey] = last.prev;
        else delete assignments[last.sidKey];
        render();
        await saveMotionsNow();
      };
    }

    outlet.querySelectorAll("[data-strip-seg]").forEach((el) => {
      el.onclick = () => {
        const sid = Number(el.dataset.stripSeg);
        const a = assignments[String(sid)];
        if (a && a.type) state.motionTab = a.type;
        state.motionCurrentSegId = sid;
        state.previewVideoUrl = null;
        render();
      };
    });

    if (currItem) {
      const sidKey = String(currItem.segment_id);

      const goPrev = () => {
        if (currIdx > 0) {
          state.motionCurrentSegId = eligible[currIdx - 1].segment_id;
          state.previewVideoUrl = null;
          render();
        }
      };
      const goNext = () => {
        if (currIdx < eligible.length - 1) {
          state.motionCurrentSegId = eligible[currIdx + 1].segment_id;
          state.previewVideoUrl = null;
          render();
        }
      };

      const prevBtnEl = document.getElementById("btn-prev-img");
      const nextBtnEl = document.getElementById("btn-next-img");
      if (prevBtnEl) prevBtnEl.onclick = goPrev;
      if (nextBtnEl) nextBtnEl.onclick = goNext;

      const transSel = document.getElementById("ms2-transition-select");
      if (transSel) {
        transSel.onchange = async () => {
          const val = transSel.value || "cut";
          const prev = assignments[sidKey] || {
            type: state.motionTab || "zoom_in",
            x: 0.5,
            y: 0.5,
            strength: globalStrength,
            snap_zoom_pct: globalSnapPct,
            snap_chain_pct: globalChainPct,
            timing_mode: globalTimingMode,
            ease: true,
          };
          assignments[sidKey] = { ...prev, transition_after: val };
          state.motions.assignments = assignments;
          await saveMotionsNow();
        };
      }

      const applyAllBtn = document.getElementById("btn-apply-transition-all");
      if (applyAllBtn) {
        applyAllBtn.onclick = async () => {
          const val = transSel?.value || "cut";
          allImages.forEach((it) => {
            const k = String(it.segment_id);
            const cur = assignments[k] || {};
            assignments[k] = { ...cur, transition_after: val };
          });
          state.motions.assignments = assignments;
          await saveMotionsNow();
          toast("تم تطبيق الانتقال على كل المشاهد ✓", "success");
        };
      }

      const playAudioMotionBtn = document.getElementById("btn-play-motion-audio");
      if (playAudioMotionBtn) {
        playAudioMotionBtn.onclick = async () => {
          if (state.liveAnimatingSegId === currItem.segment_id) {
            stopLiveMotionPreview();
            clearPlayBtnPlayingClass();
            return;
          }
          if (!assignments[sidKey] || !assignments[sidKey].type) {
            assignments[sidKey] = {
              type: state.motionTab || "zoom_in",
              x: 0.5,
              y: 0.5,
              strength: globalStrength,
              snap_zoom_pct: globalSnapPct,
              snap_chain_pct: globalChainPct,
              timing_mode: globalTimingMode,
              ease: true,
              transition_after: assignments[sidKey]?.transition_after || "cut",
            };
            state.motions.assignments = assignments;
            await saveMotionsNow();
            render();
          }
          const sceneSeg = (state.cuts?.segments || []).find((s) => Number(s.id) === Number(currItem.segment_id));
          const startSec = Number(currItem.start ?? sceneSeg?.start ?? 0);
          const endSec = Number(currItem.end ?? sceneSeg?.end ?? (startSec + currDurSec));
          playLiveMotionPreview(currItem.segment_id, assignments[sidKey], currDurSec, {
            withAudio: true,
            startSec,
            endSec,
          });
        };
      }

      const stageBox = document.getElementById("stage-image-box");
      if (stageBox) {
        stageBox.onclick = async (e) => {
          if (e.target && e.target.closest && e.target.closest("[data-dot-idx]")) return;
          const rect = stageBox.getBoundingClientRect();
          const nx = Number(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)).toFixed(4));
          const ny = Number(Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)).toFixed(4));
          const existing = assignments[sidKey] || {};
          const mType = state.motionTab || "zoom_in";
          state.motionHistory.push({
            sidKey,
            prev: assignments[sidKey] ? JSON.parse(JSON.stringify(assignments[sidKey])) : null,
          });
          let nextPts;
          if (mType === "snap_chain") {
            const basePts = Array.isArray(existing.points) && existing.points.length
              ? [...existing.points]
              : (existing.x != null ? [{ x: existing.x, y: existing.y }] : []);
            nextPts = [...basePts, { x: nx, y: ny }];
          } else {
            nextPts = [{ x: nx, y: ny }];
          }
          assignments[sidKey] = {
            ...existing,
            type: mType,
            x: nextPts[0].x,
            y: nextPts[0].y,
            points: nextPts,
            strength: existing.strength ?? globalStrength,
            snap_zoom_pct: existing.snap_zoom_pct ?? globalSnapPct,
            snap_chain_pct: existing.snap_chain_pct ?? globalChainPct,
            timing_mode: existing.timing_mode || globalTimingMode,
            ease: existing.ease !== false,
          };
          state.motions.assignments = assignments;
          render();
          await saveMotionsNow();
          playLiveMotionPreview(currItem.segment_id, assignments[sidKey], currDurSec, { withAudio: false });
        };

        stageBox.querySelectorAll("[data-dot-idx]").forEach((dotEl) => {
          let dragging = false;
          let moved = false;
          const dIdx = Number(dotEl.dataset.dotIdx);
          dotEl.onmousedown = (e) => {
            e.stopPropagation();
            dragging = true;
            moved = false;
            state.motionHistory.push({
              sidKey,
              prev: assignments[sidKey] ? JSON.parse(JSON.stringify(assignments[sidKey])) : null,
            });
          };
          dotEl.onclick = (e) => e.stopPropagation();
          const onMove = (e) => {
            if (!dragging) return;
            moved = true;
            const rect = stageBox.getBoundingClientRect();
            const nx = Number(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)).toFixed(4));
            const ny = Number(Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)).toFixed(4));
            const cur = assignments[sidKey];
            if (!cur) return;
            const pts = Array.isArray(cur.points) && cur.points.length ? [...cur.points] : [{ x: cur.x, y: cur.y }];
            if (pts[dIdx]) pts[dIdx] = { x: nx, y: ny };
            cur.points = pts;
            cur.x = pts[0].x;
            cur.y = pts[0].y;
            dotEl.style.left = `${(nx * 100).toFixed(2)}%`;
            dotEl.style.top = `${(ny * 100).toFixed(2)}%`;
          };
          const onUp = async () => {
            if (!dragging) return;
            dragging = false;
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
            if (moved) {
              render();
              await saveMotionsNow();
            }
          };
          dotEl.addEventListener("mousedown", () => {
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          });
        });
      }

      const clearBtn = document.getElementById("btn-clear-dot");
      if (clearBtn) {
        clearBtn.onclick = async () => {
          if (!assignments[sidKey]) return;
          state.motionHistory.push({ sidKey, prev: JSON.parse(JSON.stringify(assignments[sidKey])) });
          delete assignments[sidKey];
          render();
          await saveMotionsNow();
        };
      }
    }
  }

  window.addEventListener("keydown", async (e) => {
    if (state.view !== "motion" || !state.project) return;
    const ae = document.activeElement;
    if (ae && (["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName) || ae.isContentEditable)) return;

    const eligible = getImageItems();
    const currIdx = eligible.findIndex((x) => Number(x.segment_id) === Number(state.motionCurrentSegId));
    const currItem = currIdx >= 0 ? eligible[currIdx] : null;
    const assignments = state.motions.assignments || {};
    const code = e.code || "";

    const quickAssignAndPreview = async (mType, autoPlay = true) => {
      state.motionTab = mType;
      if (currItem) {
        const k = String(currItem.segment_id);
        const existing = assignments[k] || {};
        const pts = Array.isArray(existing.points) && existing.points.length
          ? existing.points
          : [{ x: Number(existing.x ?? 0.5), y: Number(existing.y ?? 0.5) }];
        state.motionHistory.push({ sidKey: k, prev: assignments[k] ? JSON.parse(JSON.stringify(assignments[k])) : null });
        assignments[k] = {
          ...existing,
          type: mType,
          x: pts[0].x,
          y: pts[0].y,
          points: mType === "snap_chain" ? pts : [pts[0]],
          strength: existing.strength ?? Number(state.motions.global_strength ?? 7),
          snap_zoom_pct: existing.snap_zoom_pct ?? Number(state.motions.snap_zoom_pct ?? 30),
          snap_chain_pct: existing.snap_chain_pct ?? Number(state.motions.snap_chain_pct ?? 30),
          timing_mode: existing.timing_mode || state.motions.timing_mode || "continuous",
          ease: existing.ease !== false,
        };
        state.motions.assignments = assignments;
        render();
        await saveMotionsNow();
        if (autoPlay) {
          playLiveMotionPreview(currItem.segment_id, assignments[k], Math.max(0.1, Number(currItem.duration || 3.5)), { withAudio: false });
        }
      } else {
        render();
      }
    };

    if (e.key === "ArrowLeft" || e.key === "Enter") {
      e.preventDefault();
      if (currIdx >= 0 && currIdx < eligible.length - 1) {
        state.motionCurrentSegId = eligible[currIdx + 1].segment_id;
        state.previewVideoUrl = null;
        render();
      }
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (currIdx > 0) {
        state.motionCurrentSegId = eligible[currIdx - 1].segment_id;
        state.previewVideoUrl = null;
        render();
      }
    } else if (code === "Space" || e.key === " ") {
      e.preventDefault();
      document.getElementById("btn-play-motion-audio")?.click();
    } else if (code === "KeyW" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      await quickAssignAndPreview("zoom_in", true);
    } else if (code === "KeyS" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      await quickAssignAndPreview("zoom_out", true);
    } else if (code === "KeyA" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      await quickAssignAndPreview("left", true);
    } else if (code === "KeyD" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      await quickAssignAndPreview("right", true);
    } else if ((code === "ShiftLeft" || code === "ShiftRight") && !e.repeat) {
      await quickAssignAndPreview("snap_zoom", true);
    } else if (code === "KeyR" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      await quickAssignAndPreview("snap_chain", false);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      if (currItem && assignments[String(currItem.segment_id)]) {
        e.preventDefault();
        const sidKey = String(currItem.segment_id);
        state.motionHistory.push({ sidKey, prev: JSON.parse(JSON.stringify(assignments[sidKey])) });
        delete assignments[sidKey];
        render();
        await saveMotionsNow();
      }
    } else if (code === "KeyZ") {
      const last = state.motionHistory.pop();
      if (last) {
        if (last.prev) assignments[last.sidKey] = last.prev;
        else delete assignments[last.sidKey];
        render();
        await saveMotionsNow();
      }
    } else if (["1", "2", "3", "4", "5", "6"].includes(e.key)) {
      const idx = Number(e.key) - 1;
      if (MOTION_TABS[idx]) {
        state.motionTab = MOTION_TABS[idx].id;
        state.previewVideoUrl = null;
        render();
      }
    }
  });

  // ---------- Screen 5: Motion Graphics (Remotion DateBadge Milestone) ----------
  function stopMgPolling() {
    if (state.mgRenderPollTimer) {
      clearInterval(state.mgRenderPollTimer);
      state.mgRenderPollTimer = null;
    }
  }

  async function loadMgSfxPickerOnce() {
    if (state.mgSfxPickerLoaded) return;
    try {
      const res = await api("/api/sfx-library?limit=500");
      state.mgSfxPickerItems = res.items || [];
    } catch {
      state.mgSfxPickerItems = [];
    } finally {
      state.mgSfxPickerLoaded = true;
    }
  }

  async function runMgPreflight(runRemote = true) {
    if (!state.project) return;
    state.mgPreflightLoading = true;
    state.mgPreflightRanPid = state.project.id;
    render();
    try {
      const res = await apiJson(`/api/projects/${state.project.id}/motion-graphics/preflight`, "POST", {
        run_remote_probes: Boolean(runRemote),
      });
      state.mgPreflight = res;
    } catch (err) {
      state.mgPreflight = {
        ok: false,
        ready: false,
        checks: [{
          id: "request_error",
          label: "فحص الجاهزية",
          ok: false,
          problem: "تعذر تنفيذ فحص الجاهزية.",
          reason: err.message || "خطأ غير متوقع",
          action: "تأكد أن السيرفر يعمل ثم اضغط «أعد الفحص».",
        }],
        report_text: `AutoCut Motion Graphics Preflight Error: ${err.message || err}`,
      };
    } finally {
      state.mgPreflightLoading = false;
      if (state.view === "motion_graphics") render();
    }
  }

  function startMgRenderPolling(jobId) {
    stopMgPolling();
    state.mgRenderPollTimer = setInterval(async () => {
      try {
        const res = await api(`/api/motion-graphics/jobs/${encodeURIComponent(jobId)}`);
        state.mgRenderJob = res.job;
        if (res.motion_graphics) state.motionGraphics = res.motion_graphics;
        if (res.job?.status === "done" || res.job?.status === "error") {
          stopMgPolling();
          const hasErr = res.job?.errors && Object.keys(res.job.errors).length > 0;
          toast(res.job.message || (hasErr ? "اكتمل مع بعض الأخطاء." : "اكتمل تركيب المشاهد ✓"), hasErr ? "warning" : "success");
        }
        if (state.view === "motion_graphics") render();
      } catch {
        stopMgPolling();
      }
    }, 900);
  }

  function mgMatchBadgeHtml(status) {
    if (status === "exact") return `<span class="mg-badge mg-badge-ok">دقيق ✓</span>`;
    if (status === "spoken_words") return `<span class="mg-badge mg-badge-ok">منطوق بالحروف ✓</span>`;
    if (status === "manual") return `<span class="mg-badge mg-badge-muted">توقيت يدوي</span>`;
    return `<span class="mg-badge mg-badge-warn">⚠ لم أجد الكلمة — حدد التوقيت يدوياً</span>`;
  }

  function renderMotionGraphics(outlet) {
    const p = state.project;
    if (!p) return;

    if (!state.mgSfxPickerLoaded) {
      loadMgSfxPickerOnce().then(() => {
        if (state.view === "motion_graphics") renderMotionGraphics(outlet);
      });
    }
    if (state.mgPreflightRanPid !== p.id && !state.mgPreflightLoading) {
      runMgPreflight(true);
    }

    const mg = state.motionGraphics || { items: [] };
    const items = Array.isArray(mg.items) ? mg.items : [];
    const pf = state.mgPreflight;
    const checks = pf?.checks || [];
    const isReady = Boolean(pf?.ready);
    const segs = state.cuts?.segments || [];
    const dateTplSfx = (state.mgTemplateSfx?.date_badge) || { sfx_id: "", volume_pct: 25 };
    const job = state.mgRenderJob;
    const isRendering = job?.status === "running";
    const enabledCount = items.filter((it) => it.enabled !== false && it.status !== "approved").length;
    const approvedCount = items.filter((it) => it.status === "approved").length;

    outlet.innerHTML = `
      <div class="mg-workspace">
        <div class="section-header">
          <div>
            <h1 class="section-title">5. الموشن جرافيك (<span class="tabular">${approvedCount}/${items.length}</span> مثبّت)</h1>
            <p class="section-subtitle">أول تجربة بقالب واحد (<strong>التاريخ بأيقونة</strong>) على مشهد واحد — يظهر مع نطق التاريخ بخط عربي متصل وثابت فوق حركة الكاميرا.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn" id="btn-mg-back-motion">→ الحركات</button>
            <button class="btn btn-primary btn-lg" id="btn-mg-go-sfx">المتابعة إلى المؤثرات الصوتية ←</button>
          </div>
        </div>

        <!-- 1. Automatic Pre-flight Checklist -->
        <div class="mg-card">
          <div class="mg-card-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <h2 class="card-title" style="margin:0">فحص الجاهزية التلقائي</h2>
              ${state.mgPreflightLoading ? `<span class="mg-badge mg-badge-tpl">جاري الفحص...</span>` : isReady ? `<span class="mg-badge mg-badge-ok">كل الأنظمة جاهزة ✓</span>` : pf ? `<span class="mg-badge mg-badge-fail">يوجد عنصر يحتاج معالجة</span>` : ""}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-sm" id="btn-mg-preflight-retry" ${state.mgPreflightLoading ? "disabled" : ""}>أعد الفحص</button>
              ${pf?.report_text ? `<button class="btn btn-sm btn-ghost" id="btn-mg-copy-report">نسخ تقرير الخطأ</button>` : ""}
            </div>
          </div>

          ${checks.length ? `
            <div class="mg-preflight-grid">
              ${checks.map((c) => {
                const cls = !c.ok ? "is-fail" : (c.warning ? "is-warn" : "is-ok");
                const icon = !c.ok ? "✗" : (c.warning ? "!" : "✓");
                return `<div class="mg-check-item ${cls}">
                  <div class="mg-check-top">
                    <span class="mg-check-icon">${icon}</span>
                    <span>${esc(c.label)}</span>
                  </div>
                  ${c.detail ? `<div class="mg-check-meta">${esc(c.detail)}</div>` : ""}
                  ${!c.ok ? `
                    <div class="mg-check-meta"><strong>المشكلة:</strong> ${esc(c.problem || "")}</div>
                    <div class="mg-check-meta"><strong>السبب:</strong> ${esc(c.reason || "")}</div>
                    <div class="mg-check-meta"><strong>الحل:</strong> ${esc(c.action || "")}</div>
                    ${c.needs_install ? `<button class="btn btn-sm btn-primary" id="btn-mg-install-remotion" style="margin-top:6px;align-self:flex-start" ${state.mgInstallingRemotion ? "disabled" : ""}>${state.mgInstallingRemotion ? "جاري تثبيت Remotion..." : "تثبيت Remotion الآن (مرة واحدة)"}</button>` : ""}
                  ` : ""}
                </div>`;
              }).join("")}
            </div>
          ` : `<div class="field-hint">${state.mgPreflightLoading ? "جاري فحص اتصال الـ AI، قبول الصور، Remotion، التفريغ، النص والمشاهد..." : "اضغط «أعد الفحص» للبدء."}</div>`}
        </div>

        <!-- 2. Default SFX Mapping for DateBadge Template -->
        <div class="mg-sfx-bar">
          <strong style="font-size:13px">صوت قالب التاريخ (يُرسل تلقائياً للمؤثرات بنفس التوقيت):</strong>
          <select class="input" id="mg-date-sfx-select" style="height:34px;flex:1 1 220px;max-width:340px">
            <option value="">— بدون صوت مرتبط حالياً —</option>
            ${state.mgSfxPickerItems.map((it) => `<option value="${esc(it.id)}" ${dateTplSfx.sfx_id === it.id ? "selected" : ""}>${esc(it.name)} (${Number(it.duration || 1).toFixed(1)}s)</option>`).join("")}
          </select>
          <label style="display:flex;align-items:center;gap:6px;font-size:12.5px">
            <span>مستوى الصوت:</span>
            <input type="range" id="mg-date-sfx-vol" min="5" max="45" step="1" value="${Math.round(Number(dateTplSfx.volume_pct ?? 25))}" />
            <span class="mono tabular" id="mg-date-sfx-vol-val">${Math.round(Number(dateTplSfx.volume_pct ?? 25))}%</span>
          </label>
          <button class="btn btn-sm" id="btn-mg-save-tpl-sfx">حفظ الصوت</button>
        </div>

        <!-- 3. Actions Toolbar -->
        <div class="mg-card" style="display:flex;flex-direction:column;gap:10px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-primary" id="btn-mg-analyze" ${(state.mgAnalyzing || isRendering || !isReady) ? "disabled" : ""} title="${!isReady ? "أكمل عناصر الفحص أولاً" : ""}">
                ${state.mgAnalyzing ? "جاري فحص المشاهد..." : "فحص المشاهد (اختيار مشهد تاريخ)"}
              </button>
              <button class="btn" id="btn-mg-toggle-add">+ إضافة مشهد يدوياً</button>
            </div>
            <button class="btn btn-primary" id="btn-mg-start-render" ${(isRendering || !enabledCount || !isReady) ? "disabled" : ""}>
              ${isRendering ? "جاري التركيب..." : `بدء التركيب (${enabledCount} مشهد)`}
            </button>
          </div>

          ${state.mgShowAddBox ? `
            <div class="mg-add-form">
              <div class="mg-field">
                <label>المشهد</label>
                <select class="input" id="mg-add-scene" style="height:34px">
                  ${segs.map((s) => `<option value="${s.id}">#${s.id} — ${esc((s.text || "").slice(0, 40))}</option>`).join("")}
                </select>
              </div>
              <div class="mg-field">
                <label>نص التاريخ</label>
                <input type="text" class="input" id="mg-add-date" placeholder="مثال: 1941 أو أكتوبر 1973" />
              </div>
              <div class="mg-field">
                <label>عنوان اختياري تحته</label>
                <input type="text" class="input" id="mg-add-label" placeholder="مثال: بداية الحدث" />
              </div>
              <div class="mg-field">
                <label>الكلمة المطابقة بالتفريغ</label>
                <input type="text" class="input" id="mg-add-trigger" placeholder="1941" />
              </div>
              <div style="display:flex;gap:6px">
                <button class="btn btn-sm btn-primary" id="btn-mg-confirm-add">إضافة</button>
                <button class="btn btn-sm btn-ghost" id="btn-mg-cancel-add">إلغاء</button>
              </div>
            </div>
          ` : ""}
        </div>

        <!-- 4. Live Render Progress Bar -->
        ${job && (job.status === "running" || job.status === "done") ? `
          <div class="mg-progress-wrap">
            <div style="display:flex;justify-content:space-between;gap:10px;font-size:13px;margin-bottom:6px">
              <strong>${esc(job.message || "جاري التركيب...")}</strong>
              <span class="mono tabular">${Math.round(Number(job.progress || 0))}% (${job.completed || 0}/${job.total || 0})</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${Math.min(100, Math.max(0, Number(job.progress || 0)))}%"></div>
            </div>
          </div>
        ` : ""}

        <!-- 5. Review Cards -->
        ${items.length ? `
          <div class="mg-items-list">
            ${items.map((it) => {
              const fields = it.fields || {};
              const isApproved = it.status === "approved";
              const isFailed = it.status === "failed";
              const isEnabled = it.enabled !== false;
              const xPct = Math.round(Math.max(12, Math.min(88, Number(it.x ?? 0.22) * 100)));
              const yPct = Math.round(Math.max(12, Math.min(88, Number(it.y ?? 0.22) * 100)));
              const previewUrl = it.preview_url || (it.preview_path ? `/api/projects/${encodeURIComponent(p.id)}/previews/mg_preview_${it.scene_id}.mp4` : "");
              return `<div class="mg-item-card ${isApproved ? "is-approved" : ""} ${isFailed ? "is-failed" : ""} ${!isEnabled ? "is-disabled" : ""}" data-mg-id="${esc(it.id)}">
                <div>
                  <div class="mg-spot-stage" data-mg-stage="${esc(it.id)}">
                    <img src="/api/projects/${encodeURIComponent(p.id)}/scene-file/${it.scene_id}" alt="مشهد #${it.scene_id}" />
                    <div class="mg-spot-dot" data-mg-dot="${esc(it.id)}" style="left:${xPct}%;top:${yPct}%" title="اسحب لتغيير مكان ظهور التاريخ">تاريخ</div>
                  </div>
                  <div class="mg-spot-hint">
                    <span>اسحب الدايرة للمكان الفاضي</span>
                    <span class="mono tabular" data-mg-coords="${esc(it.id)}">X:${xPct}% Y:${yPct}%</span>
                  </div>
                  ${previewUrl ? `
                    <div style="margin-top:10px">
                      <div class="field-hint" style="margin-bottom:4px">معاينة النتيجة بعد التركيب:</div>
                      <video class="mg-preview-video" src="${esc(previewUrl)}" controls preload="metadata"></video>
                    </div>
                  ` : ""}
                </div>

                <div class="mg-item-body">
                  <div class="mg-item-header">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:700">
                        <input type="checkbox" data-mg-enable="${esc(it.id)}" ${isEnabled ? "checked" : ""} />
                        <span>مشهد #${it.scene_id}</span>
                      </label>
                      <span class="mg-badge mg-badge-tpl">تاريخ بأيقونة</span>
                      ${mgMatchBadgeHtml(it.trigger_match_status)}
                      ${isApproved ? `<span class="mg-badge mg-badge-ok">مثبّت في التصدير ✓</span>` : it.status === "ready" ? `<span class="mg-badge mg-badge-tpl">جاهز للمراجعة</span>` : it.status === "rendering" ? `<span class="mg-badge mg-badge-tpl">جاري التركيب...</span>` : isFailed ? `<span class="mg-badge mg-badge-fail">فشل التركيب</span>` : ""}
                    </div>
                    <button class="btn btn-sm btn-ghost" data-mg-delete="${esc(it.id)}" title="إزالة المشهد من الموشن">حذف</button>
                  </div>

                  <div class="mg-sentence-box" dir="auto">${esc(it.sentence || "")}</div>
                  ${it.reason ? `<div class="field-hint" style="margin:0"><strong>لماذا اختير:</strong> ${esc(it.reason)}</div>` : ""}

                  ${it.timing_warning ? `<div class="mg-warn-box">⚠ ${esc(it.timing_warning)}</div>` : ""}
                  ${isFailed && it.error_message ? `<div class="mg-err-box"><strong>سبب الفشل:</strong> ${esc(it.error_message)}</div>` : ""}

                  <div class="mg-fields-grid">
                    <div class="mg-field">
                      <label>نص التاريخ</label>
                      <input type="text" class="input" data-mg-field="date_text" data-mg-id="${esc(it.id)}" value="${esc(fields.date_text || "")}" />
                    </div>
                    <div class="mg-field">
                      <label>عنوان تحته (اختياري)</label>
                      <input type="text" class="input" data-mg-field="label_text" data-mg-id="${esc(it.id)}" value="${esc(fields.label_text || "")}" />
                    </div>
                    <div class="mg-field">
                      <label>الكلمة المطابقة</label>
                      <input type="text" class="input" data-mg-trigger="${esc(it.id)}" value="${esc(it.word_trigger || "")}" />
                    </div>
                    <div class="mg-field">
                      <label>وقت الظهور داخل المشهد (ث)</label>
                      <input type="number" class="input mono" step="0.1" min="0" data-mg-start="${esc(it.id)}" value="${Number(it.start_offset_sec || 0).toFixed(2)}" />
                    </div>
                    <div class="mg-field">
                      <label>مدة الظهور (ث — أقل شي 2.0)</label>
                      <input type="number" class="input mono" step="0.1" min="0.5" max="6" data-mg-dur="${esc(it.id)}" value="${Number(it.duration_sec || 2.8).toFixed(2)}" />
                    </div>
                  </div>

                  <div class="mg-item-actions">
                    <button class="btn btn-sm" data-mg-save="${esc(it.id)}">حفظ التعديلات</button>
                    <button class="btn btn-sm" data-mg-render-one="${esc(it.id)}" ${(isRendering || !isReady) ? "disabled" : ""}>${isFailed ? "إعادة هذا المشهد" : "تركيب / إعادة تركيب"}</button>
                    ${(it.status === "ready" || isApproved) && it.overlay_path ? `
                      <button class="btn btn-sm btn-primary" data-mg-approve="${esc(it.id)}" ${isApproved ? "disabled" : ""}>
                        ${isApproved ? "تمت الموافقة والتثبيت ✓" : "موافقة وتثبيت"}
                      </button>
                    ` : ""}
                  </div>
                </div>
              </div>`;
            }).join("")}
          </div>
        ` : `<div class="mg-card" style="text-align:center;padding:28px 16px;color:var(--text-2)">
          اضغط <strong>«فحص المشاهد»</strong> بعد نجاح فحص الجاهزية، أو اضغط <strong>«+ إضافة مشهد يدوياً»</strong> لتجربة قالب التاريخ على مشهد واحد.
        </div>`}
      </div>
    `;

    // Navigation
    document.getElementById("btn-mg-back-motion").onclick = () => navigate("motion");
    document.getElementById("btn-mg-go-sfx").onclick = () => navigate("sfx");

    // Pre-flight actions
    document.getElementById("btn-mg-preflight-retry").onclick = () => runMgPreflight(true);
    document.getElementById("btn-mg-copy-report")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pf?.report_text || "");
        toast("تم نسخ تقرير الخطأ ✓", "success");
      } catch {
        toast("تعذر النسخ التلقائي — حدد النص يدوياً.", "warning");
      }
    });
    document.getElementById("btn-mg-install-remotion")?.addEventListener("click", async () => {
      state.mgInstallingRemotion = true;
      renderMotionGraphics(outlet);
      try {
        const res = await apiJson("/api/motion-graphics/install-remotion", "POST", {});
        toast(res.message || "تم تثبيت Remotion بنجاح ✓", "success");
        await runMgPreflight(true);
      } catch (err) {
        toast(err.message, "error");
      } finally {
        state.mgInstallingRemotion = false;
        renderMotionGraphics(outlet);
      }
    });

    // Default Template SFX picker
    const volSlider = document.getElementById("mg-date-sfx-vol");
    if (volSlider) {
      volSlider.oninput = () => {
        const lbl = document.getElementById("mg-date-sfx-vol-val");
        if (lbl) lbl.textContent = `${volSlider.value}%`;
      };
    }
    document.getElementById("btn-mg-save-tpl-sfx").onclick = async () => {
      const sfxId = document.getElementById("mg-date-sfx-select").value;
      const volPct = Number(document.getElementById("mg-date-sfx-vol").value || 25);
      try {
        const res = await apiJson("/api/motion-graphics/template-sfx", "PUT", {
          template: "date_badge",
          sfx_id: sfxId,
          volume_pct: volPct,
        });
        state.mgTemplateSfx = res.template_sfx || { date_badge: { sfx_id: sfxId, volume_pct: volPct } };
        toast("تم حفظ الصوت الافتراضي لقالب التاريخ ✓", "success");
        runMgPreflight(false);
      } catch (err) {
        toast(err.message, "error");
      }
    };

    // Analyze scenes (single_scene_mode=true for first milestone)
    document.getElementById("btn-mg-analyze").onclick = async () => {
      state.mgAnalyzing = true;
      renderMotionGraphics(outlet);
      try {
        const res = await apiJson(`/api/projects/${p.id}/motion-graphics/analyze`, "POST", { single_scene_mode: true });
        state.motionGraphics = { ...(state.motionGraphics || {}), items: res.items || [] };
        toast(`تم تحليل المشاهد واقتراح ${res.total_suggested || 0} مشهد.`, "success");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        state.mgAnalyzing = false;
        renderMotionGraphics(outlet);
      }
    };

    // Add manual scene
    document.getElementById("btn-mg-toggle-add").onclick = () => {
      state.mgShowAddBox = !state.mgShowAddBox;
      renderMotionGraphics(outlet);
    };
    document.getElementById("btn-mg-cancel-add")?.addEventListener("click", () => {
      state.mgShowAddBox = false;
      renderMotionGraphics(outlet);
    });
    document.getElementById("btn-mg-confirm-add")?.addEventListener("click", async () => {
      const sid = Number(document.getElementById("mg-add-scene").value || 0);
      const dateText = document.getElementById("mg-add-date").value.trim();
      const labelText = document.getElementById("mg-add-label").value.trim();
      const trigger = document.getElementById("mg-add-trigger").value.trim() || dateText;
      if (!sid || !dateText) {
        toast("اختر المشهد واكتب نص التاريخ.", "warning");
        return;
      }
      try {
        const res = await apiJson(`/api/projects/${p.id}/motion-graphics/items`, "POST", {
          scene_id: sid,
          date_text: dateText,
          label_text: labelText,
          word_trigger: trigger,
        });
        state.motionGraphics = res.motion_graphics;
        state.mgShowAddBox = false;
        toast(`تمت إضافة المشهد #${sid} ✓`, "success");
        renderMotionGraphics(outlet);
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Render all enabled unapproved items
    document.getElementById("btn-mg-start-render").onclick = async () => {
      try {
        const res = await apiJson(`/api/projects/${p.id}/motion-graphics/render`, "POST", {});
        state.mgRenderJob = { job_id: res.job_id, status: "running", progress: 2, completed: 0, total: res.total, message: "بدء التركيب..." };
        startMgRenderPolling(res.job_id);
        renderMotionGraphics(outlet);
      } catch (err) {
        toast(err.message, "error");
      }
    };

    // Per-item controls: enable, delete, save, drag spot, render one, approve
    outlet.querySelectorAll("[data-mg-enable]").forEach((cb) => {
      cb.onchange = async () => {
        const id = cb.dataset.mgEnable;
        try {
          const res = await apiJson(`/api/projects/${p.id}/motion-graphics/items/${encodeURIComponent(id)}`, "PATCH", {
            enabled: Boolean(cb.checked),
          });
          state.motionGraphics = res.motion_graphics;
          if (res.sfx_plan) state.sfxPlan = res.sfx_plan;
          renderMotionGraphics(outlet);
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    outlet.querySelectorAll("[data-mg-delete]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.mgDelete;
        try {
          const res = await apiJson(`/api/projects/${p.id}/motion-graphics/items/${encodeURIComponent(id)}`, "DELETE");
          state.motionGraphics = res.motion_graphics;
          if (res.sfx_plan) state.sfxPlan = res.sfx_plan;
          toast("تمت إزالة المشهد من الموشن.", "info");
          renderMotionGraphics(outlet);
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    outlet.querySelectorAll("[data-mg-save]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.mgSave;
        const dateInp = outlet.querySelector(`[data-mg-field="date_text"][data-mg-id="${CSS.escape(id)}"]`);
        const labelInp = outlet.querySelector(`[data-mg-field="label_text"][data-mg-id="${CSS.escape(id)}"]`);
        const trigInp = outlet.querySelector(`[data-mg-trigger="${CSS.escape(id)}"]`);
        const startInp = outlet.querySelector(`[data-mg-start="${CSS.escape(id)}"]`);
        const durInp = outlet.querySelector(`[data-mg-dur="${CSS.escape(id)}"]`);
        try {
          const res = await apiJson(`/api/projects/${p.id}/motion-graphics/items/${encodeURIComponent(id)}`, "PATCH", {
            fields: {
              date_text: dateInp?.value.trim() || "",
              label_text: labelInp?.value.trim() || "",
            },
            word_trigger: trigInp?.value.trim() || "",
            start_offset_sec: Number(startInp?.value || 0),
            duration_sec: Number(durInp?.value || 2.8),
          });
          state.motionGraphics = res.motion_graphics;
          if (res.sfx_plan) state.sfxPlan = res.sfx_plan;
          toast("تم حفظ التعديلات ✓ — أعد تركيب المشهد للمعاينة.", "success");
          renderMotionGraphics(outlet);
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    outlet.querySelectorAll("[data-mg-render-one]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.mgRenderOne;
        try {
          const res = await apiJson(`/api/projects/${p.id}/motion-graphics/render`, "POST", { item_id: id });
          state.mgRenderJob = { job_id: res.job_id, status: "running", progress: 2, completed: 0, total: 1, message: "بدء تركيب المشهد..." };
          startMgRenderPolling(res.job_id);
          renderMotionGraphics(outlet);
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    outlet.querySelectorAll("[data-mg-approve]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.mgApprove;
        try {
          const res = await apiJson(`/api/projects/${p.id}/motion-graphics/items/${encodeURIComponent(id)}/approve`, "POST", {});
          state.motionGraphics = res.motion_graphics;
          if (res.sfx_plan) state.sfxPlan = res.sfx_plan;
          toast("تمت الموافقة والتثبيت ✓ سيدخل في التصدير النهائي ومؤثره في المرحلة 6.", "success");
          renderMotionGraphics(outlet);
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    // Draggable spot circle clamped to safe bounds (0.12..0.88)
    outlet.querySelectorAll("[data-mg-dot]").forEach((dot) => {
      const id = dot.dataset.mgDot;
      const stage = outlet.querySelector(`[data-mg-stage="${CSS.escape(id)}"]`);
      const coordsEl = outlet.querySelector(`[data-mg-coords="${CSS.escape(id)}"]`);
      if (!stage) return;
      dot.onpointerdown = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const rect = stage.getBoundingClientRect();
        let nextX = 0.22;
        let nextY = 0.22;
        const onMove = (mv) => {
          nextX = Math.max(0.12, Math.min(0.88, (mv.clientX - rect.left) / Math.max(1, rect.width)));
          nextY = Math.max(0.12, Math.min(0.88, (mv.clientY - rect.top) / Math.max(1, rect.height)));
          dot.style.left = `${(nextX * 100).toFixed(1)}%`;
          dot.style.top = `${(nextY * 100).toFixed(1)}%`;
          if (coordsEl) coordsEl.textContent = `X:${Math.round(nextX * 100)}% Y:${Math.round(nextY * 100)}%`;
        };
        const onUp = async () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          try {
            const res = await apiJson(`/api/projects/${p.id}/motion-graphics/items/${encodeURIComponent(id)}`, "PATCH", {
              x: Number(nextX.toFixed(4)),
              y: Number(nextY.toFixed(4)),
            });
            state.motionGraphics = res.motion_graphics;
            if (res.sfx_plan) state.sfxPlan = res.sfx_plan;
            markSaved();
            renderMotionGraphics(outlet);
          } catch (err) {
            toast(err.message, "error");
          }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      };
    });
  }

  // ---------- Screen 6: Sound Effects (SFX) Stage ----------
  const SFX_HARD_MAX_PCT = 45;
  const SFX_PAGE_SIZE = 40;
  let _sfxRuntime = {
    rafId: null,
    ctx: null,
    narrAudio: null,
    sfxSources: [],
    bufferCache: {},
    lastStartWall: 0,
    lastStartTimelineSec: 0,
  };

  function getTimelineDurationSec() {
    const tl = state.timeline;
    if (tl?.items?.length) {
      const last = tl.items[tl.items.length - 1];
      return Math.max(1, Number(last.end || tl.audio_duration || 10));
    }
    const segs = state.cuts?.segments || [];
    if (segs.length) return Math.max(1, Number(segs[segs.length - 1].end || 10));
    return Math.max(1, Number(state.project?.audio_duration || 10));
  }

  function stopSfxPreview() {
    state.sfxPreviewPlaying = false;
    if (_sfxRuntime.rafId) {
      cancelAnimationFrame(_sfxRuntime.rafId);
      _sfxRuntime.rafId = null;
    }
    if (_sfxRuntime.narrAudio) {
      try {
        _sfxRuntime.narrAudio.pause();
      } catch {
        // ignore
      }
    }
    _sfxRuntime.sfxSources.forEach((src) => {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
    });
    _sfxRuntime.sfxSources = [];
  }

  async function saveSfxPlanNow() {
    if (!state.project) return;
    const plan = state.sfxPlan || defaultSfxPlan();
    plan.max_sfx_pct = Math.min(SFX_HARD_MAX_PCT, Math.max(5, Number(plan.max_sfx_pct ?? 35)));
    plan.master_sfx_pct = Math.min(100, Math.max(0, Number(plan.master_sfx_pct ?? 25)));
    plan.placements = (plan.placements || []).map((pl) => ({
      ...pl,
      volume_pct: Math.min(plan.max_sfx_pct, Math.max(1, Number(pl.volume_pct ?? 25))),
    }));
    try {
      const res = await apiJson(`/api/projects/${state.project.id}/sfx-plan`, "PUT", plan);
      if (res.sfx_plan) state.sfxPlan = res.sfx_plan;
      markSaved();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function loadSfxLibraryPage(page = state.sfxLibPage, search = state.sfxLibSearch) {
    try {
      const offset = Math.max(0, page) * SFX_PAGE_SIZE;
      const data = await api(`/api/sfx-library?search=${encodeURIComponent(search || "")}&offset=${offset}&limit=${SFX_PAGE_SIZE}`);
      state.sfxLibrary = data.items || [];
      state.sfxLibTotal = Number(data.total || 0);
      state.sfxLibMatched = Number(data.matched || 0);
      state.sfxLibPage = page;
      state.sfxLibSearch = search || "";
    } catch {
      state.sfxLibrary = [];
    }
  }

  function computeMotionCssForSceneAtTime(segId, localTimeSec, segDurSec) {
    const cfg = (state.motions?.assignments || {})[String(segId)];
    if (!cfg || !cfg.type) return { transform: "scale(1)", origin: "50% 50%" };
    const p = segDurSec > 0 ? Math.max(0, Math.min(1, localTimeSec / segDurSec)) : 0;
    const fx = Math.max(0, Math.min(1, Number(cfg.x ?? 0.5)));
    const fy = Math.max(0, Math.min(1, Number(cfg.y ?? 0.5)));
    const strengthPct = Math.max(5, Math.min(45, Number(cfg.strength ?? state.motions.global_strength ?? 15)));
    const maxScale = cfg.type === "snap_zoom"
      ? 1 + Math.min(0.85, (strengthPct / 100) * 2.2)
      : 1 + Math.min(0.6, (strengthPct / 100) * 1.6);
    const smoothstep = (t) => t * t * (3 - 2 * t);
    const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
    const eased = cfg.ease === false ? p : smoothstep(p);
    let s = 1;
    let tx = 0;
    if (cfg.type === "snap_zoom") {
      const snapRatio = Math.min(0.4, 0.55 / Math.max(0.5, segDurSec));
      const e = p <= snapRatio
        ? 0.92 * easeOutCubic(p / snapRatio)
        : 0.92 + 0.08 * smoothstep((p - snapRatio) / Math.max(0.01, 1 - snapRatio));
      s = 1 + (maxScale - 1) * e;
    } else if (cfg.type === "zoom_in") {
      s = 1 + (maxScale - 1) * eased;
    } else if (cfg.type === "zoom_out") {
      s = maxScale - (maxScale - 1) * eased;
    } else if (cfg.type === "left") {
      s = 1.18;
      tx = (0.5 - eased) * 10;
    } else {
      s = 1.18;
      tx = (-0.5 + eased) * 10;
    }
    return {
      transform: `translate3d(${tx.toFixed(2)}%, 0, 0) scale(${s.toFixed(4)})`,
      origin: `${(fx * 100).toFixed(1)}% ${(fy * 100).toFixed(1)}%`,
    };
  }

  function updateSfxPreviewFrame(tSec) {
    const p = state.project;
    if (!p) return;
    const totalDur = getTimelineDurationSec();
    const clampedT = Math.max(0, Math.min(totalDur, tSec));
    state.sfxPreviewTime = clampedT;

    const timeEl = document.getElementById("sfx-preview-time");
    if (timeEl) timeEl.textContent = `${fmtTime(clampedT)} / ${fmtTime(totalDur)}`;

    const playhead = document.getElementById("sfx-playhead");
    if (playhead && totalDur > 0) {
      playhead.style.left = `${((clampedT / totalDur) * 100).toFixed(3)}%`;
    }

    const items = state.timeline?.items || [];
    const segs = state.cuts?.segments || [];
    const activeItem = items.find((it) => clampedT >= Number(it.start) && clampedT <= Number(it.end)) || items[items.length - 1];
    const activeSeg = segs.find((s) => clampedT >= Number(s.start) && clampedT <= Number(s.end)) || segs[segs.length - 1];

    const capEl = document.getElementById("sfx-preview-caption");
    if (capEl) capEl.textContent = activeSeg?.text || "";

    const sceneHud = document.getElementById("sfx-scene-hud");
    if (sceneHud && activeItem) sceneHud.textContent = `مشهد #${activeItem.segment_id}`;

    const activeSfxNames = (state.sfxPlan?.placements || []).filter((pl) => {
      const start = Number(pl.time_sec || 0);
      const end = start + Math.max(0.5, Number(pl.duration || 1.5));
      return clampedT >= start && clampedT <= end;
    }).map((pl) => pl.sfx_name);
    const sfxHud = document.getElementById("sfx-active-hud");
    if (sfxHud) {
      if (activeSfxNames.length) {
        sfxHud.textContent = `🔊 ${activeSfxNames.join(" + ")}`;
        sfxHud.classList.remove("hidden");
      } else {
        sfxHud.classList.add("hidden");
      }
    }

    const imgEl = document.getElementById("sfx-preview-img");
    if (imgEl && activeItem) {
      const targetSrc = `/api/projects/${p.id}/scene-file/${activeItem.segment_id}`;
      if (imgEl.dataset.segId !== String(activeItem.segment_id)) {
        imgEl.dataset.segId = String(activeItem.segment_id);
        if (activeItem.scene_type === "image") {
          imgEl.src = targetSrc;
        } else if (activeItem.thumbnail_url) {
          imgEl.src = activeItem.thumbnail_url;
        }
      }
      if (activeItem.scene_type === "image") {
        const localT = Math.max(0, clampedT - Number(activeItem.start || 0));
        const css = computeMotionCssForSceneAtTime(activeItem.segment_id, localT, Number(activeItem.duration || 3.5));
        imgEl.style.transformOrigin = css.origin;
        imgEl.style.transform = css.transform;
      } else {
        imgEl.style.transform = "scale(1)";
      }
    }
  }

  async function decodeSfxBufferCached(ctx, sfxId) {
    if (_sfxRuntime.bufferCache[sfxId]) return _sfxRuntime.bufferCache[sfxId];
    const resp = await fetch(`/api/sfx-library/${encodeURIComponent(sfxId)}/audio`);
    if (!resp.ok) return null;
    const arr = await resp.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arr);
    _sfxRuntime.bufferCache[sfxId] = decoded;
    return decoded;
  }

  async function startSfxPreview() {
    if (!state.project) return;
    stopSfxPreview();
    const totalDur = getTimelineDurationSec();
    const startSec = state.sfxPreviewTime >= totalDur - 0.1 ? 0 : state.sfxPreviewTime;
    state.sfxPreviewTime = startSec;
    state.sfxPreviewPlaying = true;

    const btn = document.getElementById("btn-sfx-play-toggle");
    if (btn) btn.textContent = "⏸ إيقاف مؤقت";

    const narr = document.getElementById("sfx-hidden-narr-audio");
    _sfxRuntime.narrAudio = narr;
    if (narr && state.project.audio_path) {
      try {
        narr.currentTime = startSec;
        await narr.play();
      } catch {
        // continue timeline playback even if narration audio missing in sandbox
      }
    }

    const plan = state.sfxPlan || defaultSfxPlan();
    const hardCapPct = Math.min(SFX_HARD_MAX_PCT, Math.max(5, Number(plan.max_sfx_pct ?? 35)));
    const masterRatio = Math.max(0, Math.min(1, Number(plan.master_sfx_pct ?? 25) / 100));
    const duckRatio = plan.ducking_enabled !== false ? 0.55 : 1.0;

    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      if (!_sfxRuntime.ctx) _sfxRuntime.ctx = new Ctx();
      const ctx = _sfxRuntime.ctx;
      if (ctx.state === "suspended") await ctx.resume().catch(() => {});

      const nowCtx = ctx.currentTime;
      const placements = (plan.placements || []).filter((pl) => {
        const endT = Number(pl.time_sec || 0) + Number(pl.duration || 1.5);
        return endT > startSec;
      });
      const segs = state.cuts?.segments || [];

      for (const pl of placements) {
        try {
          const buf = await decodeSfxBufferCached(ctx, pl.sfx_id);
          if (!buf || !state.sfxPreviewPlaying) continue;
          const src = ctx.createBufferSource();
          src.buffer = buf;
          const gainNode = ctx.createGain();
          const clipCap = Math.min(hardCapPct, Math.max(1, Number(pl.volume_pct ?? 25)));
          const effLinear = Math.min(hardCapPct / 100, (clipCap / 100) * (masterRatio / 0.25));
          const isNarrActive = segs.some((s) => Number(pl.time_sec) >= Number(s.start) && Number(pl.time_sec) <= Number(s.end));
          gainNode.gain.value = Math.max(0.02, Math.min(0.45, effLinear * (isNarrActive ? duckRatio : 1.0)));

          src.connect(gainNode);
          gainNode.connect(ctx.destination);

          const offsetIntoClip = Math.max(0, startSec - Number(pl.time_sec || 0));
          const delaySec = Math.max(0, Number(pl.time_sec || 0) - startSec);
          src.start(nowCtx + delaySec, offsetIntoClip);
          _sfxRuntime.sfxSources.push(src);
        } catch {
          // skip unreadable clip safely
        }
      }
    }

    _sfxRuntime.lastStartWall = performance.now();
    _sfxRuntime.lastStartTimelineSec = startSec;

    const tick = (now) => {
      if (!state.sfxPreviewPlaying) return;
      const elapsed = (now - _sfxRuntime.lastStartWall) / 1000;
      const curT = _sfxRuntime.narrAudio && !_sfxRuntime.narrAudio.paused && Number.isFinite(_sfxRuntime.narrAudio.currentTime)
        ? _sfxRuntime.narrAudio.currentTime
        : _sfxRuntime.lastStartTimelineSec + elapsed;
      if (curT >= totalDur) {
        updateSfxPreviewFrame(totalDur);
        stopSfxPreview();
        const b = document.getElementById("btn-sfx-play-toggle");
        if (b) b.textContent = "▶ تشغيل المعاينة";
        return;
      }
      updateSfxPreviewFrame(curT);
      _sfxRuntime.rafId = requestAnimationFrame(tick);
    };
    _sfxRuntime.rafId = requestAnimationFrame(tick);
  }

  function renderSfx(outlet) {
    const p = state.project;
    if (!state.sfxLibLoaded) {
      state.sfxLibLoaded = true;
      loadSfxLibraryPage(0, state.sfxLibSearch).then(() => {
        if (state.view === "sfx" && state.project && state.project.id === p?.id) {
          renderSfx(outlet);
        }
      });
    }

    const plan = state.sfxPlan || defaultSfxPlan();
    const maxCapPct = Math.min(SFX_HARD_MAX_PCT, Math.max(5, Number(plan.max_sfx_pct ?? 35)));
    const masterPct = Math.max(0, Math.min(100, Number(plan.master_sfx_pct ?? 25)));
    const ducking = plan.ducking_enabled !== false;
    const placements = Array.isArray(plan.placements) ? plan.placements : [];
    const totalDur = getTimelineDurationSec();
    const tlItems = state.timeline?.items || [];
    const segs = state.cuts?.segments || [];
    const selectedPl = placements.find((pl) => pl.id === state.sfxSelectedPlacementId) || null;

    const aiCfg = state.globalSettings?.ai_sfx || {};
    const aiModels = [
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen (مجاني — متوازن)" },
      { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash Lite (مجاني — سريع)" },
    ];
    const selectedModel = aiCfg.model || "gemini-4-hydrogen";
    const aiProvider = aiCfg.provider === "freellm" ? "freellm" : "gemini";
    const aiBaseUrl = aiCfg.base_url || "http://127.0.0.1:31415/v1";
    const hasSavedAiKey = Boolean(aiCfg.has_api_key);
    const maskedSavedAiKey = aiCfg.api_key_masked || "";
    const aiConnected = Boolean(state.sfxAiTestResult?.connected ?? aiCfg.connected);

    const canvasPxWidth = Math.max(760, Math.round(totalDur * 46));
    const tickStep = totalDur <= 25 ? 2 : totalDur <= 90 ? 5 : 15;
    const ticks = [];
    for (let t = 0; t <= totalDur; t += tickStep) ticks.push(t);

    const totalPages = Math.max(1, Math.ceil((state.sfxLibMatched || 0) / SFX_PAGE_SIZE));

    outlet.innerHTML = `
      <div class="sfx-workspace">
        <div class="section-header">
          <div>
            <h1 class="section-title">6. استوديو المؤثرات الصوتية (<span class="tabular">${placements.length}</span> مؤثر على الخط الزمني)</h1>
            <p class="section-subtitle">عايِن الفيديو مع صوت الراوي والمؤثرات قبل الرندر، وعدّل يدوياً على التايم لاين أو وزّع المؤثرات بالذكاء الاصطناعي بأمان دون تغطية صوت المتكلم.</p>
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap">
            <button class="btn" id="btn-sfx-back-motion">→ الموشن</button>
            <button class="btn btn-primary btn-lg" id="btn-sfx-go-export">المتابعة إلى الرندر والتصدير ←</button>
          </div>
        </div>

        <audio id="sfx-hidden-narr-audio" src="/api/projects/${esc(p.id)}/audio" preload="metadata" class="hidden"></audio>

        <!-- Top Grid: Synchronized Live Preview + Audio Mixing Safety Controls -->
        <div class="sfx-top-grid">
          <div class="sfx-preview-box ${state.sfxFullscreen ? "is-fullscreen" : ""}" id="sfx-preview-box">
            <div class="sfx-preview-stage" id="sfx-preview-stage">
              <img id="sfx-preview-img" src="${tlItems[0] ? `/api/projects/${esc(p.id)}/scene-file/${tlItems[0].segment_id}` : ""}" alt="معاينة" />
              <div class="sfx-preview-hud">
                <span class="sfx-preview-badge tabular" id="sfx-scene-hud">${tlItems[0] ? `مشهد #${tlItems[0].segment_id}` : "معاينة"}</span>
                <span class="sfx-preview-badge sfx-active hidden" id="sfx-active-hud"></span>
              </div>
              <div class="sfx-preview-caption" id="sfx-preview-caption">${esc(segs[0]?.text || "")}</div>
            </div>

            <div class="sfx-transport-bar">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <button class="btn btn-sm btn-primary" id="btn-sfx-play-toggle">${state.sfxPreviewPlaying ? "⏸ إيقاف مؤقت" : "▶ تشغيل المعاينة"}</button>
                <button class="btn btn-sm" id="btn-sfx-stop">⏹ من البداية</button>
                <span class="mono tabular" id="sfx-preview-time">${fmtTime(state.sfxPreviewTime)} / ${fmtTime(totalDur)}</span>
              </div>
              <button class="btn btn-sm" id="btn-sfx-fullscreen">${state.sfxFullscreen ? "✕ خروج من ملء الشاشة" : "⛶ ملء الشاشة"}</button>
            </div>
          </div>

          <div class="sfx-controls-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <h2 class="card-title" style="margin:0">التحكم العام بمستوى المؤثرات (حماية صوت الراوي)</h2>
              <span class="conf-badge conf-high">الحد الأقصى: ${Math.round(maxCapPct)}%</span>
            </div>

            <div class="sfx-slider-row">
              <span>مستوى المؤثرات كلها:</span>
              <input type="range" id="sfx-master-slider" min="0" max="100" step="1" value="${Math.round(masterPct)}" />
              <strong class="mono tabular" id="sfx-master-val">${Math.round(masterPct)}%</strong>
            </div>

            <div class="sfx-slider-row">
              <span>السقف الأقصى للمؤثر مقارنة بالراوي (حد أقصى 45%):</span>
              <input type="range" id="sfx-maxcap-slider" min="10" max="${SFX_HARD_MAX_PCT}" step="1" value="${Math.round(maxCapPct)}" />
              <strong class="mono tabular" id="sfx-maxcap-val">${Math.round(maxCapPct)}%</strong>
            </div>

            <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer">
              <input type="checkbox" id="sfx-ducking-toggle" ${ducking ? "checked" : ""} />
              <span><strong>خفض تلقائي للمؤثر وقت كلام الراوي (Auto-Ducking)</strong> — يُطبَّق في المعاينة والرندر</span>
            </label>

            <div class="field-hint" style="margin-top:auto">
              لن تتجاوز أي مؤثرات صوتية — حتى لو اقترحها الذكاء الاصطناعي — سقف <span class="mono">${Math.round(maxCapPct)}%</span> من صوت المتكلم.
            </div>
          </div>
        </div>

        <!-- CapCut-Style 3-Track Multi-Timeline -->
        <div class="sfx-timeline-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div>
              <h2 class="card-title" style="margin:0">التايم لاين متعدد المسارات (شبيه CapCut)</h2>
              <div class="field-hint">انقر على المسطرة لتحريك مؤشر التشغيل، واسحب أي مؤثر أفقياً لتغيير توقيته يدوياً.</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              ${placements.length ? `<button class="btn btn-sm btn-danger" id="btn-sfx-clear-all">مسح كل المؤثرات</button>` : ""}
            </div>
          </div>

          <div class="sfx-timeline-scroll" id="sfx-timeline-scroll">
            <div class="sfx-tracks-canvas" id="sfx-tracks-canvas" style="width:${canvasPxWidth}px">
              <div class="sfx-playhead" id="sfx-playhead" style="left:${totalDur > 0 ? ((state.sfxPreviewTime / totalDur) * 100).toFixed(3) : 0}%"></div>

              <div class="sfx-ruler" id="sfx-ruler" title="انقر للانتقال إلى هذا التوقيت">
                ${ticks.map((t) => `<div class="sfx-ruler-tick" style="left:${((t / totalDur) * 100).toFixed(3)}%">${t}s</div>`).join("")}
              </div>

              <!-- Track 1: Ordered Animated Scenes -->
              <div class="sfx-track-row" title="مسار المشاهد بعد التحريك">
                <span class="sfx-track-label">1. المشاهد</span>
                ${tlItems.map((it) => {
                  const leftPct = (Number(it.start) / totalDur) * 100;
                  const widthPct = Math.max(2, (Number(it.duration) / totalDur) * 100);
                  const hasAnim = Boolean((state.motions?.assignments || {})[String(it.segment_id)]?.type);
                  return `<div class="sfx-track-scene-block" data-seek-sec="${it.start}" style="left:${leftPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%">
                    <span class="tabular">#${it.segment_id} ${hasAnim ? "✨" : ""}</span>
                    <span class="mono">${Number(it.duration).toFixed(1)}s</span>
                  </div>`;
                }).join("")}
              </div>

              <!-- Track 2: Segmented Narration Audio -->
              <div class="sfx-track-row" title="مسار صوت الراوي المتقطع">
                <span class="sfx-track-label">2. صوت الراوي</span>
                ${segs.map((s) => {
                  const dur = Math.max(0.2, Number(s.end) - Number(s.start));
                  const leftPct = (Number(s.start) / totalDur) * 100;
                  const widthPct = Math.max(2, (dur / totalDur) * 100);
                  return `<div class="sfx-track-audio-block" data-seek-sec="${s.start}" style="left:${leftPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%" title="${esc(s.text)}">
                    <span>🎙️ ${s.id}</span>
                    <span style="overflow:hidden;text-overflow:ellipsis">${esc((s.text || "").slice(0, 24))}</span>
                  </div>`;
                }).join("")}
              </div>

              <!-- Track 3: Sound Effects (Draggable) -->
              <div class="sfx-track-row" id="sfx-track-sfx" title="مسار المؤثرات الصوتية — اسحب للتحريك">
                <span class="sfx-track-label">3. المؤثرات</span>
                ${placements.map((pl) => {
                  const dur = Math.max(0.5, Number(pl.duration || 1.5));
                  const leftPct = (Number(pl.time_sec || 0) / totalDur) * 100;
                  const widthPct = Math.max(3, (dur / totalDur) * 100);
                  const isSel = pl.id === state.sfxSelectedPlacementId;
                  const isMotionLocked = pl.source === "motion_graphics" || Boolean(pl.locked);
                  return `<div class="sfx-placed-block ${isSel ? "selected" : ""} ${isMotionLocked ? "is-motion-locked" : ""}" data-pl-id="${esc(pl.id)}" style="left:${leftPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%" title="${esc(pl.sfx_name)} (${Number(pl.time_sec).toFixed(2)}s)${isMotionLocked ? " — من الموشن (محمي)" : ""}">
                    <span>${isMotionLocked ? "🔒" : "🔊"} ${esc(pl.sfx_name)}</span>
                    <span class="mono" style="font-size:10px">${Math.round(pl.volume_pct)}%</span>
                  </div>`;
                }).join("")}
              </div>
            </div>
          </div>

          ${selectedPl ? `
            <div class="sfx-selected-inspector">
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                <strong>المؤثر المحدد: ${esc(selectedPl.sfx_name)}</strong>
                ${selectedPl.source === "motion_graphics" ? `<span class="sfx-motion-tag">🔒 من الموشن</span>` : ""}
                <span class="mono">${Number(selectedPl.time_sec).toFixed(2)}s</span>
                ${selectedPl.reason ? `<span class="field-hint">(${esc(selectedPl.reason)})</span>` : ""}
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <button class="btn btn-sm" id="btn-sfx-nudge-back">-0.25ث</button>
                <button class="btn btn-sm" id="btn-sfx-nudge-fwd">+0.25ث</button>
                <label style="display:flex;align-items:center;gap:6px;font-size:12.5px">
                  <span>صوت المؤثر:</span>
                  <input type="range" id="sfx-clip-vol-slider" min="1" max="${Math.round(maxCapPct)}" step="1" value="${Math.round(Math.min(maxCapPct, Number(selectedPl.volume_pct ?? 25)))}" />
                  <span class="mono tabular" id="sfx-clip-vol-val">${Math.round(Math.min(maxCapPct, Number(selectedPl.volume_pct ?? 25)))}%</span>
                </label>
                ${selectedPl.source === "motion_graphics"
                  ? `<span class="field-hint" style="margin:0">محمي — لإزالته احذفه من مرحلة الموشن</span>`
                  : `<button class="btn btn-sm btn-danger" id="btn-sfx-remove-selected">حذف المؤثر</button>`}
              </div>
            </div>
          ` : `<div class="field-hint">انقر على أي مؤثر في المسار الثالث لتعديل مستواه أو إزاحته بالمللي ثانية أو حذفه، أو أضف مؤثراً جديداً من المكتبة أدناه.</div>`}
        </div>

        <!-- Bottom Grid: Local SFX Library (1,000–2,000+ ready) + AI Settings & Placement -->
        <div class="sfx-bottom-grid">
          <div class="card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px">
              <div>
                <h2 class="card-title" style="margin:0">مكتبة المؤثرات الصوتية (<span class="tabular">${state.sfxLibTotal}</span> ملف على الجهاز)</h2>
                <div class="field-hint">أضف دفعات كبيرة من ملفات الصوت (حتى 1,000–2,000 مؤثر)، وعدّل أسماءها أو استمع إليها.</div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <label class="btn btn-sm btn-primary" style="cursor:pointer">
                  + إضافة دفعة ملفات
                  <input type="file" id="sfx-batch-upload-input" accept="audio/*" multiple class="hidden" />
                </label>
                <button class="btn btn-sm" id="btn-sfx-ai-rename" ${state.sfxAiLoading ? "disabled" : ""}>✨ اقتراح أسماء بالـ AI</button>
              </div>
            </div>

            <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px">
              <input type="text" class="input" id="sfx-lib-search" placeholder="ابحث باسم المؤثر (رعد، موج، إنذار...)" value="${esc(state.sfxLibSearch)}" />
            </div>

            <div class="sfx-library-list">
              ${state.sfxLibrary.length ? state.sfxLibrary.map((it) => {
                const isAud = state.sfxAuditionId === it.id;
                return `<div class="sfx-lib-row">
                  <input type="text" class="sfx-lib-name-input" data-sfx-rename="${esc(it.id)}" value="${esc(it.name)}" title="اسم الملف الأصلي: ${esc(it.filename)}" />
                  <span class="mono" style="font-size:11.5px;color:var(--text-2)">${Number(it.duration || 1.5).toFixed(1)}s</span>
                  <button class="btn btn-sm" data-sfx-audition="${esc(it.id)}">${isAud ? "⏹" : "▶"}</button>
                  <button class="btn btn-sm btn-primary" data-sfx-insert="${esc(it.id)}">+ عند ${fmtTime(state.sfxPreviewTime)}</button>
                  <button class="btn btn-sm btn-ghost" data-sfx-delete="${esc(it.id)}" title="حذف من المكتبة">✕</button>
                </div>`;
              }).join("") : `<div class="empty-state" style="padding:24px 12px">
                <p style="color:var(--text-2);margin:0">المكتبة فارغة حالياً. اضغط «+ إضافة دفعة ملفات» لاختيار ملفات صوتية من جهازك.</p>
              </div>`}
            </div>

            ${totalPages > 1 ? `
              <div style="display:flex;align-items:center;justify-content:space-between;margin-top:10px;font-size:12.5px">
                <button class="btn btn-sm" id="btn-sfx-prev-page" ${state.sfxLibPage <= 0 ? "disabled" : ""}>السابق</button>
                <span class="tabular">صفحة ${state.sfxLibPage + 1} من ${totalPages} (${state.sfxLibMatched} نتيجة)</span>
                <button class="btn btn-sm" id="btn-sfx-next-page" ${state.sfxLibPage + 1 >= totalPages ? "disabled" : ""}>التالي</button>
              </div>
            ` : ""}
          </div>

          <div class="card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px">
              <h2 class="card-title" style="margin:0">مساعد الذكاء الاصطناعي للمؤثرات (أونلاين فقط عند الطلب)</h2>
              <span style="display:inline-flex;align-items:center;gap:6px;font-size:12px">
                <span class="sfx-ai-status-dot ${aiConnected ? "online" : "offline"}"></span>
                ${aiConnected ? "متصل وجاهز" : "غير متصل / غير مختبر"}
              </span>
            </div>

            <div class="field-hint" style="margin-bottom:10px">
              الأداة تعمل أوفلاين بالكامل. الذكاء الاصطناعي يفهم نص الفيلم وتوقيت الكلمات ويقترح أوامر منظمة من مكتبتك فقط.
            </div>

            <div style="display:flex;flex-direction:column;gap:10px">
              <div class="ms2-provider-switch">
                <button type="button" class="ms2-small-btn ${aiProvider === "gemini" ? "active" : ""}" id="btn-sfx-prov-gemini">Google AI Studio</button>
                <button type="button" class="ms2-small-btn ${aiProvider === "freellm" ? "active" : ""}" id="btn-sfx-prov-freellm">FreeLLM (محلي)</button>
              </div>

              <div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
                  <label class="field-label" style="margin:0">${aiProvider === "freellm" ? "مفتاح API (اختياري لـ FreeLLM)" : "مفتاح Google AI Studio API"}</label>
                  ${hasSavedAiKey ? `<span class="badge badge-ok" style="font-size:11px">محفوظ بشكل دائم ✓</span>` : `<span class="field-hint" style="margin:0;font-size:11px">لا يوجد مفتاح محفوظ</span>`}
                </div>
                ${hasSavedAiKey && !state.sfxEditingAiKey ? `
                  <div class="saved-key-box" dir="ltr">
                    <span class="saved-key-mask mono">${esc(maskedSavedAiKey || "••••••••")}</span>
                    <div class="saved-key-actions" dir="rtl">
                      <button type="button" class="btn btn-sm inp-v2-btn" id="btn-sfx-ai-change-key">تغيير</button>
                      <button type="button" class="btn btn-sm btn-ghost inp-v2-btn" id="btn-sfx-ai-delete-key">حذف</button>
                    </div>
                  </div>
                  <input type="hidden" id="sfx-ai-key-input" value="" />
                ` : `
                  <div class="key-input-row" dir="ltr">
                    <input type="password" class="input mono" dir="ltr" id="sfx-ai-key-input" value="" placeholder="${aiProvider === "freellm" ? "اختياري للسيرفر المحلي" : "AIza..."}" autocomplete="new-password" />
                    ${hasSavedAiKey ? `<button type="button" class="btn btn-sm btn-ghost inp-v2-btn" id="btn-sfx-ai-cancel-key">إلغاء</button>` : ""}
                  </div>
                `}
              </div>

              ${aiProvider === "freellm" ? `
                <div>
                  <label class="field-label">OpenAI Base URL</label>
                  <input type="url" class="input mono" dir="ltr" id="sfx-ai-base-url" value="${esc(aiBaseUrl)}" placeholder="http://127.0.0.1:31415/v1" autocomplete="off" />
                </div>
              ` : `
                <div class="field-hint" style="margin:0;font-size:11.5px">
                  يتم اختيار أفضل نموذج مجاني متاح تلقائياً والتبديل للأخف عند الضغط.
                </div>
              `}

              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button class="btn btn-sm" id="btn-sfx-ai-test">اختبار الاتصال</button>
                <button class="btn btn-sm" id="btn-sfx-ai-save">حفظ الاتصال</button>
                <button class="btn btn-sm btn-primary" id="btn-sfx-ai-plan" ${state.sfxAiLoading ? "disabled" : ""}>
                  ${state.sfxAiLoading ? "جاري التحليل والتوزيع..." : "🤖 توزيع المؤثرات بالـ AI"}
                </button>
              </div>

              ${state.sfxAiTestResult ? `
                <div class="alert ${state.sfxAiTestResult.ok ? "alert-success" : "alert-error"}" style="padding:8px 12px;font-size:12.5px">
                  ${esc(state.sfxAiTestResult.message || state.sfxAiTestResult.error || "")}
                </div>
              ` : ""}

              ${state.sfxAiWarnings?.length ? `
                <div class="alert alert-warning" style="padding:8px 12px;font-size:12px">
                  <strong>تنبيهات الأمان (تم تجاهل أوامر غير صالحة دون إيقاف البرنامج):</strong>
                  <ul style="margin:4px 0 0;padding-inline-start:18px">
                    ${state.sfxAiWarnings.map((w) => `<li>${esc(w)}</li>`).join("")}
                  </ul>
                </div>
              ` : ""}
            </div>
          </div>
        </div>
      </div>
    `;

    // Bind Navigation
    document.getElementById("btn-sfx-back-motion").onclick = () => navigate("motion_graphics");
    document.getElementById("btn-sfx-go-export").onclick = async () => {
      stopSfxPreview();
      await saveSfxPlanNow();
      await triggerExport();
    };

    // Preview Controls & Fullscreen (returns directly to same Stage 5 state)
    document.getElementById("btn-sfx-play-toggle").onclick = () => {
      if (state.sfxPreviewPlaying) {
        stopSfxPreview();
        renderSfx(outlet);
      } else {
        startSfxPreview();
      }
    };
    document.getElementById("btn-sfx-stop").onclick = () => {
      stopSfxPreview();
      state.sfxPreviewTime = 0;
      updateSfxPreviewFrame(0);
      const b = document.getElementById("btn-sfx-play-toggle");
      if (b) b.textContent = "▶ تشغيل المعاينة";
    };
    document.getElementById("btn-sfx-fullscreen").onclick = async () => {
      state.sfxFullscreen = !state.sfxFullscreen;
      const box = document.getElementById("sfx-preview-box");
      if (state.sfxFullscreen && box?.requestFullscreen) {
        try {
          await box.requestFullscreen();
        } catch {
          // CSS fixed fullscreen fallback applies automatically via .is-fullscreen
        }
      } else if (!state.sfxFullscreen && document.fullscreenElement && document.exitFullscreen) {
        try {
          await document.exitFullscreen();
        } catch {
          // ignore
        }
      }
      box?.classList.toggle("is-fullscreen", state.sfxFullscreen);
      const fsBtn = document.getElementById("btn-sfx-fullscreen");
      if (fsBtn) fsBtn.textContent = state.sfxFullscreen ? "✕ خروج من ملء الشاشة" : "⛶ ملء الشاشة";
    };

    // Global SFX Level, Hard Cap, Auto-Ducking
    const masterSlider = document.getElementById("sfx-master-slider");
    masterSlider.oninput = () => {
      plan.master_sfx_pct = Number(masterSlider.value);
      document.getElementById("sfx-master-val").textContent = `${Math.round(plan.master_sfx_pct)}%`;
    };
    masterSlider.onchange = saveSfxPlanNow;

    const maxCapSlider = document.getElementById("sfx-maxcap-slider");
    maxCapSlider.oninput = () => {
      plan.max_sfx_pct = Math.min(SFX_HARD_MAX_PCT, Math.max(5, Number(maxCapSlider.value)));
      document.getElementById("sfx-maxcap-val").textContent = `${Math.round(plan.max_sfx_pct)}%`;
    };
    maxCapSlider.onchange = async () => {
      await saveSfxPlanNow();
      renderSfx(outlet);
    };

    document.getElementById("sfx-ducking-toggle").onchange = async (e) => {
      plan.ducking_enabled = Boolean(e.target.checked);
      await saveSfxPlanNow();
    };

    // Timeline Seek on Ruler & Scene/Narration Blocks
    const rulerEl = document.getElementById("sfx-ruler");
    rulerEl.onclick = (e) => {
      const rect = rulerEl.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const nextT = ratio * totalDur;
      const wasPlaying = state.sfxPreviewPlaying;
      stopSfxPreview();
      updateSfxPreviewFrame(nextT);
      if (wasPlaying) startSfxPreview();
      else {
        const curLbl = document.getElementById("sfx-preview-time");
        if (curLbl) curLbl.textContent = `${fmtTime(nextT)} / ${fmtTime(totalDur)}`;
      }
    };
    outlet.querySelectorAll("[data-seek-sec]").forEach((el) => {
      el.onclick = () => {
        const t = Number(el.dataset.seekSec || 0);
        stopSfxPreview();
        updateSfxPreviewFrame(t);
      };
    });

    // Clear all
    const clearAllBtn = document.getElementById("btn-sfx-clear-all");
    if (clearAllBtn) {
      clearAllBtn.onclick = async () => {
        stopSfxPreview();
        const keptMotion = (plan.placements || []).filter((x) => x.source === "motion_graphics");
        plan.placements = keptMotion;
        state.sfxSelectedPlacementId = null;
        await saveSfxPlanNow();
        if (keptMotion.length) toast(`تم مسح المؤثرات مع الإبقاء على ${keptMotion.length} مؤثر من الموشن 🔒`, "info");
        renderSfx(outlet);
      };
    }

    // Drag-to-move SFX blocks on Track 3
    const trackSfx = document.getElementById("sfx-track-sfx");
    outlet.querySelectorAll("[data-pl-id]").forEach((block) => {
      block.onpointerdown = (e) => {
        e.stopPropagation();
        const plId = block.dataset.plId;
        state.sfxSelectedPlacementId = plId;
        const pl = placements.find((x) => x.id === plId);
        if (!pl || !trackSfx) return;
        const startX = e.clientX;
        const origTime = Number(pl.time_sec || 0);
        const trackRect = trackSfx.getBoundingClientRect();
        let moved = false;

        const onMove = (mv) => {
          const dx = mv.clientX - startX;
          if (Math.abs(dx) > 3) moved = true;
          const dt = (dx / Math.max(1, trackRect.width)) * totalDur;
          const nextTime = Math.max(0, Math.min(Math.max(0, totalDur - 0.1), origTime + dt));
          pl.time_sec = Number(nextTime.toFixed(2));
          block.style.left = `${((pl.time_sec / totalDur) * 100).toFixed(3)}%`;
        };
        const onUp = async () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          if (moved) await saveSfxPlanNow();
          renderSfx(outlet);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      };
    });

    // Selected SFX inspector controls
    if (selectedPl) {
      document.getElementById("btn-sfx-nudge-back").onclick = async () => {
        selectedPl.time_sec = Math.max(0, Number((Number(selectedPl.time_sec) - 0.25).toFixed(2)));
        await saveSfxPlanNow();
        renderSfx(outlet);
      };
      document.getElementById("btn-sfx-nudge-fwd").onclick = async () => {
        selectedPl.time_sec = Math.min(totalDur, Number((Number(selectedPl.time_sec) + 0.25).toFixed(2)));
        await saveSfxPlanNow();
        renderSfx(outlet);
      };
      const clipVolSlider = document.getElementById("sfx-clip-vol-slider");
      clipVolSlider.oninput = () => {
        selectedPl.volume_pct = Math.min(maxCapPct, Number(clipVolSlider.value));
        document.getElementById("sfx-clip-vol-val").textContent = `${Math.round(selectedPl.volume_pct)}%`;
      };
      clipVolSlider.onchange = saveSfxPlanNow;

      const rmBtn = document.getElementById("btn-sfx-remove-selected");
      if (rmBtn) {
        rmBtn.onclick = async () => {
          if (selectedPl.source === "motion_graphics") {
            toast("هذا المؤثر مرتبط بالموشن — احذفه من مرحلة الموشن.", "warning");
            return;
          }
          plan.placements = placements.filter((x) => x.id !== selectedPl.id);
          state.sfxSelectedPlacementId = null;
          await saveSfxPlanNow();
          renderSfx(outlet);
        };
      }
    }

    // Batch SFX Upload (chunks 25 files per request to handle 1,000-2,000 files reliably)
    document.getElementById("sfx-batch-upload-input").onchange = async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      toast(`جاري إضافة ${files.length} ملف صوتي إلى المكتبة...`, "info");
      let totalAdded = 0;
      const chunkSize = 25;
      try {
        for (let i = 0; i < files.length; i += chunkSize) {
          const fd = new FormData();
          files.slice(i, i + chunkSize).forEach((f) => fd.append("files", f));
          const res = await api("/api/sfx-library/upload", { method: "POST", body: fd });
          totalAdded += (res.added || []).length;
        }
        toast(`تمت إضافة ${totalAdded} مؤثر صوتي إلى المكتبة ✓`, "success");
        await loadSfxLibraryPage(0, state.sfxLibSearch);
        renderSfx(outlet);
      } catch (err) {
        toast(err.message, "error");
      }
    };

    // Library Search & Pagination
    const searchEl = document.getElementById("sfx-lib-search");
    let searchTimer = null;
    searchEl.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(async () => {
        await loadSfxLibraryPage(0, searchEl.value.trim());
        renderSfx(outlet);
      }, 220);
    };
    const prevPageBtn = document.getElementById("btn-sfx-prev-page");
    if (prevPageBtn) {
      prevPageBtn.onclick = async () => {
        await loadSfxLibraryPage(Math.max(0, state.sfxLibPage - 1), state.sfxLibSearch);
        renderSfx(outlet);
      };
    }
    const nextPageBtn = document.getElementById("btn-sfx-next-page");
    if (nextPageBtn) {
      nextPageBtn.onclick = async () => {
        await loadSfxLibraryPage(state.sfxLibPage + 1, state.sfxLibSearch);
        renderSfx(outlet);
      };
    }

    // Library Rename, Audition, Insert at Playhead, Delete
    outlet.querySelectorAll("[data-sfx-rename]").forEach((inp) => {
      inp.onchange = async () => {
        const sid = inp.dataset.sfxRename;
        const name = inp.value.trim();
        if (!name) return;
        try {
          await apiJson(`/api/sfx-library/${encodeURIComponent(sid)}`, "PATCH", { name });
          const item = state.sfxLibrary.find((x) => x.id === sid);
          if (item) item.name = name;
          (plan.placements || []).forEach((pl) => {
            if (pl.sfx_id === sid) pl.sfx_name = name;
          });
          toast("تم تحديث اسم المؤثر ✓", "success");
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    outlet.querySelectorAll("[data-sfx-audition]").forEach((btn) => {
      btn.onclick = () => {
        const sid = btn.dataset.sfxAudition;
        if (state.sfxAuditionAudio) {
          state.sfxAuditionAudio.pause();
          state.sfxAuditionAudio = null;
        }
        if (state.sfxAuditionId === sid) {
          state.sfxAuditionId = null;
          renderSfx(outlet);
          return;
        }
        const a = new Audio(`/api/sfx-library/${encodeURIComponent(sid)}/audio`);
        state.sfxAuditionId = sid;
        state.sfxAuditionAudio = a;
        a.onended = () => {
          state.sfxAuditionId = null;
          renderSfx(outlet);
        };
        a.play().catch(() => {
          state.sfxAuditionId = null;
        });
        renderSfx(outlet);
      };
    });

    outlet.querySelectorAll("[data-sfx-insert]").forEach((btn) => {
      btn.onclick = async () => {
        const sid = btn.dataset.sfxInsert;
        const libItem = state.sfxLibrary.find((x) => x.id === sid);
        if (!libItem) return;
        const newPl = {
          id: `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          sfx_id: libItem.id,
          sfx_name: libItem.name,
          time_sec: Number(state.sfxPreviewTime.toFixed(2)),
          duration: Number(libItem.duration || 1.5),
          volume_pct: Math.min(maxCapPct, 25),
          after_word: "",
          reason: "إضافة يدوية",
        };
        plan.placements = [...placements, newPl].sort((a, b) => a.time_sec - b.time_sec);
        state.sfxSelectedPlacementId = newPl.id;
        await saveSfxPlanNow();
        renderSfx(outlet);
      };
    });

    outlet.querySelectorAll("[data-sfx-delete]").forEach((btn) => {
      btn.onclick = async () => {
        const sid = btn.dataset.sfxDelete;
        try {
          await api(`/api/sfx-library/${encodeURIComponent(sid)}`, { method: "DELETE" });
          plan.placements = (plan.placements || []).filter((pl) => pl.sfx_id !== sid);
          await saveSfxPlanNow();
          await loadSfxLibraryPage(state.sfxLibPage, state.sfxLibSearch);
          renderSfx(outlet);
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });

    // Provider toggle in SFX card
    const switchSfxProvider = async (nextProv) => {
      try {
        const res = await apiJson("/api/sfx-ai/save", "POST", {
          provider: nextProv,
          base_url: document.getElementById("sfx-ai-base-url")?.value.trim() || aiBaseUrl,
          api_key: "__KEEP__",
        });
        if (!state.globalSettings) state.globalSettings = {};
        state.globalSettings.ai_sfx = res.ai_sfx;
        state.sfxAiTestResult = null;
        renderSfx(outlet);
      } catch (err) {
        toast(err.message, "error");
      }
    };
    document.getElementById("btn-sfx-prov-gemini")?.addEventListener("click", () => switchSfxProvider("gemini"));
    document.getElementById("btn-sfx-prov-freellm")?.addEventListener("click", () => switchSfxProvider("freellm"));

    // AI Suggest Names
    document.getElementById("btn-sfx-ai-rename").onclick = async () => {
      const keyVal = document.getElementById("sfx-ai-key-input").value.trim();
      const baseVal = document.getElementById("sfx-ai-base-url")?.value.trim() || aiBaseUrl;
      state.sfxAiLoading = true;
      renderSfx(outlet);
      try {
        const res = await apiJson("/api/sfx-library/suggest-names", "POST", {
          provider: aiProvider,
          base_url: baseVal,
          api_key: keyVal || "__KEEP__",
          ids: state.sfxLibrary.map((x) => x.id),
        });
        const sugg = res.suggestions || {};
        let renamedCount = 0;
        for (const [sid, newName] of Object.entries(sugg)) {
          await apiJson(`/api/sfx-library/${encodeURIComponent(sid)}`, "PATCH", { name: newName });
          renamedCount += 1;
        }
        toast(renamedCount ? `تم تحديث ${renamedCount} اسماً باقتراح الذكاء الاصطناعي ✓` : "لا توجد اقتراحات جديدة.", "success");
        await loadSfxLibraryPage(state.sfxLibPage, state.sfxLibSearch);
      } catch (err) {
        toast(err.message, "error");
      } finally {
        state.sfxAiLoading = false;
        renderSfx(outlet);
      }
    };

    // Real AI Connection Test (separate from Save)
    document.getElementById("btn-sfx-ai-test").onclick = async () => {
      const keyVal = document.getElementById("sfx-ai-key-input").value.trim();
      const baseVal = document.getElementById("sfx-ai-base-url")?.value.trim() || aiBaseUrl;
      try {
        const res = await apiJson("/api/sfx-ai/test-connection", "POST", {
          provider: aiProvider,
          base_url: baseVal,
          api_key: keyVal || "__KEEP__",
          save_on_success: false,
        });
        state.sfxAiTestResult = res;
        toast(res.message || "تم الاتصال بنجاح ✓", "success");
      } catch (err) {
        state.sfxAiTestResult = { ok: false, connected: false, error: err.message };
        toast(err.message, "error");
      }
      renderSfx(outlet);
    };

    document.getElementById("btn-sfx-ai-change-key")?.addEventListener("click", () => {
      state.sfxEditingAiKey = true;
      renderSfx(outlet);
      setTimeout(() => document.getElementById("sfx-ai-key-input")?.focus(), 20);
    });
    document.getElementById("btn-sfx-ai-cancel-key")?.addEventListener("click", () => {
      state.sfxEditingAiKey = false;
      renderSfx(outlet);
    });
    document.getElementById("btn-sfx-ai-delete-key")?.addEventListener("click", async () => {
      try {
        const res = await apiJson("/api/sfx-ai/save", "POST", {
          provider: aiProvider,
          base_url: document.getElementById("sfx-ai-base-url")?.value.trim() || aiBaseUrl,
          clear_api_key: true,
          connected: false,
        });
        if (!state.globalSettings) state.globalSettings = {};
        state.globalSettings.ai_sfx = res.ai_sfx;
        state.sfxEditingAiKey = true;
        state.sfxAiTestResult = { ok: true, connected: false, message: "تم حذف المفتاح المحفوظ." };
        renderSfx(outlet);
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Explicit Persistent Save
    document.getElementById("btn-sfx-ai-save").onclick = async () => {
      const keyVal = document.getElementById("sfx-ai-key-input").value.trim();
      const baseVal = document.getElementById("sfx-ai-base-url")?.value.trim() || aiBaseUrl;
      try {
        const res = await apiJson("/api/sfx-ai/save", "POST", {
          provider: aiProvider,
          base_url: baseVal,
          api_key: keyVal || "__KEEP__",
          connected: Boolean(state.sfxAiTestResult?.connected ?? aiCfg.connected),
        });
        if (!state.globalSettings) state.globalSettings = {};
        state.globalSettings.ai_sfx = res.ai_sfx;
        state.sfxEditingAiKey = !res.ai_sfx?.has_api_key;
        state.sfxAiTestResult = {
          ok: true,
          connected: Boolean(res.ai_sfx?.connected),
          message: res.ai_sfx?.has_api_key
            ? `تم حفظ المفتاح (${res.ai_sfx.api_key_masked || "محفوظ"}) بشكل دائم ✓`
            : (res.message || "تم الحفظ بشكل دائم ✓"),
        };
        toast(res.message || "تم حفظ الاتصال والمفتاح بشكل دائم ✓", "success");
      } catch (err) {
        toast(err.message, "error");
      }
      renderSfx(outlet);
    };

    // AI Auto-Place SFX (with graceful warnings if AI outputs unknown names/times)
    document.getElementById("btn-sfx-ai-plan").onclick = async () => {
      const keyVal = document.getElementById("sfx-ai-key-input").value.trim();
      const baseVal = document.getElementById("sfx-ai-base-url")?.value.trim() || aiBaseUrl;
      state.sfxAiLoading = true;
      state.sfxAiWarnings = [];
      renderSfx(outlet);
      try {
        const res = await apiJson(`/api/projects/${p.id}/sfx-ai-suggest`, "POST", {
          provider: aiProvider,
          base_url: baseVal,
          api_key: keyVal || "__KEEP__",
          max_sfx_pct: maxCapPct,
        });
        plan.placements = res.placements || [];
        state.sfxAiWarnings = res.ignored_warnings || [];
        state.sfxSelectedPlacementId = plan.placements[0]?.id || null;
        await saveSfxPlanNow();
        const keptCnt = Number(res.preserved_motion_sfx || 0);
        toast(keptCnt > 0 ? `تم توزيع ${plan.placements.length} مؤثر (مع حماية ${keptCnt} من الموشن ✓)` : `تم توزيع ${plan.placements.length} مؤثر بالذكاء الاصطناعي ✓`, "success");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        state.sfxAiLoading = false;
        renderSfx(outlet);
      }
    };
  }

  // ---------- Screen 6: Export & Report ----------
  async function triggerExport() {
    if (!state.project) return;
    await saveMotionsNow();
    await navigate("export");
    try {
      const res = await apiJson(`/api/projects/${state.project.id}/export`, "POST", {});
      state.activeJob = {
        id: res.job_id,
        status: "running",
        progress: 1,
        message: "جاري بدء التصدير...",
        clip_states: {},
      };
      renderLiveBanner();
      render();
      startJobPolling(res.job_id, (job) => {
        state.project.export_report = job.report;
        state.hasOutput = true;
        toast("اكتمل تصدير الفيديو النهائي بنجاح!", "success");
        updateChrome();
        render();
      });
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderExport(outlet) {
    const p = state.project;
    const tl = state.timeline;
    const rep = p.export_report;
    const job = state.activeJob;
    const items = tl?.items || [];

    const clipGridHtml = job && job.type === "export"
      ? `<div class="card" style="margin-bottom:20px">
          <h2 class="card-title">حالة تصيير المقاطع (${job.completed || 0} / ${items.length})</h2>
          <div class="clip-progress-grid">
            ${items.map((it) => {
              const st = job.clip_states?.[it.segment_id] || "waiting";
              const lbl = st === "done" ? "✓ مكتمل" : st === "rendering" ? "⏳ جاري" : "انتظار";
              return `<div class="clip-pill ${st}"><span class="tabular">#${it.segment_id}</span><span>${lbl}</span></div>`;
            }).join("")}
          </div>
        </div>`
      : "";

    const reportHtml = rep
      ? `<div style="display:grid;grid-template-columns:1.2fr 1fr;gap:20px;align-items:start">
          <div class="card">
            <h2 class="card-title">الفيديو النهائي جاهز ✓</h2>
            <div class="video-player-box">
              <video controls src="/api/projects/${esc(p.id)}/output/final.mp4?t=${Date.now()}"></video>
            </div>
            <div class="field-hint mono" style="margin-top:10px;word-break:break-all">${esc(rep.output_path)}</div>
            <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">
              <button class="btn btn-primary" id="btn-open-video">فتح الفيديو</button>
              <button class="btn" id="btn-open-folder">فتح المجلد</button>
              <button class="btn" id="btn-goto-review">مراجعة وتعديل يدوي</button>
            </div>
          </div>

          <div class="card">
            <h2 class="card-title">تقرير التصدير</h2>
            <div style="display:flex;flex-direction:column;gap:10px;font-size:14px">
              <div class="meta-line" style="justify-content:space-between"><span>إجمالي المقاطع</span><strong class="tabular">${rep.total_segments}</strong></div>
              <div class="meta-line" style="justify-content:space-between"><span>مدة الصوت الأصلي</span><strong class="mono">${rep.audio_duration}s</strong></div>
              <div class="meta-line" style="justify-content:space-between"><span>مدة الفيديو النهائي</span><strong class="mono">${rep.video_duration}s</strong></div>
              <div class="meta-line" style="justify-content:space-between"><span>تطابق الطول</span><strong style="color:var(--success-text)">فرق <span class="mono">${rep.duration_diff}s</span></strong></div>
              <div class="meta-line" style="justify-content:space-between"><span>مقاطع من الذاكرة المؤقتة (Cache)</span><strong class="tabular">${rep.cached_clips}</strong></div>
              <div class="meta-line" style="justify-content:space-between"><span>مقاطع مُصيّرة حديثاً</span><strong class="tabular">${rep.rendered_clips}</strong></div>
              ${typeof rep.sfx_count === "number" ? `<div class="meta-line" style="justify-content:space-between"><span>المؤثرات الصوتية المدمجة</span><strong class="tabular">${rep.sfx_count} ${rep.sfx_ducking ? "· خفض تلقائي مفعّل ✓" : ""}</strong></div>` : ""}
              <div class="meta-line" style="justify-content:space-between"><span>زمن التصدير</span><strong class="mono">${rep.export_time_seconds}s</strong></div>
            </div>
            ${rep.missing_scenes?.length ? `<div class="alert alert-warning" style="margin-top:14px">مشاهد مفقودة: ${esc(rep.missing_scenes.join("، "))}</div>` : ""}
            ${rep.extreme_speed_videos?.length ? `<div class="alert alert-warning" style="margin-top:10px">فيديوهات بسرعة متطرفة: ${rep.extreme_speed_videos.map((v) => `#${v.segment_id} (${v.speed}x)`).join("، ")}</div>` : ""}
            ${rep.low_confidence_cuts?.length ? `<div class="alert alert-warning" style="margin-top:10px">قصات بدقة منخفضة: ${rep.low_confidence_cuts.map((c) => `#${c.segment_id}`).join("، ")}</div>` : ""}
          </div>
        </div>`
      : `<div class="empty-state">
          <h3>جاهز للتصدير النهائي</h3>
          <p style="color:var(--text-2);margin-bottom:18px">سيتم تصيير كل مشهد بالتوازي مع حفظ الذاكرة المؤقتة ثم دمج الصوت والمؤثرات بأمان.</p>
          <button class="btn btn-primary btn-lg" id="btn-start-export-now">بدء التصدير الآن</button>
        </div>`;

    outlet.innerHTML = `
      <div class="section-header">
        <div>
          <h1 class="section-title">7. التصدير والتقرير النهائي</h1>
          <p class="section-subtitle">ترميز موحد H.264 بدون إعادة ترميز عند الدمج، مع ذاكرة مؤقتة ذكية ومزج صوتي محمي.</p>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn" id="btn-export-back-sfx">→ تعديل المؤثرات الصوتية</button>
          ${rep ? `<button class="btn btn-primary" id="btn-reexport">إعادة التصدير السريع</button>` : ""}
        </div>
      </div>

      ${tl ? `
        <div class="summary-grid">
          <div class="stat-card"><div class="stat-label">المقاطع</div><div class="stat-value tabular">${items.length}</div></div>
          <div class="stat-card"><div class="stat-label">مدة الصوت</div><div class="stat-value mono">${fmtDur(tl.audio_duration)}</div></div>
          <div class="stat-card"><div class="stat-label">إجمالي الإطارات</div><div class="stat-value tabular">${tl.total_frames}</div></div>
          <div class="stat-card"><div class="stat-label">تحذيرات</div><div class="stat-value tabular">${(tl.missing_scenes?.length || 0) + (tl.extreme_speed_videos?.length || 0)}</div></div>
        </div>
      ` : ""}

      ${clipGridHtml}
      ${items.length ? `
        <div class="card" style="margin-bottom:20px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px">
            <div>
              <h2 class="card-title" style="margin:0">المرحلة 2: تصدير كل مشهد بشكل مستقل</h2>
              <div class="field-hint" style="margin-top:2px">يمكنك تصدير أو إعادة تصدير أي مشهد بمفرده مع صوته المقصوص دون التأثير على باقي المشاهد.</div>
            </div>
            <span class="conf-badge conf-high">الوضع: ${esc(RESOURCE_MODES[p.settings?.resource_mode || "light"] || "خفيف")}</span>
          </div>
          <div class="clip-progress-grid">
            ${items.map((it) => {
              const outUrl = state.sceneOutputs[it.segment_id];
              return `<div class="clip-pill ${outUrl ? "done" : ""}" style="flex-direction:column;align-items:stretch;gap:6px">
                <div style="display:flex;justify-content:space-between;align-items:center">
                  <strong class="tabular">#${it.segment_id}</strong>
                  <span class="mono" style="font-size:11px">${Number(it.duration).toFixed(1)}s</span>
                </div>
                <button class="btn btn-sm" data-export-scene="${it.segment_id}">تصدير مشهد</button>
                ${outUrl ? `<a class="btn btn-sm btn-primary" href="${esc(outUrl)}" target="_blank" style="text-align:center;text-decoration:none">فتح/تشغيل</a>` : ""}
              </div>`;
            }).join("")}
          </div>
        </div>
      ` : ""}
      ${reportHtml}
    `;

    outlet.querySelectorAll("[data-export-scene]").forEach((btn) => {
      btn.onclick = async () => {
        const sid = Number(btn.dataset.exportScene);
        btn.disabled = true;
        btn.textContent = "جاري التصيير...";
        try {
          const res = await apiJson(`/api/projects/${p.id}/export-scene/${sid}`, "POST", {});
          state.sceneOutputs[sid] = `${res.url}?t=${Date.now()}`;
          toast(`تم تصدير المشهد #${sid} بنجاح!`, "success");
          render();
        } catch (err) {
          toast(err.message, "error");
          btn.disabled = false;
          btn.textContent = "تصدير مشهد";
        }
      };
    });

    const backSfxBtn = document.getElementById("btn-export-back-sfx");
    if (backSfxBtn) backSfxBtn.onclick = () => navigate("sfx");
    const startBtn = document.getElementById("btn-start-export-now");
    if (startBtn) startBtn.onclick = triggerExport;
    const reBtn = document.getElementById("btn-reexport");
    if (reBtn) reBtn.onclick = triggerExport;

    const openVidBtn = document.getElementById("btn-open-video");
    if (openVidBtn) {
      openVidBtn.onclick = async () => {
        const res = await apiJson("/api/system/open-path", "POST", { target: "output_video", project_id: p.id });
        if (res.path) toast(`مسار الفيديو: ${res.path}`, "info");
      };
    }
    const openDirBtn = document.getElementById("btn-open-folder");
    if (openDirBtn) {
      openDirBtn.onclick = async () => {
        const res = await apiJson("/api/system/open-path", "POST", { target: "output_folder", project_id: p.id });
        if (res.path) toast(`مجلد المخرجات: ${res.path}`, "info");
      };
    }
    const gotoRev = document.getElementById("btn-goto-review");
    if (gotoRev) gotoRev.onclick = () => navigate("review");
  }

  // ---------- Screen 6: Post-Result Manual Review ----------
  function renderReview(outlet) {
    const p = state.project;
    const items = state.timeline?.items || [];
    if (!items.length) {
      navigate("export");
      return;
    }

    if (!state.reviewSelectedSegId) state.reviewSelectedSegId = items[0].segment_id;
    const sel = items.find((x) => Number(x.segment_id) === Number(state.reviewSelectedSegId)) || items[0];
    const selIdx = items.indexOf(sel);
    const segMotion = state.motions.assignments?.[String(sel.segment_id)];

    outlet.innerHTML = `
      <div class="section-header">
        <div>
          <h1 class="section-title">8. مراجعة وتعديل سريع بعد التصدير</h1>
          <p class="section-subtitle">عدّل وقت أي مشهد أو بدّل ملفه أو حركته ثم اضغط «تحديث الفيديو» لإعادة تصيير المشاهد المعدّلة فقط.</p>
        </div>
        <button class="btn btn-primary btn-lg" id="btn-review-rebuild">تحديث الفيديو</button>
      </div>

      <div class="review-grid">
        <div>
          <div class="video-player-box" style="margin-bottom:14px">
            <video id="review-video" controls src="/api/projects/${esc(p.id)}/output/final.mp4?t=${Date.now()}"></video>
          </div>
          <div class="card" style="padding:14px">
            <div class="field-label">الخط الزمني الكامل (انقر على أي مقطع لتعديله)</div>
            <div class="live-timeline-strip" style="margin-top:8px">
              ${items.map((it) => {
                const isSel = Number(it.segment_id) === Number(sel.segment_id);
                return `<div class="live-block ${isSel ? "rendering" : ""}" style="cursor:pointer" data-rev-seg="${it.segment_id}">
                  ${it.thumbnail_url ? `<img src="${esc(it.thumbnail_url)}" alt="" />` : ""}
                  <span class="tabular">#${it.segment_id}</span>
                  <span class="mono" style="font-size:10px;color:var(--text-2)">${Number(it.duration).toFixed(1)}s</span>
                </div>`;
              }).join("")}
            </div>
          </div>
        </div>

        <div class="card">
          <h2 class="card-title">تعديل المشهد #${sel.segment_id}</h2>
          <div class="field">
            <div class="field-label">توقيت البداية (ثانية)</div>
            <div class="time-edit-group">
              <button class="btn btn-sm" id="rev-nudge-minus" ${selIdx === 0 ? "disabled" : ""}>-0.1s</button>
              <input class="time-input" type="number" step="0.1" id="rev-start-input" value="${Number(sel.start).toFixed(2)}" ${selIdx === 0 ? "disabled" : ""} />
              <button class="btn btn-sm" id="rev-nudge-plus" ${selIdx === 0 ? "disabled" : ""}>+0.1s</button>
              <span class="mono" style="font-size:12px;color:var(--text-2)">المدة: ${Number(sel.duration).toFixed(2)}s</span>
            </div>
          </div>

          <div class="field">
            <div class="field-label">ملف المشهد الحالي: <span class="ltr-name">${esc(sel.scene_filename || "غير محدد")}</span></div>
            <label class="btn btn-sm" style="cursor:pointer">
              استبدال ملف المشهد
              <input type="file" id="rev-replace-file" accept=".png,.jpg,.jpeg,.webp,.mp4,.mov,.mkv,.webm" style="display:none" />
            </label>
          </div>

          ${sel.scene_type === "image" ? `
            <div class="field">
              <div class="field-label">حركة الصورة</div>
              <div class="meta-line" style="margin-bottom:8px">
                <span>الحالة: <strong>${segMotion ? segMotion.type : "ثابتة (بدون حركة)"}</strong></span>
              </div>
              <button class="btn btn-sm" id="rev-edit-motion">تعديل / مسح الحركة بالنقطة الزرقاء</button>
            </div>
          ` : `
            <div class="field">
              <div class="field-label">سلاسة الفيديو البطيء (${Number(sel.speed).toFixed(2)}x)</div>
              <select class="select" id="rev-slowmo-select">
                <option value="off" ${(sel.slowmo_smooth || p.settings.slowmo_smooth) === "off" ? "selected" : ""}>إيقاف (الأسرع)</option>
                <option value="blend" ${(sel.slowmo_smooth || p.settings.slowmo_smooth) === "blend" ? "selected" : ""}>مزج الإطارات (Blend)</option>
                <option value="mci" ${(sel.slowmo_smooth || p.settings.slowmo_smooth) === "mci" ? "selected" : ""}>تعويض الحركة (MCI - عالي الجودة)</option>
              </select>
            </div>
          `}
        </div>
      </div>
    `;

    outlet.querySelectorAll("[data-rev-seg]").forEach((el) => {
      el.onclick = () => {
        state.reviewSelectedSegId = Number(el.dataset.revSeg);
        const vid = document.getElementById("review-video");
        const target = items.find((x) => Number(x.segment_id) === state.reviewSelectedSegId);
        if (vid && target) vid.currentTime = Number(target.start);
        render();
      };
    });

    const updateRevStart = async (val) => {
      const res = await apiJson(`/api/projects/${p.id}/cuts/${sel.segment_id}/start`, "POST", { start: val });
      state.cuts = res.cuts;
      state.timeline = res.timeline;
      markSaved();
      render();
    };
    document.getElementById("rev-nudge-minus").onclick = () => updateRevStart(Number(sel.start) - 0.1);
    document.getElementById("rev-nudge-plus").onclick = () => updateRevStart(Number(sel.start) + 0.1);
    document.getElementById("rev-start-input").onchange = (e) => updateRevStart(Number(e.target.value));

    document.getElementById("rev-replace-file").onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const fd = new FormData();
      fd.append("file", f);
      const res = await api(`/api/projects/${p.id}/replace-scene/${sel.segment_id}`, { method: "POST", body: fd });
      state.project = res.project;
      state.timeline = res.timeline;
      markSaved();
      toast("تم استبدال المشهد. اضغط «تحديث الفيديو» للتصيير السريع.", "success");
      render();
    };

    const editMotBtn = document.getElementById("rev-edit-motion");
    if (editMotBtn) {
      editMotBtn.onclick = () => {
        if (segMotion?.type) state.motionTab = segMotion.type;
        state.motionCurrentSegId = sel.segment_id;
        navigate("motion");
      };
    }

    const slowmoSel = document.getElementById("rev-slowmo-select");
    if (slowmoSel) {
      slowmoSel.onchange = async () => {
        const overrides = { ...(p.overrides || {}) };
        overrides[String(sel.segment_id)] = { ...(overrides[String(sel.segment_id)] || {}), slowmo_smooth: slowmoSel.value };
        const res = await apiJson(`/api/projects/${p.id}`, "PATCH", { overrides });
        state.project = res.project;
        sel.slowmo_smooth = slowmoSel.value;
        markSaved();
      };
    }

    document.getElementById("btn-review-rebuild").onclick = triggerExport;
  }

  // ---------- Settings Modal (Zero Whisper settings, includes 3 Themes & Resource Throttling) ----------
  function openSettingsModal() {
    const s = state.project?.settings || state.globalSettings?.defaults || {
      resolution: "1920x1080",
      fps: 30,
      background_fill: "blurred",
      slowmo_smooth: "off",
      default_motion_strength: 15,
      default_motion_duration: 3.5,
      resource_mode: "light",
      auto_slice_audio: true,
      theme: state.theme,
    };
    const currTheme = normalizeTheme(s.theme || state.theme);
    let selectedResMode = s.resource_mode || "light";

    openModal(`
      <div class="modal-header">
        <h3 style="margin:0;font-size:18px">إعدادات المشروع والاستهلاك</h3>
        <button class="btn btn-sm btn-ghost" id="set-close">✕</button>
      </div>
      <div class="field">
        <label class="field-label">مستوى استهلاك الجهاز (حماية الحرارة والرامات للفيديوهات 45–60 دقيقة)</label>
        <div class="resource-mode-group" id="set-resource-group">
          <button type="button" class="resource-mode-btn ${selectedResMode === "light" ? "active" : ""}" data-rmode="light">خفيف (افتراضي)</button>
          <button type="button" class="resource-mode-btn ${selectedResMode === "medium" ? "active" : ""}" data-rmode="medium">متوسط</button>
          <button type="button" class="resource-mode-btn ${selectedResMode === "fast" ? "active" : ""}" data-rmode="fast">سريع</button>
        </div>
        <div class="field-hint">«خفيف» يحدد خيوط المعالج والذاكرة مع فواصل تبريد؛ في المتصفح تدار المعالجة على دفعات صغيرة دون قيود نظام مباشرة.</div>
      </div>
      <div class="field">
        <label class="field-label">المظهر العام (Themes)</label>
        <select class="select" id="set-theme">
          <option value="blue_night" ${currTheme === "blue_night" ? "selected" : ""}>ليل أزرق (الافتراضي)</option>
          <option value="calm_forest" ${currTheme === "calm_forest" ? "selected" : ""}>غابة هادية</option>
          <option value="daylight" ${currTheme === "daylight" ? "selected" : ""}>نهار (فاتح)</option>
        </select>
      </div>
      <div class="field">
        <label class="field-label">الدقة (16:9)</label>
        <select class="select" id="set-res">
          <option value="1920x1080" ${s.resolution === "1920x1080" ? "selected" : ""}>1920x1080 (Full HD)</option>
          <option value="1280x720" ${s.resolution === "1280x720" ? "selected" : ""}>1280x720 (HD سريع)</option>
          <option value="2560x1440" ${s.resolution === "2560x1440" ? "selected" : ""}>2560x1440 (2K)</option>
        </select>
      </div>
      <div class="field">
        <label class="field-label">معدل الإطارات (FPS)</label>
        <select class="select" id="set-fps">
          <option value="30" ${Number(s.fps) === 30 ? "selected" : ""}>30 fps (الافتراضي)</option>
          <option value="24" ${Number(s.fps) === 24 ? "selected" : ""}>24 fps</option>
          <option value="60" ${Number(s.fps) === 60 ? "selected" : ""}>60 fps</option>
        </select>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div class="field">
          <label class="field-label">قوة الحركة الافتراضية (%)</label>
          <input class="input tabular" type="number" min="5" max="40" id="set-motion-strength" value="${Number(s.default_motion_strength ?? 15)}" />
        </div>
        <div class="field">
          <label class="field-label">مدة الحركة الافتراضية (ث)</label>
          <input class="input tabular" type="number" min="2" max="6" step="0.5" id="set-motion-duration" value="${Number(s.default_motion_duration ?? 3.5)}" />
        </div>
      </div>
      <div class="field">
        <label class="field-label">ملء الخلفية عند اختلاف الأبعاد</label>
        <select class="select" id="set-bg">
          <option value="blurred" ${s.background_fill === "blurred" ? "selected" : ""}>نفس الصورة مموهة (Blurred)</option>
          <option value="black" ${s.background_fill === "black" ? "selected" : ""}>خلفية سوداء</option>
        </select>
      </div>
      <div class="field">
        <label class="field-label">سلاسة البطيء (تحت 0.7x)</label>
        <select class="select" id="set-slowmo">
          <option value="off" ${s.slowmo_smooth === "off" ? "selected" : ""}>إيقاف (الافتراضي — تصدير سريع)</option>
          <option value="blend" ${s.slowmo_smooth === "blend" ? "selected" : ""}>Blend (سلس وسريع)</option>
          <option value="mci" ${s.slowmo_smooth === "mci" ? "selected" : ""}>MCI (جودة عالية جداً — بطيء على CPU)</option>
        </select>
      </div>
      <div class="field">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13.5px">
          <input type="checkbox" id="set-auto-slice" ${s.auto_slice_audio !== false ? "checked" : ""} />
          <span>قص الصوت تلقائياً وفورياً بمجرد إتمام نقاط القص (المرحلة 1)</span>
        </label>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px">
        <button class="btn" id="set-cancel">إلغاء</button>
        <button class="btn btn-primary" id="set-save">حفظ الإعدادات</button>
      </div>
    `);

    document.querySelectorAll("[data-rmode]").forEach((btn) => {
      btn.onclick = () => {
        selectedResMode = btn.dataset.rmode;
        document.querySelectorAll("[data-rmode]").forEach((b) => b.classList.toggle("active", b.dataset.rmode === selectedResMode));
      };
    });

    document.getElementById("set-close").onclick = closeModal;
    document.getElementById("set-cancel").onclick = closeModal;
    document.getElementById("set-theme").onchange = (e) => applyTheme(e.target.value, false);
    document.getElementById("set-save").onclick = async () => {
      const nextTheme = normalizeTheme(document.getElementById("set-theme").value);
      const nextSettings = {
        theme: nextTheme,
        resource_mode: selectedResMode,
        resolution: document.getElementById("set-res").value,
        fps: Number(document.getElementById("set-fps").value),
        default_motion_strength: Math.max(5, Math.min(40, Number(document.getElementById("set-motion-strength").value) || 15)),
        default_motion_duration: Math.max(2, Math.min(6, Number(document.getElementById("set-motion-duration").value) || 3.5)),
        background_fill: document.getElementById("set-bg").value,
        slowmo_smooth: document.getElementById("set-slowmo").value,
        auto_slice_audio: document.getElementById("set-auto-slice").checked,
      };
      await applyTheme(nextTheme, true);
      await apiJson("/api/settings/global", "PUT", { defaults: nextSettings }).catch(() => {});
      if (state.project) {
        const res = await apiJson(`/api/projects/${state.project.id}`, "PATCH", { settings: nextSettings });
        state.project = res.project;
        markSaved();
        render();
      }
      closeModal();
      toast("تم حفظ الإعدادات.", "success");
    };
  }

  // ---------- Problem Report, Startup Check & Updates Modal ----------
  async function copyProblemReport() {
    try {
      const res = await api("/api/system/problem-report");
      const text = res.report || "";
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        toast("تم نسخ تقرير المشكلة إلى الحافظة (بدون أي رموز سرية).", "success");
      } else {
        openModal(`
          <div class="modal-header">
            <h3 style="margin:0;font-size:18px">تقرير المشكلة</h3>
            <button class="btn btn-sm btn-ghost" id="rep-close">✕</button>
          </div>
          <textarea class="textarea mono" style="min-height:220px;direction:ltr;text-align:left" readonly>${esc(text)}</textarea>
        `, true);
        document.getElementById("rep-close").onclick = closeModal;
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function updateReadyBadge(staged, remoteVersion) {
    const badge = document.getElementById("btn-update-badge");
    if (!badge) return;
    if (staged && staged.new_version) {
      badge.textContent = `تحديث جاهز للتطبيق — ${staged.new_version}`;
      badge.classList.remove("hidden");
    } else if (remoteVersion) {
      badge.textContent = `تحديث متاح — ${remoteVersion}`;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  function saveUiSnapshotBeforeUpdate() {
    try {
      sessionStorage.setItem(
        "autocut_post_update_ui",
        JSON.stringify({
          projectId: state.project?.id || null,
          view: state.view || "home",
          motionCurrentSegId: state.motionCurrentSegId || null,
        })
      );
    } catch {
      // ignore storage quota errors
    }
  }

  async function clearBrowserCachesAndRefresh(targetVersion) {
    try {
      if (navigator.serviceWorker) {
        if (navigator.serviceWorker.controller) {
          navigator.serviceWorker.controller.postMessage({ type: "CLEAR_CACHE" });
        }
        const regs = await navigator.serviceWorker.getRegistrations();
        regs.forEach((reg) => {
          reg.active?.postMessage({ type: "CLEAR_CACHE" });
          reg.waiting?.postMessage({ type: "CLEAR_CACHE" });
        });
      }
    } catch {
      // ignore SW errors
    }
    try {
      if (window.caches?.keys) {
        const keys = await window.caches.keys();
        await Promise.all(keys.map((k) => window.caches.delete(k)));
      }
    } catch {
      // ignore cache API errors
    }
    const qs = new URLSearchParams();
    if (targetVersion) qs.set("v", String(targetVersion));
    qs.set("r", String(Date.now()));
    window.location.replace(`/?${qs.toString()}`);
  }

  async function checkUpdatesOnStartup() {
    try {
      const gs = await fetch("/api/settings/global").then((r) => r.json());
      if (gs?.ok) {
        state.globalSettings = gs;
        if (gs.defaults?.theme && !localStorage.getItem("autocut_theme_explicit")) {
          applyTheme(gs.defaults.theme, false);
        }
      }
      if (state.stagedUpdate?.new_version) {
        updateReadyBadge(state.stagedUpdate);
        return;
      }
      const src = gs?.update_source || {};
      if (src.check_on_startup === false || !src.repo) return;

      const chk = await fetch("/api/updates/check").then((r) => r.json());
      if (chk?.ok && chk.update_available && chk.remote_version) {
        updateReadyBadge(null, chk.remote_version);
      }
    } catch {
      // ignore offline
    }
  }

  function waitForServerRestartAndReload(messageEl, oldBootId, targetVersion) {
    if (messageEl) {
      messageEl.textContent = "جاري تطبيق التحديث وتحديث الصفحة تلقائياً...";
    }
    const started = Date.now();
    let sawRestartGap = false;
    let done = false;
    const timer = setInterval(async () => {
      if (done) return;
      if (Date.now() - started > 90000) {
        clearInterval(timer);
        if (messageEl) {
          messageEl.textContent = "استغرق التحديث وقتاً أطول من المعتاد — حدّث الصفحة يدوياً.";
        }
        return;
      }
      try {
        const res = await fetch(`/api/health?t=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) {
          sawRestartGap = true;
          return;
        }
        const data = await res.json().catch(() => null);
        const bootChanged = Boolean(oldBootId && data?.boot_id && data.boot_id !== oldBootId);
        const versionMatched = Boolean(
          !oldBootId && targetVersion && data?.version === targetVersion && Date.now() - started > 1200
        );
        const restartedFallback = Boolean(!oldBootId && !targetVersion && sawRestartGap);
        if (bootChanged || versionMatched || restartedFallback) {
          done = true;
          clearInterval(timer);
          if (messageEl) {
            messageEl.textContent = "تم تطبيق التحديث ✓ جاري تحديث الواجهة...";
          }
          await clearBrowserCachesAndRefresh(targetVersion || data?.version || "");
        }
      } catch {
        sawRestartGap = true;
      }
    }, 700);
  }

  function fmtBytesMb(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function refreshUpdateModalData() {
    try {
      const [gs, bk, st] = await Promise.all([
        api("/api/settings/global"),
        api("/api/updates/backups"),
        api("/api/updates/staged").catch(() => ({ staged: state.stagedUpdate })),
      ]);
      state.globalSettings = gs;
      state.backups = bk.backups || [];
      state.stagedUpdate = st?.staged || null;
      updateReadyBadge(state.stagedUpdate);
    } catch {
      // ignore
    }
  }

  async function openUpdatesModal(initialTab) {
    if (initialTab) state.updateModalTab = initialTab;
    await refreshUpdateModalData();
    renderUpdatesModal();
  }

  function renderUpdatesModal() {
    const tab = state.updateModalTab || "updates";
    const curVer = state.health?.version || state.globalSettings?.version || "1.4.6";
    const src = state.globalSettings?.update_source || {
      repo: "",
      branch: "main",
      subfolder: "auto",
      has_token: false,
      token_masked: "",
      check_on_startup: true,
    };

    let tabBody = "";
    if (tab === "updates") {
      const plan = state.updatePlan;
      const job = state.updateJob;
      const staged = state.stagedUpdate;
      let planHtml = "";

      if (job) {
        const pct = Math.min(100, Math.round(job.progress || 0));
        planHtml = `
          <div class="update-summary-box">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:8px">
              <strong id="upd-job-msg">${esc(job.message || "جاري تنزيل التحديث...")}</strong>
              <span class="mono tabular">${pct}%</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${pct}%"></div>
            </div>
            <div class="meta-line" style="margin-top:10px;justify-content:space-between">
              <span class="mono">${fmtBytesMb(job.bytes_downloaded)} / ${fmtBytesMb(job.total_bytes)}</span>
              <span class="mono">${Number(job.speed_mb_s || 0).toFixed(2)} MB/s</span>
            </div>
            ${job.status === "running" ? `
              <div style="margin-top:12px;display:flex;justify-content:flex-end">
                <button class="btn btn-sm btn-danger" id="upd-cancel-dl-btn">إلغاء التنزيل</button>
              </div>
            ` : ""}
          </div>
        `;
      } else if (staged) {
        const stagedCl = Array.isArray(staged.changelog) ? staged.changelog : [];
        const fileCount = Number(staged.download_count ?? staged.file_count ?? 0);
        const delCount = Number(staged.delete_count || 0);
        planHtml = `
          <div class="update-summary-box" id="upd-staged-box">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div>
                <strong style="font-size:15px">تم تنزيل التحديث (<span class="mono">${esc(staged.old_version || curVer)}</span> ← <span class="mono">${esc(staged.new_version)}</span>) وجاهز للتطبيق ✓</strong>
                <div class="field-hint" id="upd-job-msg" style="margin-top:4px">
                  ${staged.frontend_only
                    ? "تحديث واجهة سريع: يُطبّق فوراً بعمل Refresh فقط مع الحفاظ الكامل على مشاريعك وإعداداتك."
                    : "يتم تطبيق الملفات وتحديث الصفحة تلقائياً مع الحفاظ الكامل على مشاريعك ومفاتيح الـ AI."}
                </div>
              </div>
              <span class="conf-badge conf-high tabular">جاهز للتطبيق</span>
            </div>

            ${(fileCount || delCount) ? `
              <div class="meta-line" style="margin-top:10px">
                <span>ملفات جاهزة: <strong class="tabular">${fileCount}</strong></span>
                ${delCount ? `<span>·</span><span>حذف ملفات قديمة: <strong class="tabular">${delCount}</strong></span>` : ""}
                ${staged.total_bytes ? `<span>·</span><span class="mono">${fmtBytesMb(staged.total_bytes)}</span>` : ""}
              </div>
            ` : ""}

            ${stagedCl.length ? `
              <div style="margin-top:12px">
                <div class="field-label" style="margin-bottom:4px">ملخص التغييرات:</div>
                <ul class="update-list">${stagedCl.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
              </div>
            ` : ""}

            <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px">
              <button class="btn" id="upd-discard-staged-btn">إلغاء التنزيل</button>
              <button class="btn btn-primary" id="upd-apply-staged-btn">تطبيق التحديث</button>
            </div>
          </div>
        `;
      } else if (state.updatePlanError) {
        planHtml = `<div class="alert alert-error" style="margin-top:14px"><div>${esc(state.updatePlanError)}</div></div>`;
      } else if (plan) {
        const hasChanges = (plan.change_count || 0) > 0 || plan.update_available;
        planHtml = `
          <div class="update-summary-box">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div>
                <strong style="font-size:15px">الإصدار الحالي <span class="mono">${esc(plan.local_version)}</span> ← الجديد <span class="mono">${esc(plan.remote_version)}</span></strong>
                <div class="field-hint">
                  المجلد المكتشف: <span class="mono">${esc(plan.subfolder || "(root)")}</span>
                  ${plan.commit_date ? ` · آخر تعديل: <span class="mono">${esc(String(plan.commit_date).slice(0, 10))}</span>` : ""}
                </div>
              </div>
              <span class="conf-badge ${hasChanges ? "conf-mid" : "conf-high"} tabular">
                ${hasChanges ? `حجم التنزيل: ${fmtBytesMb(plan.total_bytes)}` : "محدّث بالكامل ✓"}
              </span>
            </div>

            <div class="meta-line" style="margin-top:10px">
              <span>ملفات للتنزيل: <strong class="tabular">${plan.to_download?.length || 0}</strong></span>
              <span>·</span>
              <span>ملفات محذوفة: <strong class="tabular">${plan.to_delete?.length || 0}</strong></span>
              <span>·</span>
              <span>بدون تغيير (تم تخطيها): <strong class="tabular">${plan.unchanged_count || 0}</strong></span>
            </div>

            ${plan.changelog?.length ? `
              <div style="margin-top:12px">
                <div class="field-label" style="margin-bottom:4px">ملخص التغييرات (CHANGELOG):</div>
                <ul class="update-list">${plan.changelog.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
              </div>
            ` : ""}

            ${plan.commits?.length ? `
              <div style="margin-top:12px">
                <div class="field-label" style="margin-bottom:4px">أحدث التعديلات (Commits):</div>
                <ul class="update-list">${plan.commits.slice(0, 5).map((c) => `<li><span class="ltr-name">${esc(c)}</span></li>`).join("")}</ul>
              </div>
            ` : ""}

            ${hasChanges ? `
              <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px">
                <button class="btn" id="upd-cancel-plan-btn">إلغاء</button>
                <button class="btn btn-primary" id="upd-apply-btn">تنزيل التحديث</button>
              </div>
            ` : ""}
          </div>
        `;
      }

      const backupsHtml = state.backups.length
        ? state.backups.map((b) => `
            <div class="backup-row">
              <div>
                <strong>الإصدار <span class="mono">${esc(b.old_version)}</span></strong>
                <div class="field-hint" style="margin-top:2px">
                  <span class="mono">${esc(String(b.created_at || "").slice(0, 19).replace("T", " "))}</span>
                  · <span class="tabular">${b.file_count || 0} ملف محفوظ</span>
                </div>
              </div>
              <button class="btn btn-sm" data-rollback-id="${esc(b.id)}">التراجع للإصدار السابق</button>
            </div>
          `).join("")
        : `<div class="field-hint">لا توجد نسخ احتياطية سابقة بعد (يتم إنشاء نسخة تلقائياً قبل أي تحديث).</div>`;

      tabBody = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div>
            <div style="font-weight:700;font-size:15px">الإصدار المثبت حالياً: <span class="mono">${esc(curVer)}</span></div>
            <div class="field-hint">
              ${src.repo ? `المصدر: <span class="mono">${esc(src.repo)}</span> (${esc(src.branch)})` : "لم يتم إعداد مستودع GitHub بعد — انتقل إلى تبويب «المصدر»."}
            </div>
          </div>
          <button class="btn btn-primary" id="upd-check-btn" ${job ? "disabled" : ""}>فحص التحديثات</button>
        </div>

        ${planHtml}

        <div style="margin-top:22px;padding-top:16px;border-top:1px solid var(--border)">
          <div class="field-label">النسخ الاحتياطية والاسترجاع (آخر 5 إصدارات)</div>
          ${backupsHtml}
        </div>
      `;
    } else if (tab === "source") {
      const testRes = state.updateTestResult;
      const testHtml = testRes
        ? (testRes.ok
            ? `<div class="alert alert-success" style="margin-top:12px"><div>
                <strong>تم الاتصال بالمستودع بنجاح ✓</strong>
                <div class="field-hint" style="color:inherit">
                  الإصدار البعيد: <span class="mono">${esc(testRes.remote_version)}</span>
                  · المجلد: <span class="mono">${esc(testRes.subfolder)}</span>
                  · التاريخ: <span class="mono">${esc(String(testRes.commit_date || "").slice(0, 10))}</span>
                </div>
              </div></div>`
            : `<div class="alert alert-error" style="margin-top:12px"><div>${esc(testRes.error || "فشل الاتصال بالمستودع.")}</div></div>`)
        : "";

      tabBody = `
        <div class="field">
          <label class="field-label" for="src-repo">مستودع GitHub (owner/repo)</label>
          <input class="input mono" style="direction:ltr;text-align:left" id="src-repo" value="${esc(src.repo || "")}" placeholder="username/autocut" />
          <div class="field-hint">مثال: <span class="mono">user/autocut</span> (يعمل مع المستودعات العامة والخاصة).</div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div class="field">
            <label class="field-label" for="src-branch">الفرع (Branch)</label>
            <input class="input mono" style="direction:ltr;text-align:left" id="src-branch" value="${esc(src.branch || "main")}" placeholder="main" />
          </div>
          <div class="field">
            <label class="field-label" for="src-subfolder">المجلد الفرعي (Subfolder)</label>
            <input class="input mono" style="direction:ltr;text-align:left" id="src-subfolder" value="${esc(src.subfolder || "auto")}" placeholder="auto" />
          </div>
        </div>
        <div class="field">
          <label class="field-label" for="src-token">رمز الوصول اختياري للمستودعات الخاصة (Fine-grained Token — Contents: Read-only)</label>
          <div style="display:flex;gap:8px">
            <input class="input mono" type="password" style="direction:ltr;text-align:left" id="src-token" value="" placeholder="${src.has_token ? `محفوظ (${src.token_masked}) — اتركه فارغاً للإبقاء عليه` : "اختياري للمستودع الخاص..."}" autocomplete="off" />
            ${src.has_token ? `<button class="btn btn-sm btn-danger" id="src-clear-token">مسح الرمز</button>` : ""}
          </div>
          <div class="field-hint">يُحفظ محلياً في <span class="mono">settings.json</span> فقط ولا يظهر في الواجهة أو السجلات.</div>
        </div>
        <div class="field">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:14px">
            <input type="checkbox" id="src-startup-chk" ${src.check_on_startup !== false ? "checked" : ""} />
            <span>فحص التحديثات تلقائياً عند فتح البرنامج (دون تنزيل تلقائي)</span>
          </label>
        </div>

        ${testHtml}

        <div style="display:flex;justify-content:space-between;gap:10px;margin-top:16px;flex-wrap:wrap">
          <button class="btn" id="src-test-btn">اختبار الاتصال</button>
          <button class="btn btn-primary" id="src-save-btn">حفظ إعدادات المصدر</button>
        </div>
      `;
    } else {
      tabBody = `
        <p class="field-hint" style="margin-top:0;font-size:13px">
          خيار بديل بالكامل بدون إنترنت: حدد حزمة التحديث المحلية (<span class="mono">.zip</span> أو مجلد مفكوك) مع الاحتفاظ التام بجميع مشاريعك وإعداداتك.
        </p>
        <div class="field">
          <label class="field-label">1) التحديث من ملف مضغوط (.zip)</label>
          <div class="dropzone" id="local-zip-dropzone">
            <input type="file" id="local-zip-input" accept=".zip" />
            <div style="font-weight:600">اختر ملف <span class="mono">.zip</span> للتحديث أو اسحبه هنا</div>
            <div class="field-hint">يتم مقارنة البصمات وتطبيق التغييرات مع نسخة احتياطية تلقائية.</div>
          </div>
        </div>
        <div class="field" style="margin-top:18px">
          <label class="field-label" for="local-folder-path">2) أو من مسار مجلد محلي</label>
          <div style="display:flex;gap:8px">
            <input class="input mono" style="direction:ltr;text-align:left" id="local-folder-path" placeholder="C:\\Downloads\\autocut-update" />
            <button class="btn btn-primary" id="local-folder-apply-btn">تجهيز التحديث</button>
          </div>
        </div>
        <div id="local-upd-status" class="field-hint"></div>
      `;
    }

    openModal(`
      <div class="modal-header">
        <h3 style="margin:0;font-size:18px">التحديثات وإدارة الإصدار</h3>
        <button class="btn btn-sm btn-ghost" id="upd-close">✕</button>
      </div>

      <div class="segmented-tabs" style="margin-bottom:18px">
        <button class="seg-tab ${tab === "updates" ? "active" : ""}" data-utab="updates">التحديثات</button>
        <button class="seg-tab ${tab === "source" ? "active" : ""}" data-utab="source">المصدر</button>
        <button class="seg-tab ${tab === "local" ? "active" : ""}" data-utab="local">تحديث من ملف</button>
      </div>

      <div id="upd-tab-content">${tabBody}</div>

      <div style="margin-top:18px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:10px">
        <button class="btn btn-sm btn-ghost" id="upd-copy-report-btn">نسخ تقرير المشكلة</button>
        <button class="btn btn-sm" id="upd-done-btn">إغلاق</button>
      </div>
    `, true);

    document.getElementById("upd-close").onclick = closeModal;
    document.getElementById("upd-done-btn").onclick = closeModal;
    document.getElementById("upd-copy-report-btn").onclick = copyProblemReport;

    document.querySelectorAll("[data-utab]").forEach((btn) => {
      btn.onclick = () => {
        state.updateModalTab = btn.dataset.utab;
        renderUpdatesModal();
      };
    });

    if (tab === "updates") {
      const checkBtn = document.getElementById("upd-check-btn");
      if (checkBtn) {
        checkBtn.onclick = async () => {
          if (state.stagedUpdate) {
            toast("يوجد تحديث منزّل جاهز — اضغط «تطبيق التحديث» أو «إلغاء التنزيل» أولاً.", "info");
            return;
          }
          checkBtn.disabled = true;
          checkBtn.textContent = "جاري الفحص...";
          state.updatePlanError = null;
          try {
            const plan = await apiJson("/api/updates/plan", "POST", {});
            state.updatePlan = plan;
            renderUpdatesModal();
          } catch (err) {
            state.updatePlanError = err.message;
            renderUpdatesModal();
          }
        };
      }

      const cancelPlanBtn = document.getElementById("upd-cancel-plan-btn");
      if (cancelPlanBtn) {
        cancelPlanBtn.onclick = () => {
          state.updatePlan = null;
          renderUpdatesModal();
        };
      }

      const discardStagedBtn = document.getElementById("upd-discard-staged-btn");
      if (discardStagedBtn) {
        discardStagedBtn.onclick = async () => {
          discardStagedBtn.disabled = true;
          try {
            await apiJson("/api/updates/discard-staged", "POST", {});
            state.stagedUpdate = null;
            updateReadyBadge(null);
            toast("تم إلغاء التحديث المنزّل.", "info");
            renderUpdatesModal();
          } catch (err) {
            toast(err.message, "error");
            discardStagedBtn.disabled = false;
          }
        };
      }

      const applyStagedBtn = document.getElementById("upd-apply-staged-btn");
      if (applyStagedBtn) {
        applyStagedBtn.onclick = async () => {
          applyStagedBtn.disabled = true;
          if (discardStagedBtn) discardStagedBtn.disabled = true;
          applyStagedBtn.textContent = "جاري التطبيق...";
          const msgEl = document.getElementById("upd-job-msg");
          if (msgEl) msgEl.textContent = "جاري تطبيق ملفات التحديث مع الحفاظ الكامل على مشاريعك وإعداداتك...";
          saveUiSnapshotBeforeUpdate();
          try {
            const res = await apiJson("/api/updates/apply-staged", "POST", {});
            if (res.mode === "refresh") {
              toast("تم تطبيق التحديث بنجاح ✓ جاري تحديث الواجهة...", "success");
              if (msgEl) msgEl.textContent = "تم تطبيق التحديث ✓ جاري تحديث الواجهة...";
              setTimeout(() => clearBrowserCachesAndRefresh(res.new_version), 250);
            } else {
              waitForServerRestartAndReload(msgEl, res.old_boot_id, res.new_version);
            }
          } catch (err) {
            toast(err.message, "error");
            applyStagedBtn.disabled = false;
            if (discardStagedBtn) discardStagedBtn.disabled = false;
            applyStagedBtn.textContent = "تطبيق التحديث";
          }
        };
      }

      const applyBtn = document.getElementById("upd-apply-btn");
      if (applyBtn) {
        applyBtn.onclick = async () => {
          applyBtn.disabled = true;
          try {
            const res = await apiJson("/api/updates/download", "POST", {});
            if (res.already_latest) {
              toast("البرنامج محدّث بالفعل لأحدث إصدار.", "success");
              state.updatePlan = null;
              renderUpdatesModal();
              return;
            }
            state.updateJob = {
              id: res.job_id,
              status: "running",
              progress: 1,
              bytes_downloaded: 0,
              total_bytes: res.plan?.total_bytes || 0,
              speed_mb_s: 0,
              message: "جاري بدء تنزيل الملفات...",
            };
            renderUpdatesModal();
            if (state.updatePollTimer) clearInterval(state.updatePollTimer);
            state.updatePollTimer = setInterval(async () => {
              try {
                const jr = await api(`/api/jobs/${res.job_id}`);
                state.updateJob = jr.job;
                if (jr.job.status === "done") {
                  clearInterval(state.updatePollTimer);
                  state.updatePollTimer = null;
                  state.stagedUpdate = jr.job.staged || null;
                  state.updateJob = null;
                  state.updatePlan = null;
                  updateReadyBadge(state.stagedUpdate);
                  toast("تم تنزيل التحديث ✓ — اضغط «تطبيق التحديث» لتفعيله فوراً.", "success");
                  renderUpdatesModal();
                } else if (jr.job.status === "error" || jr.job.status === "cancelled") {
                  clearInterval(state.updatePollTimer);
                  state.updatePollTimer = null;
                  toast(jr.job.error || "توقفت عملية التنزيل.", "error");
                  state.updateJob = null;
                  renderUpdatesModal();
                } else {
                  renderUpdatesModal();
                }
              } catch (err) {
                clearInterval(state.updatePollTimer);
                state.updatePollTimer = null;
                state.updateJob = null;
                toast(err.message || "تعذر متابعة حالة التنزيل.", "error");
                renderUpdatesModal();
              }
            }, 450);
          } catch (err) {
            toast(err.message, "error");
            applyBtn.disabled = false;
          }
        };
      }

      const cancelDlBtn = document.getElementById("upd-cancel-dl-btn");
      if (cancelDlBtn && state.updateJob?.id) {
        cancelDlBtn.onclick = async () => {
          await apiJson(`/api/jobs/${state.updateJob.id}/cancel`, "POST", {});
        };
      }

      document.querySelectorAll("[data-rollback-id]").forEach((btn) => {
        btn.onclick = () => {
          const bid = btn.dataset.rollbackId;
          confirmDialog(
            "التراجع للإصدار السابق",
            "هل تريد استعادة ملفات هذا الإصدار السابق مع الحفاظ التام على جميع مشاريعك؟",
            async () => {
              try {
                saveUiSnapshotBeforeUpdate();
                const rb = await apiJson("/api/updates/rollback", "POST", { backup_id: bid });
                openModal(`
                  <div class="modal-header"><h3 style="margin:0">جاري التراجع...</h3></div>
                  <p id="rb-wait-msg" style="color:var(--text-2)">جاري استعادة النسخة الاحتياطية وتحديث الصفحة...</p>
                `);
                waitForServerRestartAndReload(document.getElementById("rb-wait-msg"), rb?.old_boot_id, "");
              } catch (err) {
                toast(err.message, "error");
              }
            }
          );
        };
      });
    } else if (tab === "source") {
      const readSourcePayload = (clearToken = false) => {
        const tokInput = document.getElementById("src-token").value.trim();
        let tokenVal = "__KEEP__";
        if (clearToken) tokenVal = "";
        else if (tokInput) tokenVal = tokInput;
        else if (!src.has_token) tokenVal = "";
        return {
          repo: document.getElementById("src-repo").value.trim(),
          branch: document.getElementById("src-branch").value.trim() || "main",
          subfolder: document.getElementById("src-subfolder").value.trim() || "auto",
          token: tokenVal,
          check_on_startup: document.getElementById("src-startup-chk").checked,
        };
      };

      const clearTokBtn = document.getElementById("src-clear-token");
      if (clearTokBtn) {
        clearTokBtn.onclick = async () => {
          const res = await apiJson("/api/settings/global", "PUT", { update_source: readSourcePayload(true) });
          state.globalSettings = res;
          toast("تم مسح رمز الوصول.", "info");
          renderUpdatesModal();
        };
      }

      document.getElementById("src-test-btn").onclick = async () => {
        const btn = document.getElementById("src-test-btn");
        btn.disabled = true;
        btn.textContent = "جاري الاختبار...";
        try {
          const res = await apiJson("/api/updates/test-connection", "POST", readSourcePayload(false));
          state.updateTestResult = res;
        } catch (err) {
          state.updateTestResult = { ok: false, error: err.message };
        }
        renderUpdatesModal();
      };

      document.getElementById("src-save-btn").onclick = async () => {
        try {
          const res = await apiJson("/api/settings/global", "PUT", { update_source: readSourcePayload(false) });
          state.globalSettings = res;
          state.updateTestResult = null;
          toast("تم حفظ إعدادات مصدر التحديث.", "success");
          renderUpdatesModal();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    } else if (tab === "local") {
      const statusEl = document.getElementById("local-upd-status");
      const zipInput = document.getElementById("local-zip-input");
      zipInput.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const fd = new FormData();
        fd.append("file", file);
        statusEl.textContent = "جاري تجهيز الحزمة وفحص البصمات...";
        try {
          const res = await api("/api/updates/local-zip", { method: "POST", body: fd });
          state.stagedUpdate = res?.staged || null;
          state.updatePlan = null;
          state.updateModalTab = "updates";
          updateReadyBadge(state.stagedUpdate);
          toast("تم تجهيز التحديث ✓ — اضغط «تطبيق التحديث» لتفعيله فوراً.", "success");
          renderUpdatesModal();
        } catch (err) {
          statusEl.textContent = "";
          toast(err.message, "error");
        }
      };

      document.getElementById("local-folder-apply-btn").onclick = async () => {
        const path = document.getElementById("local-folder-path").value.trim();
        if (!path) {
          toast("يرجى إدخال مسار المجلد أولاً.", "warning");
          return;
        }
        statusEl.textContent = "جاري تجهيز الملفات من المجلد...";
        try {
          const res = await apiJson("/api/updates/local-folder", "POST", { path });
          state.stagedUpdate = res?.staged || null;
          state.updatePlan = null;
          state.updateModalTab = "updates";
          updateReadyBadge(state.stagedUpdate);
          toast("تم تجهيز التحديث ✓ — اضغط «تطبيق التحديث» لتفعيله فوراً.", "success");
          renderUpdatesModal();
        } catch (err) {
          statusEl.textContent = "";
          toast(err.message, "error");
        }
      };
    }
  }

  // ---------- Main Render Dispatcher ----------
  function render() {
    const outlet = document.getElementById("screen-outlet");
    if (!outlet) return;
    if (state.view === "home" || !state.project) renderHome(outlet);
    else if (state.view === "inputs") renderInputs(outlet);
    else if (state.view === "cuts") renderCuts(outlet);
    else if (state.view === "scenes") renderScenes(outlet);
    else if (state.view === "motion") renderMotion(outlet);
    else if (state.view === "motion_graphics") renderMotionGraphics(outlet);
    else if (state.view === "sfx") renderSfx(outlet);
    else if (state.view === "export") renderExport(outlet);
    else if (state.view === "review") renderReview(outlet);
  }

  // ---------- Boot ----------
  document.addEventListener("DOMContentLoaded", async () => {
    applyTheme(localStorage.getItem("autocut_theme") || "blue_night", false);

    document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
      btn.onclick = () => {
        localStorage.setItem("autocut_theme_explicit", "1");
        applyTheme(btn.dataset.themePick, true);
      };
    });

    const goHome = async () => {
      if (state.project) {
        const trEl = document.getElementById("translated-raw-text-input");
        const rawEl = document.getElementById("raw-text-input");
        const nameEl = document.getElementById("proj-name-input");
        const payload = {};
        if (nameEl && nameEl.value.trim() && nameEl.value.trim() !== state.project.name) {
          payload.name = nameEl.value.trim();
        }
        if (rawEl && rawEl.value !== state.project.raw_text) {
          payload.raw_text = rawEl.value;
        }
        if (trEl && trEl.value !== (state.project.translated_raw_text || "")) {
          payload.translated_raw_text = trEl.value;
        }
        if (Object.keys(payload).length) {
          try {
            await apiJson(`/api/projects/${state.project.id}`, "PATCH", payload);
          } catch {
            // non-blocking exit save
          }
        }
      }
      stopLiveMotionPreview();
      stopSfxPreview();
      state.project = null;
      state.transcript = null;
      state.view = "home";
      updateChrome();
      loadProjects();
    };
    document.getElementById("btn-go-home").onclick = goHome;
    const exitProjBtn = document.getElementById("btn-exit-project");
    if (exitProjBtn) exitProjBtn.onclick = goHome;

    document.getElementById("btn-open-settings").onclick = openSettingsModal;
    document.getElementById("btn-open-updates").onclick = () => openUpdatesModal("updates");
    document.getElementById("btn-update-badge").onclick = () => openUpdatesModal("updates");
    document.getElementById("btn-copy-report").onclick = copyProblemReport;

    const dismissUpdBtn = document.getElementById("btn-dismiss-update-result");
    if (dismissUpdBtn) {
      dismissUpdBtn.onclick = () => document.getElementById("update-result-banner")?.classList.add("hidden");
    }

    const openLog = async () => {
      try {
        const res = await apiJson("/api/system/open-path", "POST", { target: "log" });
        if (res.path) toast(`ملف السجل: ${res.path}`, "info");
      } catch (err) {
        toast(err.message, "error");
      }
    };
    document.getElementById("btn-open-log").onclick = openLog;
    document.getElementById("btn-banner-log").onclick = openLog;

    const pauseJobBtn = document.getElementById("btn-pause-job");
    if (pauseJobBtn) {
      pauseJobBtn.onclick = async () => {
        if (!state.activeJob?.id) return;
        const action = state.activeJob.paused ? "resume" : "pause";
        try {
          const res = await apiJson(`/api/jobs/${state.activeJob.id}/${action}`, "POST", {});
          state.activeJob.paused = res.paused;
          renderLiveBanner();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    }

    document.getElementById("btn-cancel-job").onclick = async () => {
      if (state.activeJob?.id) {
        await apiJson(`/api/jobs/${state.activeJob.id}/cancel`, "POST", {});
      }
    };

    document.querySelectorAll(".stepper-list .step-btn").forEach((btn) => {
      btn.onclick = () => {
        if (state.project) navigate(btn.dataset.stage);
      };
    });

    // ---------- PWA Install, Service Worker & Online/Offline Status ----------
    if ("serviceWorker" in navigator && location.protocol !== "file:") {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }

    const updateOnlineBadge = () => {
      const el = document.getElementById("offline-indicator");
      if (el) el.classList.toggle("hidden", navigator.onLine !== false);
    };
    window.addEventListener("online", updateOnlineBadge);
    window.addEventListener("offline", updateOnlineBadge);
    updateOnlineBadge();

    const installBtn = document.getElementById("btn-install-pwa");
    const isStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone === true;
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);

    if (installBtn && !isStandalone) {
      if (isIOS) installBtn.classList.remove("hidden");
      window.addEventListener("beforeinstallprompt", (e) => {
        e.preventDefault();
        state.deferredInstallPrompt = e;
        installBtn.classList.remove("hidden");
      });
      window.addEventListener("appinstalled", () => {
        state.deferredInstallPrompt = null;
        installBtn.classList.add("hidden");
        toast("تم تثبيت تطبيق AutoCut على جهازك بنجاح!", "success");
      });
      installBtn.onclick = async () => {
        if (state.deferredInstallPrompt) {
          state.deferredInstallPrompt.prompt();
          const { outcome } = await state.deferredInstallPrompt.userChoice;
          if (outcome === "accepted") {
            installBtn.classList.add("hidden");
          }
          state.deferredInstallPrompt = null;
        } else {
          openModal(`
            <div class="modal-header">
              <h3 style="margin:0;font-size:18px">تثبيت تطبيق AutoCut على جهازك</h3>
              <button class="btn btn-sm btn-ghost" id="pwa-close">✕</button>
            </div>
            <p style="color:var(--text-2);margin-top:0">لتثبيت التطبيق كتطبيق مستقل يعمل أوفلاين:</p>
            <ul class="update-list" style="color:var(--text)">
              <li>على كمبيوتر (Chrome / Edge): افتح قائمة المتصفح ⋮ ← <strong>Install AutoCut / تثبيت التطبيق</strong> (تأكد أنك تفتحه عبر <span class="mono">http://127.0.0.1:8000</span> وليس <span class="mono">file://</span>).</li>
              <li>على iPhone / iPad (Safari): اضغط أيقونة المشاركة ثم <strong>Add to Home Screen</strong>.</li>
            </ul>
          `);
          document.getElementById("pwa-close").onclick = closeModal;
        }
      };
    }

    await loadHealth();
    await loadProjects();
    try {
      const rawSnap = sessionStorage.getItem("autocut_post_update_ui");
      if (rawSnap) {
        sessionStorage.removeItem("autocut_post_update_ui");
        const snap = JSON.parse(rawSnap);
        if (snap?.projectId && state.projects.some((p) => p.id === snap.projectId)) {
          await openProject(snap.projectId);
          if (snap.motionCurrentSegId) state.motionCurrentSegId = snap.motionCurrentSegId;
          if (snap.view && snap.view !== "home") navigate(snap.view);
        }
      }
    } catch {
      // ignore snapshot restore errors
    }
    checkUpdatesOnStartup();
  });
})();
