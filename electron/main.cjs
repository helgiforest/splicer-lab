const { app, BrowserWindow, ipcMain, dialog, protocol, net, utilityProcess, shell } = require("electron");
const os = require("os");
const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
const { pathToFileURL } = require("url");

/* Explicit, not left to package.json field-resolution order: app.getName()
   (and everything derived from it — app.getPath('userData'), the macOS
   dock/notification identity) should say "Splicer Lab" deterministically,
   in both an unpackaged dev run and a real build, rather than depending on
   Electron reading productName vs. name correctly in every context. Must
   run before the very first app.getPath('userData') call below. Note: this
   does NOT rename what macOS shows in the top menu bar during an
   unpackaged `electron .` dev run — that specific label is read from the
   generic Electron.app bundle's own Info.plist, a known Electron dev-mode
   limitation with no code-level fix; only a real packaged build (`npm run
   dist:mac`, using this project's own productName/appId) shows "Splicer
   Lab" there. */
app.setName("Splicer Lab");

/* colorAdjust.mjs is ESM (see the file for why); cache the dynamic import
   so every bake doesn't re-import it */
let colorAdjustP = null;
function getColorAdjust() {
  if (!colorAdjustP) colorAdjustP = import(pathToFileURL(path.join(__dirname, "colorAdjust.mjs")).href);
  return colorAdjustP;
}

/* ---------------- parallel color worker pool ----------------
   Spreads full-res export color grading across worker threads via
   SharedArrayBuffer so the main process stays responsive and weak/multi-core
   CPUs finish 3-6× faster. Idle workers exit automatically after 30 s. */
const { Worker } = require("worker_threads");
const COLOR_WORKER_PATH = path.join(__dirname, "colorWorker.cjs");
const COLOR_POOL_MAX = Math.max(1, Math.min(8, (os.cpus() || []).length || 2));
let colorPool = [];
let colorIdleTimer = null;
let colorActiveJobs = 0;
let colorSeq = 0;

function ensureColorPool(count) {
  clearTimeout(colorIdleTimer);
  while (colorPool.length < count) {
    const w = new Worker(COLOR_WORKER_PATH);
    const pending = new Map();
    const failAll = (err) => {
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      colorPool = colorPool.filter((entry) => entry.w !== w);
    };
    w.on("message", (m) => {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m);
      else p.reject(new Error(m.error));
    });
    w.on("error", (err) => failAll(err));
    w.on("exit", (code) => {
      if (code !== 0 || pending.size > 0) failAll(new Error(`color worker exited (${code})`));
      else colorPool = colorPool.filter((entry) => entry.w !== w);
    });
    colorPool.push({ w, pending });
  }
  return colorPool;
}

function scheduleColorPoolCleanup() {
  if (colorActiveJobs > 0) return;
  clearTimeout(colorIdleTimer);
  colorIdleTimer = setTimeout(() => {
    if (colorActiveJobs > 0) return;
    for (const entry of colorPool) {
      if (entry.pending.size === 0) entry.w.terminate().catch(() => {});
    }
    colorPool = colorPool.filter((entry) => entry.pending.size > 0);
  }, 30000);
}

function runColorWorker(entry, msg) {
  return new Promise((resolve, reject) => {
    const id = ++colorSeq;
    entry.pending.set(id, { resolve, reject });
    entry.w.postMessage({ ...msg, id });
  });
}

async function applyAdjustParallel(rawBuf, width, height, channels, adjust, opts = {}) {
  const mod = await getColorAdjust();
  if (mod.isDefaultAdjust(adjust)) return rawBuf;
  const compiled = mod.compileAdjust(adjust);
  const pixels = width * height;
  // For tiny images, a single worker is faster than fanning out
  const numWorkers = pixels < 400_000 ? 1 : Math.min(COLOR_POOL_MAX, Math.max(1, Math.floor(height / 64)));
  colorActiveJobs++;
  const sab = new SharedArrayBuffer(rawBuf.byteLength);
  new Uint8Array(sab).set(rawBuf);
  try {
    let guides = null;
    if (mod.needsGuides(compiled)) {
      const gPool = ensureColorPool(1);
      const res = await runColorWorker(gPool[0], {
        op: "guides", sab, byteLength: rawBuf.byteLength, width, height, channels, opts,
      });
      guides = res.guides;
      compiled.airlight = guides.airlight;
    }
    const pool = ensureColorPool(numWorkers);
    const strip = Math.ceil(height / numWorkers);
    const tasks = [];
    for (let i = 0; i < numWorkers; i++) {
      const yStart = i * strip;
      const yEnd = Math.min(height, yStart + strip);
      if (yStart >= yEnd) break;
      tasks.push(runColorWorker(pool[i], {
        op: "rows", sab, byteLength: rawBuf.byteLength, width, height, channels, compiled, guides, yStart, yEnd,
      }));
    }
    await Promise.all(tasks);
    rawBuf.set(new Uint8Array(sab));
    return rawBuf;
  } finally {
    colorActiveJobs = Math.max(0, colorActiveJobs - 1);
    scheduleColorPoolCleanup();
  }
}

let maskToolP = null;
function getMaskTool() {
  if (!maskToolP) maskToolP = import(pathToFileURL(path.join(__dirname, "maskTool.mjs")).href);
  return maskToolP;
}

async function applyMasksParallel(rawBuf, width, height, channels, masks, crop, opts = {}) {
  const mMod = await getMaskTool();
  if (!mMod.hasActiveMasks(masks)) return rawBuf;
  const prepared = mMod.prepareMasks(masks, crop?.iw || width, crop?.ih || height, 512);
  if (!prepared.length) return rawBuf;
  const pixels = width * height;
  const numWorkers = pixels < 400_000 ? 1 : Math.min(COLOR_POOL_MAX, Math.max(1, Math.floor(height / 64)));
  colorActiveJobs++;
  const sab = new SharedArrayBuffer(rawBuf.byteLength);
  new Uint8Array(sab).set(rawBuf);
  const sharedPrepared = prepared.map((pm) => {
    let alphaSab = null;
    if (pm.alpha) {
      alphaSab = new SharedArrayBuffer(pm.alpha.byteLength);
      new Float32Array(alphaSab).set(pm.alpha);
    }
    return { mask: pm.mask, c: pm.c, needGuides: pm.needGuides, alphaSab, mw: pm.mw, mh: pm.mh };
  });
  try {
    let guides = null;
    if (prepared.some((pm) => pm.needGuides)) {
      const gPool = ensureColorPool(1);
      const res = await runColorWorker(gPool[0], {
        op: "guides", sab, byteLength: rawBuf.byteLength, width, height, channels, opts: { ...opts, maskOnly: true },
      });
      guides = res.guides;
    }
    const pool = ensureColorPool(numWorkers);
    const strip = Math.ceil(height / numWorkers);
    const tasks = [];
    for (let i = 0; i < numWorkers; i++) {
      const yStart = i * strip;
      const yEnd = Math.min(height, yStart + strip);
      if (yStart >= yEnd) break;
      tasks.push(runColorWorker(pool[i], {
        op: "maskRows", sab, byteLength: rawBuf.byteLength, width, height, channels,
        prepared: sharedPrepared, crop, guides, yStart, yEnd,
      }));
    }
    await Promise.all(tasks);
    rawBuf.set(new Uint8Array(sab));
    return rawBuf;
  } finally {
    colorActiveJobs = Math.max(0, colorActiveJobs - 1);
    scheduleColorPoolCleanup();
  }
}

/* redEyeTool.mjs — same ESM/dynamic-import rationale as colorAdjust.mjs */
let redEyeToolP = null;
function getRedEyeTool() {
  if (!redEyeToolP) redEyeToolP = import(pathToFileURL(path.join(__dirname, "redEyeTool.mjs")).href);
  return redEyeToolP;
}

/* ---------------- AI for Remove ----------------
   The networks (neuralFill.mjs) run in a utility process of their own
   (neuralWorker.cjs), forked on first use — an inference blocks its thread
   for up to seconds, which here in main would freeze every photo, tile and
   thumbnail request meanwhile. Opt-in: the renderer sends the user's choice
   ("off" | "fast" | "max", null = not asked yet = off) via ai-set-mode, and
   LaMa (the "max" model, 208 MB) is downloaded only when the user picks it. */
let aiMode = null;
const LAMA_MODEL = {
  url: "https://huggingface.co/Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx",
  size: 208044816,
  sha256: "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
};
const lamaUserPath = () => path.join(app.getPath("userData"), "models", "lama_fp32.onnx");
// a dev checkout may have it next to MI-GAN; never packaged (build.files)
const lamaDevPath = path.join(__dirname, "models", "lama_fp32.onnx");
const lamaReady = () => fs.existsSync(lamaUserPath()) || fs.existsSync(lamaDevPath);

let neuralProc = null;
let neuralSeq = 0;
const neuralCalls = new Map();
function neuralProcess() {
  if (neuralProc) return neuralProc;
  neuralProc = utilityProcess.fork(path.join(__dirname, "neuralWorker.cjs"), [], {
    serviceName: "Splicer Lab AI",
    env: { ...process.env, SPLICER_LAMA_PATH: lamaUserPath() },
  });
  neuralProc.on("message", (m) => {
    const call = neuralCalls.get(m.id);
    if (!call) return;
    neuralCalls.delete(m.id);
    if (m.ok) call.resolve(m.out); else call.reject(new Error(m.error));
  });
  neuralProc.on("exit", (code) => {
    neuralProc = null;
    for (const call of neuralCalls.values()) call.reject(new Error(`AI process exited (${code})`));
    neuralCalls.clear();
  });
  return neuralProc;
}
function callNeural(msg) {
  return new Promise((resolve, reject) => {
    const id = ++neuralSeq;
    neuralCalls.set(id, { resolve, reject });
    neuralProcess().postMessage({ ...msg, id });
  });
}

/* Disk cache for Remove fills — PatchMatch crops (from the renderer's
   worker) and network outputs — so reopening an edited photo, or zooming
   into it again, doesn't recompute strokes that were already filled. Keys
   are content keys (stroke geometry + crop + pixel hash, see removeTool's
   removeFill), so an entry can only ever match the exact same input. LRU
   by mtime, capped at FILL_CACHE_MAX_BYTES. */
const FILL_CACHE_VERSION = 1; // bump when a fill's output for the same input changes
const FILL_CACHE_MAX_BYTES = 1024 * 1024 * 1024;
const fillCacheDir = () => path.join(app.getPath("userData"), "fill-cache");
const fillCacheFile = (key) => path.join(fillCacheDir(), crypto.createHash("sha1").update(`${FILL_CACHE_VERSION}|${key}`).digest("hex") + ".bin");
async function fillCacheGet(key, len) {
  try {
    const file = fillCacheFile(key);
    const buf = await fsp.readFile(file);
    if (len && buf.length !== len) return null;
    const now = new Date();
    fsp.utimes(file, now, now).catch(() => {});
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  } catch {
    return null;
  }
}
let fillCachePuts = 0;
async function fillCachePut(key, bytes) {
  try {
    await fsp.mkdir(fillCacheDir(), { recursive: true });
    const file = fillCacheFile(key);
    await fsp.writeFile(file + ".tmp", bytes);
    await fsp.rename(file + ".tmp", file);
    if (fillCachePuts++ % 20 === 0) await pruneFillCache();
  } catch {}
}
async function pruneFillCache() {
  const dir = fillCacheDir();
  const files = [];
  for (const name of await fsp.readdir(dir)) {
    try { const st = await fsp.stat(path.join(dir, name)); files.push({ name, size: st.size, mtime: st.mtimeMs }); } catch {}
  }
  files.sort((a, b) => b.mtime - a.mtime);
  let total = 0;
  for (const f of files) {
    total += f.size;
    if (total > FILL_CACHE_MAX_BYTES) await fsp.rm(path.join(dir, f.name), { force: true });
  }
}

