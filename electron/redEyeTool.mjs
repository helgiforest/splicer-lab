/* ============================================================
   Red-eye correction math — used by:
     - the live WebGL preview in src/App.jsx (GLImage composites this
       CPU-side per texture upload, same as electron/stampTool.mjs)
     - the renderer's CPU bake paths (bakePreview/bakeCanvas/the
       histogram sampler in src/App.jsx)
     - the native export pipeline (bakeRaw in electron/main.cjs)

   .mjs under electron/ on purpose — see electron/colorAdjust.mjs's
   header for the rationale (ESM regardless of package.json, packaged
   by electron-builder's "electron/**" allowlist).

   Two steps, deliberately split:

   1. detectRedEye() runs ONCE, when the user drags a box around an eye
      (on whatever buffer the editor has at hand — the proxy). It finds
      the red pupil inside the box and fits an ellipse to it; that
      ellipse (center, per-axis spread, correlation) is what gets STORED,
      in original-image pixels. Re-detecting at every render instead
      would let the fit drift between the proxy, a deep-zoom tile and the
      full-res export (different pixels → slightly different blob), so
      the same edit would look different depending on where it was
      rendered.

      Detection: per-pixel "redness" = (R − max(G,B)) / R, thresholded
      relative to the box's own reddest pixel; then only the 8-connected
      component nearest the box's CENTER is kept (a flood fill), so a
      reddish patch of skin or a lip at the box's edge can't hijack the
      fit. The ellipse comes from that component's redness-weighted mean
      and covariance (second moments). For a filled disk of radius R the
      standard deviation along each axis is R/2, so "pupil edge" is at
      Mahalanobis distance 2.

   2. applyRedEyeToRGBBuffer() replays stored ellipses against any buffer.
      Weight per pixel = soft elliptical mask (logistic falloff around the
      pupil edge, scaled by the user's Size) × a redness gate (a pixel
      that isn't actually red — the white catchlight, the iris rim —
      stays as it is). Corrected color = a NEUTRAL dark gray built from
      the pixel's own green/blue light (the red channel is exactly what's
      contaminated by the flash reflection, so it can't be trusted for
      brightness), scaled down by Darken. Everything is blended in LINEAR
      light (IEC 61966-2-1 sRGB curve, same as colorAdjust.mjs) so the
      soft edge falls off the way a physical blend of two lights would.

   Entry shape (stored, original-image px):
     { x, y, sx, sy, rho, size, darken }
       x, y    — pupil center
       sx, sy  — per-axis standard deviation of the detected pupil
       rho     — x/y correlation (−1..1), lets the ellipse tilt
       size    — user multiplier on the pupil radius (default 1)
       darken  — 0..1, how dark the corrected pupil gets (default 0.5)
   ============================================================ */

export const REDEYE_DEFAULT_SIZE = 1;
export const REDEYE_DEFAULT_DARKEN = 0.5;
const REDEYE_MIN_PIXELS = 4;         // a "pupil" smaller than this is noise, not an eye
// Redness scale for reference: neutral skin ≈ 0.20, warm film skin/eyelid ≈ 0.28-0.33,
// a flash-lit red pupil ≈ 0.45-0.85.
const REDEYE_MIN_REDNESS = 0.36;     // box's reddest pixel must be at least this red to count as a red eye
const REDEYE_GATE_LO = 0.34;         // redness gate: below this a pixel is left alone (protects warm skin & eyelids)...
const REDEYE_GATE_HI = 0.56;         // ...above this it's fully corrected
const REDEYE_EDGE_CENTER = 1.20;     // mask is 50% slightly past fitted pupil edge
const REDEYE_EDGE_SHARPNESS = 12;    // logistic slope of the mask around that point
const REDEYE_MASK_REACH = 1.75;      // mask evaluated out to this × pupil radius, zero beyond
const REDEYE_MAX_ASPECT = 1.3;       // real pupils are round (only slightly oval in 3/4 view)
const REDEYE_RHO_LIMIT = 0.95;       // keeps the ellipse's (1 − rho²) denominator away from 0

