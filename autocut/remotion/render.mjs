/**
 * AutoCut bundled Remotion CLI runner.
 * Usage:
 *   node render.mjs --probe
 *   node render.mjs --comp DateBadge --props props.json --output out.webm
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entryPoint = path.join(__dirname, "src", "index.ts");

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--probe") {
      out.probe = true;
    } else if (a.startsWith("--") && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function loadRemotion() {
  const bundler = await import("@remotion/bundler");
  const renderer = await import("@remotion/renderer");
  return { bundle: bundler.bundle, ...renderer };
}

async function getServeUrl(bundleFn) {
  const cacheDir = path.join(__dirname, ".bundle-cache");
  const srcFiles = [
    path.join(__dirname, "src", "index.ts"),
    path.join(__dirname, "src", "Root.tsx"),
    path.join(__dirname, "src", "DateBadge.tsx"),
  ];
  const latestSrcMtime = Math.max(
    ...srcFiles.map((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0))
  );
  const stampFile = path.join(cacheDir, ".stamp");
  if (fs.existsSync(cacheDir) && fs.existsSync(stampFile)) {
    const prevStamp = Number(fs.readFileSync(stampFile, "utf-8").trim() || "0");
    if (prevStamp >= latestSrcMtime && fs.existsSync(path.join(cacheDir, "index.html"))) {
      return cacheDir;
    }
  }
  emit({ type: "status", message: "تجهيز حزمة القوالب (مرة واحدة)..." });
  const outDir = await bundleFn({
    entryPoint,
    outDir: cacheDir,
    onProgress: (p) => {
      emit({ type: "progress", pct: Math.round(Math.max(0, Math.min(20, p * 0.2))) });
    },
  });
  try {
    fs.writeFileSync(stampFile, String(latestSrcMtime), "utf-8");
  } catch {}
  return outDir;
}

async function main() {
  const args = parseArgs(process.argv);
  const { bundle, selectComposition, renderMedia, renderStill } = await loadRemotion();

  if (args.probe) {
    const serveUrl = await getServeUrl(bundle);
    const comp = await selectComposition({
      serveUrl,
      id: "DateBadge",
      inputProps: { dateText: "1941", labelText: "اختبار", fps: 30, durationInFrames: 30, width: 640, height: 360 },
    });
    const tmpPng = path.join(__dirname, ".probe_frame.png");
    await renderStill({
      composition: comp,
      serveUrl,
      output: tmpPng,
      frame: 10,
      imageFormat: "png",
      inputProps: { dateText: "1941", labelText: "اختبار", fps: 30, durationInFrames: 30, width: 640, height: 360 },
    });
    const ok = fs.existsSync(tmpPng) && fs.statSync(tmpPng).size > 200;
    try { fs.unlinkSync(tmpPng); } catch {}
    if (!ok) {
      throw new Error("فشل إخراج إطار اختبار من Remotion.");
    }
    emit({ type: "probe_ok", ok: true });
    return;
  }

  const compId = args.comp || "DateBadge";
  const outputPath = args.output;
  if (!outputPath) {
    throw new Error("Missing --output path");
  }
  const props = args.props ? JSON.parse(fs.readFileSync(args.props, "utf-8")) : {};

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  const serveUrl = await getServeUrl(bundle);
  const composition = await selectComposition({
    serveUrl,
    id: compId,
    inputProps: props,
  });

  emit({ type: "status", message: "جاري تصيير طبقة الموشن الشفافة..." });
  await renderMedia({
    composition,
    serveUrl,
    codec: "vp9",
    imageFormat: "png",
    pixelFormat: "yuva420p",
    outputLocation: path.resolve(outputPath),
    inputProps: props,
    concurrency: 1,
    onProgress: ({ progress }) => {
      emit({ type: "progress", pct: Math.round(20 + Math.max(0, Math.min(1, progress)) * 78) });
    },
  });

  emit({ type: "done", ok: true, output: path.resolve(outputPath) });
}

main().catch((err) => {
  const msg = err && err.message ? String(err.message) : String(err);
  process.stderr.write(msg + "\n");
  emit({ type: "error", ok: false, error: msg });
  process.exit(1);
});