/* Permanent non-evicted store for finished user strokes (`userData/stroke-patches`).
   Unlike `fill-cache` (an LRU scratch cache for intermediate PatchMatch/ONNX crops),
   finished strokes here are NEVER pruned by LRU and are keyed strictly by
   `strokeCanonicalKey` (zero algorithm version tags), so already-edited photos
   preserve their exact pixels forever across app restarts and future updates. */
const zlib = require("zlib");
const { promisify } = require("util");
const deflateAsync = promisify(zlib.deflate);
const inflateAsync = promisify(zlib.inflate);
const strokePatchDir = () => path.join(app.getPath("userData"), "stroke-patches");
const strokePatchFile = (key) => path.join(strokePatchDir(), crypto.createHash("sha1").update(String(key)).digest("hex") + ".gz");
async function strokePatchGet(key) {
  try {
    const gz = await fsp.readFile(strokePatchFile(key));
    const raw = await inflateAsync(gz);
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.length);
  } catch {
    return null;
  }
}
async function strokePatchPut(key, bytes) {
  try {
    await fsp.mkdir(strokePatchDir(), { recursive: true });
    const file = strokePatchFile(key);
    const gz = await deflateAsync(Buffer.from(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength ?? bytes.length), { level: 3 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, gz);
    await fsp.rename(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/* One network fill (job: removeTool's neural job), through the disk cache. */
async function neuralInpaintCached(job) {
  const engine = job.engine === "lama" && !lamaReady() ? "migan" : job.engine;
  const cacheKey = job.key && `nn|${engine}|${job.w}x${job.h}|${job.key}`;
  if (cacheKey) {
    const hit = await fillCacheGet(cacheKey, job.w * job.h * 3);
    if (hit) return hit;
  }
  const out = await callNeural({ op: "inpaint", rgb: job.rgb, hole: job.hole, w: job.w, h: job.h, engine });
  if (cacheKey && out) await fillCachePut(cacheKey, out);
  return out;
}

/* LaMa, downloaded once into userData when the user picks "max": pinned
   upstream revision, SHA-256 checked, written to .part and renamed, so a
   cancelled or corrupt download never leaves a model that loads. Progress
   goes to the window as lama-download-progress. */
let lamaDownloadP = null;
function downloadLama(sender) {
  if (lamaReady()) return Promise.resolve(true);
  if (lamaDownloadP) return lamaDownloadP;
  lamaDownloadP = (async () => {
    const dest = lamaUserPath(), tmp = dest + ".part";
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    // Chromium's network stack first (system proxy settings), Node's as a
    // fallback where that one can't connect
    let res;
    try { res = await net.fetch(LAMA_MODEL.url); } catch { res = await fetch(LAMA_MODEL.url); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const hash = crypto.createHash("sha256");
    const out = fs.createWriteStream(tmp);
    let streamErr = null;
    out.on("error", (e) => { streamErr = e; });
    let received = 0, lastPct = -1;
    try {
      for await (const chunk of res.body) {
        if (streamErr) throw streamErr;
        hash.update(chunk);
        received += chunk.length;
        if (!out.write(chunk)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => { out.off("error", onErr); resolve(); };
            const onErr = (e) => { out.off("drain", onDrain); reject(e); };
            out.once("drain", onDrain);
            out.once("error", onErr);
          });
        }
        const pct = Math.floor((received / LAMA_MODEL.size) * 100);
        if (pct !== lastPct && !sender.isDestroyed()) { lastPct = pct; sender.send("lama-download-progress", { received, total: LAMA_MODEL.size }); }
      }
      await new Promise((r) => out.end(r));
      if (streamErr) throw streamErr;
      if (received !== LAMA_MODEL.size || hash.digest("hex") !== LAMA_MODEL.sha256) {
        throw new Error("the downloaded model failed its checksum");
      }
      await fsp.rename(tmp, dest);
      return true;
    } catch (err) {
      await new Promise((r) => out.end(r)).catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  })().finally(() => { lamaDownloadP = null; });
  return lamaDownloadP;
}

/* ---------------- file logging ----------------
   One plain-text file per day under userData/logs, so a bug report can
   include a log file instead of a DevTools screenshot. Covers main-process
   crashes here, plus renderer errors (including CSP violations, which
   don't throw — they only fire a securitypolicyviolation event) reported
   through the log-error IPC channel registered further down. */
function appendLog(line) {
  try {
    const dir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toISOString().slice(0, 10)}.log`);
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`);
  } catch {}
}
process.on("uncaughtException", (err) => appendLog(`[main] uncaughtException: ${err?.stack || err}`));
process.on("unhandledRejection", (reason) => appendLog(`[main] unhandledRejection: ${reason?.stack || reason}`));

/* one-time migration: userData lives at Application Support/<app name>, so
   any rename of the app would otherwise point every user at a fresh, empty
   folder — losing their library.json (watched folders, ratings, crops,
   presets) and forcing every RAW/HEIC file to reconvert. If the CURRENT
   folder has no library yet but an old-name one exists alongside it,
   adopt its contents instead of leaving them orphaned. Tries every prior
   name this app has ever resolved to, oldest first, stopping at the first
   one that actually has a library to adopt. */
function adoptOldUserData(oldName) {
  const newDir = app.getPath("userData");
  if (fs.existsSync(path.join(newDir, "library.json"))) return;
  const oldDir = path.join(path.dirname(newDir), oldName);
  if (!fs.existsSync(path.join(oldDir, "library.json"))) return;
  try {
    fs.mkdirSync(newDir, { recursive: true });
    for (const name of fs.readdirSync(oldDir)) {
      const dest = path.join(newDir, name);
      if (!fs.existsSync(dest)) fs.renameSync(path.join(oldDir, name), dest);
    }
  } catch {}
}
adoptOldUserData("Meridian"); // pre-Splicer name
// this file didn't call app.setName() before now, so Electron's own
// default (package.json's "name" field, NOT "productName") is what any
// existing dev install's userData folder actually used — adopt from there
// now that setName("Splicer Lab") above changes the resolved folder.
adoptOldUserData("splicer-lab");

const NATIVE_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;   // Chromium decodes these itself
const TIFF_RE = /\.(tif|tiff)$/i;
const HEIC_RE = /\.(heic|heif)$/i;
const RAW_RE = /\.(cr2|cr3|nef|nrw|arw|srf|sr2|orf|rw2|raf|dng|pef|srw|erf|kdc|3fr|mrw|x3f)$/i;
const IMG_RE = new RegExp(
  `(${NATIVE_RE.source}|${TIFF_RE.source}|${HEIC_RE.source}|${RAW_RE.source})`, "i"
);
const isImg = (name) => IMG_RE.test(name);
const libFile = () => path.join(app.getPath("userData"), "library.json");
const convCacheDir = () => path.join(app.getPath("userData"), "converted");
const thumbCacheDir = () => path.join(app.getPath("userData"), "thumbs");
const proxyCacheDir = () => path.join(app.getPath("userData"), "proxies");
const previewCacheDir = () => path.join(app.getPath("userData"), "previews");

/* single-photo export folder, remembered across restarts (not just within
   a session) so re-exporting the same photo later suggests an already-
   unique name instead of colliding and triggering the OS's native
   "replace?" prompt */
const exportStateFile = () => path.join(app.getPath("userData"), "export-state.json");
let lastExportDir = null;
try {
  const s = JSON.parse(fs.readFileSync(exportStateFile(), "utf8"));
  if (s && typeof s.lastExportDir === "string") lastExportDir = s.lastExportDir;
} catch {}
function setLastExportDir(dir) {
  lastExportDir = dir;
  try { fs.writeFileSync(exportStateFile(), JSON.stringify({ lastExportDir: dir })); } catch {}
}


/* Cache pruning helper: keeps on-disk cache folders bounded by total bytes
   using LRU (oldest mtime evicted first). */
const THUMB_CACHE_MAX = 250 * 1024 * 1024;
const PROXY_CACHE_MAX = 1500 * 1024 * 1024;
const CONV_CACHE_MAX = 1500 * 1024 * 1024;
const pruneInflight = new Set();
async function pruneDirLRU(dir, maxBytes) {
  if (pruneInflight.has(dir)) return;
  pruneInflight.add(dir);
  try {
    const entries = await fsp.readdir(dir);
    const files = [];
    for (const name of entries) {
      if (name.endsWith(".part") || name.endsWith(".tmp")) continue;
      try {
        const fp = path.join(dir, name);
        const st = await fsp.stat(fp);
        if (st.isFile()) files.push({ fp, size: st.size, mtime: st.mtimeMs });
      } catch {}
    }
    let total = 0;
    for (const f of files) total += f.size;
    if (total <= maxBytes) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const f of files) {
      if (total <= maxBytes * 0.85) break;
      await fsp.rm(f.fp, { force: true }).catch(() => {});
      total -= f.size;
    }
  } catch {}
  finally { pruneInflight.delete(dir); }
}

/* editor proxy: ~3200px working copy. The editor never touches the
   full-resolution original directly, so a 200-MP file pans and zooms
   exactly as fluidly as a 12-MP one; deep-zoom sharpness is restored
   by on-demand tiles (see render-tile). */
const proxyInflight = new Map();
const PROXY_LONG = 3200;
let proxyWrites = 0;
async function proxyFor(p) {
  const st = await fsp.stat(p);
  const pPrefix = needsConvert(p) ? "px2|" : "px|";
  const key = crypto.createHash("md5").update(`${pPrefix}${p}|${st.size}|${st.mtimeMs}`).digest("hex");
  await fsp.mkdir(proxyCacheDir(), { recursive: true });
  const out = path.join(proxyCacheDir(), key + ".jpg");
  if (fs.existsSync(out)) {
    const now = new Date();
    fsp.utimes(out, now, now).catch(() => {});
    return out;
  }
  if (proxyInflight.has(out)) return proxyInflight.get(out);
  const job = (async () => {
    const src = needsConvert(p) ? await convertOnce(p) : p;
    const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.part`;
    await hiPool.acquire();
    try {
      const sharp = require("sharp");
      await sharp(src, { limitInputPixels: false })
        .rotate()
        .toColourspace("srgb")
        .resize(PROXY_LONG, PROXY_LONG, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
        .withMetadata()
        .toFile(tmp);
      await fsp.rename(tmp, out);
      if (++proxyWrites % 25 === 0) pruneDirLRU(proxyCacheDir(), PROXY_CACHE_MAX);
      return out;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      hiPool.release();
    }
  })().finally(() => proxyInflight.delete(out));
  proxyInflight.set(out, job);
  return job;
}

/* small on-disk thumbnails so the library grid never loads 45-MP originals */
const thumbInflight = new Map();
let thumbWrites = 0;
async function thumbFor(p) {
  const st = await fsp.stat(p);
  const tPrefix = needsConvert(p) ? "t2|" : "t|";
  const key = crypto.createHash("md5").update(`${tPrefix}${p}|${st.size}|${st.mtimeMs}`).digest("hex");
  await fsp.mkdir(thumbCacheDir(), { recursive: true });
  const out = path.join(thumbCacheDir(), key + ".jpg");
  if (fs.existsSync(out)) {
    const now = new Date();
    fsp.utimes(out, now, now).catch(() => {});
    return out;
  }
  if (thumbInflight.has(out)) return thumbInflight.get(out);
  const job = (async () => {
    // Fast path 1: embedded EXIF thumbnail for large unrotated native JPEGs.
    if (st.size > 2 * 1024 * 1024 && NATIVE_RE.test(p)) {
      try {
        const exifr = require("exifr");
        const orient = await exifr.orientation(p).catch(() => 1);
        if (!orient || orient === 1) {
          const eb = await exifr.thumbnail(p);
          if (eb && eb.length > 8192) {
            const sharp = require("sharp");
            const meta = await sharp(eb).metadata();
            if (meta.width >= 320 || meta.height >= 320) {
              const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.part`;
              try {
                await sharp(eb)
                  .rotate()
                  .toColourspace("srgb")
                  .resize(512, 512, { fit: "inside", withoutEnlargement: true })
                  .jpeg({ quality: 80, mozjpeg: true })
                  .toFile(tmp);
                await fsp.rename(tmp, out);
              } finally {
                await fsp.rm(tmp, { force: true }).catch(() => {});
              }
              if (++thumbWrites % 80 === 0) pruneDirLRU(thumbCacheDir(), THUMB_CACHE_MAX);
              return out;
            }
          }
        }
      } catch {}
    }
    // Fast path 2: for RAW files, extract the camera's full-size embedded JPEG
    // via dcraw (~38ms) instead of full sips sensor demosaicing (~500ms) — ~8.5x
    // faster gallery scrolling with identical upright EXIF orientation.
    if (RAW_RE.test(p)) {
      try {
        const emb = await dcrawInWorker("thumb", p);
        if (emb && emb.length > 20 * 1024 && emb[0] === 0xff && emb[1] === 0xd8) {
          const sharp = require("sharp");
          const meta = await sharp(emb).metadata();
          if (meta.width >= 320 || meta.height >= 320) {
            const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.part`;
            await thumbPool.acquire();
            try {
              await sharp(emb)
                .rotate()
                .toColourspace("srgb")
                .resize(512, 512, { fit: "inside", withoutEnlargement: true })
                .jpeg({ quality: 80, mozjpeg: true })
                .toFile(tmp);
              await fsp.rename(tmp, out);
              if (++thumbWrites % 80 === 0) pruneDirLRU(thumbCacheDir(), THUMB_CACHE_MAX);
              return out;
            } finally {
              await fsp.rm(tmp, { force: true }).catch(() => {});
              thumbPool.release();
            }
          }
        }
      } catch {}
    }
    // convertOnce has its own queue slot — resolve it first to avoid
    // thumb jobs holding slots while waiting for conversion
    const src = needsConvert(p) ? await convertOnce(p) : p;
    const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.part`;
    await thumbPool.acquire();
    try {
      const sharp = require("sharp");
      await sharp(src, { limitInputPixels: false })
        .rotate()
        .toColourspace("srgb")
        .resize(512, 512, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 80, mozjpeg: true })
        .toFile(tmp);
      await fsp.rename(tmp, out);
      if (++thumbWrites % 80 === 0) pruneDirLRU(thumbCacheDir(), THUMB_CACHE_MAX);
      return out;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      thumbPool.release();
    }
  })().finally(() => thumbInflight.delete(out));
  thumbInflight.set(out, job);
  return job;
}

