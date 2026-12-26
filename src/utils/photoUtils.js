import { isDefaultAdjust, applyAdjustToRGBBuffer } from "../../electron/colorAdjust.mjs";
import { hasActiveMasks, applyMasksToRGBBuffer } from "../../electron/maskTool.mjs";
import { isEmptyStamp, applyStampToRGBBuffer, normalizeStamp } from "../../electron/stampTool.mjs";
import { isEmptyRedEye, applyRedEyeToRGBBuffer, mapRedEye } from "../../electron/redEyeTool.mjs";
import { setAsyncFill, fillDeferred } from "../../electron/removeTool.mjs";

let onDrainFillJobs = null;
function setDrainFillJobs(fn) { onDrainFillJobs = fn; }

const NATIVE = typeof window !== "undefined" && !!window.meridian;
const photoURL = (absPath) => `photo://${encodeURIComponent(absPath)}`;
const thumbURL = (p) => (NATIVE && p.path ? `${photoURL(p.path)}?thumb` : p.url);
const proxyURL = (p) => (NATIVE && p.path ? `${photoURL(p.path)}?proxy` : p.url);
const PROXY_LONG = 3200;
// Max magnitude an ANIMATED refit (double-click zoom-to-fit, aspect switch,
// rotate90) is allowed to jump before it skips the CSS transition and just
// snaps instead — see refit's own comment.
const FLIP_MAX_JUMP = 8;
// Stable empty-array identity for Before/After's "no stamp" state — reused
// every render (not a fresh []) so holding compare doesn't itself trigger
// GLImage's own [stamp, …] redraw effect on every single render tick.
const EMPTY_STAMP = [];

/* Photos at or under this file size skip the proxy + deep-zoom-tile system
   entirely in the editor: the whole original loads straight away and the
   editor works against it directly, so there's no lower-resolution proxy
   ceiling for a deep-zoom tile to ever need to patch in — which also means
   no tile ever swaps in, sidestepping that swap-in's inherent glimpse-of-
   the-old-tile glitch for anything this size or smaller (see
   feedback_stale_pristine_buffer_race.md — that race is fixed, but a
   proxy/native resolution jump on tile arrival is still an inherent part of
   the tile system, not a bug). Sized in MB (not megapixels) on purpose —
   scanner output is what this threshold is tuned against, and different
   scanners land at different file sizes for similar resolutions depending
   on their own JPEG settings; 30 MB comfortably covers this library's
   scanners (~9-11 MB and ~26 MB) without asking a modest machine to keep a
   much larger original decoded and resident during editing. */
const FULL_RES_SIZE_LIMIT = 30 * 1024 * 1024;
const isFullResEligible = (p) => p.sizeBytes > 0 && p.sizeBytes <= FULL_RES_SIZE_LIMIT;
const editSrcURL = (p) => {
  if (!NATIVE || !p.path) return p.url;
  return isFullResEligible(p) ? photoURL(p.path) : `${photoURL(p.path)}?proxy`;
};

/* Clone-stamp stroke geometry (electron/stampTool.mjs) is stored in absolute
   original-image pixel coordinates. bakePreview/bakeCanvas bake the crop/
   rotate/scale transform directly into the output pixel buffer via a single
   canvas-transform + drawImage (no separate "pre-rotate" raster stage the
   way main.cjs's bakeRaw has) — so stamp strokes have to be forward-projected
   through that same transform before applyStampToRGBBuffer can run on the
   final buffer. `s` is output-px per original-crop-px (== outW / e.cw,
   already computed by both callers); origW/origH is the full original
   image's own pixel size, matching the frame qcx/qcy are defined in. Each
   stroke's (dx, dy) is a relative offset vector (source − destination), not
   a point, so it only goes through rotation + scale, never the translation
   part of the transform. */
