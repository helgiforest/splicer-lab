/* ============================================================
   Local Adjustment Masks — shared math engine (Lightroom-style)
   Supports Linear Gradient, Radial Gradient (with Feather),
   and Brush (Add / Erase with Size, Feather, Flow, Density),
   plus Invert and full per-mask local Develop adjustments.

   All geometry is stored in normalized top-down original-image
   UV coordinates [0..1] (independent of proxy/tile/export size
   and crop/rotation). Used identically by:
     - WebGL mask alpha texture rasterization + GLSL shader (GLImage.jsx)
     - CPU preview/canvas bakes (photoUtils.js)
     - Parallel full-res export (electron/main.cjs + colorWorker.cjs)
   ============================================================ */

import { sampleGuide, computeGuides } from "./colorAdjust.mjs";

export const MASK_ADJUST_KEYS = [
  "exposure", "contrast", "highlights", "shadows", "whites", "blacks",
  "temp", "tint", "saturation", "clarity", "dehaze",
];

export const MASK_DEFAULTS = {
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  temp: 0,
  tint: 0,
  saturation: 0,
  clarity: 0,
  dehaze: 0,
};

export const MASK_BRUSH_DEFAULTS = {
  size: 0.08,      // radius as fraction of min(iw, ih)
  feather: 0.5,    // 0..1
  flow: 0.7,       // 0..1
  density: 1.0,    // 0..1
};

const EV_RANGE = 2.5;
const TEMP_STRENGTH = 0.35;
const TINT_STRENGTH = 0.25;
const CONTRAST_AMP = 0.14;
const HI_STRENGTH = 0.42;
const SH_STRENGTH = 0.46;
const WHITES_STRENGTH = 0.28;
const BLACKS_STRENGTH = 0.24;
const SAT_STRENGTH = 1.0;
const CLARITY_STRENGTH = 0.75;
const DEHAZE_STRENGTH = 0.65;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function smoothstep(e0, e1, x) {
  const d = e1 - e0;
  if (Math.abs(d) < 1e-6) return x >= e1 ? 1 : 0;
  const t = clamp01((x - e0) / d);
  return t * t * (3 - 2 * t);
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow(Math.max(0, (c + 0.055) / 1.055), 2.4);
}
function linearToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055;
}

const SRGB_TO_LIN_LUT = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) t[i] = srgbToLinear(i / 255);
  return t;
})();

const LIN_TO_SRGB_MAX = 4096;
const LIN_TO_SRGB_LUT = (() => {
  const t = new Float64Array(LIN_TO_SRGB_MAX + 1);
  for (let i = 0; i <= LIN_TO_SRGB_MAX; i++) t[i] = linearToSrgb(i / LIN_TO_SRGB_MAX);
  return t;
})();

function fastLinToSrgb(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return LIN_TO_SRGB_LUT[(x * LIN_TO_SRGB_MAX + 0.5) | 0];
}

export function defaultMaskAdjust() {
  return { ...MASK_DEFAULTS };
}