/* on-disk cache for the small edited (crop/color/stamp) preview JPEG the
   renderer already bakes for the library grid + filmstrip thumbnail
   (App.jsx's bakePreview). That bake itself stays in the renderer (canvas
   API, already correct, no reason to duplicate it in Node) — this just
   persists its output keyed the same way as thumbFor/proxyFor (original
   file's path+size+mtime), so a fresh app launch can show it immediately
   instead of every edited-but-not-yet-reopened photo falling back to its
   plain unedited thumbnail until the user reopens it. */
function previewCacheKey(p, st) {
  return crypto.createHash("md5").update(`pv2|${p}|${st.size}|${st.mtimeMs}`).digest("hex");
}

/* ---------------- TIFF / RAW / HEIC → displayable JPEG/PNG ----------------
   Chromium can't decode these, so the photo:// protocol converts them in
   the main process and caches the result on disk (keyed by path+size+mtime,
   so an edited-on-disk file re-converts automatically). Heavy decodes run
   through a small queue so a folder of RAWs doesn't eat all the RAM. */

const crypto = require("crypto");

/* dcraw worker (see raw-worker.cjs): keeps the main process responsive */
let rawWorker = null, rawSeq = 0, rawIdleTimer = null;
const rawPending = new Map();
function scheduleRawWorkerCleanup() {
  clearTimeout(rawIdleTimer);
  if (rawPending.size > 0 || !rawWorker) return;
  rawIdleTimer = setTimeout(() => {
    if (rawPending.size === 0 && rawWorker) {
      const w = rawWorker;
      rawWorker = null;
      w.terminate().catch(() => {});
    }
  }, 60000);
}
function dcrawInWorker(op, filePath) {
  clearTimeout(rawIdleTimer);
  if (!rawWorker) {
    const w = new Worker(path.join(__dirname, "raw-worker.cjs"));
    rawWorker = w;
    const failAll = (err) => {
      for (const pend of rawPending.values()) pend.reject(err);
      rawPending.clear();
      if (rawWorker === w) rawWorker = null;
    };
    w.on("message", (m) => {
      const pend = rawPending.get(m.id);
      if (!pend) return;
      rawPending.delete(m.id);
      m.error ? pend.reject(new Error(m.error)) : pend.resolve(m.data ? Buffer.from(m.data) : null);
      scheduleRawWorkerCleanup();
    });
    w.on("error", () => failAll(new Error("raw worker crashed")));
    w.on("exit", (code) => {
      if (code !== 0 || rawPending.size > 0) failAll(new Error(`raw worker exited (${code})`));
      else if (rawWorker === w) rawWorker = null;
    });
  }
  const id = ++rawSeq;
  return new Promise((resolve, reject) => {
    rawPending.set(id, { resolve, reject });
    rawWorker.postMessage({ id, op, path: filePath });
  });
}
const inflight = new Map(); // path -> Promise<convertedPath>
function makePool(limit) {
  let active = 0;
  const waiters = [];
  return {
    acquire: () => new Promise((res) => {
      if (active < limit) { active++; res(); }
      else waiters.push(res);
    }),
    release: () => {
      active--;
      const next = waiters.shift();
      if (next) { active++; next(); }
    },
  };
}
const hiPool = makePool(2);     // proxies + deep-zoom tiles
const thumbPool = makePool(4);  // grid thumbnails
const convPool = makePool(2);   // heavy RAW/TIFF/HEIC conversions
let convWrites = 0;

/* generic rescue: many RAWs (incl. CR3) carry a full-size JPEG preview;
   find the largest well-formed JPEG segment in the raw bytes */
function largestEmbeddedJpeg(buf) {
  let best = null;
  for (let i = 0; i < buf.length - 3; i++) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
      const end = buf.indexOf(Buffer.from([0xff, 0xd9]), i + 3);
      if (end > i) {
        const len = end + 2 - i;
        if (!best || len > best.len) best = { start: i, len };
        i = end + 1;
      }
    }
  }
  return best && best.len > 50 * 1024 ? buf.subarray(best.start, best.start + best.len) : null;
}

/* macOS native CoreImage/ImageIO helper (`sips`): decodes full-res RAW
   (NEF, CR2, CR3, ARW, DNG, RAF, ORF, RW2, PEF, SRW, 3FR), HEIC/HEIF, and
   exotic TIFFs with Apple's camera profiles & zero main-process blocking. */
const IS_MAC = process.platform === "darwin";
function sipsConvert(src, out, format = "jpeg", quality = 97) {
  const { execFile } = require("child_process");
  const args = format === "tiff"
    ? ["-s", "format", "tiff", src, "--out", out]
    : ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), src, "--out", out];
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/sips", args, { timeout: 45000 }, (err) => (err ? reject(err) : resolve(out)));
  });
}
function sipsDims(src) {
  const { execFile } = require("child_process");
  return new Promise((resolve) => {
    execFile("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", src], { timeout: 10000, encoding: "utf8" }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const wm = stdout.match(/pixelWidth:\s*(\d+)/);
      const hm = stdout.match(/pixelHeight:\s*(\d+)/);
      const w = wm ? parseInt(wm[1], 10) : 0;
      const h = hm ? parseInt(hm[1], 10) : 0;
      resolve(w > 0 && h > 0 ? { w, h } : null);
    });
  });
}

async function normalizeToUprightJpeg(input, outPath, quality = 97) {
  const sharp = require("sharp");
  const tmpOut = outPath + ".part";
  try {
    await sharp(input, { limitInputPixels: false })
      .rotate()
      .toColourspace("srgb")
      .jpeg({ quality, chromaSubsampling: "4:4:4" })
      .withMetadata()
      .toFile(tmpOut);
    await fsp.rename(tmpOut, outPath);
  } finally {
    await fsp.rm(tmpOut, { force: true }).catch(() => {});
  }
}

async function convertToDisplayable(p) {
  const st = await fsp.stat(p);
  const key = crypto.createHash("md5").update(`conv2|${p}|${st.size}|${st.mtimeMs}`).digest("hex");
  await fsp.mkdir(convCacheDir(), { recursive: true });
  const jpgPath = path.join(convCacheDir(), key + ".jpg");
  const pngPath = path.join(convCacheDir(), key + ".png");
  if (fs.existsSync(jpgPath)) return jpgPath;
  if (fs.existsSync(pngPath)) return pngPath;

  await convPool.acquire();
  const sipsTmp = jpgPath + ".sips.jpg";
  try {
    if (fs.existsSync(jpgPath)) return jpgPath;
    if (fs.existsSync(pngPath)) return pngPath;

    if (HEIC_RE.test(p)) {
      if (IS_MAC) {
        try {
          await sipsConvert(p, sipsTmp, "jpeg", 96);
          await normalizeToUprightJpeg(sipsTmp, jpgPath, 96);
          if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
          return jpgPath;
        } catch {}
      }
      const buf = await fsp.readFile(p);
      const heicConvert = require("heic-convert");
      const out = await heicConvert({ buffer: buf, format: "JPEG", quality: 0.94 });
      await normalizeToUprightJpeg(Buffer.from(out), jpgPath, 96);
      if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
      return jpgPath;
    }

    if (TIFF_RE.test(p)) {
      const sharp = require("sharp");
      try {
        const buf = await fsp.readFile(p);
        const meta = await sharp(buf, { limitInputPixels: false }).metadata();
        if (meta.hasAlpha) {
          const tmpPng = pngPath + ".part";
          try {
            await sharp(buf, { limitInputPixels: false }).rotate().toColourspace("srgb").png().withMetadata().toFile(tmpPng);
            await fsp.rename(tmpPng, pngPath);
          } finally {
            await fsp.rm(tmpPng, { force: true }).catch(() => {});
          }
          if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
          return pngPath;
        }
        await normalizeToUprightJpeg(buf, jpgPath, 97);
        if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
        return jpgPath;
      } catch (err) {
        if (IS_MAC) {
          await sipsConvert(p, sipsTmp, "jpeg", 97);
          await normalizeToUprightJpeg(sipsTmp, jpgPath, 97);
          if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
          return jpgPath;
        }
        throw err;
      }
    }

    if (RAW_RE.test(p)) {
      // 1) macOS CoreImage/ImageIO: full sensor resolution, accurate camera profiles,
      //    supports NEF, CR2, CR3, ARW, DNG, RAF, ORF, RW2, PEF, SRW, 3FR
      if (IS_MAC) {
        try {
          await sipsConvert(p, sipsTmp, "jpeg", 97);
          await normalizeToUprightJpeg(sipsTmp, jpgPath, 97);
          if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
          return jpgPath;
        } catch (err) {
          appendLog(`[raw] sips failed for ${path.basename(p)}: ${err?.message || err}`);
        }
      }
      // 2) Fallback: full-size embedded preview via dcraw (normalized upright sRGB)
      try {
        const thumb = await dcrawInWorker("thumb", p);
        if (thumb && thumb.length > 20 * 1024 && thumb[0] === 0xff && thumb[1] === 0xd8) {
          await normalizeToUprightJpeg(thumb, jpgPath, 97);
          if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
          return jpgPath;
        }
      } catch {}
      // 3) Fallback: full-resolution dcraw AHD TIFF development (setHighlightMode fixed)
      try {
        const tiff = await dcrawInWorker("tiff", p);
        if (tiff && tiff.length) {
          await normalizeToUprightJpeg(tiff, jpgPath, 97);
          if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
          return jpgPath;
        }
      } catch {}
      // 4) Last resort (exotic RAWs): largest embedded JPEG segment
      const buf = await fsp.readFile(p);
      const jpeg = largestEmbeddedJpeg(buf);
      if (jpeg) {
        await normalizeToUprightJpeg(jpeg, jpgPath, 97);
        if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
        return jpgPath;
      }
      throw new Error("raw decode failed");
    }

    throw new Error("unsupported format");
  } finally {
    await fsp.rm(sipsTmp, { force: true }).catch(() => {});
    convPool.release();
  }
}