function mapStampStrokes(stamp, origW, origH, e, s, outW, outH) {
  if (isEmptyStamp(stamp)) return stamp;
  const t = rad(e.theta);
  const project = (x, y) => {
    const relX = x - origW / 2 - e.qcx;
    const relY = y - origH / 2 - e.qcy;
    const [ox, oy] = rot(relX, relY, t);
    return [outW / 2 + s * ox, outH / 2 + s * oy];
  };
  return normalizeStamp(stamp).map((stroke) => {
    const [ndx, ndy] = rot(stroke.dx, stroke.dy, t);
    return {
      dx: ndx * s, dy: ndy * s,
      radius: stroke.radius * s,
      feather: stroke.feather,
      opacity: stroke.opacity,
      mode: stroke.mode,
      ...(stroke.aiMode ? { aiMode: stroke.aiMode } : null),
      ...(stroke.variant > 0 ? { variant: Math.floor(stroke.variant) } : null),
      points: stroke.points.map((p) => {
        const [x, y] = project(p.x, p.y);
        if (p.dx === undefined) return { x, y };
        // per-dab offset override (see stampTool.mjs header) — same
        // rotation+scale treatment as the stroke's own dx/dy, since it's
        // also a relative offset vector, not a point.
        const [pdx, pdy] = rot(p.dx, p.dy, t);
        return { x, y, dx: pdx * s, dy: pdy * s };
      }),
    };
  });
}

/* Red-eye corrections, through the same crop/rotate/scale forward
   projection as mapStampStrokes above (centers as points; each ellipse's
   shape rotated + scaled by mapRedEye itself). */
function mapRedEyeEdits(redeye, origW, origH, e, s, outW, outH) {
  if (isEmptyRedEye(redeye)) return [];
  const t = rad(e.theta);
  return mapRedEye(redeye, (x, y) => {
    const [ox, oy] = rot(x - origW / 2 - e.qcx, y - origH / 2 - e.qcy, t);
    return [outW / 2 + s * ox, outH / 2 + s * oy];
  }, t, s);
}

/* Progressive 2x halving downsampler: Chromium Canvas 2D ignores
   imageSmoothingQuality on large WebGL->2D / 10x single-step draws,
   aliasing fine 35mm film grain into harsh pixel noise. Halving keeps
   every step <= 2x so every source pixel contributes smoothly. */
function downsampleSmooth(src, srcW, srcH, targetW, targetH) {
  if (!src || srcW <= 0 || srcH <= 0 || targetW <= 0 || targetH <= 0) return src;
  if (srcW <= targetW * 1.8 && srcH <= targetH * 1.8) return src;
  let cur = src;
  let cw = srcW, ch = srcH;
  while (cw > targetW * 1.8 || ch > targetH * 1.8) {
    const nw = Math.max(targetW, Math.round(cw * 0.5));
    const nh = Math.max(targetH, Math.round(ch * 0.5));
    if (nw === cw && nh === ch) break;
    const step = document.createElement("canvas");
    step.width = nw;
    step.height = nh;
    const sctx = step.getContext("2d");
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
    if (cur !== src) { cur.width = 0; cur.height = 0; }
    cur = step;
    cw = nw;
    ch = nh;
  }
  return cur;
}

/* bake a small edited preview from the PROXY (fast even for 200-MP files).
   bg: pass an object to leave Remove strokes that are still being filled
   out of this bake (background fills, no PatchMatch on the UI thread) —
   bg.deferred then says whether any was, so the caller can bake again
   once the fills land. */
