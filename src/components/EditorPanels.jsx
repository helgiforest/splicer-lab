import { memo, useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import {
  CURRENT_PV, compileAdjust, needsGuides, computeGuides,
  applyAdjustToRGBBuffer, computeAutoWhiteBlack,
  isDefaultHsl, isDefaultCurve,
} from "../../electron/colorAdjust.mjs";
import ToneCurve, { CurveChannels } from "./ToneCurve.jsx";
import SelectiveColor from "./SelectiveColor.jsx";
import { isEmptyStamp, applyStampToRGBBuffer } from "../../electron/stampTool.mjs";
import { isEmptyRedEye, applyRedEyeToRGBBuffer } from "../../electron/redEyeTool.mjs";
import {
  rad, clamp, loadImage, getCachedImage, fmtSize, thumbURL, editSrcURL, mapStampStrokes, mapRedEyeEdits,
  FILMSTRIP_MIN_H, FILMSTRIP_MAX_H,
} from "../utils/photoUtils.js";
import { formatHistoryTime } from "../utils/historyUtils.js";
import { I, Tip, RatingStars, RangeTrack, fmtSigned, CHEVRON, EYEDROPPER, Thumb } from "./ui.jsx";
import { fillRedraws } from "../editor/GLImage.jsx";

/* ---------- live RGB histogram ----------
   Caches one small (~480px-long-edge) downsampled RGBA buffer per photo
   PER CROP (drawn from the proxy image with the exact same crop/rotate
   canvas transform bakePreview uses — see sampleCroppedRGBBuffer — so the
   histogram reflects what the crop rectangle actually contains, not the
   whole original frame), then on every adjust change re-runs the shared
   CPU applyAdjustToRGBBuffer over that small buffer and rebins — cheap
   enough (tens of thousands of pixels) to redo on every slider tick. */

/* A real Gaussian kernel, not a fixed small hand-written tap list — lets
   sigma/radius be tuned directly rather than guessing a bigger tap array.
   A raw per-value histogram of GAIN-STRETCHED 8-bit data is genuinely
   comb-shaped (stretching 256 discrete input levels by, say, exposureGain
   > 1 means some output bins are mathematically unreachable by any input
   — real empty gaps, not noise, worse the harder any slider pushes) —
   every serious histogram display (Lightroom, Photoshop, Capture One
   included) smooths its bins before drawing for exactly this reason. An
   earlier, narrower 5-tap kernel here (effectively sigma≈1) turned out to
   still look "scattered" at even a small +5% exposure push per direct
   user testing — sigma=2.2/radius=6 is wide enough to read as a clean,
   continuous curve at any slider position while still preserving the
   distribution's real macro-shape (it doesn't reach far enough to blur
   separate major peaks into each other). Real clipping at 0/255 is
   reported separately, from the UNsmoothed raw counts (see clipFrac
   below) — smoothing would otherwise mute a hard clip spike into looking
   like "some pixels are bright," not "these are actually clipped." */
function gaussianKernel(sigma, radius) {
  const k = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    k[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
}
const HIST_SMOOTH_KERNEL = gaussianKernel(2.2, 6);

// Edge-clamped (repeats the boundary bin) rather than treating out-of-
// range taps as zero, so the 0 and 255 bins don't get artificially
// shrunk purely from having fewer neighbors to average with.
function smoothHistBins(arr) {
  const out = new Float64Array(256);
  const k = HIST_SMOOTH_KERNEL, radius = (k.length - 1) / 2;
  for (let i = 0; i < 256; i++) {
    let sum = 0;
    for (let j = -radius; j <= radius; j++) sum += arr[Math.min(255, Math.max(0, i + j))] * k[j + radius];
    out[i] = sum;
  }
  return out;
}

const HIST_SAMPLE_DIM = 256; // crisp smoothed histogram at low CPU cost
// a clipped edge bin needs to hold a REAL, visible fraction of the sample
// to warn about — a handful of naturally pure-black/white pixels (a deep
// shadow, a specular highlight) exists in almost every photo and isn't
// what "clipping" means here.
const HIST_CLIP_FRACTION = 0.004;

/* The histogram's own equivalent of bakePreview's canvas crop/rotate
   transform (src/App.jsx, same qcx/qcy/theta/cw/ch math) — deliberately a
   SEPARATE small function, not a shared call, because bakePreview also
   needs to encode a JPEG for the commit/export path (load-bearing, kept
   untouched here) while this only ever needs raw pixels for statistics.
   Keep the transform math hand-in-sync with bakePreview if either changes.
   `crop` may be null (rect/view not ready yet) — falls back to the whole
   original frame, same default bakePreview itself uses. */
async function sampleCroppedRGBBuffer(srcUrl, origW, origH, crop, maxDim) {
  const img = await loadImage(srcUrl);
  const s0 = img.naturalWidth / origW;
  const e = crop || { theta: 0, qcx: 0, qcy: 0, cw: origW, ch: origH, stamp: [] };
  let outW = e.cw * s0, outH = e.ch * s0;
  const cap = maxDim / Math.max(outW, outH);
  if (cap < 1) { outW *= cap; outH *= cap; }
  outW = Math.max(1, Math.round(outW));
  outH = Math.max(1, Math.round(outH));
  const s = outW / e.cw;
  const canvas = document.createElement("canvas");
  canvas.width = outW; canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.translate(outW / 2, outH / 2);
  ctx.scale(s / s0, s / s0);
  ctx.rotate(rad(e.theta));
  ctx.translate(-e.qcx * s0, -e.qcy * s0);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  const id = ctx.getImageData(0, 0, outW, outH);
  if (!isEmptyStamp(e.stamp)) {
    // Skip heavy content-aware `remove` strokes in tiny histogram/hue samples:
    // they don't measurably change global RGB/hue distributions, and running
    // PatchMatch/neural fills at a brand-new cropped scale on every crop/rotate
    // frame would spam "Filling..." and stall cropping.
    const fastStamps = e.stamp.filter((st) => st.mode !== "remove");
    if (fastStamps.length) {
      applyStampToRGBBuffer(id.data, outW, outH, 4, mapStampStrokes(fastStamps, origW, origH, e, s, outW, outH));
    }
  }
  if (!isEmptyRedEye(e.redeye)) {
    applyRedEyeToRGBBuffer(id.data, outW, outH, 4, mapRedEyeEdits(e.redeye, origW, origH, e, s, outW, outH));
  }
  // guides: computed lazily by Histogram's draw() the first time a guide-
  // reading slider is in use, then reused for every later tick on this
  // same sample (they depend only on these pixels, not on slider values)
  return { data: id.data, w: outW, h: outH, adjustOpts: { scale: s, origDiag: Math.hypot(origW, origH) }, guides: null };
}

function drawPhotomatorHistogram(canvas, r, g, b, l, max, clipLow, clipHigh) {
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const cssW = canvas.clientWidth || 236;
  const cssH = canvas.clientHeight || 82;
  const pw = Math.round(cssW * dpr);
  const ph = Math.round(cssH * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  // Subtle Lightroom/Photomator 5-zone tonal dividers (Blacks|Shadows|Mid|Highlights|Whites)
  ctx.strokeStyle = "rgba(255,255,255,0.06)";
  ctx.lineWidth = 1;
  for (let i = 1; i <= 4; i++) {
    const x = Math.round((cssW * i) / 5) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 4);
    ctx.lineTo(x, cssH - 2);
    ctx.stroke();
  }

  const padTop = 7;
  const usableH = cssH - padTop;
  const tracePath = (arr, closed) => {
    ctx.beginPath();
    if (closed) ctx.moveTo(0, cssH);
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * cssW;
      // Gentle power curve (0.58) keeps midtones rich and prevents flat spikes
      const v = Math.pow(Math.min(1, arr[i] / max), 0.58);
      const y = cssH - v * usableH;
      if (i === 0 && !closed) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    if (closed) {
      ctx.lineTo(cssW, cssH);
      ctx.closePath();
    }
  };

  // Soft translucent RGB fills blended with 'screen' (no blown-out white blob)
  ctx.globalCompositeOperation = "screen";
  const channels = [
    { arr: r, top: "rgba(238, 78, 78, 0.44)", bot: "rgba(238, 78, 78, 0.08)", stroke: "rgba(248, 108, 108, 0.85)" },
    { arr: g, top: "rgba(74, 212, 122, 0.40)", bot: "rgba(74, 212, 122, 0.07)", stroke: "rgba(96, 226, 142, 0.85)" },
    { arr: b, top: "rgba(78, 148, 250, 0.46)", bot: "rgba(78, 148, 250, 0.08)", stroke: "rgba(108, 168, 255, 0.88)" },
  ];
  for (const ch of channels) {
    const grad = ctx.createLinearGradient(0, padTop, 0, cssH);
    grad.addColorStop(0, ch.top);
    grad.addColorStop(1, ch.bot);
    tracePath(ch.arr, true);
    ctx.fillStyle = grad;
    ctx.fill();
  }

  // Soft neutral luminance body
  ctx.globalCompositeOperation = "source-over";
  const lGrad = ctx.createLinearGradient(0, padTop, 0, cssH);
  lGrad.addColorStop(0, "rgba(232, 236, 246, 0.26)");
  lGrad.addColorStop(1, "rgba(232, 236, 246, 0.05)");
  tracePath(l, true);
  ctx.fillStyle = lGrad;
  ctx.fill();

  // Crisp top edge strokes for each channel
  ctx.lineWidth = 1.15;
  ctx.lineJoin = "round";
  for (const ch of channels) {
    tracePath(ch.arr, false);
    ctx.strokeStyle = ch.stroke;
    ctx.stroke();
  }

  // Subtle edge clip glow if shadows/highlights clip
  if (clipLow) {
    const cg = ctx.createLinearGradient(0, 0, 10, 0);
    cg.addColorStop(0, "rgba(80, 155, 255, 0.55)");
    cg.addColorStop(1, "rgba(80, 155, 255, 0)");
    ctx.fillStyle = cg;
    ctx.fillRect(0, 0, 10, cssH);
  }
  if (clipHigh) {
    const cg = ctx.createLinearGradient(cssW - 10, 0, cssW, 0);
    cg.addColorStop(0, "rgba(245, 85, 85, 0)");
    cg.addColorStop(1, "rgba(245, 85, 85, 0.55)");
    ctx.fillStyle = cg;
    ctx.fillRect(cssW - 10, 0, 10, cssH);
  }
  ctx.restore();
}

function Histogram({ srcUrl, iw, ih, crop, adjust, showClipping, onToggleClipping, mirrorCanvasRef }) {
  const canvasRef = useRef(null);
  const bufRef = useRef(null);
  const rafRef = useRef(0);
  const [clipState, setClipState] = useState({ low: false, high: false });
  // re-sample when a background Remove fill lands (sampleCroppedRGBBuffer)
  const [fillTick, setFillTick] = useState(0);
  useEffect(() => {
    const onFill = () => setFillTick((t) => t + 1);
    fillRedraws.add(onFill);
    return () => { fillRedraws.delete(onFill); };
  }, []);

  const draw = useCallback(() => {
    const cached = bufRef.current;
    const canvas = canvasRef.current;
    if (!cached || !canvas) return;
    const buf = Uint8ClampedArray.from(cached.data);
    if (!cached.guides && needsGuides(compileAdjust(adjust))) {
      cached.guides = computeGuides(cached.data, cached.w, cached.h, 4, cached.adjustOpts);
    }
    applyAdjustToRGBBuffer(buf, cached.w, cached.h, 4, adjust, { ...cached.adjustOpts, guides: cached.guides });
    const rRaw = new Uint32Array(256), gRaw = new Uint32Array(256), bRaw = new Uint32Array(256), lRaw = new Uint32Array(256);
    for (let i = 0; i < buf.length; i += 4) {
      const rv = buf[i], gv = buf[i + 1], bv = buf[i + 2];
      rRaw[rv]++; gRaw[gv]++; bRaw[bv]++;
      lRaw[(rv * 54 + gv * 183 + bv * 19) >> 8]++;
    }
    const r = smoothHistBins(rRaw), g = smoothHistBins(gRaw), b = smoothHistBins(bRaw), l = smoothHistBins(lRaw);
    let max = 1;
    // Ignore extreme 0/255 clip spikes when normalizing height so the tonal body stays readable
    for (let i = 2; i < 254; i++) max = Math.max(max, r[i], g[i], b[i], l[i]);
    if (max <= 1) for (let i = 0; i < 256; i++) max = Math.max(max, r[i], g[i], b[i], l[i]);

    const total = cached.w * cached.h;
    const clipLow = (rRaw[0] + gRaw[0] + bRaw[0]) > total * HIST_CLIP_FRACTION;
    const clipHigh = (rRaw[255] + gRaw[255] + bRaw[255]) > total * HIST_CLIP_FRACTION;
    setClipState((prev) => (prev.low === clipLow && prev.high === clipHigh ? prev : { low: clipLow, high: clipHigh }));

    drawPhotomatorHistogram(canvas, r, g, b, l, max, clipLow, clipHigh);
    if (mirrorCanvasRef?.current) {
      drawPhotomatorHistogram(mirrorCanvasRef.current, r, g, b, l, max, clipLow, clipHigh);
    }
  }, [adjust, mirrorCanvasRef]);
  const drawRef = useRef(draw);
  drawRef.current = draw;

  const histSrcRef = useRef(null);
  useEffect(() => {
    let alive = true;
    const photoChanged = histSrcRef.current !== srcUrl;
    histSrcRef.current = srcUrl;
    if (photoChanged) bufRef.current = null;
    if (!srcUrl || !iw || !ih) return undefined;
    const delay = photoChanged ? 0 : 140;
    const t = setTimeout(() => {
      sampleCroppedRGBBuffer(srcUrl, iw, ih, crop, HIST_SAMPLE_DIM).then((buf) => {
        if (!alive) return;
        bufRef.current = buf;
        drawRef.current();
      }).catch(() => {});
    }, delay);
    return () => { alive = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [srcUrl, iw, ih, crop, fillTick]);

  useEffect(() => {
    if (rafRef.current) return undefined;
    rafRef.current = requestAnimationFrame(() => { rafRef.current = 0; drawRef.current(); });
    return () => { if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0; } };
  }, [adjust, draw]);

  useEffect(() => {
    const el = canvasRef.current;
    const mirror = mirrorCanvasRef?.current;
    if ((!el && !mirror) || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => drawRef.current());
    if (el) ro.observe(el);
    if (mirror) ro.observe(mirror);
    return () => ro.disconnect();
  }, [mirrorCanvasRef]);

  return (
    <div className={`hist ${showClipping ? "clip-on" : ""}`}>
      <canvas ref={canvasRef} className="histogram" />
      {onToggleClipping && (
        <>
          <Tip text="Shadow clipping overlay (J)">
            <button
              className={`hist-tri left ${clipState.low ? "lit-low" : ""} ${showClipping ? "on" : ""}`}
              onClick={onToggleClipping}
              aria-label="Toggle shadow clipping overlay"
            >
              <svg width="8" height="8" viewBox="0 0 10 10"><path d="M1 9 L5 2 L9 9 Z" fill="currentColor"/></svg>
            </button>
          </Tip>
          <Tip text="Highlight clipping overlay (J)">
            <button
              className={`hist-tri right ${clipState.high ? "lit-high" : ""} ${showClipping ? "on" : ""}`}
              onClick={onToggleClipping}
              aria-label="Toggle highlight clipping overlay"
            >
              <svg width="8" height="8" viewBox="0 0 10 10"><path d="M1 9 L5 2 L9 9 Z" fill="currentColor"/></svg>
            </button>
          </Tip>
        </>
      )}
    </div>
  );
}

/* ---------- develop panel: histogram + White Balance / Basic sliders ----------
   No ML auto-enhance toggle. The White Balance Selector (eyedropper, W) sits
   in the Color group's header — see WBPickOverlay. */
const ADJUST_GROUPS = [
  {
    title: "Color",
    fields: [
      { key: "temp", label: "Temperature", grad: "linear-gradient(90deg,#4f8fd9,#e8b23d)" },
      { key: "tint", label: "Tint", grad: "linear-gradient(90deg,#43b16a,#d6519b)" },
      { key: "vibrance", label: "Vibrance" },
      { key: "saturation", label: "Saturation" },
    ],
  },
  {
    title: "Light & Shadows",
    fields: [
      { key: "exposure", label: "Exposure" },
      { key: "contrast", label: "Contrast" },
      { key: "highlights", label: "Highlights" },
      { key: "shadows", label: "Shadows" },
      // stored as whitePoint/blackPoint (unchanged keys, so older edits keep
      // working); same direction in both process versions
      { key: "whitePoint", label: "Whites" },
      { key: "blackPoint", label: "Blacks" },
    ],
  },
  {
    title: "Presence",
    fields: [
      { key: "texture", label: "Texture" },
      { key: "clarity", label: "Clarity" },
      { key: "dehaze", label: "Dehaze" },
    ],
  },
  {
    title: "Detail & Effects",
    fields: [
      { key: "sharpen", label: "Sharpening", min: 0, max: 100, origin: 0 },
      { key: "sharpenMask", label: "Masking", min: 0, max: 100, origin: 0 },
      { key: "vignette", label: "Vignette", min: -100, max: 100, origin: 0 },
      { key: "vignetteFeather", label: "Feather", min: 0, max: 100, origin: 0, def: 50 },
    ],
  },
];

const SECTIONS_KEY = "splicer.develop.closed";

const DevelopPanel = memo(function DevelopPanel({ photo, iw, ih, crop, adjust, onAdjustChange, onSliderStart, wbPicking, onToggleWBPick, showClipping, onToggleClipping, mirrorCanvasRef }) {
  const setField = (key, v) => onAdjustChange({ ...adjust, [key]: v });
  const legacy = (adjust.pv || 1) < CURRENT_PV;
  const [curveHist, setCurveHist] = useState(null);
  const [curveCh, setCurveCh] = useState("rgb");
  const [hueBins, setHueBins] = useState(null);
  const [editingKey, setEditingKey] = useState(null);
  const [editingVal, setEditingVal] = useState("");
  const adjustRef = useRef(adjust);
  adjustRef.current = adjust;
  const photoIdRef = useRef(photo.id);
  photoIdRef.current = photo.id;
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => { setEditingKey(null); }, [photo.id]);
  const srcUrl = editSrcURL(photo);

  // which sections are folded — a per-viewer convenience, so localStorage
  const [closed, setClosed] = useState(() => {
    try { return JSON.parse(localStorage.getItem(SECTIONS_KEY)) || { "Tone Curve": true, "Selective Color": true, "Detail & Effects": true }; } catch { return { "Tone Curve": true, "Selective Color": true, "Detail & Effects": true }; }
  });
  const toggle = (title) => setClosed((c) => {
    const next = { ...c, [title]: !c[title] };
    try { localStorage.setItem(SECTIONS_KEY, JSON.stringify(next)); } catch { /* storage off */ }
    return next;
  });

  const needCurveHist = !closed["Tone Curve"];
  const needHueHist = !closed["Selective Color"];

  // Compute Curve luma histogram / Selective Color hue histogram only when expanded
  const devSrcRef = useRef(null);
  useEffect(() => {
    if ((!needCurveHist && !needHueHist) || !srcUrl || !iw || !ih) return undefined;
    let alive = true;
    const photoChanged = devSrcRef.current !== srcUrl;
    devSrcRef.current = srcUrl;
    const delay = photoChanged ? 0 : 160;
    const t = setTimeout(() => {
      sampleCroppedRGBBuffer(srcUrl, iw, ih, crop, 240).then((sample) => {
        if (!alive || !sample) return;
        const n = sample.w * sample.h;
        const d = sample.data;
        if (needCurveHist) {
          const N = 64;
          const raw = { r: new Float64Array(N), g: new Float64Array(N), b: new Float64Array(N), l: new Float64Array(N) };
          for (let i = 0; i < n; i++) {
            const o = i * 4;
            const r = d[o], g = d[o + 1], b = d[o + 2];
            raw.r[r >> 2]++; raw.g[g >> 2]++; raw.b[b >> 2]++;
            raw.l[Math.min(63, Math.floor((0.2126 * r + 0.7152 * g + 0.0722 * b) / 4))]++;
          }
          const smooth = (a) => {
            const out = new Float64Array(N);
            for (let i = 0; i < N; i++) out[i] = (a[Math.max(0, i - 1)] + 2 * a[i] + a[Math.min(N - 1, i + 1)]) / 4;
            return out;
          };
          const sm = { r: smooth(raw.r), g: smooth(raw.g), b: smooth(raw.b), l: smooth(raw.l) };
          const peakOf = (arrs) => {
            let p = 1;
            for (const a of arrs) for (let i = 2; i < N - 2; i++) if (a[i] > p) p = a[i];
            return p;
          };
          const PAD = 8, INNER = 180;
          const toPath = (a, peak) => {
            let path = `M${PAD},${PAD + INNER}`;
            for (let i = 0; i < N; i++) {
              const x = PAD + (i / (N - 1)) * INNER;
              const h = Math.pow(Math.min(1, a[i] / (peak * 1.08)), 0.7) * (INNER * 0.8);
              path += `L${x.toFixed(1)},${(PAD + INNER - h).toFixed(1)}`;
            }
            return path + `L${PAD + INNER},${PAD + INNER}Z`;
          };
          const shared = peakOf([sm.r, sm.g, sm.b, sm.l]);
          setCurveHist({
            r: toPath(sm.r, shared), g: toPath(sm.g, shared), b: toPath(sm.b, shared), l: toPath(sm.l, shared),
            solo: { r: toPath(sm.r, peakOf([sm.r])), g: toPath(sm.g, peakOf([sm.g])), b: toPath(sm.b, peakOf([sm.b])) },
          });
        }
        if (needHueHist) {
          const hBins = new Float64Array(72);
          for (let i = 0; i < n; i++) {
            const o = i * 4;
            const r = d[o], g = d[o + 1], b = d[o + 2];
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b), delta = mx - mn;
            if (delta > 16 && mx > 24) {
              let h;
              if (mx === r) h = (g - b) / delta + (g < b ? 6 : 0);
              else if (mx === g) h = (b - r) / delta + 2;
              else h = (r - g) / delta + 4;
              const idx = Math.floor(((h / 6) % 1) * 72) % 72;
              hBins[idx] += delta / 255;
            }
          }
          setHueBins(hBins);
        }
      }).catch(() => {});
    }, delay);
    return () => { alive = false; clearTimeout(t); };
  }, [srcUrl, iw, ih, crop, needCurveHist, needHueHist]);

  const runAutoWhiteBlack = async (key) => {
    if (!srcUrl || !iw || !ih) return;
    const targetId = photoIdRef.current;
    try {
      const sample = await sampleCroppedRGBBuffer(srcUrl, iw, ih, crop, 480);
      if (!sample || !mountedRef.current || photoIdRef.current !== targetId) return;
      const curAdj = adjustRef.current;
      const val = computeAutoWhiteBlack(sample.data, sample.w, sample.h, 4, curAdj, key);
      onSliderStart(key === "whitePoint" ? "Auto Whites" : "Auto Blacks");
      onAdjustChange({ ...curAdj, [key]: val });
    } catch {}
  };

  const commitInlineVal = (key, minV, maxV) => {
    const n = parseFloat(editingVal.replace("−", "-"));
    if (Number.isFinite(n)) {
      onSliderStart();
      setField(key, Math.round(clamp(n, minV, maxV)));
    }
    setEditingKey(null);
  };

  const hslChanged = !isDefaultHsl(adjust.hsl);
  const curveChanged = !isDefaultCurve(adjust.curve);

  return (
    <>
      <Histogram srcUrl={editSrcURL(photo)} iw={iw} ih={ih} crop={crop} adjust={adjust} showClipping={showClipping} onToggleClipping={onToggleClipping} mirrorCanvasRef={mirrorCanvasRef} />
      {legacy && (
        /* An older edit renders with the process version it was made in
           (see colorAdjust.mjs's PROCESS VERSIONS) — offered, never forced:
           updating changes how Exposure/Contrast/Highlights/Shadows/Whites/
           Blacks look on this photo, so it's the user's call. Undoable
           (onSliderStart snapshots first, same as a slider drag). */
        <div className="pv-note">
          <span>Older processing</span>
          <button
            className="chip"
            onClick={() => { onSliderStart("Update Processing"); onAdjustChange({ ...adjust, pv: CURRENT_PV }); }}
          >
            Update
          </button>
        </div>
      )}
      {ADJUST_GROUPS.map((group) => {
        const changed = group.fields.filter((f) => (adjust[f.key] ?? f.def ?? 0) !== (f.def ?? 0)).length;
        const isClosed = !!closed[group.title];
        return (
          <div className={`sec ${isClosed ? "closed" : ""}`} key={group.title}>
            <div className="sec-head">
              <button className="sec-toggle" onClick={() => toggle(group.title)} aria-expanded={!isClosed}>
                {CHEVRON}
                <span>{group.title}</span>
                {changed > 0 && <span className="sec-dot" />}
              </button>
              {changed > 0 && (
                <Tip text={`Reset ${group.title}`}>
                  <button
                    className="ib"
                    onClick={() => {
                      onSliderStart(`Reset ${group.title}`);
                      onAdjustChange({ ...adjust, ...Object.fromEntries(group.fields.map((f) => [f.key, f.def ?? 0])) });
                    }}
                    aria-label={`Reset ${group.title}`}
                  >
                    {I.reset}
                  </button>
                </Tip>
              )}
              {group.title === "Color" && (
                <Tip text="White balance selector (W) — click something that should be neutral gray or white">
                  <button className={`ib ${wbPicking ? "on" : ""}`} onClick={onToggleWBPick} aria-label="White balance selector">
                    {EYEDROPPER}
                  </button>
                </Tip>
              )}
            </div>
            {!isClosed && (
              <div className="sec-body">
                {group.fields.map((f) => {
                  const defVal = f.def ?? 0;
                  const v = adjust[f.key] ?? defVal;
                  const minV = f.min ?? -100;
                  const maxV = f.max ?? 100;
                  const origV = f.origin ?? 0;
                  const dimmed = (f.key === "sharpenMask" && (adjust.sharpen || 0) === 0)
                    || (f.key === "vignetteFeather" && (adjust.vignette || 0) === 0);
                  const dispVal = minV >= 0 ? `${Math.round(v)}` : fmtSigned(v);
                  return (
                    <div className={`sl ${v !== defVal ? "mod" : ""}`} style={dimmed ? { opacity: 0.45 } : undefined} key={f.key}>
                      <div className="sl-head">
                        <span className="sl-label">{f.label}</span>
                        {editingKey === f.key ? (
                          <input
                            className="sl-val-inp"
                            type="text"
                            autoFocus
                            value={editingVal}
                            onChange={(e) => setEditingVal(e.target.value)}
                            onBlur={() => commitInlineVal(f.key, minV, maxV)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") commitInlineVal(f.key, minV, maxV);
                              else if (e.key === "Escape") setEditingKey(null);
                            }}
                          />
                        ) : (
                          <button
                            type="button"
                            className="sl-val sl-val-btn"
                            onClick={() => { setEditingKey(f.key); setEditingVal(String(Math.round(v))); }}
                          >
                            {dispVal}
                          </button>
                        )}
                      </div>
                      <RangeTrack
                        min={minV} max={maxV} origin={origV} value={v} grad={f.grad} bubble={dispVal}
                        className="adj"
                        onPointerDown={onSliderStart}
                        onChange={(e) => setField(f.key, parseFloat(e.target.value))}
                        onDoubleClick={(e) => {
                          if (e.shiftKey && (f.key === "whitePoint" || f.key === "blackPoint")) {
                            runAutoWhiteBlack(f.key);
                          } else {
                            onSliderStart();
                            setField(f.key, defVal);
                          }
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      {/* ---- Tone Curve ---- */}
      <div className={`sec ${closed["Tone Curve"] ? "closed" : ""}`}>
        <div className="sec-head">
          <button className="sec-toggle" onClick={() => toggle("Tone Curve")} aria-expanded={!closed["Tone Curve"]} aria-label="Tone Curve">
            {CHEVRON}
            <span>Curve</span>
            {curveChanged && <span className="sec-dot" />}
          </button>
          {!closed["Tone Curve"] && (
            <CurveChannels
              curve={adjust.curve}
              ch={curveCh}
              onCh={setCurveCh}
              onStart={onSliderStart}
              onChange={(next) => onAdjustChange({ ...adjust, curve: isDefaultCurve(next) ? null : next })}
            />
          )}
          {curveChanged && (
            <Tip text="Reset Tone Curve">
              <button
                className="ib"
                onClick={() => { onSliderStart("Reset Tone Curve"); onAdjustChange({ ...adjust, curve: null }); }}
                aria-label="Reset Tone Curve"
              >
                {I.reset}
              </button>
            </Tip>
          )}
        </div>
        {!closed["Tone Curve"] && (
          <div className="sec-body">
            <ToneCurve
              curve={adjust.curve}
              hist={curveHist}
              ch={curveCh}
              onStart={onSliderStart}
              onChange={(next) => onAdjustChange({ ...adjust, curve: isDefaultCurve(next) ? null : next })}
            />
          </div>
        )}
      </div>

      {/* ---- Selective Color (Photomator-style HSL) ---- */}
      <div className={`sec ${closed["Selective Color"] ? "closed" : ""}`}>
        <div className="sec-head">
          <button className="sec-toggle" onClick={() => toggle("Selective Color")} aria-expanded={!closed["Selective Color"]}>
            {CHEVRON}
            <span>Selective Color</span>
            {hslChanged && <span className="sec-dot" />}
          </button>
          {hslChanged && (
            <Tip text="Reset Selective Color">
              <button
                className="ib"
                onClick={() => { onSliderStart("Reset Selective Color"); onAdjustChange({ ...adjust, hsl: null }); }}
                aria-label="Reset Selective Color"
              >
                {I.reset}
              </button>
            </Tip>
          )}
        </div>
        {!closed["Selective Color"] && (
          <div className="sec-body">
            <SelectiveColor
              hsl={adjust.hsl}
              hueBins={hueBins}
              onStart={onSliderStart}
              onChange={(next) => onAdjustChange({ ...adjust, hsl: next })}
            />
          </div>
        )}
      </div>
    </>
  );
});

const MetaPanel = memo(function MetaPanel({ photo, outW, outH, theta, exif }) {
  const ext = (photo.name.split(".").pop() || "").toUpperCase();
  const mp = ((photo.w * photo.h) / 1e6).toFixed(1);
  const fmtShutter = (v) => (v >= 1 ? `${v} s` : `1/${Math.round(1 / v)} s`);
  const hasExif = exif && (exif.model || exif.iso || exif.exposure || exif.fnumber);
  return (
    <div className="meta-cards">
      <div className="meta-card">
        <div className="meta-card-title">File</div>
        <div className="mrow"><span className="k">Name</span><span className="v">{photo.name}</span></div>
        {photo.folder && (
          <div className="mrow"><span className="k">Folder</span><span className="v">{photo.folder}</span></div>
        )}
        <div className="mrow"><span className="k">Format</span><span className="v">{ext}</span></div>
        <div className="mrow"><span className="k">Dimensions</span><span className="v">{photo.w}×{photo.h}</span></div>
        <div className="mrow"><span className="k">Megapixels</span><span className="v">{mp} MP</span></div>
        {photo.sizeBytes > 0 && (
          <div className="mrow"><span className="k">Size</span><span className="v">{fmtSize(photo.sizeBytes)}</span></div>
        )}
        {photo.mtime > 0 && (
          <div className="mrow"><span className="k">Modified</span><span className="v">{new Date(photo.mtime).toLocaleDateString()}</span></div>
        )}
      </div>
      {hasExif && (
        <div className="meta-card">
          <div className="meta-card-title">Camera</div>
          {(exif.make || exif.model) && (
            <div className="mrow"><span className="k">Model</span><span className="v">{[exif.make, exif.model].filter(Boolean).join(" ")}</span></div>
          )}
          {exif.lens && <div className="mrow"><span className="k">Lens</span><span className="v">{exif.lens}</span></div>}
          {exif.iso && <div className="mrow"><span className="k">ISO</span><span className="v">{exif.iso}</span></div>}
          {exif.exposure && <div className="mrow"><span className="k">Shutter</span><span className="v">{fmtShutter(exif.exposure)}</span></div>}
          {exif.fnumber && <div className="mrow"><span className="k">Aperture</span><span className="v">f/{exif.fnumber}</span></div>}
          {exif.focal && <div className="mrow"><span className="k">Focal</span><span className="v">{Math.round(exif.focal)} mm</span></div>}
          {exif.taken && <div className="mrow"><span className="k">Captured</span><span className="v">{new Date(exif.taken).toLocaleDateString()}</span></div>}
        </div>
      )}
      <div className="meta-card">
        <div className="meta-card-title">Crop</div>
        <div className="mrow"><span className="k">Output</span><span className="v">{outW}×{outH} px</span></div>
        {outH > 0 && (
          <div className="mrow"><span className="k">Ratio</span><span className="v">{(outW / outH).toFixed(2)}:1</span></div>
        )}
        <div className="mrow"><span className="k">Angle</span><span className="v">{theta > 0 ? "+" : ""}{theta.toFixed(1)}°</span></div>
      </div>
    </div>
  );
});

const Filmstrip = memo(function Filmstrip({ items, currentId, onSelect, selectedIds, onToggleSel, onRangeSel, onContext, height, onResize }) {
  const ref = useRef(null);
  const anchor = useRef(null);
  const cleanupResizeRef = useRef(null);
  const resizeAnchorRef = useRef(null);
  const hoverPrefetchRef = useRef(null);
  useEffect(() => () => {
    if (cleanupResizeRef.current) cleanupResizeRef.current();
    clearTimeout(hoverPrefetchRef.current);
  }, []);
  const didInitScrollRef = useRef(false);
  /* Center the active thumb ONLY when the Editor first opens from Library.
     On every click inside the filmstrip, keep scrollLeft completely still;
     only nudge minimally if arrow-key navigation walks past the visible edge. */
  useLayoutEffect(() => {
    const box = ref.current;
    const el = box?.querySelector(".strip-item.current");
    if (!box || !el) return;
    if (!didInitScrollRef.current) {
      didInitScrollRef.current = true;
      el.scrollIntoView({ block: "nearest", inline: "center" });
      return;
    }
    const b = box.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (r.left < b.left + 2) box.scrollLeft -= (b.left - r.left) + 8;
    else if (r.right > b.right - 2) box.scrollLeft += (r.right - b.right) + 8;
  }, [currentId]);
  const prefetchItem = (p, immediate) => {
    if (!p || p.id === currentId) return;
    const url = editSrcURL(p);
    if (getCachedImage(url)) return;
    clearTimeout(hoverPrefetchRef.current);
    if (immediate) loadImage(url).catch(() => {});
    else hoverPrefetchRef.current = setTimeout(() => { loadImage(url).catch(() => {}); }, 45);
  };
  const dockH = height || 78;
  const thumbH = Math.max(38, dockH - 20); // 12px top pad + 9px bottom pad
  useLayoutEffect(() => {
    const anchorInfo = resizeAnchorRef.current;
    const box = ref.current;
    if (!anchorInfo || !box) return;
    const slots = box.querySelectorAll(".strip-slot");
    const slot = slots[anchorInfo.idx];
    if (!slot) return;
    const targetX = slot.offsetLeft + slot.offsetWidth * anchorInfo.frac;
    let nextScroll = targetX - box.clientWidth * anchorInfo.u;
    if (anchorInfo.keepVisible) {
      const minScroll = slot.offsetLeft + slot.offsetWidth + 4 - box.clientWidth;
      const maxScroll = slot.offsetLeft - 4;
      if (minScroll <= maxScroll) nextScroll = clamp(nextScroll, minScroll, maxScroll);
    }
    box.scrollLeft = nextScroll;
  }, [dockH]);
  if (!items || items.length < 2) return null;
  const curIdx = items.findIndex((x) => x.id === currentId);
  const click = (p, idx, e) => {
    if (e.shiftKey) {
      const from = anchor.current ?? curIdx;
      const [a, b] = [Math.min(from, idx), Math.max(from, idx)];
      onRangeSel(items.slice(Math.max(0, a), b + 1).map((x) => x.id));
      anchor.current = idx;
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      onToggleSel(p.id);
      anchor.current = idx;
      return;
    }
    anchor.current = idx;
    onSelect(p.id);
  };
  const onStripWheel = (e) => {
    const el = ref.current;
    if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    e.preventDefault();
    el.scrollLeft += e.deltaY;
  };
  const startResize = (e) => {
    if (!onResize || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (cleanupResizeRef.current) cleanupResizeRef.current();
    const box = ref.current;
    if (box) {
      const slots = box.querySelectorAll(".strip-slot");
      const bRect = box.getBoundingClientRect();
      const curEl = box.querySelector(".strip-item.current");
      let chosen = null;
      if (curEl && slots.length) {
        const cRect = curEl.getBoundingClientRect();
        // If the active photo is visible in the viewport, lock it in place
        if (cRect.right > bRect.left + 6 && cRect.left < bRect.right - 6) {
          const curSlot = curEl.closest(".strip-slot") || curEl;
          const idx = Array.prototype.indexOf.call(slots, curSlot);
          if (idx >= 0) {
            const slotCenter = curSlot.offsetLeft + curSlot.offsetWidth * 0.5;
            chosen = {
              idx,
              frac: 0.5,
              u: (slotCenter - box.scrollLeft) / Math.max(1, box.clientWidth),
              keepVisible: cRect.left >= bRect.left && cRect.right <= bRect.right,
            };
          }
        }
      }
      if (!chosen && slots.length) {
        // Active photo is scrolled off-screen: lock whichever photo sits at the viewport center
        const centerX = box.scrollLeft + box.clientWidth * 0.5;
        let bestIdx = 0;
        for (let i = 0; i < slots.length; i++) {
          bestIdx = i;
          if (slots[i].offsetLeft + slots[i].offsetWidth >= centerX) break;
        }
        const s = slots[bestIdx];
        const frac = s && s.offsetWidth > 0 ? clamp((centerX - s.offsetLeft) / s.offsetWidth, 0, 1) : 0.5;
        chosen = { idx: bestIdx, frac, u: 0.5, keepVisible: false };
      }
      resizeAnchorRef.current = chosen;
    }
    const startY = e.clientY;
    const startH = height || 78;
    const move = (ev) => {
      onResize(clamp(startH + (startY - ev.clientY), FILMSTRIP_MIN_H, FILMSTRIP_MAX_H));
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("blur", cleanup);
      cleanupResizeRef.current = null;
      resizeAnchorRef.current = null;
    };
    cleanupResizeRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", cleanup, { once: true });
    window.addEventListener("pointercancel", cleanup, { once: true });
    window.addEventListener("blur", cleanup, { once: true });
  };
  return (
    <div className="filmstrip-dock">
      <div className="filmstrip-shell glass" style={{ height: dockH }}>
        {onResize && (
          <div className="filmstrip-grab" onPointerDown={startResize} aria-label="Drag to resize filmstrip" />
        )}
        <div className="filmstrip-track" ref={ref} onWheel={onStripWheel}>
          {items.map((p, idx) => {
            const isSel = selectedIds?.has(p.id);
            const ar = p.w && p.h ? clamp(p.w / p.h, 0.62, 1.85) : 1;
            const thumbW = Math.round(thumbH * ar);
            return (
              <Tip key={p.id} text={`${p.name} — Ctrl+click to select, Shift+click for a range, right-click to export`}>
                <div className="strip-slot" style={{ width: thumbW }}>
                  <div
                    className={`strip-item ${p.id === currentId ? "current" : ""} ${isSel ? "sel" : ""}`}
                    style={{ width: thumbW, height: thumbH }}
                    onMouseEnter={() => prefetchItem(p, false)}
                    onPointerDown={() => prefetchItem(p, true)}
                    onClick={(e) => click(p, idx, e)}
                    onContextMenu={(e) => { e.preventDefault(); onContext && onContext(p.id, e.clientX, e.clientY); }}
                    onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
                  >
                    <Thumb src={p.previewUrl || thumbURL(p)} />
                    {isSel && <div className="scheck">{I.check}</div>}
                    {p.edits && <span className="strip-edited" aria-label="Edited" />}
                    {p.rating > 0 && (() => {
                      const availW = Math.max(16, thumbW - 6);
                      const gap = thumbW < 52 ? 0.5 : 1;
                      const baseSz = clamp(thumbH * 0.135, 6.5, 11.5);
                      const maxSz = (availW - (p.rating - 1) * gap) / p.rating;
                      const starSz = Math.round(clamp(Math.min(baseSz, maxSz), 4.5, 11.5) * 10) / 10;
                      return <RatingStars count={p.rating} size={starSz} gap={gap} className="strip-rating" />;
                    })()}
                  </div>
                </div>
              </Tip>
            );
          })}
        </div>
      </div>
    </div>
  );
});

/* ---------- Lightroom-style History Panel (newest on top, Import at bottom) ---------- */
const HistoryPanel = memo(function HistoryPanel({
  entries, cursor, onJump, onHover, onContextMenu,
}) {
  const listRef = useRef(null);
  useEffect(() => {
    const el = listRef.current?.querySelector(".hist-row.active");
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [cursor, entries.length]);

  const hasFuture = cursor < entries.length - 1;
  const countLabel = entries.length === 1
    ? "Original"
    : hasFuture
      ? `${cursor + 1} / ${entries.length}`
      : `${entries.length - 1} ${entries.length - 1 === 1 ? "step" : "steps"}`;

  return (
    <div className="hist-panel">
      <div className="hist-head">
        <div className="hist-title-wrap">
          <span className="hist-title">History</span>
          <span className="hist-count">{countLabel}</span>
        </div>
      </div>

      {hasFuture && (
        <div className="hist-note">
          Earlier step · new edits replace above
        </div>
      )}

      <div
        className="hist-list"
        ref={listRef}
        onMouseLeave={() => onHover && onHover(null)}
      >
        {entries.map((entry, idx) => {
          const rev = entries.length - 1 - idx;
          const item = entries[rev];
          const isActive = rev === cursor;
          const isFuture = rev > cursor;
          const isBase = rev === 0;
          return (
            <button
              key={item.id}
              type="button"
              className={`hist-row ${isActive ? "active" : ""} ${isFuture ? "future" : ""} ${isBase ? "base" : ""}`}
              onClick={() => onJump(rev)}
              onMouseEnter={() => onHover && onHover(item)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                const panelR = e.currentTarget.closest(".meta")?.getBoundingClientRect();
                const x = panelR ? Math.round(panelR.left + 10) : e.clientX;
                const y = Math.round(r.bottom + 4);
                onContextMenu && onContextMenu(rev, item, x, y, Math.round(r.top));
              }}
              aria-current={isActive ? "step" : undefined}
            >
              <span className="hist-dot" aria-hidden="true" />
              <span className="hist-label">{item.label}</span>
              <span className="hist-time">{formatHistoryTime(item.ts)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

export { Histogram, DevelopPanel, HistoryPanel, MetaPanel, Filmstrip, sampleCroppedRGBBuffer };