export function normalizeMaskAdjust(adj) {
  const out = { ...MASK_DEFAULTS };
  if (!adj || typeof adj !== "object") return out;
  for (const k of MASK_ADJUST_KEYS) {
    const v = adj[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

export function isDefaultMaskAdjust(adj) {
  if (!adj) return true;
  for (const k of MASK_ADJUST_KEYS) {
    if ((adj[k] || 0) !== 0) return false;
  }
  return true;
}

export function isEmptyMasks(masks) {
  return !Array.isArray(masks) || masks.length === 0;
}

export function hasActiveMasks(masks) {
  if (!Array.isArray(masks) || !masks.length) return false;
  return masks.some((m) => m && m.enabled !== false && !isDefaultMaskAdjust(m.adjust));
}

export function normalizeMask(m, idx = 0) {
  if (!m || typeof m !== "object") return null;
  const type = m.type === "linear" || m.type === "radial" || m.type === "brush" ? m.type : null;
  if (!type) return null;
  let geom;
  if (type === "linear") {
    const g = m.geom || {};
    geom = {
      x0: Number.isFinite(g.x0) ? g.x0 : 0.5,
      y0: Number.isFinite(g.y0) ? g.y0 : 0.0,
      x1: Number.isFinite(g.x1) ? g.x1 : 0.5,
      y1: Number.isFinite(g.y1) ? g.y1 : 0.5,
    };
  } else if (type === "radial") {
    const g = m.geom || {};
    geom = {
      cx: Number.isFinite(g.cx) ? g.cx : 0.5,
      cy: Number.isFinite(g.cy) ? g.cy : 0.5,
      rx: Math.max(0.005, Number.isFinite(g.rx) ? g.rx : 0.25),
      ry: Math.max(0.005, Number.isFinite(g.ry) ? g.ry : 0.25),
      angle: Number.isFinite(g.angle) ? g.angle : 0,
      feather: clamp01(Number.isFinite(g.feather) ? g.feather : 0.5),
    };
  } else {
    const rawStrokes = Array.isArray(m.geom?.strokes) ? m.geom.strokes : [];
    geom = {
      strokes: rawStrokes
        .filter((s) => s && Array.isArray(s.points) && s.points.length > 0)
        .map((s) => ({
          mode: s.mode === "erase" ? "erase" : "add",
          size: Math.max(0.002, Math.min(0.45, Number.isFinite(s.size) ? s.size : MASK_BRUSH_DEFAULTS.size)),
          feather: clamp01(Number.isFinite(s.feather) ? s.feather : MASK_BRUSH_DEFAULTS.feather),
          flow: clamp01(Number.isFinite(s.flow) ? s.flow : MASK_BRUSH_DEFAULTS.flow),
          density: clamp01(Number.isFinite(s.density) ? s.density : MASK_BRUSH_DEFAULTS.density),
          points: s.points
            .filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
            .map(([x, y]) => [x, y]),
        }))
        .filter((s) => s.points.length > 0),
    };
  }
  const typeName = type === "linear" ? "Linear Gradient" : type === "radial" ? "Radial Gradient" : "Brush";
  return {
    id: typeof m.id === "string" && m.id ? m.id : `m_${idx}_${Date.now()}`,
    name: typeof m.name === "string" && m.name ? m.name : `${typeName} ${idx + 1}`,
    type,
    invert: !!m.invert,
    enabled: m.enabled !== false,
    geom,
    adjust: normalizeMaskAdjust(m.adjust),
  };
}

export function normalizeMasks(masks) {
  if (!Array.isArray(masks) || !masks.length) return [];
  const out = [];
  for (let i = 0; i < masks.length; i++) {
    const nm = normalizeMask(masks[i], i);
    if (nm) out.push(nm);
  }
  return out;
}

export function compileMaskAdjust(adj) {
  const a = normalizeMaskAdjust(adj);
  const ev = (a.exposure / 100) * EV_RANGE;
  const temp = a.temp / 100;
  const tint = a.tint / 100;
  return {
    expGain: Math.pow(2, ev),
    shoulderKnee: 1 - 0.32 * Math.min(1, Math.max(0, ev / 2)),
    wbR: Math.max(0.1, 1 + temp * TEMP_STRENGTH + tint * TINT_STRENGTH * 0.3),
    wbG: Math.max(0.1, 1 - tint * TINT_STRENGTH),
    wbB: Math.max(0.1, 1 - temp * TEMP_STRENGTH + tint * TINT_STRENGTH * 0.3),
    satGain: 1 + (a.saturation / 100) * SAT_STRENGTH,
    contrastS: (a.contrast / 100) * CONTRAST_AMP,
    hiAmt: (a.highlights / 100) * HI_STRENGTH,
    shAmt: (a.shadows / 100) * SH_STRENGTH,
    whitesAmt: (a.whites / 100) * WHITES_STRENGTH,
    blacksAmt: (a.blacks / 100) * BLACKS_STRENGTH,
    clarityAmt: (a.clarity / 100) * CLARITY_STRENGTH,
    dehazeAmt: (a.dehaze / 100) * DEHAZE_STRENGTH,
  };
}

export function maskNeedsGuides(compiled) {
  return compiled.clarityAmt !== 0 || compiled.dehazeAmt !== 0;
}

/* Signature of mask geometry only (used for caching rasterized alpha textures) */
export function maskGeomKey(mask, iw, ih) {
  const q = (v) => Math.round(v * 10000);
  const ar = iw && ih ? Math.round((iw / ih) * 1000) : 1000;
  if (mask.type === "linear") {
    const g = mask.geom;
    return `L|${ar}|${mask.invert ? 1 : 0}|${q(g.x0)},${q(g.y0)},${q(g.x1)},${q(g.y1)}`;
  }
  if (mask.type === "radial") {
    const g = mask.geom;
    return `R|${ar}|${mask.invert ? 1 : 0}|${q(g.cx)},${q(g.cy)},${q(g.rx)},${q(g.ry)},${q(g.angle)},${q(g.feather)}`;
  }
  const st = mask.geom?.strokes || [];
  const sSig = st.map((s) => {
    const p0 = s.points[0] || [0, 0];
    const pL = s.points[s.points.length - 1] || [0, 0];
    return `${s.mode === "erase" ? "E" : "A"}${q(s.size)}:${q(s.feather)}:${q(s.flow)}:${q(s.density)}:${s.points.length}:${q(p0[0])},${q(p0[1])}:${q(pL[0])},${q(pL[1])}`;
  }).join(";");
  return `B|${ar}|${mask.invert ? 1 : 0}|${sSig}`;
}

/* Evaluate linear or radial mask alpha [0..1] at original-image normalized UV (u, v) */
export function evalSimpleMaskAlpha(mask, u, v, iw, ih) {
  const w = iw || 1, h = ih || 1;
  let a = 0;
  if (mask.type === "linear") {
    const { x0, y0, x1, y1 } = mask.geom;
    const dx = (x1 - x0) * w;
    const dy = (y1 - y0) * h;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-6) {
      a = 0.5;
    } else {
      const px = (u - x0) * w;
      const py = (v - y0) * h;
      const t = (px * dx + py * dy) / len2;
      a = 1 - smoothstep(0, 1, t);
    }
  } else if (mask.type === "radial") {
    const { cx, cy, rx, ry, angle, feather } = mask.geom;
    const dx = (u - cx) * w;
    const dy = (v - cy) * h;
    const cs = Math.cos(angle || 0);
    const sn = Math.sin(angle || 0);
    const lx = dx * cs + dy * sn;
    const ly = -dx * sn + dy * cs;
    const erx = Math.max(1e-4, rx * w);
    const ery = Math.max(1e-4, ry * h);
    const d = Math.hypot(lx / erx, ly / ery);
    // Outward feather (matching Brush): solid core inside (rx, ry) has 100% effect,
    // soft feather falloff extends outward from 1.0 to 1.0 + feather.
    const f = clamp01(feather ?? 0.5);
    const rOut = 1 + f;
    a = d <= 1 ? 1 : d >= rOut ? 0 : 1 - smoothstep(1, rOut, d);
  }
  return mask.invert ? 1 - a : a;
}

/* Rasterize a single mask into an RGBA Uint8Array (alpha stored in R,G,B,A)
   covering the FULL unrotated original image [0..1] at width mw × mh.
   Brush masks accumulate stroke-by-stroke with true flow/density semantics
   so a continuous stroke never double-stamps over itself. */
export function rasterizeMaskAlpha(mask, mw, mh, iw, ih) {
  const n = mw * mh;
  const buf = new Float32Array(n);
  const w = iw > 0 ? iw : mw;
  const h = ih > 0 ? ih : mh;

  if (mask.type === "linear" || mask.type === "radial") {
    for (let y = 0; y < mh; y++) {
      const v = (y + 0.5) / mh;
      const row = y * mw;
      for (let x = 0; x < mw; x++) {
        const u = (x + 0.5) / mw;
        buf[row + x] = evalSimpleMaskAlpha(mask, u, v, w, h);
      }
    }
  } else if (mask.type === "brush") {
    const strokes = mask.geom?.strokes || [];
    const minOrig = Math.min(w, h);
    const scaleX = mw / w;
    const scaleY = mh / h;
    const isoScale = Math.min(scaleX, scaleY);
    const strokeBuf = new Float32Array(n);
    for (const s of strokes) {
      const pts = s.points;
      if (!pts || !pts.length) continue;
      strokeBuf.fill(0);
      const rCore = Math.max(1.2, (s.size || MASK_BRUSH_DEFAULTS.size) * minOrig * isoScale);
      const f = clamp01(s.feather ?? MASK_BRUSH_DEFAULTS.feather);
      // Outward feather (Lightroom convention): solid core has radius rCore,
      // soft feather falloff extends outward from rCore to rCore * (1 + f).
      const rPx = rCore * (1 + f);
      const rIn = rCore / Math.max(rPx, 1e-6);
      const flow = clamp01(s.flow ?? MASK_BRUSH_DEFAULTS.flow);
      const density = clamp01(s.density ?? MASK_BRUSH_DEFAULTS.density);
      const isErase = s.mode === "erase";

      // Track dirty bounding box for fast per-stroke compositing
      let dMinX = mw, dMinY = mh, dMaxX = -1, dMaxY = -1;
      const stampDab = (cx, cy) => {
        const x0 = Math.max(0, Math.floor(cx - rPx));
        const x1 = Math.min(mw - 1, Math.ceil(cx + rPx));
        const y0 = Math.max(0, Math.floor(cy - rPx));
        const y1 = Math.min(mh - 1, Math.ceil(cy + rPx));
        if (x0 > x1 || y0 > y1) return;
        if (x0 < dMinX) dMinX = x0;
        if (y0 < dMinY) dMinY = y0;
        if (x1 > dMaxX) dMaxX = x1;
        if (y1 > dMaxY) dMaxY = y1;
        const invR = 1 / rPx;
        for (let y = y0; y <= y1; y++) {
          const dy = y + 0.5 - cy;
          const dy2 = dy * dy;
          const row = y * mw;
          for (let x = x0; x <= x1; x++) {
            const dx = x + 0.5 - cx;
            const d2 = dx * dx + dy2;
            if (d2 >= rPx * rPx) continue;
            const nd = Math.sqrt(d2) * invR;
            const val = nd <= rIn ? 1 : 1 - smoothstep(rIn, 1, nd);
            if (val > strokeBuf[row + x]) strokeBuf[row + x] = val;
          }
        }
      };

      const step = Math.max(0.75, rCore * 0.22);
      for (let i = 0; i < pts.length; i++) {
        const ax = pts[i][0] * mw;
        const ay = pts[i][1] * mh;
        if (i === 0) {
          stampDab(ax, ay);
        } else {
          const px = pts[i - 1][0] * mw;
          const py = pts[i - 1][1] * mh;
          const dist = Math.hypot(ax - px, ay - py);
          const steps = Math.max(1, Math.ceil(dist / step));
          for (let k = 1; k <= steps; k++) {
            const t = k / steps;
            stampDab(px + (ax - px) * t, py + (ay - py) * t);
          }
        }
      }

      if (dMaxX >= dMinX && dMaxY >= dMinY) {
        const target = isErase ? 0 : density;
        for (let y = dMinY; y <= dMaxY; y++) {
          const row = y * mw;
          for (let x = dMinX; x <= dMaxX; x++) {
            const sv = strokeBuf[row + x];
            if (sv <= 1e-4) continue;
            const cur = buf[row + x];
            if (isErase) {
              buf[row + x] = cur * (1 - sv * flow);
            } else {
              // Build toward density smoothly with flow (never exceeding density if already below)
              const next = cur + (target - cur) * (sv * flow);
              buf[row + x] = target > cur ? next : cur;
            }
          }
        }
      }
    }
    if (mask.invert) {
      for (let i = 0; i < n; i++) buf[i] = 1 - buf[i];
    }
  }

  return buf;
}

/* Pack Float32Array alpha [0..1] into RGBA Uint8Array (for WebGL TEXTURE3) */
export function packMaskRGBA(alphaBuf) {
  const n = alphaBuf.length;
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(clamp01(alphaBuf[i]) * 255);
    const o = i * 4;
    rgba[o] = v;
    rgba[o + 1] = v;
    rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }
  return rgba;
}

/* Compute an aspect-preserving mask texture resolution up to maxDim */
export function maskTexSize(iw, ih, maxDim = 512) {
  const w = iw > 0 ? iw : maxDim;
  const h = ih > 0 ? ih : maxDim;
  const s = Math.min(1, maxDim / Math.max(w, h));
  return {
    mw: Math.max(8, Math.round(w * s)),
    mh: Math.max(8, Math.round(h * s)),
  };
}

function sampleMaskBilinear(alphaBuf, mw, mh, u, v) {
  const fx = Math.min(Math.max(u * mw - 0.5, 0), mw - 1);
  const fy = Math.min(Math.max(v * mh - 0.5, 0), mh - 1);
  const x0 = fx | 0, y0 = fy | 0;
  const x1 = x0 + 1 < mw ? x0 + 1 : mw - 1;
  const y1 = y0 + 1 < mh ? y0 + 1 : mh - 1;
  const tx = fx - x0, ty = fy - y0;
  const top = alphaBuf[y0 * mw + x0] + (alphaBuf[y0 * mw + x1] - alphaBuf[y0 * mw + x0]) * tx;
  const bot = alphaBuf[y1 * mw + x0] + (alphaBuf[y1 * mw + x1] - alphaBuf[y1 * mw + x0]) * tx;
  return top + (bot - top) * ty;
}

/* Per-pixel local adjustment math — KEEP IN SYNC WITH MASK_FRAG in GLImage.jsx.
   Inputs: r8,g8,b8 in 0..255, compiled mask adjust `c`, mask weight `m` [0..1],
   optional guide sample `gd` ([fine, mid, coarse, dark]). Writes 0..255 into out. */
export function applyLocalAdjustPixel(r8, g8, b8, c, m, gd, out) {
  if (m <= 0.002) {
    out[0] = r8; out[1] = g8; out[2] = b8;
    return out;
  }
  const sr = r8 / 255, sg = g8 / 255, sb = b8 / 255;
  let lr = SRGB_TO_LIN_LUT[r8] * c.wbR;
  let lg = SRGB_TO_LIN_LUT[g8] * c.wbG;
  let lb = SRGB_TO_LIN_LUT[b8] * c.wbB;
  if (lr < 0) lr = 0; if (lg < 0) lg = 0; if (lb < 0) lb = 0;

  if (gd && c.dehazeAmt !== 0) {
    const darkLin = srgbToLinear(gd[3]);
    const midLum = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    if (c.dehazeAmt > 0) {
      const k = 1 + c.dehazeAmt * 0.85 * Math.min(1, darkLin * 1.4);
      const lift = c.dehazeAmt * 0.04 * (1 - smoothstep(0, 0.2, midLum));
      lr = Math.max(0, lr * k - lift * 0.4);
      lg = Math.max(0, lg * k - lift * 0.4);
      lb = Math.max(0, lb * k - lift * 0.4);
    } else {
      const haze = -c.dehazeAmt * 0.35;
      lr += (0.85 - lr) * haze;
      lg += (0.85 - lg) * haze;
      lb += (0.85 - lb) * haze;
    }
  }

  lr *= c.expGain; lg *= c.expGain; lb *= c.expGain;
  if (c.shoulderKnee < 1) {
    const y = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    if (y > c.shoulderKnee) {
      const kn = c.shoulderKnee;
      const scale = (kn + (1 - kn) * (1 - Math.exp(-(y - kn) / (1 - kn)))) / y;
      lr *= scale; lg *= scale; lb *= scale;
    }
  }

  if (c.satGain !== 1) {
    const gray = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    lr = gray + (lr - gray) * c.satGain;
    lg = gray + (lg - gray) * c.satGain;
    lb = gray + (lb - gray) * c.satGain;
  }

  let cr = fastLinToSrgb(lr);
  let cg = fastLinToSrgb(lg);
  let cb = fastLinToSrgb(lb);

  if (c.contrastS !== 0) {
    const TAU = 6.283185307;
    cr -= c.contrastS * Math.sin(TAU * clamp01(cr));
    cg -= c.contrastS * Math.sin(TAU * clamp01(cg));
    cb -= c.contrastS * Math.sin(TAU * clamp01(cb));
  }

  if (c.hiAmt !== 0 || c.shAmt !== 0) {
    const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    const hMask = smoothstep(0.32, 1.0, lum);
    const sMask = 1 - smoothstep(0.0, 0.55, lum);
    const d = c.hiAmt * hMask + c.shAmt * sMask;
    if (d >= 0) {
      cr += d * (1 - cr); cg += d * (1 - cg); cb += d * (1 - cb);
    } else {
      cr += d * cr; cg += d * cg; cb += d * cb;
    }
  }

  if (gd && c.clarityAmt !== 0) {
    const lumC = clamp01(0.2126 * cr + 0.7152 * cg + 0.0722 * cb);
    const mid = 1 - (2 * lumC - 1) * (2 * lumC - 1);
    const det = c.clarityAmt * (lumC - gd[1]) * (0.3 + 0.7 * mid);
    cr += det; cg += det; cb += det;
  }

  if (c.whitesAmt !== 0 || c.blacksAmt !== 0) {
    const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    const d = c.whitesAmt * smoothstep(0.45, 1.0, lum) + c.blacksAmt * (1 - smoothstep(0.0, 0.55, lum));
    cr += d; cg += d; cb += d;
  }

  cr = clamp01(cr); cg = clamp01(cg); cb = clamp01(cb);
  out[0] = Math.round((sr + (cr - sr) * m) * 255);
  out[1] = Math.round((sg + (cg - sg) * m) * 255);
  out[2] = Math.round((sb + (cb - sb) * m) * 255);
  return out;
}

/* Prepare active masks (compiled adjust + rasterized alpha buffer) once per
   buffer bake, reusable across worker strips during parallel full-res export. */
export function prepareMasks(masks, iw, ih, maxDim = 512) {
  if (!hasActiveMasks(masks)) return [];
  const { mw, mh } = maskTexSize(iw, ih, maxDim);
  const prepared = [];
  for (const raw of masks) {
    if (!raw || raw.enabled === false || isDefaultMaskAdjust(raw.adjust)) continue;
    const m = normalizeMask(raw);
    if (!m) continue;
    const c = compileMaskAdjust(m.adjust);
    const isSimple = m.type === "linear" || m.type === "radial";
    prepared.push({
      mask: m,
      c,
      needGuides: maskNeedsGuides(c),
      alpha: isSimple ? null : rasterizeMaskAlpha(m, mw, mh, iw, ih),
      mw, mh,
    });
  }
  return prepared;
}

/* Apply prepared masks to horizontal rows [yStart, yEnd) of a cropped/rotated
   RGB(A) buffer.
   crop = { iw, ih, theta, qcx, qcy, cw, ch } (defaults to full unrotated image). */
export function applyMasksRows(buf, width, height, channels, prepared, crop, yStart = 0, yEnd = height, guides = null) {
  if (!prepared || !prepared.length) return buf;
  const iw = crop?.iw || width;
  const ih = crop?.ih || height;
  const cw = crop?.cw || iw;
  const ch = crop?.ch || ih;
  const qcx = crop?.qcx || 0;
  const qcy = crop?.qcy || 0;
  const theta = ((crop?.theta || 0) * Math.PI) / 180;
  const cs = Math.cos(theta);
  const sn = Math.sin(theta);
  const y0 = Math.max(0, yStart | 0);
  const y1 = Math.min(height, yEnd | 0);
  const out = [0, 0, 0];
  const gd = guides ? [0, 0, 0, 0] : null;

  for (let y = y0; y < y1; y++) {
    const oy = ((y + 0.5) / height - 0.5) * ch;
    for (let x = 0; x < width; x++) {
      const ox = ((x + 0.5) / width - 0.5) * cw;
      const rx = ox * cs + oy * sn;
      const ry = -ox * sn + oy * cs;
      const u = 0.5 + (qcx + rx) / iw;
      const v = 0.5 + (qcy + ry) / ih;
      const o = (y * width + x) * channels;
      let r = buf[o], g = buf[o + 1], b = buf[o + 2];
      let gdLoaded = false;
      for (let i = 0; i < prepared.length; i++) {
        const pm = prepared[i];
        const m = pm.alpha
          ? sampleMaskBilinear(pm.alpha, pm.mw, pm.mh, u, v)
          : evalSimpleMaskAlpha(pm.mask, u, v, iw, ih);
        if (m <= 0.002) continue;
        if (gd && pm.needGuides && !gdLoaded) {
          sampleGuide(guides, x, y, width, height, gd);
          gdLoaded = true;
        }
        applyLocalAdjustPixel(r, g, b, pm.c, m, pm.needGuides && gd ? gd : null, out);
        r = out[0]; g = out[1]; b = out[2];
      }
      buf[o] = r; buf[o + 1] = g; buf[o + 2] = b;
    }
  }
  return buf;
}

export function applyMasksToRGBBuffer(buf, width, height, channels, masks, crop = null, opts = {}) {
  const iw = crop?.iw || width;
  const ih = crop?.ih || height;
  const prepared = prepareMasks(masks, iw, ih, 512);
  if (!prepared.length) return buf;
  const needGuides = prepared.some((p) => p.needGuides);
  const guides = needGuides
    ? (opts.guides || computeGuides(buf, width, height, channels, { scale: opts.scale || 1, origDiag: opts.origDiag || Math.hypot(iw, ih), maskOnly: true }))
    : null;
  return applyMasksRows(buf, width, height, channels, prepared, crop, 0, height, guides);
}