async function bakePreview(srcUrl, origW, origH, edits, maxDim = 560, bg = null) {
  // best-effort: a canvas read failure here (e.g. a still-loading proxy file)
  // should just skip the live preview, never hand back a broken image
  try {
    const img = await loadImage(srcUrl);
    const s0 = img.naturalWidth / origW; // proxy px per original px
    const e = edits || { theta: 0, qcx: 0, qcy: 0, cw: origW, ch: origH };
    let outW = e.cw * s0, outH = e.ch * s0;
    const cap = maxDim / Math.max(outW, outH);
    if (cap < 1) { outW *= cap; outH *= cap; }
    outW = Math.max(1, Math.round(outW));
    outH = Math.max(1, Math.round(outH));
    const s = outW / e.cw;
    const canvas = document.createElement("canvas");
    canvas.width = outW; canvas.height = outH;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, outW, outH);
    const srcW = img.naturalWidth, srcH = img.naturalHeight;
    const preScale = Math.min(1, (s * 1.25) / s0);
    const pre = downsampleSmooth(img, srcW, srcH, Math.max(1, Math.round(srcW * preScale)), Math.max(1, Math.round(srcH * preScale)));
    ctx.translate(outW / 2, outH / 2);
    ctx.scale(s / s0, s / s0);
    ctx.rotate(rad(e.theta));
    ctx.translate(-e.qcx * s0, -e.qcy * s0);
    ctx.drawImage(pre, 0, 0, pre.width, pre.height, -srcW / 2, -srcH / 2, srcW, srcH);
    if (pre !== img) { pre.width = 0; pre.height = 0; }
    const stampData = e.stamp || e.heal;
    if (!isEmptyStamp(stampData) || !isEmptyRedEye(e.redeye) || !isDefaultAdjust(e.adjust) || hasActiveMasks(e.masks)) {
      const id = ctx.getImageData(0, 0, outW, outH);
      if (!isEmptyStamp(stampData)) {
        if (bg) setAsyncFill(true);
        try {
          applyStampToRGBBuffer(id.data, outW, outH, 4, mapStampStrokes(stampData, origW, origH, e, s, outW, outH));
        } finally {
          if (bg) { setAsyncFill(false); bg.deferred = fillDeferred(); if (onDrainFillJobs) onDrainFillJobs(); }
        }
      }
      if (!isEmptyRedEye(e.redeye)) {
        applyRedEyeToRGBBuffer(id.data, outW, outH, 4, mapRedEyeEdits(e.redeye, origW, origH, e, s, outW, outH));
      }
      if (!isDefaultAdjust(e.adjust)) {
        applyAdjustToRGBBuffer(id.data, outW, outH, 4, e.adjust, { scale: s, origDiag: Math.hypot(origW, origH) });
      }
      if (hasActiveMasks(e.masks)) {
        applyMasksToRGBBuffer(id.data, outW, outH, 4, e.masks, {
          iw: origW, ih: origH, theta: e.theta || 0, qcx: e.qcx || 0, qcy: e.qcy || 0, cw: e.cw || origW, ch: e.ch || origH,
        }, { scale: s, origDiag: Math.hypot(origW, origH) });
      }
      ctx.putImageData(id, 0, 0);
    }
    return canvas.toDataURL("image/jpeg", 0.82);
  } catch (err) {
    console.error("bakePreview failed:", err);
    return null;
  }
}

/* persist bakePreview()'s output to disk (main.cjs's previews/ cache dir,
   keyed like thumbFor/proxyFor) so the NEXT app launch can show an edited
   photo's real preview immediately, instead of every edited-but-not-yet-
   reopened photo falling back to its plain unedited thumbnail until the
   user opens it again this session. Fire-and-forget: a failed write just
   means next launch falls back to the plain thumbnail, same as today. */
function cachePreviewToDisk(path, dataUrl) {
  if (NATIVE) window.meridian.cacheEditPreview(path, dataUrl).catch(() => {});
}
const isUnder = (p, root) => {
  if (!p || !root) return false;
  const np = p.replace(/\\/g, "/");
  const nr = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!nr) return np.startsWith("/");
  return np.startsWith(nr) && (np.length === nr.length || np[nr.length] === "/");
};
const baseName = (p) => (p || "").split(/[\\/]/).filter(Boolean).pop() || p;

/* ============ small utils ============ */
let __id = 0;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `p${++__id}_${Date.now()}`);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const rad = (d) => (d * Math.PI) / 180;
const rot = (x, y, t) => [x * Math.cos(t) - y * Math.sin(t), x * Math.sin(t) + y * Math.cos(t)];
const irot = (x, y, t) => rot(x, y, -t);
const fmtMB = (bytes) => (bytes / (1024 * 1024)).toFixed(2) + " MB";
const fmtSize = (bytes) => {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
};