export function isEmptyRedEye(list) {
  return !list || list.length === 0;
}

/* Drops anything malformed and fills defaults, so every read site can
   trust the shape (see feedback on persisted-data migration: normalize at
   every read). Number.isFinite rather than truthiness — 0 is a valid
   darken. */
export function normalizeRedEye(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || !Number.isFinite(e.x) || !Number.isFinite(e.y) || !(e.sx > 0) || !(e.sy > 0)) continue;
    out.push({
      x: e.x, y: e.y, sx: e.sx, sy: e.sy,
      rho: Number.isFinite(e.rho) ? Math.max(-REDEYE_RHO_LIMIT, Math.min(REDEYE_RHO_LIMIT, e.rho)) : 0,
      size: Number.isFinite(e.size) && e.size > 0 ? e.size : REDEYE_DEFAULT_SIZE,
      darken: Number.isFinite(e.darken) ? Math.max(0, Math.min(1, e.darken)) : REDEYE_DEFAULT_DARKEN,
    });
  }
  return out;
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow(Math.max(0, (c + 0.055) / 1.055), 2.4);
}
function linearToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055;
}
const SRGB_TO_LINEAR_LUT = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) t[i] = srgbToLinear(i / 255);
  return t;
})();

function smoothstep(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function redness(r, g, b) {
  return r > 0 ? Math.max(0, (r - Math.max(g, b)) / r) : 0;
}

/* Finds the red pupil inside box {x0, y0, x1, y1} (buffer px, inclusive-
   exclusive, clamped to the buffer). Returns { x, y, sx, sy, rho } in
   buffer px, or null when there's no convincing red blob — the caller
   tells the user "no red eye found" rather than guessing. */
export function detectRedEye(buf, width, height, channels, box) {
  const x0 = Math.max(0, Math.floor(Math.min(box.x0, box.x1)));
  const y0 = Math.max(0, Math.floor(Math.min(box.y0, box.y1)));
  const x1 = Math.min(width, Math.ceil(Math.max(box.x0, box.x1)));
  const y1 = Math.min(height, Math.ceil(Math.max(box.y0, box.y1)));
  const bw = x1 - x0, bh = y1 - y0;
  if (bw < 3 || bh < 3) return null;

  const red = new Float32Array(bw * bh);
  let peak = 0;
  let borderSum = 0, borderN = 0;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const o = ((y + y0) * width + x + x0) * channels;
      const r = buf[o], g = buf[o + 1], b = buf[o + 2];
      // very dark pixels have a meaningless redness ratio; also skip bright
      // warm-toned skin (high G & B) when searching for a dark-background pupil
      const v = r < 32 ? 0 : redness(r, g, b);
      red[y * bw + x] = v;
      if (v > peak) peak = v;
      if (x === 0 || x === bw - 1 || y === 0 || y === bh - 1) { borderSum += v; borderN++; }
    }
  }
  if (peak < REDEYE_MIN_REDNESS) return null;
  const skinBase = borderN ? borderSum / borderN : 0;
  const cx = (bw - 1) / 2, cy = (bh - 1) / 2;

  // Helper: flood-fill from the above-threshold pixel closest to box center,
  // fill enclosed catchlight holes, and fit moments.
  const tryThreshold = (thr) => {
    let seed = -1, bestD = Infinity;
    for (let i = 0; i < red.length; i++) {
      if (red[i] < thr) continue;
      const dx = (i % bw) - cx, dy = Math.floor(i / bw) - cy;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; seed = i; }
    }
    if (seed < 0) return null;

    const seen = new Uint8Array(red.length);
    const stack = [seed];
    seen[seed] = 1;
    let count = 0, touchesBorder = false;
    while (stack.length) {
      const i = stack.pop();
      const px = i % bw, py = (i - px) / bw;
      if (px === 0 || px === bw - 1 || py === 0 || py === bh - 1) touchesBorder = true;
      count++;
      for (let ny = py - 1; ny <= py + 1; ny++) {
        if (ny < 0 || ny >= bh) continue;
        for (let nx = px - 1; nx <= px + 1; nx++) {
          if (nx < 0 || nx >= bw) continue;
          const j = ny * bw + nx;
          if (seen[j] || red[j] < thr) continue;
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    if (count < REDEYE_MIN_PIXELS) return null;

    // Fill enclosed catchlight holes (only when the blob didn't flood to the box border)
    const outside = new Uint8Array(red.length);
    const extStack = [];
    const pushExt = (j) => { if (!seen[j] && !outside[j]) { outside[j] = 1; extStack.push(j); } };
    for (let x = 0; x < bw; x++) { pushExt(x); pushExt((bh - 1) * bw + x); }
    for (let y = 1; y < bh - 1; y++) { pushExt(y * bw); pushExt(y * bw + bw - 1); }
    while (extStack.length) {
      const i = extStack.pop();
      const px = i % bw, py = (i - px) / bw;
      if (px > 0) pushExt(i - 1);
      if (px + 1 < bw) pushExt(i + 1);
      if (py > 0) pushExt(i - bw);
      if (py + 1 < bh) pushExt(i + bw);
    }

    let sw = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, filledCount = 0;
    const holeWeight = peak * 0.85;
    for (let i = 0; i < red.length; i++) {
      if (!seen[i] && outside[i]) continue;
      const px = i % bw, py = (i - px) / bw;
      const w = seen[i] ? red[i] : holeWeight;
      sw += w; sx += w * px; sy += w * py;
      sxx += w * px * px; syy += w * py * py; sxy += w * px * py;
      filledCount++;
    }
    if (sw <= 0) return null;

    const mx = sx / sw, my = sy / sw;
    const vx = Math.max(sxx / sw - mx * mx, 0) + 1 / 12;
    const vy = Math.max(syy / sw - my * my, 0) + 1 / 12;
    const cxy = sxy / sw - mx * my;
    // Eigenvalues of covariance matrix → principal radii
    const tr = vx + vy;
    const disc = Math.sqrt(Math.max(0, (vx - vy) * (vx - vy) + 4 * cxy * cxy));
    const l1 = Math.max(1 / 12, (tr + disc) / 2);
    const l2 = Math.max(1 / 12, (tr - disc) / 2);
    const aspect = Math.sqrt(l1 / l2);
    const areaFrac = filledCount / (bw * bh);
    return { mx, my, vx, vy, cxy, l1, l2, aspect, areaFrac, touchesBorder };
  };

  // Start above warm skin baseline; if the blob leaks into eyelids/skin
  // (touches border, too big, or stretched like a banana), raise threshold.
  const baseThr = Math.max(0.32, skinBase + 0.10, peak * 0.55);
  let fit = null;
  for (const mult of [1.0, 1.15, 1.3, 1.45]) {
    const thr = Math.min(peak * 0.92, baseThr * mult);
    const cand = tryThreshold(thr);
    if (!cand) break;
    fit = cand;
    if (!cand.touchesBorder && cand.areaFrac <= 0.30 && cand.aspect <= 1.55) break;
  }
  if (!fit) return null;

  // Enforce physically plausible pupil shape: human pupils are round (aspect ≤ 1.3),
  // never a stretched oval covering the eyelids. Clamp major eigenvalue to
  // REDEYE_MAX_ASPECT² × minor, and cap max radius to 35% of the search box.
  const maxSigma = 0.18 * Math.min(bw, bh); // 2·sigma = 36% of box side
  const clampedL2 = Math.min(fit.l2, maxSigma * maxSigma);
  const clampedL1 = Math.min(fit.l1, clampedL2 * REDEYE_MAX_ASPECT * REDEYE_MAX_ASPECT, maxSigma * maxSigma);
  let vx = fit.vx, vy = fit.vy, cxy = fit.cxy;
  if (clampedL1 < fit.l1 || clampedL2 < fit.l2) {
    // Reconstruct covariance from original eigenvectors with clamped eigenvalues
    const angle = 0.5 * Math.atan2(2 * cxy, vx - vy);
    const cs = Math.cos(angle), sn = Math.sin(angle);
    vx = clampedL1 * cs * cs + clampedL2 * sn * sn;
    vy = clampedL1 * sn * sn + clampedL2 * cs * cs;
    cxy = (clampedL1 - clampedL2) * cs * sn;
  }
  const sxOut = Math.sqrt(Math.max(1 / 12, vx));
  const syOut = Math.sqrt(Math.max(1 / 12, vy));
  const rho = Math.max(-REDEYE_RHO_LIMIT, Math.min(REDEYE_RHO_LIMIT, cxy / (sxOut * syOut)));
  return { x: fit.mx + x0, y: fit.my + y0, sx: sxOut, sy: syOut, rho };
}

function applyOne(buf, width, height, channels, e) {
  const size = e.size, rho = e.rho;
  const sx = e.sx * size, sy = e.sy * size;
  const inv = 1 / (1 - rho * rho);
  // pupil edge at Mahalanobis distance 2 (see header) → u = 1 there
  const reach = 2 * REDEYE_MASK_REACH;
  const ex = Math.ceil(sx * reach), ey = Math.ceil(sy * reach);
  const bx0 = Math.max(0, Math.floor(e.x) - ex), bx1 = Math.min(width - 1, Math.ceil(e.x) + ex);
  const by0 = Math.max(0, Math.floor(e.y) - ey), by1 = Math.min(height - 1, Math.ceil(e.y) + ey);
  if (bx1 < bx0 || by1 < by0) return;
  // Non-linear darkening curve (Lightroom-like): default 0.5 produces a deep,
  // natural dark pupil rather than washed-out gray on flash-overexposed eyes.
  const k = Math.pow(1 - 0.90 * e.darken, 1.6);

  // Lightroom-style adaptivePupilColor: sample non-red, non-bright dark pixels
  // in the iris/lash ring (1.1 <= u <= 1.65) so the corrected pupil picks up a
  // subtle natural color cast matching the photo (e.g. warm film tone) rather
  // than looking like a cold synthetic gray dot.
  let ar = 0, ag = 0, ab = 0, an = 0;
  for (let y = by0; y <= by1; y++) {
    const dy = (y - e.y) / sy;
    for (let x = bx0; x <= bx1; x++) {
      const dx = (x - e.x) / sx;
      const u = Math.sqrt((dx * dx - 2 * rho * dx * dy + dy * dy) * inv) / 2;
      if (u < 1.1 || u > 1.65) continue;
      const o = (y * width + x) * channels;
      const r = buf[o], g = buf[o + 1], b = buf[o + 2];
      if (redness(r, g, b) > 0.30) continue; // skip red-eye bleed
      const lum = (r + g + b) / 765;
      if (lum > 0.45 || lum < 0.03) continue; // dark iris/lash pixels only
      ar += SRGB_TO_LINEAR_LUT[r]; ag += SRGB_TO_LINEAR_LUT[g]; ab += SRGB_TO_LINEAR_LUT[b];
      an++;
    }
  }
  let tintR = 1, tintG = 1, tintB = 1;
  if (an >= 6) {
    const mr = ar / an, mg = ag / an, mb = ab / an;
    const avg = (mr + mg + mb) / 3 || 1;
    // Clamp tint gently (±18% around neutral) and fade slightly at max darken
    const strength = 0.55 * (1 - 0.4 * e.darken);
    const clampTint = (v) => 1 + Math.max(-0.18, Math.min(0.18, v / avg - 1)) * strength;
    tintR = clampTint(mr); tintG = clampTint(mg); tintB = clampTint(mb);
  }

  for (let y = by0; y <= by1; y++) {
    const dy = (y - e.y) / sy;
    for (let x = bx0; x <= bx1; x++) {
      const dx = (x - e.x) / sx;
      const u = Math.sqrt((dx * dx - 2 * rho * dx * dy + dy * dy) * inv) / 2;
      if (u > REDEYE_MASK_REACH) continue;
      const m = 1 / (1 + Math.exp(REDEYE_EDGE_SHARPNESS * (u - REDEYE_EDGE_CENTER)));
      const o = (y * width + x) * channels;
      const r = buf[o], g = buf[o + 1], b = buf[o + 2];
      // Protect genuine bright white catchlights (high in both G and B)
      const minGB = Math.min(g, b) / 255;
      const catchlightProtect = 1 - smoothstep(0.58, 0.84, minGB);
      if (catchlightProtect <= 0.001) continue;
      const red = redness(r, g, b);
      // Only slightly relax the redness gate right inside the core pupil (u <= 0.95)
      // while keeping warm skin/eyelids outside strictly untouched.
      const coreBoost = 1 - smoothstep(0.75, 1.05, u);
      const lo = REDEYE_GATE_LO - 0.04 * coreBoost;
      const hi = REDEYE_GATE_HI - 0.06 * coreBoost;
      const w = m * smoothstep(lo, hi, red) * catchlightProtect;
      if (w <= 0.001) continue;
      const lr = SRGB_TO_LINEAR_LUT[r], lg = SRGB_TO_LINEAR_LUT[g], lb = SRGB_TO_LINEAR_LUT[b];
      const neutral = Math.min(lg, lb) * 0.65 + 0.5 * (lg + lb) * 0.35;
      const t = neutral * k;
      const tr = t * tintR, tg = t * tintG, tb = t * tintB;
      buf[o] = Math.round(linearToSrgb(lr + (tr - lr) * w) * 255);
      buf[o + 1] = Math.round(linearToSrgb(lg + (tg - lg) * w) * 255);
      buf[o + 2] = Math.round(linearToSrgb(lb + (tb - lb) * w) * 255);
    }
  }
}

/* Maps stored entries (original-image px) into another buffer's pixel
   space: `project(x, y)` → [x', y'] for the center, plus the rotation
   (radians, same sense as `project`'s own rotation) and scale that space
   applies. The ellipse's shape goes through the matching covariance
   transform Σ' = s²·R·Σ·Rᵀ, so a rotated crop rotates the ellipse with it
   instead of keeping it axis-aligned. size/darken are dimensionless and
   pass through. */
export function mapRedEye(list, project, theta, s) {
  if (isEmptyRedEye(list)) return [];
  const cs = Math.cos(theta), sn = Math.sin(theta);
  return normalizeRedEye(list).map((e) => {
    const a = e.sx * e.sx, b = e.sy * e.sy, c = e.rho * e.sx * e.sy;
    const xx = s * s * (a * cs * cs - 2 * c * sn * cs + b * sn * sn);
    const yy = s * s * (a * sn * sn + 2 * c * sn * cs + b * cs * cs);
    const xy = s * s * ((a - b) * sn * cs + c * (cs * cs - sn * sn));
    const [x, y] = project(e.x, e.y);
    const sx = Math.sqrt(xx), sy = Math.sqrt(yy);
    return { ...e, x, y, sx, sy, rho: xy / (sx * sy) };
  });
}

/* Mutates buf in place (Node Buffer or Uint8ClampedArray) and returns it.
   `list` entries must already be in THIS buffer's pixel space (callers map
   from original-image px, like stamp strokes). No-op on an empty list. */
export function applyRedEyeToRGBBuffer(buf, width, height, channels, list) {
  if (isEmptyRedEye(list)) return buf;
  for (const e of normalizeRedEye(list)) applyOne(buf, width, height, channels, e);
  return buf;
}