function convertOnce(p) {
  if (inflight.has(p)) return inflight.get(p);
  const job = convertToDisplayable(p).finally(() => inflight.delete(p));
  inflight.set(p, job);
  return job;
}

/* Full sensor 16-bit RAW development for export: uses macOS CoreImage TIFF
   (full sensor resolution, exact orientation/color parity with Editor) when
   available, otherwise full-resolution dcraw AHD TIFF. Falls back to
   convertOnce() for exotic formats. */
const rawExportInflight = new Map();
async function convertRawForExport(p) {
  if (!RAW_RE.test(p)) return needsConvert(p) ? convertOnce(p) : p;
  if (rawExportInflight.has(p)) return rawExportInflight.get(p);
  const job = (async () => {
    try {
      const st = await fsp.stat(p);
      const key = crypto.createHash("md5").update(`raw-v2|${p}|${st.size}|${st.mtimeMs}`).digest("hex");
      await fsp.mkdir(convCacheDir(), { recursive: true });
      const tifPath = path.join(convCacheDir(), key + ".tif");
      if (fs.existsSync(tifPath)) return tifPath;
      await convPool.acquire();
      const tmpTif = tifPath + ".part";
      try {
        if (fs.existsSync(tifPath)) return tifPath;
        if (IS_MAC) {
          try {
            await sipsConvert(p, tmpTif, "tiff");
            await fsp.rename(tmpTif, tifPath);
            if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
            return tifPath;
          } catch (err) {
            await fsp.rm(tmpTif, { force: true }).catch(() => {});
            appendLog(`[raw-export] sips TIFF failed for ${path.basename(p)}: ${err?.message || err}`);
          }
        }
        const tiff = await dcrawInWorker("tiff", p);
        if (tiff && tiff.length > 1024) {
          await fsp.writeFile(tmpTif, tiff);
          await fsp.rename(tmpTif, tifPath);
          if (++convWrites % 20 === 0) pruneDirLRU(convCacheDir(), CONV_CACHE_MAX);
          return tifPath;
        }
      } finally {
        await fsp.rm(tmpTif, { force: true }).catch(() => {});
        convPool.release();
      }
    } catch {}
    return convertOnce(p);
  })().finally(() => rawExportInflight.delete(p));
  rawExportInflight.set(p, job);
  return job;
}

let mainWindow = null;

/* Custom protocol so the renderer can display photos straight from disk */
protocol.registerSchemesAsPrivileged([
  {
    scheme: "photo",
    privileges: { secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);

async function readDimsBatch(records) {
  let sharp = null;
  let exifr = null;
  try { sharp = require("sharp"); } catch { return records; }
  try { exifr = require("exifr"); } catch {}
  const BATCH = 12;
  for (let i = 0; i < records.length; i += BATCH) {
    const slice = records.slice(i, i + BATCH);
    await Promise.all(slice.map(async (r) => {
      if (r.w > 0 && r.h > 0) return;
      try {
        // RAW / HEIC: never trust sharp(rawPath).metadata() — on TIFF-based RAW
        // files (NEF, CR2, ARW, DNG) it returns the tiny 160x120 IFD0 thumbnail!
        if (RAW_RE.test(r.path) || HEIC_RE.test(r.path)) {
          if (IS_MAC) {
            const d = await sipsDims(r.path);
            if (d && Math.max(d.w, d.h) >= 400) {
              const orient = exifr ? await exifr.orientation(r.path).catch(() => 1) : 1;
              const swapped = orient >= 5 && orient <= 8;
              r.w = swapped ? d.h : d.w;
              r.h = swapped ? d.w : d.h;
              return;
            }
          }
          const conv = await convertOnce(r.path);
          const cm = await sharp(conv, { limitInputPixels: false }).metadata();
          if (cm && cm.width > 0 && cm.height > 0) {
            const orient = cm.orientation || 1;
            const swapped = orient >= 5 && orient <= 8;
            r.w = swapped ? cm.height : cm.width;
            r.h = swapped ? cm.width : cm.height;
          }
          return;
        }
        const meta = await sharp(r.path, { limitInputPixels: false }).metadata();
        if (meta && meta.width > 0 && meta.height > 0) {
          const orient = meta.orientation || 1;
          const swapped = orient >= 5 && orient <= 8;
          r.w = swapped ? meta.height : meta.width;
          r.h = swapped ? meta.width : meta.height;
        }
      } catch {
        // Fallback via conversion for exotic TIFFs / non-standard files
        if (needsConvert(r.path)) {
          try {
            const conv = await convertOnce(r.path);
            const cm = await sharp(conv, { limitInputPixels: false }).metadata();
            if (cm && cm.width > 0 && cm.height > 0) {
              const orient = cm.orientation || 1;
              const swapped = orient >= 5 && orient <= 8;
              r.w = swapped ? cm.height : cm.width;
              r.h = swapped ? cm.width : cm.height;
            }
          } catch {}
        }
      }
    }));
  }
  return records;
}

async function scanDir(dir, folderLabel, out) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return; // no permission for a subfolder — skip it
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await scanDir(full, `${folderLabel}/${e.name}`, out);
    } else if (e.isFile() && isImg(e.name)) {
      let size = 0, mtime = 0;
      try {
        const st = await fsp.stat(full);
        size = st.size; mtime = st.mtimeMs;
      } catch {}
      out.push({ path: full, name: e.name, folder: folderLabel, size, mtime });
    }
  }
}

/* ---------------- folder watching ---------------- */

const watchers = new Map();   // root -> { watcher, timer, poll }
const RECURSIVE_OK = process.platform !== "linux";

async function rescanAndNotify(root) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const records = [];
  await scanDir(root, path.basename(root), records);
  await readDimsBatch(records);
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send("folder-scan", { root, records });
}

function scheduleScan(root) {
  const entry = watchers.get(root);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => rescanAndNotify(root), 1200);
}

function watchRoot(root) {
  if (watchers.has(root) || !fs.existsSync(root)) return;
  const entry = { watcher: null, timer: null, poll: null };
  try {
    entry.watcher = fs.watch(root, { recursive: RECURSIVE_OK }, () => scheduleScan(root));
    entry.watcher.on("error", () => {});
  } catch {
    /* watching unavailable — polling below still covers it */
  }
  // Linux fs.watch is not recursive; poll as a safety net
  if (!RECURSIVE_OK) {
    entry.poll = setInterval(() => rescanAndNotify(root), 15000);
  }
  watchers.set(root, entry);
}

function unwatchRoot(root) {
  const entry = watchers.get(root);
  if (!entry) return;
  clearTimeout(entry.timer);
  if (entry.poll) clearInterval(entry.poll);
  try { entry.watcher?.close(); } catch {}
  watchers.delete(root);
}

/* ---------------- path allowlist ----------------
   The renderer is trusted (contextIsolation + a narrow contextBridge API,
   no remote content ever loads), but the photo:// protocol and the IPC
   handlers below take a raw path and read/convert whatever's there. This
   allowlist keeps that scoped to files the app actually knows about —
   watched folders, plus individually-imported files that aren't under
   one — so a compromised renderer (e.g. a supply-chain-poisoned
   dependency) can't use them as a generic arbitrary-file-read primitive. */
const allowedFiles = new Set();
function isAllowedPath(p) {
  if (allowedFiles.has(p)) return true;
  for (const root of watchers.keys()) {
    const rel = path.relative(root, p);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return true;
  }
  return false;
}

/* ---------------- window ---------------- */

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1300,
    height: 840,
    minWidth: 940,
    minHeight: 620,
    backgroundColor: "#0C0C0C",
    title: "Splicer Lab",
    icon: path.join(__dirname, "..", "build", "icon.png"),
    autoHideMenuBar: true,
    ...(process.platform === "darwin" ? {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 16, y: 15 },
    } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));

  // the app never links out; block any navigation/new-window attempt
  // (e.g. from a stray target="_blank") instead of letting it hijack
  // the window or spawn an unsandboxed popup
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (e) => e.preventDefault());

  // Catch changes that happened while the app was in the background
  mainWindow.on("focus", () => {
    for (const root of watchers.keys()) scheduleScan(root);
  });
}