/* Reconstruct the folder root that a photo was imported from:
   photo.path = <prefix>/<rootName>/<sub...>/<name>, photo.folder = <rootName>/<sub...> */
function deriveRoot(photo) {
  if (!photo?.path || !photo.folder) return null;
  const norm = photo.path.replace(/\\/g, "/");
  const tail = `${photo.folder}/${photo.name}`;
  if (!norm.endsWith(tail)) return null;
  const prefix = norm.slice(0, norm.length - tail.length); // ends with '/'
  return prefix + photo.folder.split("/")[0];
}

const IMG_CACHE_MAX = 24;
const imgCache = new Map();
const imgReady = new Map();
const exifCache = new Map();
function getCachedImage(url) {
  return imgReady.get(url) || null;
}
function loadImage(url) {
  const isBlob = typeof url === "string" && url.startsWith("blob:");
  if (!isBlob && imgCache.has(url)) {
    const hit = imgCache.get(url);
    imgCache.delete(url);
    imgCache.set(url, hit);
    if (imgReady.has(url)) {
      const im = imgReady.get(url);
      imgReady.delete(url);
      imgReady.set(url, im);
    }
    return hit;
  }
  const p = new Promise((res, rej) => {
    const im = new Image();
    im.crossOrigin = "anonymous"; // avoid tainting the canvas when drawing photo:// images
    im.onload = () => {
      const finish = () => {
        if (!isBlob && imgCache.has(url)) imgReady.set(url, im);
        res(im);
      };
      if (im.decode) im.decode().then(finish, finish);
      else finish();
    };
    im.onerror = (e) => {
      if (!isBlob) { imgCache.delete(url); imgReady.delete(url); }
      rej(e);
    };
    im.src = url;
  });
  if (!isBlob) {
    imgCache.set(url, p);
    while (imgCache.size > IMG_CACHE_MAX) {
      const oldest = imgCache.keys().next().value;
      imgCache.delete(oldest);
      imgReady.delete(oldest);
    }
  }
  return p;
}

function fmtPresetSub(pr) {
  if (!pr) return "";
  const fmt = pr.format === "avif" ? "AVIF" : pr.format === "webp" ? "WebP" : "JPG";
  const sz = pr.longEdge > 0 ? `${pr.longEdge}px` : pr.scale && pr.scale !== 100 ? `${pr.scale}%` : "";
  const lim = pr.targetMB > 0 ? `≤ ${pr.targetMB} MB` : pr.quality > 0 ? `Q ${pr.quality}` : "Max";
  return [lim, fmt, sz].filter(Boolean).join(" · ");
}

function toBlobAsync(canvas, type, quality) {
  return new Promise((res) => canvas.toBlob(res, type, quality));
}

/* ------------------------------------------------------------------
   Fast target-size solver.
   Encoding a full-resolution canvas 8-9 times (naive binary search)
   is what made the estimate slow. Instead:
     1. binary-search quality on a small proxy copy (encodes in ms),
        scaling the byte target by the pixel ratio;
     2. verify with 1-3 encodes of the real canvas, nudging quality
        with a secant step if the first guess overshoots;
     3. cache every measurement, so changing the MB value reuses
        already-known (quality → size) points instead of re-encoding.
   ------------------------------------------------------------------ */
const Q_MIN = 0.05, Q_MAX = 0.97;

function makeSizeSolver(canvas, mime) {
  const proxyPts = new Map(); // quality(fixed3) -> bytes
  const fullPts = new Map();  // quality(fixed3) -> { size, blob }
  let proxy = null;

  const ensureProxy = () => {
    if (proxy) return proxy;
    const long = Math.max(canvas.width, canvas.height);
    if (long <= 1400) { proxy = canvas; return proxy; }
    const f = 1400 / long;
    const p = document.createElement("canvas");
    p.width = Math.max(1, Math.round(canvas.width * f));
    p.height = Math.max(1, Math.round(canvas.height * f));
    const ctx = p.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, p.width, p.height);
    proxy = p;
    return proxy;
  };

  const measureProxy = async (q) => {
    const key = q.toFixed(3);
    if (proxyPts.has(key)) return proxyPts.get(key);
    const b = await toBlobAsync(ensureProxy(), mime, q);
    const size = b ? b.size : Infinity;
    proxyPts.set(key, size);
    return size;
  };

  const measureFull = async (q) => {
    const key = q.toFixed(3);
    if (fullPts.has(key)) return fullPts.get(key);
    const blob = await toBlobAsync(canvas, mime, q);
    const res = { size: blob ? blob.size : Infinity, blob };
    fullPts.set(key, res);
    return res;
  };

  return async function solve(targetBytes) {
    const p = ensureProxy();
    const ratio = (canvas.width * canvas.height) / (p.width * p.height);
    const proxyTarget = targetBytes / ratio;

    // 1) cheap binary search on the proxy
    let lo = Q_MIN, hi = Q_MAX;
    if ((await measureProxy(Q_MAX)) <= proxyTarget) {
      lo = Q_MAX;
    } else if ((await measureProxy(Q_MIN)) > proxyTarget) {
      lo = Q_MIN; // even minimum quality is too big — verify on full below
    } else {
      for (let i = 0; i < 7; i++) {
        const mid = (lo + hi) / 2;
        if ((await measureProxy(mid)) <= proxyTarget) lo = mid; else hi = mid;
      }
    }

    // 2) verify on the real canvas, nudging if needed
    let q = lo;
    let best = null;
    for (let i = 0; i < 4; i++) {
      const m = await measureFull(q);
      if (!m.blob) return null;
      if (m.size <= targetBytes) {
        if (!best || m.size > best.size) best = { blob: m.blob, quality: q, over: false };
        break;
      }
      if (q <= Q_MIN + 1e-6) {
        return { blob: m.blob, quality: Q_MIN, over: true };
      }
      // secant-style step toward the target
      q = clamp(q * Math.pow(targetBytes / m.size, 0.9), Q_MIN, q - 0.02);
    }
    if (!best) {
      const m = await measureFull(Q_MIN);
      if (!m.blob) return null;
      best = { blob: m.blob, quality: Q_MIN, over: m.size > targetBytes };
    }
    return best;
  };
}

/* Bake a photo (with its non-destructive edits) onto a canvas */
async function bakeCanvas(photo, edits, scalePct = 100, maxDim = Infinity) {
  const img = await loadImage(photo.url);
  const iw = img.naturalWidth, ih = img.naturalHeight;
  const e = edits || { theta: 0, qcx: 0, qcy: 0, cw: iw, ch: ih };
  let outW = e.cw * (scalePct / 100);
  let outH = e.ch * (scalePct / 100);
  const cap = maxDim / Math.max(outW, outH);
  if (cap < 1) { outW *= cap; outH *= cap; }
  outW = Math.max(1, Math.round(outW));
  outH = Math.max(1, Math.round(outH));
  const s = outW / e.cw;
  const canvas = document.createElement("canvas");
  canvas.width = outW; canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, outW, outH);
  ctx.translate(outW / 2, outH / 2);
  ctx.scale(s, s);
  ctx.rotate(rad(e.theta));
  ctx.translate(-e.qcx, -e.qcy);
  ctx.drawImage(img, -iw / 2, -ih / 2);
  const stampData = e.stamp || e.heal;
  if (!isEmptyStamp(stampData) || !isEmptyRedEye(e.redeye) || !isDefaultAdjust(e.adjust) || hasActiveMasks(e.masks)) {
    const id = ctx.getImageData(0, 0, outW, outH);
    if (!isEmptyStamp(stampData)) {
      applyStampToRGBBuffer(id.data, outW, outH, 4, mapStampStrokes(stampData, iw, ih, e, s, outW, outH));
    }
    if (!isEmptyRedEye(e.redeye)) {
      applyRedEyeToRGBBuffer(id.data, outW, outH, 4, mapRedEyeEdits(e.redeye, iw, ih, e, s, outW, outH));
    }
    if (!isDefaultAdjust(e.adjust)) {
      applyAdjustToRGBBuffer(id.data, outW, outH, 4, e.adjust, { scale: s, origDiag: Math.hypot(iw, ih) });
    }
    if (hasActiveMasks(e.masks)) {
      applyMasksToRGBBuffer(id.data, outW, outH, 4, e.masks, {
        iw, ih, theta: e.theta || 0, qcx: e.qcx || 0, qcy: e.qcy || 0, cw: e.cw || iw, ch: e.ch || ih,
      }, { scale: s, origDiag: Math.hypot(iw, ih) });
    }
    ctx.putImageData(id, 0, 0);
  }
  return canvas;
}