app.whenReady().then(() => {
  appendLog(`[main] app ready, version ${app.getVersion()}, platform ${process.platform}`);

  protocol.handle("photo", async (request) => {
    const rest = request.url.replace(/^photo:\/\//, "");
    const [encPath, query] = rest.split("?");
    const p = decodeURIComponent(encPath);
    if (!isAllowedPath(p)) return new Response("not found", { status: 404 });
    try {
      if (query && query.includes("thumb")) {
        const t = await thumbFor(p);
        return net.fetch(pathToFileURL(t).toString());
      }
      if (query && query.includes("proxy")) {
        const pr = await proxyFor(p);
        return net.fetch(pathToFileURL(pr).toString());
      }
      if (query && query.includes("preview")) {
        // unlike thumb/proxy, never generate one here — this only ever
        // serves a preview a past editing session already baked and saved
        // via cache-edit-preview below; if none exists, the caller (load-
        // library) simply doesn't set previewUrl and the UI falls back to
        // the plain thumbnail.
        const st = await fsp.stat(p);
        const cached = path.join(previewCacheDir(), previewCacheKey(p, st) + ".jpg");
        if (fs.existsSync(cached)) return net.fetch(pathToFileURL(cached).toString());
        return new Response("no cached preview", { status: 404 });
      }
      if (NATIVE_RE.test(p)) return net.fetch(pathToFileURL(p).toString());
      const converted = await convertOnce(p);
      return net.fetch(pathToFileURL(converted).toString());
    } catch {
      // thumbnail failed (e.g. exotic format) — fall back to the original
      try {
        if (NATIVE_RE.test(p)) return net.fetch(pathToFileURL(p).toString());
      } catch {}
      return new Response("decode failed", { status: 415 });
    }
  });

  if (process.platform === "darwin" && !app.isPackaged) {
    // packaged builds get the Dock icon from the .icns bundle automatically;
    // an unpackaged `npm start` run needs it set explicitly to match.
    // build/ isn't in the electron-builder "files" list, so this path
    // doesn't exist in packaged builds — gate on isPackaged or this throws
    // before createWindow() runs and the app silently never shows a window.
    app.dock.setIcon(path.join(__dirname, "..", "build", "icon.png"));
  }
  createWindow();
  // Quietly check GitHub Releases for OTA updates shortly after launch
  if (app.isPackaged) setTimeout(() => { checkForUpdates(); }, 2000);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  clearTimeout(colorIdleTimer);
  clearTimeout(rawIdleTimer);
  clearTimeout(bakeIdleTimer);
  for (const root of [...watchers.keys()]) unwatchRoot(root);
  for (const entry of colorPool) entry.w.terminate().catch(() => {});
  colorPool = [];
  if (rawWorker) { rawWorker.terminate().catch(() => {}); rawWorker = null; }
  if (neuralProc) { try { neuralProc.kill(); } catch {} neuralProc = null; }
});

/* ---------------- IPC: importing ---------------- */

/* One dialog, either kind of pick: macOS lets the user select files AND
   folders side by side (openFile + openDirectory combined); the renderer
   feeds whatever comes back into import-paths below, which already knows
   how to sort files from folders (same code path as drag-and-drop). */
ipcMain.handle("pick-files-or-folder", async () => {
  const res = await dialog.showOpenDialog({
    title: "Import photos or a folder",
    properties: ["openFile", "openDirectory", "multiSelections"],
    filters: [{
      name: "Images",
      extensions: [
        "jpg", "jpeg", "png", "webp", "gif", "avif", "bmp",
        "tif", "tiff", "heic", "heif",
        "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2",
        "raf", "dng", "pef", "srw", "erf", "kdc", "3fr", "mrw", "x3f",
      ],
    }],
  });
  if (res.canceled) return [];
  return res.filePaths;
});

/* Rescan every watched folder now — the renderer asks once its library has
   loaded, so changes made while the app was closed show up at launch
   (fs.watch only reports changes while running, and the window's first
   "focus" can arrive before the renderer is listening, or not at all) */
ipcMain.handle("rescan-roots", () => {
  for (const root of watchers.keys()) scheduleScan(root);
  return [...watchers.keys()];
});

/* Turn syncing on for a set of existing folder roots (e.g. folders that
   were imported before watching existed, or re-enabling from the sidebar) */
ipcMain.handle("watch-roots", (_e, roots) => {
  for (const r of roots || []) watchRoot(r);
  return [...watchers.keys()];
});

/* Dropped items: mix of files and folders (absolute paths from the renderer) */
ipcMain.handle("import-paths", async (_e, paths) => {
  const records = [];
  const roots = [];
  for (const p of paths || []) {
    try {
      const st = await fsp.stat(p);
      if (st.isDirectory()) {
        await scanDir(p, path.basename(p), records);
        watchRoot(p);
        roots.push(p);
      } else if (st.isFile() && isImg(p)) {
        allowedFiles.add(p);
        records.push({ path: p, name: path.basename(p), folder: "", size: st.size, mtime: st.mtimeMs });
      }
    } catch {
      /* skip unreadable */
    }
  }
  await readDimsBatch(records);
  return { records, roots };
});

ipcMain.handle("unwatch-root", (_e, root) => {
  unwatchRoot(root);
  return true;
});

/* ---------------- IPC: persistent library ---------------- */

ipcMain.handle("load-library", async () => {
  try {
    const raw = await fsp.readFile(libFile(), "utf8");
    const parsed = JSON.parse(raw);
    // legacy format was a plain array of items
    const items = Array.isArray(parsed) ? parsed : parsed.items || [];
    const savedRoots = Array.isArray(parsed) ? [] : parsed.watchedRoots || [];
    const alive = [];
    let missing = 0;
    const BATCH = 64;
    for (let i = 0; i < items.length; i += BATCH) {
      const slice = items.slice(i, i + BATCH);
      const checked = await Promise.all(slice.map(async (it) => {
        if (!it || !it.path) return null;
        try {
          const st = await fsp.stat(it.path);
          it.sizeBytes = st.size;      // always refresh: the file may have
          it.size = st.size;           // been replaced on disk since import
          it.mtime = st.mtimeMs;
          delete it.previewUrl;        // blob/data: URL from a past session — dead on arrival
          if (it.edits) {
            try {
              const key = previewCacheKey(it.path, st);
              const cached = path.join(previewCacheDir(), key + ".jpg");
              const cst = await fsp.stat(cached);
              it.previewUrl = `photo://${encodeURIComponent(it.path)}?preview&k=${key}&v=${cst.mtimeMs}`;
            } catch {}
          }
          allowedFiles.add(it.path);
          return it;
        } catch {
          return null;
        }
      }));
      for (const it of checked) {
        if (it) alive.push(it);
        else missing++;
      }
    }
    // Auto-repair stale RAW/HEIC/TIFF records whose dims came from IFD0 tiny thumbnails
    // (e.g. Nikon NEF 160x120 instead of true 4256x2832 / 2832x4256 sensor dims).
    const needRepair = alive.filter((it) =>
      needsConvert(it.path) && (!it.w || !it.h || (RAW_RE.test(it.path) && Math.max(it.w || 0, it.h || 0) < 1000))
    );
    if (needRepair.length) {
      const snap = needRepair.map((it) => ({ it, oldW: it.w || 0, oldH: it.h || 0 }));
      for (const s of snap) { s.it.w = 0; s.it.h = 0; }
      await readDimsBatch(needRepair);
      let repaired = 0;
      for (const { it, oldW, oldH } of snap) {
        if (it.w > 0 && it.h > 0 && (it.w !== oldW || it.h !== oldH)) {
          repaired++;
          if (it.edits && oldW > 0 && oldH > 0) {
            const sx = it.w / oldW, sy = it.h / oldH;
            const rs = Math.min(sx, sy);
            it.edits = {
              ...it.edits,
              qcx: (it.edits.qcx || 0) * sx,
              qcy: (it.edits.qcy || 0) * sy,
              cw: Math.min(it.w, (it.edits.cw || oldW) * sx),
              ch: Math.min(it.h, (it.edits.ch || oldH) * sy),
              ...(Array.isArray(it.edits.stamp) ? {
                stamp: it.edits.stamp.map((st) => ({
                  ...st,
                  radius: (st.radius || 10) * rs,
                  dx: (st.dx || 0) * sx,
                  dy: (st.dy || 0) * sy,
                  points: (st.points || []).map((pt) => ({ x: pt.x * sx, y: pt.y * sy })),
                })),
              } : null),
              ...(Array.isArray(it.edits.redeye) ? {
                redeye: it.edits.redeye.map((re) => ({ ...re, x: re.x * sx, y: re.y * sy, sx: re.sx * sx, sy: re.sy * sy })),
              } : null),
            };
          }
          delete it.previewUrl;
        } else if (!it.w || !it.h) {
          it.w = oldW;
          it.h = oldH;
        }
      }
      if (repaired > 0) appendLog(`[main] auto-repaired dimensions for ${repaired} RAW/HEIC/TIFF file(s)`);
    }
    for (const root of savedRoots) watchRoot(root);
    const settings = Array.isArray(parsed) ? {} : parsed.settings || {};
    return { items: alive, missing, watchedRoots: [...watchers.keys()], settings };
  } catch {
    return { items: [], missing: 0, watchedRoots: [], settings: {} };
  }
});

let saveQueue = Promise.resolve(true);
ipcMain.handle("save-library", (_e, items, settings) => {
  const payload = JSON.stringify({ items, watchedRoots: [...watchers.keys()], settings: settings || {} });
  const target = libFile();
  const tmp = target + ".tmp";
  saveQueue = saveQueue.then(async () => {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(tmp, payload, "utf8");
      await fsp.rename(tmp, target);
      return true;
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return false;
    }
  });
  return saveQueue;
});

/* persist App.jsx's bakePreview() output (a data:image/jpeg;base64,... URL)
   to disk, keyed like thumbFor/proxyFor — see previewCacheKey above. Called
   fire-and-forget every time the renderer computes a fresh preview, so
   load-library can serve it back on the next launch without recomputing
   anything. dataUrl === null means edits were cleared — drop the stale
   cached file rather than leave an orphaned one behind. */
ipcMain.handle("cache-edit-preview", async (_e, filePath, dataUrl) => {
  try {
    const st = await fsp.stat(filePath);
    const out = path.join(previewCacheDir(), previewCacheKey(filePath, st) + ".jpg");
    if (!dataUrl) {
      await fsp.unlink(out).catch(() => {});
      return true;
    }
    const m = /^data:image\/jpeg;base64,(.+)$/.exec(dataUrl);
    if (!m) return false;
    await fsp.mkdir(previewCacheDir(), { recursive: true });
    await fsp.writeFile(out, Buffer.from(m[1], "base64"));
    return true;
  } catch {
    return false;
  }
});

/* ---------------- IPC: export to disk ---------------- */

/* --------------------------------------------------------------
   Export engine v2 — sharp + MozJPEG.
   The final encode no longer uses the browser's canvas codec:
   sharp applies the crop/rotation losslessly on raw pixels and
   encodes with MozJPEG (best quality-per-byte JPEG encoder in
   production use) or high-effort WebP. Quality is binary-searched
   natively, which is much faster than canvas re-encodes.
   -------------------------------------------------------------- */

const clampN = (v, a, b) => Math.min(b, Math.max(a, v));
const needsConvert = (p) => TIFF_RE.test(p) || HEIC_RE.test(p) || RAW_RE.test(p);

/* bake one photo (with its non-destructive edits) to raw RGB at the
   requested output scale or longEdge; returns { data, info } */