/* ============ browser-mode file import (fallback) ============ */
// in the desktop app TIFF/RAW/HEIC are converted by the main process;
// in a plain browser undecodable files are skipped on load automatically
const IMG_RE = /\.(jpe?g|png|webp|gif|avif|bmp|tif|tiff|heic|heif|cr2|cr3|nef|nrw|arw|srf|sr2|orf|rw2|raf|dng|pef|srw|erf|kdc|3fr|mrw|x3f)$/i;
const isImageFile = (f) => (f.type && f.type.startsWith("image/")) || IMG_RE.test(f.name);

async function walkEntry(entry, parentPath, out) {
  if (entry.isFile) {
    try {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      if (isImageFile(file)) out.push({ file, folder: parentPath });
    } catch { /* skip unreadable entry */ }
  } else if (entry.isDirectory) {
    const childPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    const reader = entry.createReader();
    let batch;
    do {
      try {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      } catch {
        break;
      }
      for (const e of batch) await walkEntry(e, childPath, out);
    } while (batch.length > 0);
  }
}

async function filesFromDataTransfer(dt) {
  const out = [];
  const items = dt.items ? Array.from(dt.items) : [];
  const entries = items
    .map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (entries.length) {
    for (const e of entries) await walkEntry(e, "", out);
  } else {
    for (const f of Array.from(dt.files || []))
      if (isImageFile(f)) out.push({ file: f, folder: "" });
  }
  return out;
}

const ASPECTS = [
  { key: "free", label: "Free" },
  { key: "orig", label: "Original" },
  { key: "1:1", label: "1:1", v: 1 },
  { key: "3:2", label: "3:2", v: 3 / 2 },
  { key: "4:3", label: "4:3", v: 4 / 3 },
  { key: "16:9", label: "16:9", v: 16 / 9 },
  { key: "4:5", label: "4:5", v: 4 / 5 },
];
const swapLabel = (label) => {
  const m = label.match(/^(\d+):(\d+)$/);
  return m ? `${m[2]}:${m[1]}` : label;
};
const PAD = 20;
const MIN_CROP = 64;

const FILMSTRIP_MIN_H = 76;
const FILMSTRIP_MAX_H = 184;
const SIDEBAR_MIN_W = 208;
const SIDEBAR_MAX_W = 416;
const META_MIN_W = 248;
const META_MAX_W = 420;

export {
  NATIVE, photoURL, thumbURL, proxyURL, PROXY_LONG, FLIP_MAX_JUMP, EMPTY_STAMP,
  FULL_RES_SIZE_LIMIT, isFullResEligible, editSrcURL,
  mapStampStrokes, mapRedEyeEdits, downsampleSmooth, bakePreview, cachePreviewToDisk, setDrainFillJobs,
  uid, clamp, rad, rot, irot, fmtMB, fmtSize, fmtPresetSub, baseName, isUnder, deriveRoot,
  imgCache, exifCache, getCachedImage, loadImage, toBlobAsync, makeSizeSolver, bakeCanvas,
  isImageFile, walkEntry, filesFromDataTransfer,
  ASPECTS, swapLabel, PAD, MIN_CROP,
  FILMSTRIP_MIN_H, FILMSTRIP_MAX_H, SIDEBAR_MIN_W, SIDEBAR_MAX_W, META_MIN_W, META_MAX_W,
};