async function bakeRaw(item, scalePct, longEdge = 0) {
  const sharp = require("sharp");
  const src = RAW_RE.test(item.path)
    ? await convertRawForExport(item.path)
    : needsConvert(item.path)
      ? await convertOnce(item.path)
      : item.path;
  // stage 1: decode + EXIF auto-orient + guarantee sRGB (>=3 channels, fixes 1-ch grayscale scans)
  let oriented = await sharp(src, { limitInputPixels: false })
    .rotate()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const origW = oriented.info.width, origH = oriented.info.height;
  const origDiag = Math.hypot(origW, origH);
  const e = item.edits;
  const stampData = e && (e.stamp || e.heal);
  if (stampData && stampData.length) {
    const { data, info } = oriented;
    const out = await callNeural({
      op: "bakeStamp", data, width: info.width, height: info.height, channels: info.channels,
      stamp: stampData, mode: aiMode, lamaReady: lamaReady(), patchDir: strokePatchDir(),
    });
    data.set(out);
  }
  if (e && e.redeye && e.redeye.length) {
    const { applyRedEyeToRGBBuffer } = await getRedEyeTool();
    applyRedEyeToRGBBuffer(oriented.data, oriented.info.width, oriented.info.height, oriented.info.channels, e.redeye);
  }
  let base = oriented;
  let cw = base.info.width, ch = base.info.height, cx = cw / 2, cy = ch / 2;
  if (e) {
    const theta = Number.isFinite(e.theta) ? e.theta : 0;
    const qcx = Number.isFinite(e.qcx) ? e.qcx : 0;
    const qcy = Number.isFinite(e.qcy) ? e.qcy : 0;
    if (Math.abs(theta) > 0.01) {
      base = await sharp(oriented.data, {
        raw: { width: oriented.info.width, height: oriented.info.height, channels: oriented.info.channels },
        limitInputPixels: false,
      })
        .rotate(theta, { background: { r: 0, g: 0, b: 0 } })
        .raw()
        .toBuffer({ resolveWithObject: true });
      oriented = null; // free unrotated buffer before cropping/resizing
    }
    const t = (theta * Math.PI) / 180;
    cx = base.info.width / 2 + (qcx * Math.cos(t) - qcy * Math.sin(t));
    cy = base.info.height / 2 + (qcx * Math.sin(t) + qcy * Math.cos(t));
    cw = Number.isFinite(e.cw) ? Math.round(e.cw) : base.info.width;
    ch = Number.isFinite(e.ch) ? Math.round(e.ch) : base.info.height;
  }
  let left = Math.round(cx - cw / 2), top = Math.round(cy - ch / 2);
  cw = clampN(cw, 1, base.info.width);
  ch = clampN(ch, 1, base.info.height);
  left = clampN(left, 0, base.info.width - cw);
  top = clampN(top, 0, base.info.height - ch);
  let pipe = sharp(base.data, {
    raw: { width: base.info.width, height: base.info.height, channels: base.info.channels },
    limitInputPixels: false,
  }).extract({ left, top, width: cw, height: ch });
  if (longEdge > 0) {
    const long = Math.max(cw, ch);
    if (long > longEdge) {
      const k = longEdge / long;
      const outW = Math.max(1, Math.round(cw * k));
      pipe = pipe.resize(outW);
    }
  } else {
    const outW = Math.max(1, Math.round(cw * ((scalePct || 100) / 100)));
    if (outW !== cw) pipe = pipe.resize(outW);
  }
  const rawObj = await pipe.raw().toBuffer({ resolveWithObject: true });
  base = null;
  oriented = null;
  if (e && e.adjust) {
    await applyAdjustParallel(rawObj.data, rawObj.info.width, rawObj.info.height, rawObj.info.channels, e.adjust, {
      scale: rawObj.info.width / cw,
      origDiag,
    });
  }
  if (e && e.masks && e.masks.length) {
    const maskCrop = {
      iw: origW, ih: origH,
      theta: e.theta || 0,
      qcx: e.qcx || 0,
      qcy: e.qcy || 0,
      cw: e.cw || origW,
      ch: e.ch || origH,
    };
    await applyMasksParallel(rawObj.data, rawObj.info.width, rawObj.info.height, rawObj.info.channels, e.masks, maskCrop, {
      scale: rawObj.info.width / cw,
      origDiag,
    });
  }
  return rawObj;
}

function encoderFor(rawObj, format, meta, fast = false) {
  const sharp = require("sharp");
  const opts = { raw: { width: rawObj.info.width, height: rawObj.info.height, channels: rawObj.info.channels }, limitInputPixels: false };
  // withMetadata() always attaches an sRGB ICC profile (correct colors on
  // wide-gamut displays); meta.exif optionally carries key camera fields
  const md = meta && meta.exif ? { exif: meta.exif } : {};
  return (q) => {
    if (format === "avif") {
      // libaom-av1 via sharp/libheif: visually lossless 4:4:4 at high Q, compact 4:2:0 below
      return sharp(rawObj.data, opts)
        .avif({ quality: q, effort: fast ? 3 : 6, chromaSubsampling: q >= 85 ? "4:4:4" : "4:2:0" })
        .withMetadata(md)
        .toBuffer();
    }
    if (format === "webp") {
      return sharp(rawObj.data, opts).webp({ quality: q, effort: fast ? 3 : 5 }).withMetadata(md).toBuffer();
    }
    return sharp(rawObj.data, opts)
      .jpeg({ quality: q, mozjpeg: true, chromaSubsampling: q >= 90 ? "4:4:4" : "4:2:0" })
      .withMetadata(md)
      .toBuffer();
  };
}

/* binary-search encoder quality to fit targetBytes; quality can reach 100 —
   if even that is under the target, the file simply cannot get better */
/* Fast downscale of an already-baked raw RGB buffer in memory (~10-20 ms),
   used both by estimate-photo and by encodeToTarget's quality pre-probe. */
async function downscaleRaw(rawObj, maxPixels) {
  const { width, height, channels } = rawObj.info;
  const pixels = width * height;
  if (pixels <= maxPixels * 1.25) return { raw: rawObj, ratio: 1 };
  const sharp = require("sharp");
  const k = Math.sqrt(maxPixels / pixels);
  const w = Math.max(1, Math.round(width * k));
  const h = Math.max(1, Math.round(height * k));
  const small = await sharp(rawObj.data, { raw: { width, height, channels }, limitInputPixels: false })
    .resize(w, h, { kernel: sharp.kernel.linear })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { raw: small, ratio: pixels / (small.info.width * small.info.height) };
}

/* Search encoder quality to fit targetBytes; quality can reach 100 —
   if even that is under the target, the file simply cannot get better.
   Probes q=85 first (skipping slow q=100 4:4:4 when already over budget and
   skipping q=5 when a single lower step fits), then narrows [lo, hi] with
   log-linear secant interpolation (with midpoint fallback) so typical
   exports finish in 4-5 encodes instead of 8-9 while landing on the exact
   highest quality <= targetBytes. */
async function encodeToTarget(rawObj, format, targetBytes, meta, fast = false, fixedQuality = 0) {
  const enc = encoderFor(rawObj, format, meta, fast);
  const maxQ = format === "avif" ? 90 : 100;
  const cache = new Map();
  const probe = async (q) => {
    if (cache.has(q)) return cache.get(q);
    const b = await enc(q);
    cache.set(q, b);
    return b;
  };

  // No size limit specified → export at fixedQuality (or maxQ)
  if (!targetBytes || !Number.isFinite(targetBytes) || targetBytes <= 0) {
    const q = fixedQuality > 0 ? clampN(Math.round(fixedQuality), 1, maxQ) : maxQ;
    const top = await probe(q);
    return { buf: top, quality: q, over: false, maxed: q === maxQ };
  }

  let lo = 5, hi = maxQ;
  let sLo = null, sHi = null;
  let best = null;

  const midQ = Math.min(85, maxQ);
  const b85 = await probe(midQ);
  if (b85.length <= targetBytes) {
    lo = midQ; sLo = b85.length;
    best = { buf: b85, quality: midQ, over: false, maxed: false };
    const top = await probe(maxQ);
    if (top.length <= targetBytes) return { buf: top, quality: maxQ, over: false, maxed: true };
    hi = maxQ; sHi = top.length;
  } else {
    hi = midQ; sHi = b85.length;
    // Empirical ~2x file size per ~28 quality points
    const q2 = clampN(Math.round(midQ - 28 * Math.log2(b85.length / Math.max(1, targetBytes))), 5, midQ - 3);
    const b2 = await probe(q2);
    if (b2.length <= targetBytes) {
      lo = q2; sLo = b2.length;
      best = { buf: b2, quality: q2, over: false, maxed: false };
    } else {
      hi = q2; sHi = b2.length;
      const low = await probe(5);
      if (low.length > targetBytes) return { buf: low, quality: 5, over: true, maxed: false };
      lo = 5; sLo = low.length;
      best = { buf: low, quality: 5, over: false, maxed: false };
    }
  }

  let stuck = 0;
  while (lo < hi - 1) {
    let mid;
    if (sLo && sHi && sHi > sLo && stuck < 2 && hi - lo > 3) {
      const t = (Math.log(targetBytes) - Math.log(sLo)) / (Math.log(sHi) - Math.log(sLo));
      mid = clampN(Math.round(lo + (hi - lo) * t), lo + 1, hi - 1);
    } else {
      mid = Math.round((lo + hi) / 2);
      stuck = 0;
    }
    const prevSpan = hi - lo;
    const b = await probe(mid);
    if (b.length <= targetBytes) {
      best = { buf: b, quality: mid, over: false, maxed: mid === maxQ };
      lo = mid; sLo = b.length;
    } else {
      hi = mid; sHi = b.length;
    }
    if (hi - lo > prevSpan * 0.75) stuck++;
    else stuck = 0;
  }
  return best;
}

/* small byte-capped cache so the estimate dialog doesn't re-bake on every keystroke */
const BAKE_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const bakeCache = new Map(); // key -> { promise, bytes }
let bakeCacheBytes = 0;
let bakeIdleTimer = null;
function scheduleBakeCacheClear() {
  clearTimeout(bakeIdleTimer);
  bakeIdleTimer = setTimeout(() => {
    bakeCache.clear();
    bakeCacheBytes = 0;
  }, 60000);
}
function bakeCached(item, scalePct, longEdge = 0) {
  scheduleBakeCacheClear();
  const key = `${item.path}|${item.mtime || 0}|${JSON.stringify(item.edits)}|${scalePct || 100}|${longEdge || 0}|${aiMode || ""}|${lamaReady() ? 1 : 0}`;
  if (bakeCache.has(key)) {
    const entry = bakeCache.get(key);
    bakeCache.delete(key);
    bakeCache.set(key, entry);
    return entry.promise;
  }
  const entry = { promise: null, bytes: 0 };
  const job = bakeRaw(item, scalePct, longEdge).then((rawObj) => {
    const sz = rawObj?.data?.byteLength || 0;
    if (bakeCache.get(key) === entry) {
      entry.bytes = sz;
      bakeCacheBytes += sz;
      while (bakeCacheBytes > BAKE_CACHE_MAX_BYTES && bakeCache.size > 1) {
        const oldestKey = bakeCache.keys().next().value;
        const oldest = bakeCache.get(oldestKey);
        bakeCache.delete(oldestKey);
        bakeCacheBytes -= oldest?.bytes || 0;
      }
    }
    return rawObj;
  }).catch((err) => {
    if (bakeCache.get(key) === entry) {
      bakeCache.delete(key);
      bakeCacheBytes -= entry.bytes;
    }
    throw err;
  });
  entry.promise = job;
  bakeCache.set(key, entry);
  while (bakeCache.size > 4) {
    const oldestKey = bakeCache.keys().next().value;
    const oldest = bakeCache.get(oldestKey);
    bakeCache.delete(oldestKey);
    bakeCacheBytes -= oldest?.bytes || 0;
  }
  return job;
}


/* deep-zoom tile: exact visible region of the ORIENTED original at the
   requested pixel density — snaps the proxy view to pixel sharpness */
let tileGen = 0;
/* renderer → main: one Remove-mode neural job (see removeTool.mjs /
   GLImage). job = { w, h, rgb: Uint8Array w·h·3, hole: Uint8Array w·h,
   engine: "migan" | "lama" } */
ipcMain.handle("neural-inpaint", async (_e, job) => {
  try {
    return await neuralInpaintCached(job);
  } catch (err) {
    appendLog(`[main] neural inpaint failed: ${err?.stack || err}`);
    return null;
  }
});
ipcMain.handle("neural-warm", async (_e, engine) => {
  try {
    await callNeural({ op: "warm", engine: engine === "lama" ? "lama" : "migan" });
    return true;
  } catch (err) {
    appendLog(`[main] neural warm-up failed: ${err?.stack || err}`);
    return false;
  }
});
ipcMain.handle("fill-cache-get", (_e, key, len) => fillCacheGet(String(key), len));
ipcMain.handle("fill-cache-put", (_e, key, bytes) => fillCachePut(String(key), bytes));
ipcMain.handle("stroke-patch-get", (_e, key) => strokePatchGet(String(key)));
ipcMain.handle("stroke-patch-put", (_e, key, bytes) => strokePatchPut(String(key), bytes));
ipcMain.handle("ai-info", () => ({
  cpus: (os.cpus() || []).length,
  memGB: os.totalmem() / 2 ** 30,
  lamaReady: lamaReady(),
  lamaBytes: LAMA_MODEL.size,
}));
ipcMain.handle("ai-set-mode", (_e, mode) => { aiMode = ["off", "fast", "max"].includes(mode) ? mode : null; });
ipcMain.handle("lama-download", async (e) => {
  try {
    return { ok: await downloadLama(e.sender) };
  } catch (err) {
    appendLog(`[main] LaMa download failed: ${err?.stack || err}`);
    return { ok: false, error: String(err?.message || err) };
  }
});

/* ---------------- Free OTA Auto-Updates (GitHub Releases) ----------------
   Checks github.com/helgiforest/splicer-lab/releases/latest. Downloads via
   Node/Electron net.fetch (never sets browser com.apple.quarantine!), so on
   macOS the new .app replaces the running bundle cleanly with zero terminal
   commands or Gatekeeper prompts. */
const GH_REPO = "helgiforest/splicer-lab";
const GH_LATEST_URL = `https://github.com/${GH_REPO}/releases/latest`;
let updateInfo = null; // { version, url, assetName, size, downloadedPath }
let updateDownloading = false;
let updateInstalling = false;
function cmpSemver(a, b) {
  const pa = String(a || "").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}
function candidateAssetNames(ver) {
  if (process.platform === "darwin") {
    const archTag = process.arch === "arm64" ? "arm64" : "x64";
    return [
      `Splicer.Lab-${ver}-${archTag}-mac.zip`,
      `Splicer.Lab-${ver}-${archTag}.dmg`,
    ];
  }
  if (process.platform === "win32") return [`Splicer.Lab.Setup.${ver}.exe`];
  return [`Splicer.Lab-${ver}.AppImage`];
}
function pruneOldUpdates(keepName) {
  try {
    const dir = path.join(app.getPath("userData"), "updates");
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (f === keepName) continue;
      if (f.startsWith("Splicer.Lab-") || f.endsWith(".part")) {
        try { fs.rmSync(path.join(dir, f), { force: true }); } catch {}
      }
    }
  } catch {}
}
function buildMacSwapScript() {
  return [
    "set -u",
    'pid="$1"',
    'cur="$2"',
    'next="$3"',
    'bak="$4"',
    'stage="$5"',
    'zip="$6"',
    'log="$7"',
    'ts() { date -u +"%Y-%m-%dT%H:%M:%SZ"; }',
    'echo "[$(ts)] updater start: pid=$pid cur=$cur next=$next" >> "$log"',
    "i=0",
    'while kill -0 "$pid" 2>/dev/null; do',
    "  sleep 0.2",
    "  i=$((i + 1))",
    '  if [ "$i" -ge 150 ]; then',
    '    echo "[$(ts)] pid $pid still alive after 30s, sending TERM" >> "$log"',
    '    kill -TERM "$pid" 2>/dev/null || true',
    "    sleep 1",
    "    break",
    "  fi",
    "done",
    'echo "[$(ts)] old process exited (waited $((i * 200))ms)" >> "$log"',
    'rm -rf "$bak" >> "$log" 2>&1 || true',
    'if [ -d "$cur" ]; then',
    '  if ! mv "$cur" "$bak" >> "$log" 2>&1; then',
    '    echo "[$(ts)] ERROR: failed to move current app to backup" >> "$log"',
    '    /usr/bin/open -n "$cur" >> "$log" 2>&1 || true',
    '    rm -rf "$stage" >> "$log" 2>&1 || true',
    "    exit 1",
    "  fi",
    "fi",
    "moved=0",
    'if mv "$next" "$cur" >> "$log" 2>&1; then',
    "  moved=1",
    'elif /usr/bin/ditto "$next" "$cur" >> "$log" 2>&1; then',
    "  moved=1",
    "fi",
    'if [ "$moved" -eq 1 ] && [ -d "$cur/Contents/MacOS" ]; then',
    '  echo "[$(ts)] swap succeeded, cleaning up and launching new app" >> "$log"',
    '  rm -rf "$bak" "$stage" "$zip" >> "$log" 2>&1 || true',
    '  /usr/bin/xattr -dr com.apple.quarantine "$cur" >> "$log" 2>&1 || true',
    '  /usr/bin/open -n "$cur" >> "$log" 2>&1 || true',
    "else",
    '  echo "[$(ts)] ERROR: swap failed, rolling back" >> "$log"',
    '  rm -rf "$cur" >> "$log" 2>&1 || true',
    '  if [ -d "$bak" ]; then mv "$bak" "$cur" >> "$log" 2>&1 || true; fi',
    '  rm -rf "$stage" >> "$log" 2>&1 || true',
    '  /usr/bin/open -n "$cur" >> "$log" 2>&1 || true',
    "  exit 1",
    "fi",
  ].join("\n");
}
async function ghFetch(url, opts) {
  try { return await net.fetch(url, opts); } catch { return await fetch(url, opts); }
}
function sendUpdateStatus(payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send("update-status", payload);
  }
}
async function checkForUpdates() {
  if (updateDownloading || updateInstalling) return { available: true, version: updateInfo?.version };
  try {
    // Use GitHub's web /releases/latest 302 redirect instead of api.github.com —
    // zero API rate limits (never 403s behind shared VPN/NAT IPs).
    const ua = { "User-Agent": `Splicer-Lab/${app.getVersion()}` };
    const res = await ghFetch(GH_LATEST_URL, { method: "HEAD", redirect: "manual", headers: ua });
    let tagUrl = res.headers.get("location") || res.url || "";
    if (!/\/releases\/tag\//.test(tagUrl)) {
      const follow = await ghFetch(GH_LATEST_URL, { method: "HEAD", redirect: "follow", headers: ua });
      tagUrl = follow.url || "";
    }
    const m = tagUrl.match(/\/releases\/tag\/v?([^/?#]+)/);
    const latest = m ? m[1] : "";
    if (!latest || cmpSemver(latest, app.getVersion()) <= 0) {
      pruneOldUpdates(null);
      appendLog(`[main] update check: up to date (current=${app.getVersion()}, latest=${latest || "none"})`);
      return { available: false, version: app.getVersion() };
    }
    let chosen = null;
    for (const name of candidateAssetNames(latest)) {
      const url = `https://github.com/${GH_REPO}/releases/download/v${latest}/${encodeURIComponent(name)}`;
      const head = await ghFetch(url, { method: "HEAD", redirect: "manual", headers: ua });
      if (head.status === 302 || head.status === 301 || head.ok) {
        chosen = { name, url, size: Number(head.headers.get("content-length")) || 0 };
        break;
      }
    }
    if (!chosen) {
      appendLog(`[main] update check: v${latest} found, but no matching asset yet`);
      return { available: false };
    }
    pruneOldUpdates(chosen.name);
    const existingPath = path.join(app.getPath("userData"), "updates", chosen.name);
    let alreadyDownloaded = false;
    try {
      const st = await fsp.stat(existingPath);
      if (st.size > 1_000_000) {
        const { execFileSync } = require("child_process");
        if (chosen.name.endsWith(".zip")) {
          execFileSync("/usr/bin/unzip", ["-tq", existingPath], { stdio: "ignore" });
        }
        alreadyDownloaded = true;
      }
    } catch {
      try { await fsp.rm(existingPath, { force: true }); } catch {}
    }
    updateInfo = {
      version: latest,
      url: chosen.url,
      assetName: chosen.name,
      size: chosen.size,
      downloadedPath: alreadyDownloaded ? existingPath : null,
    };
    if (alreadyDownloaded) {
      appendLog(`[main] update already downloaded and verified: v${latest} (${chosen.name})`);
      sendUpdateStatus({ state: "ready", version: latest, assetName: chosen.name });
    } else {
      appendLog(`[main] update available: v${latest} (${chosen.name})`);
      sendUpdateStatus({ state: "available", version: latest, assetName: chosen.name });
    }
    return { available: true, version: latest, assetName: chosen.name, ready: alreadyDownloaded };
  } catch (err) {
    appendLog(`[main] update check failed: ${err?.message || err}`);
    return { available: false };
  }
}
ipcMain.handle("check-for-updates", () => checkForUpdates());
ipcMain.handle("download-update", async () => {
  if (!updateInfo || !updateInfo.url) return { ok: false, error: "No update available" };
  if (updateDownloading || updateInstalling) return { ok: false, error: "Update already in progress" };
  if (updateInfo.downloadedPath && fs.existsSync(updateInfo.downloadedPath)) {
    sendUpdateStatus({ state: "ready", version: updateInfo.version });
    return { ok: true };
  }
  updateDownloading = true;
  const dir = path.join(app.getPath("userData"), "updates");
  const dest = path.join(dir, updateInfo.assetName);
  const tmp = dest + ".part";
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.rm(tmp, { force: true }).catch(() => {});
    sendUpdateStatus({ state: "downloading", version: updateInfo.version, pct: 0 });
    let res;
    try { res = await net.fetch(updateInfo.url); } catch { res = await fetch(updateInfo.url); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const expectedTotal = Number(res.headers.get("content-length")) || updateInfo.size || 0;
    const total = expectedTotal || 1;
    const out = fs.createWriteStream(tmp);
    let streamErr = null;
    out.on("error", (e) => { streamErr = e; });
    let received = 0, lastPct = -1;
    try {
      for await (const chunk of res.body) {
        if (streamErr) throw streamErr;
        received += chunk.length;
        if (!out.write(chunk)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => { out.off("error", onErr); resolve(); };
            const onErr = (e) => { out.off("drain", onDrain); reject(e); };
            out.once("drain", onDrain);
            out.once("error", onErr);
          });
        }
        const pct = Math.min(99, Math.floor((received / total) * 100));
        if (pct !== lastPct) { lastPct = pct; sendUpdateStatus({ state: "downloading", version: updateInfo.version, pct }); }
      }
    } finally {
      await new Promise((r) => out.end(r));
    }
    if (streamErr) throw streamErr;
    if (received <= 0 || (expectedTotal > 0 && received !== expectedTotal)) {
      throw new Error(`Incomplete download (${received}/${expectedTotal || "?"} bytes)`);
    }
    await fsp.rename(tmp, dest);
    updateInfo.downloadedPath = dest;
    appendLog(`[main] update downloaded: v${updateInfo.version} (${received} bytes)`);
    sendUpdateStatus({ state: "ready", version: updateInfo.version });
    return { ok: true };
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    appendLog(`[main] update download failed: ${err?.stack || err}`);
    sendUpdateStatus({ state: "error", version: updateInfo.version, error: String(err?.message || err) });
    return { ok: false, error: String(err?.message || err) };
  } finally {
    updateDownloading = false;
  }
});
ipcMain.handle("install-update", async () => {
  if (updateInstalling) return { ok: false, error: "Install already in progress" };
  if (!updateInfo?.downloadedPath || !fs.existsSync(updateInfo.downloadedPath)) {
    sendUpdateStatus({ state: "available", version: updateInfo?.version, error: "Update file missing" });
    return { ok: false, error: "Update file missing" };
  }
  const filePath = updateInfo.downloadedPath;
  if (process.platform === "darwin" && filePath.endsWith(".zip") && app.isPackaged) {
    updateInstalling = true;
    sendUpdateStatus({ state: "installing", version: updateInfo.version });
    let stageDir = null;
    try {
      const { execFileSync, spawn } = require("child_process");
      const curApp = path.resolve(process.execPath, "..", "..", "..");
      if (!curApp.endsWith(".app")) throw new Error("Not running from an .app bundle");
      const parentDir = path.dirname(curApp);
      try {
        fs.accessSync(parentDir, fs.constants.W_OK);
      } catch {
        // Folder not writable (e.g. non-admin): reveal update zip cleanly without quitting
        updateInstalling = false;
        sendUpdateStatus({ state: "ready", version: updateInfo.version, error: "Applications folder is read-only" });
        shell.showItemInFolder(filePath);
        return { ok: false, error: "Applications folder is read-only" };
      }
      // Stage inside parentDir when possible so mv is an instant atomic rename on the same volume
      stageDir = fs.mkdtempSync(path.join(parentDir, ".splicer-upd-"));
      execFileSync("/usr/bin/ditto", ["-xk", filePath, stageDir]);
      const extracted = fs.readdirSync(stageDir).find((f) => f.endsWith(".app"));
      if (!extracted) throw new Error("No .app bundle inside update zip");
      const newApp = path.join(stageDir, extracted);
      const plist = path.join(newApp, "Contents", "Info.plist");
      const extractedVer = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", plist], { encoding: "utf8" }).trim();
      if (!extractedVer || cmpSemver(extractedVer, app.getVersion()) <= 0) {
        throw new Error(`Extracted version ${extractedVer || "unknown"} is not newer than ${app.getVersion()}`);
      }
      const logDir = path.join(app.getPath("userData"), "logs");
      await fsp.mkdir(logDir, { recursive: true });
      const updaterLog = path.join(logDir, "updater.log");
      const bakApp = `${curApp}.bak`;
      const script = buildMacSwapScript();
      const child = spawn(
        "/bin/sh",
        ["-c", script, "sh", String(process.pid), curApp, newApp, bakApp, stageDir, filePath, updaterLog],
        { detached: true, stdio: "ignore" }
      );
      if (!child.pid) throw new Error("Failed to spawn updater helper");
      child.unref();
      appendLog(`[main] macOS OTA swap scheduled: ${app.getVersion()} -> ${extractedVer} (helper pid=${child.pid}, log=${updaterLog})`);
      app.quit();
      return { ok: true };
    } catch (err) {
      updateInstalling = false;
      if (stageDir) { try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {} }
      const msg = String(err?.message || err);
      appendLog(`[main] macOS OTA install failed: ${err?.stack || err}`);
      if (/ditto|zip|No \.app|not newer/i.test(msg)) {
        try { await fsp.rm(filePath, { force: true }); } catch {}
        updateInfo.downloadedPath = null;
        sendUpdateStatus({ state: "error", version: updateInfo.version, error: msg });
      } else {
        sendUpdateStatus({ state: "ready", version: updateInfo.version, error: msg });
      }
      return { ok: false, error: msg };
    }
  }
  await shell.openPath(filePath);
  return { ok: true };
});

ipcMain.handle("render-tile", async (_e, p, t) => {
  if (!isAllowedPath(p)) return null;
  const myGen = ++tileGen;
  try {
    // Resolve conversion BEFORE acquiring hiPool slot so RAW/TIFF/HEIC never self-deadlock
    const src = needsConvert(p) ? await convertOnce(p) : p;
    if (myGen !== tileGen) return null;
    await hiPool.acquire();
    try {
      if (myGen !== tileGen) return null; // a newer tile request superseded this one while queued
      const sharp = require("sharp");
      const sx = Math.max(0, Math.round(t.sx));
      const sy = Math.max(0, Math.round(t.sy));
      const sw = Math.max(4, Math.round(t.sw));
      const sh = Math.max(4, Math.round(t.sh));
      const dw = Math.min(4096, Math.max(8, Math.round(t.dw)));
      const buf = await sharp(src, { limitInputPixels: false })
        .rotate()
        .extract({ left: sx, top: sy, width: sw, height: sh })
        .resize({ width: dw })
        .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
        .withMetadata()
        .toBuffer();
      return myGen === tileGen ? buf : null;
    } finally {
      hiPool.release();
    }
  } catch {
    return null;
  }
});

ipcMain.handle("show-in-folder", (_e, p) => {
  if (!p) return false;
  try {
    shell.showItemInFolder(String(p));
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("log-error", (_e, message) => {
  appendLog(`[renderer] ${String(message).slice(0, 2000)}`);
  return true;
});

ipcMain.handle("read-exif", async (_e, p) => {
  if (!isAllowedPath(p)) return null;
  try {
    const exifr = require("exifr");
    const d = await exifr.parse(p, {
      pick: ["Make", "Model", "LensModel", "ISO", "ExposureTime", "FNumber", "FocalLength", "FocalLengthIn35mmFormat", "DateTimeOriginal"],
    });
    if (!d) return null;
    return {
      make: d.Make || null,
      model: d.Model || null,
      lens: d.LensModel || null,
      iso: d.ISO || null,
      exposure: d.ExposureTime || null,
      fnumber: d.FNumber || null,
      focal: d.FocalLength || null,
      // 35 mm equivalent — Auto Straighten's camera model (electron/autoStraighten.mjs)
      focal35: d.FocalLengthIn35mmFormat || null,
      taken: (() => {
        if (!d.DateTimeOriginal) return null;
        const ms = new Date(d.DateTimeOriginal).getTime();
        return Number.isFinite(ms) ? ms : null;
      })(),
    };
  } catch {
    return null;
  }
});


/* minimal EXIF carry-over for "Keep EXIF" exports */
async function exifMetaFor(p) {
  try {
    const exifr = require("exifr");
    const d = await exifr.parse(p, { pick: ["Make", "Model", "DateTimeOriginal", "LensModel"] });
    if (!d) return null;
    const ifd0 = {};
    if (d.Make) ifd0.Make = String(d.Make);
    if (d.Model) ifd0.Model = String(d.Model);
    const exifIFD = {};
    if (d.DateTimeOriginal) {
      const dt = new Date(d.DateTimeOriginal);
      if (Number.isFinite(dt.getTime())) {
        const pad = (n) => String(n).padStart(2, "0");
        exifIFD.DateTimeOriginal = `${dt.getFullYear()}:${pad(dt.getMonth() + 1)}:${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
      }
    }
    if (d.LensModel) exifIFD.LensModel = String(d.LensModel);
    const exif = {};
    if (Object.keys(ifd0).length) exif.IFD0 = ifd0;
    if (Object.keys(exifIFD).length) exif.IFD2 = exifIFD;
    return Object.keys(exif).length ? { exif } : null;
  } catch {
    return null;
  }
}

/* file name from template: {name}, {date} (file date, YYYY-MM-DD), optional suffix */
function buildExportName(item, template, ext, suffix = "") {
  const base = item.name.replace(/\.[^.]+$/, "");
  let date = "";
  try {
    date = new Date(fs.statSync(item.path).mtimeMs).toISOString().slice(0, 10);
  } catch {}
  const tpl = (template || "{name}").trim() || "{name}";
  let name = tpl.split("{name}").join(base).split("{date}").join(date);
  const cleanSuffix = String(suffix || "").replace(/[\\/:*?"<>|]/g, "-");
  if (cleanSuffix) name += cleanSuffix;
  else if (tpl === "{name}" && item.edits) name += "-edited";
  name = name.replace(/[\\/:*?"<>|]/g, "-");
  return `${name}.${ext}`;
}

function uniquePath(dir, fileName) {
  let candidate = path.join(dir, fileName);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, -ext.length);
  for (let i = 2; i < 1000; i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return candidate;
}

ipcMain.handle("estimate-photo", async (_e, item, opts) => {
  if (!isAllowedPath(item.path)) return { error: "not found" };
  try {
    const targetBytes = opts.targetMB > 0 ? opts.targetMB * 1024 * 1024 : null;
    const longEdge = opts.longEdge > 0 ? Math.round(opts.longEdge) : 0;
    const fixedQuality = opts.quality > 0 ? Math.round(opts.quality) : 0;
    const fullRaw = await bakeCached(item, opts.scale, longEdge);
    const meta = opts.keepExif ? await exifMetaFor(item.path) : null;

    // For large images, search quality on a much smaller preview (long edge
    // capped ~1400px) downscaled in memory from fullRaw — avoids re-decoding
    // and re-baking the photo from disk a second time.
    const { raw, ratio: sizeRatio } = await downscaleRaw(fullRaw, 1400 * 1400);
    const res = await encodeToTarget(raw, opts.format, targetBytes ? targetBytes / sizeRatio : null, meta, true, fixedQuality);
    const scaledSize = Math.round(res.buf.length * sizeRatio);
    return {
      size: sizeRatio > 1 ? Math.min(scaledSize, res.over ? scaledSize : Math.max(scaledSize, 1)) : res.buf.length,
      quality: res.quality, over: res.over, maxed: res.maxed,
      w: fullRaw.info.width, h: fullRaw.info.height,
    };
  } catch (err) {
    return { error: String(err) };
  }
});

ipcMain.handle("pick-dir", async () => {
  const res = await dialog.showOpenDialog({
    title: "Choose export folder",
    properties: ["openDirectory", "createDirectory"],
  });
  return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
});

ipcMain.handle("export-photos", async (event, items, opts) => {
  items = items.filter((it) => isAllowedPath(it.path));
  if (!items.length) return { canceled: true };
  let dir = opts.dir || null;
  const ext = opts.format === "avif" ? "avif" : opts.format === "webp" ? "webp" : "jpg";
  const longEdge = opts.longEdge > 0 ? Math.round(opts.longEdge) : 0;
  const fixedQuality = opts.quality > 0 ? Math.round(opts.quality) : 0;
  const targetBytes = opts.targetMB > 0 ? opts.targetMB * 1024 * 1024 : null;
  if (!dir) {
    if (items.length === 1) {
      const name = buildExportName(items[0], opts.template, ext, opts.suffix);
      const defaultPath = lastExportDir ? uniquePath(lastExportDir, name) : name;
      const res = await dialog.showSaveDialog({ title: "Export photo", defaultPath });
      if (res.canceled || !res.filePath) return { canceled: true };
      const raw = await bakeCached(items[0], opts.scale, longEdge);
      const meta = opts.keepExif ? await exifMetaFor(items[0].path) : null;
      const enc = await encodeToTarget(raw, opts.format, targetBytes, meta, false, fixedQuality);
      await fsp.writeFile(res.filePath, enc.buf);
      setLastExportDir(path.dirname(res.filePath));
      return { ok: true, dir: lastExportDir, filePath: res.filePath, exported: 1 };
    }
    const res = await dialog.showOpenDialog({
      title: "Choose export folder",
      properties: ["openDirectory", "createDirectory"],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    dir = res.filePaths[0];
  }
  await fsp.mkdir(dir, { recursive: true });
  let exported = 0, failed = 0, lastFilePath = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!event.sender.isDestroyed()) event.sender.send("export-progress", { done: i, total: items.length, name: it.name });
    try {
      const raw = await bakeCached(it, opts.scale, longEdge);
      const meta = opts.keepExif ? await exifMetaFor(it.path) : null;
      const enc = await encodeToTarget(raw, opts.format, targetBytes, meta, false, fixedQuality);
      const outPath = uniquePath(dir, buildExportName(it, opts.template, ext, opts.suffix));
      await fsp.writeFile(outPath, enc.buf);
      lastFilePath = outPath;
      exported++;
    } catch {
      failed++;
    }
  }
  if (!event.sender.isDestroyed()) event.sender.send("export-progress", { done: items.length, total: items.length });
  return { ok: true, dir, filePath: exported === 1 ? lastFilePath : null, exported, failed };
});
