import {
  defaultAdjust, normalizeAdjust, isDefaultAdjust,
  defaultHsl, isDefaultHsl, isDefaultCurve, HSL_BANDS,
} from "../../electron/colorAdjust.mjs";
import { normalizeStamp, isEmptyStamp } from "../../electron/stampTool.mjs";
import { normalizeRedEye, isEmptyRedEye } from "../../electron/redEyeTool.mjs";
import { normalizeMasks, isEmptyMasks, MASK_ADJUST_KEYS } from "../../electron/maskTool.mjs";
import { uid } from "./photoUtils.js";

const fmtSigned = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(Math.round(v))}`;

const MAX_HISTORY = 100;

const ADJ_LABELS = {
  temp: "Temperature",
  tint: "Tint",
  vibrance: "Vibrance",
  saturation: "Saturation",
  exposure: "Exposure",
  contrast: "Contrast",
  highlights: "Highlights",
  shadows: "Shadows",
  whitePoint: "Whites",
  blackPoint: "Blacks",
  texture: "Texture",
  clarity: "Clarity",
  dehaze: "Dehaze",
  sharpen: "Sharpening",
  sharpenMask: "Masking",
  vignette: "Vignette",
  vignetteFeather: "Feather",
};

const UNSIGNED_ADJ = new Set(["sharpen", "sharpenMask", "vignetteFeather"]);

const CURVE_CH_LABELS = {
  rgb: "RGB",
  r: "Red",
  g: "Green",
  b: "Blue",
};

const HSL_FIELD_LABELS = {
  h: "Hue",
  s: "Saturation",
  l: "Luminance",
};

const ASPECT_LABELS = {
  free: "Free",
  orig: "Original",
  "1:1": "1:1",
  "4:3": "4:3",
  "3:2": "3:2",
  "16:9": "16:9",
  "4:5": "4:5",
};

const AI_MODE_LABELS = {
  basic: "Basic",
  off: "Basic",
  fast: "Fast",
  max: "Max",
};

const MASK_ADJ_LABELS = {
  exposure: "Exposure",
  contrast: "Contrast",
  highlights: "Highlights",
  shadows: "Shadows",
  whites: "Whites",
  blacks: "Blacks",
  temp: "Temperature",
  tint: "Tint",
  saturation: "Saturation",
  clarity: "Clarity",
  dehaze: "Dehaze",
};

const MASK_TYPE_NAMES = {
  linear: "Linear Gradient",
  radial: "Radial Gradient",
  brush: "Brush Mask",
};

function cloneEdits(e) {
  if (!e) return null;
  try { return JSON.parse(JSON.stringify(e)); } catch { return null; }
}

function normAdjCompare(adj) {
  if (!adj || isDefaultAdjust(adj)) return null;
  const n = normalizeAdjust(adj);
  const out = {};
  for (const key of Object.keys(ADJ_LABELS)) {
    const def = key === "vignetteFeather" ? 50 : 0;
    const v = Math.round((n[key] ?? def) * 100) / 100;
    if (v !== def) out[key] = v;
  }
  if (n.pv) out.pv = n.pv;
  if (!isDefaultCurve(n.curve)) out.curve = n.curve;
  if (!isDefaultHsl(n.hsl)) out.hsl = n.hsl;
  return out;
}

function normCropOf(e, iw, ih) {
  if (!e) return { theta: 0, qcx: 0, qcy: 0, cw: iw || 0, ch: ih || 0 };
  return {
    theta: e.theta || 0,
    qcx: e.qcx || 0,
    qcy: e.qcy || 0,
    cw: e.cw ?? (iw || 0),
    ch: e.ch ?? (ih || 0),
  };
}

function cropEqual(a, b, iw, ih) {
  const ca = normCropOf(a, iw, ih);
  const cb = normCropOf(b, iw, ih);
  return (
    Math.abs(ca.theta - cb.theta) < 0.02 &&
    Math.abs(ca.qcx - cb.qcx) < 0.5 &&
    Math.abs(ca.qcy - cb.qcy) < 0.5 &&
    Math.abs(ca.cw - cb.cw) < 0.5 &&
    Math.abs(ca.ch - cb.ch) < 0.5
  );
}

function editsEqual(a, b, iw, ih) {
  if (!a && !b) return true;
  if (!cropEqual(a, b, iw, ih)) return false;
  if (JSON.stringify(normAdjCompare(a?.adjust)) !== JSON.stringify(normAdjCompare(b?.adjust))) return false;
  const sa = isEmptyStamp(a?.stamp ?? a?.heal) ? [] : normalizeStamp(a?.stamp ?? a?.heal);
  const sb = isEmptyStamp(b?.stamp ?? b?.heal) ? [] : normalizeStamp(b?.stamp ?? b?.heal);
  if (JSON.stringify(sa) !== JSON.stringify(sb)) return false;
  const ra = isEmptyRedEye(a?.redeye) ? [] : normalizeRedEye(a?.redeye);
  const rb = isEmptyRedEye(b?.redeye) ? [] : normalizeRedEye(b?.redeye);
  if (JSON.stringify(ra) !== JSON.stringify(rb)) return false;
  const ma = isEmptyMasks(a?.masks) ? [] : normalizeMasks(a?.masks);
  const mb = isEmptyMasks(b?.masks) ? [] : normalizeMasks(b?.masks);
  if (JSON.stringify(ma) !== JSON.stringify(mb)) return false;
  return true;
}

function fmtAdjValue(key, v) {
  return UNSIGNED_ADJ.has(key) ? `${Math.round(v)}` : fmtSigned(v);
}

function describeAdjDiff(preAdjRaw, postAdjRaw, hint) {
  const pre = normalizeAdjust(preAdjRaw);
  const post = normalizeAdjust(postAdjRaw);

  if (pre.pv !== post.pv) {
    const onlyPv = Object.keys(ADJ_LABELS).every((k) => {
      const def = k === "vignetteFeather" ? 50 : 0;
      return Math.round((pre[k] ?? def) * 100) === Math.round((post[k] ?? def) * 100);
    }) && JSON.stringify(pre.curve) === JSON.stringify(post.curve)
       && JSON.stringify(pre.hsl) === JSON.stringify(post.hsl);
    if (onlyPv) return { label: "Update Processing", actionKey: "adj:pv", coalesce: false };
  }

  const changedKeys = [];
  for (const key of Object.keys(ADJ_LABELS)) {
    const def = key === "vignetteFeather" ? 50 : 0;
    const va = pre[key] ?? def;
    const vb = post[key] ?? def;
    if (Math.round(va * 100) !== Math.round(vb * 100)) changedKeys.push(key);
  }

  const curveChanged = JSON.stringify(isDefaultCurve(pre.curve) ? null : pre.curve) !==
                       JSON.stringify(isDefaultCurve(post.curve) ? null : post.curve);
  const hslChanged = JSON.stringify(isDefaultHsl(pre.hsl) ? null : pre.hsl) !==
                     JSON.stringify(isDefaultHsl(post.hsl) ? null : post.hsl);

  if (hint) {
    if (hint === "White Balance (Picker)") {
      return {
        label: `White Balance (${fmtSigned(post.temp)}, ${fmtSigned(post.tint)})`,
        actionKey: "wb:picker",
        coalesce: false,
      };
    }
    if (hint === "Auto Whites" || hint === "Auto Blacks") {
      const k = hint === "Auto Whites" ? "whitePoint" : "blackPoint";
      return { label: `${hint} ${fmtSigned(post[k])}`, actionKey: `auto:${k}`, coalesce: false };
    }
    if (hint.startsWith("Reset ") || hint === "Paste Develop Settings" || hint === "Update Processing") {
      return { label: hint, actionKey: `hint:${hint}`, coalesce: false };
    }
  }

  if (changedKeys.length === 1 && !curveChanged && !hslChanged) {
    const k = changedKeys[0];
    return {
      label: `${ADJ_LABELS[k]} ${fmtAdjValue(k, post[k])}`,
      actionKey: `adj:${k}`,
      coalesce: true,
    };
  }

  if (changedKeys.length === 0 && curveChanged && !hslChanged) {
    if (isDefaultCurve(post.curve)) {
      return { label: "Reset Tone Curve", actionKey: "curve:reset", coalesce: false };
    }
    const chChanged = ["rgb", "r", "g", "b"].filter(
      (ch) => JSON.stringify(pre.curve?.[ch] || null) !== JSON.stringify(post.curve?.[ch] || null)
    );
    const ch = chChanged.length === 1 ? chChanged[0] : "rgb";
    return {
      label: `Tone Curve (${CURVE_CH_LABELS[ch] || ch.toUpperCase()})`,
      actionKey: `curve:${ch}`,
      coalesce: true,
    };
  }

  if (changedKeys.length === 0 && !curveChanged && hslChanged) {
    if (isDefaultHsl(post.hsl)) {
      return { label: "Reset Selective Color", actionKey: "hsl:reset", coalesce: false };
    }
    const pa = pre.hsl || defaultHsl();
    const pb = post.hsl || defaultHsl();
    const diffs = [];
    for (let bi = 0; bi < 8; bi++) {
      for (const f of ["h", "s", "l"]) {
        if ((pa[f]?.[bi] || 0) !== (pb[f]?.[bi] || 0)) {
          diffs.push({ bi, f, v: pb[f]?.[bi] || 0 });
        }
      }
    }
    if (diffs.length === 1) {
      const { bi, f, v } = diffs[0];
      const bName = HSL_BANDS[bi]?.label || `Color ${bi + 1}`;
      return {
        label: `${bName} ${HSL_FIELD_LABELS[f]} ${fmtSigned(v)}`,
        actionKey: `hsl:${bi}:${f}`,
        coalesce: true,
      };
    }
    const bands = new Set(diffs.map((d) => d.bi));
    if (bands.size === 1) {
      const bi = [...bands][0];
      const bName = HSL_BANDS[bi]?.label || `Color ${bi + 1}`;
      const allZero = diffs.every((d) => d.v === 0);
      return {
        label: allZero ? `Reset ${bName}` : `Selective Color (${bName})`,
        actionKey: `hsl:${bi}`,
        coalesce: !allZero,
      };
    }
    return { label: "Selective Color", actionKey: "hsl:multi", coalesce: false };
  }

  if (changedKeys.length === 2 && !curveChanged && !hslChanged &&
      changedKeys.includes("temp") && changedKeys.includes("tint")) {
    return {
      label: `White Balance (${fmtSigned(post.temp)}, ${fmtSigned(post.tint)})`,
      actionKey: "wb:both",
      coalesce: false,
    };
  }

  if (hint) return { label: hint, actionKey: `hint:${hint}`, coalesce: false };
  return { label: "Develop Adjustments", actionKey: "adj:multi", coalesce: false };
}

function describeEditChange(preEdits, postEdits, meta = {}) {
  const { hint, preAspect, postAspect, preFlipped, postFlipped, iw, ih } = meta;

  if (!postEdits) {
    return { label: hint || "Reset All", actionKey: "reset:all", coalesce: false };
  }

  if (hint === "Reset All" || hint === "Paste Develop Settings") {
    return { label: hint, actionKey: `hint:${hint}`, coalesce: false };
  }

  const cropChanged = !cropEqual(preEdits, postEdits, iw, ih);
  const adjChanged = JSON.stringify(normAdjCompare(preEdits?.adjust)) !==
                     JSON.stringify(normAdjCompare(postEdits?.adjust));
  const preStamp = isEmptyStamp(preEdits?.stamp ?? preEdits?.heal) ? [] : normalizeStamp(preEdits?.stamp ?? preEdits?.heal);
  const postStamp = isEmptyStamp(postEdits?.stamp ?? postEdits?.heal) ? [] : normalizeStamp(postEdits?.stamp ?? postEdits?.heal);
  const stampChanged = JSON.stringify(preStamp) !== JSON.stringify(postStamp);
  const preEye = isEmptyRedEye(preEdits?.redeye) ? [] : normalizeRedEye(preEdits?.redeye);
  const postEye = isEmptyRedEye(postEdits?.redeye) ? [] : normalizeRedEye(postEdits?.redeye);
  const eyeChanged = JSON.stringify(preEye) !== JSON.stringify(postEye);
  const preMasks = isEmptyMasks(preEdits?.masks) ? [] : normalizeMasks(preEdits?.masks);
  const postMasks = isEmptyMasks(postEdits?.masks) ? [] : normalizeMasks(postEdits?.masks);
  const masksChanged = JSON.stringify(preMasks) !== JSON.stringify(postMasks);

  if (masksChanged && !adjChanged && !cropChanged && !stampChanged && !eyeChanged) {
    if (postMasks.length > preMasks.length) {
      const added = postMasks.find((m) => !preMasks.some((p) => p.id === m.id)) || postMasks[postMasks.length - 1];
      return {
        label: `Add ${MASK_TYPE_NAMES[added?.type] || "Mask"}`,
        actionKey: `mask:add:${added?.type || "x"}`,
        coalesce: false,
      };
    }
    if (postMasks.length < preMasks.length) {
      return { label: "Delete Mask", actionKey: "mask:del", coalesce: false };
    }
    if (
      postMasks.length === preMasks.length &&
      postMasks.some((m, i) => m.id !== preMasks[i]?.id) &&
      postMasks.every((m) => preMasks.some((p) => p.id === m.id))
    ) {
      return { label: "Reorder Masks", actionKey: "mask:reorder", coalesce: false };
    }
    const diffs = [];
    for (let i = 0; i < postMasks.length; i++) {
      if (JSON.stringify(preMasks[i]) !== JSON.stringify(postMasks[i])) {
        diffs.push({ pre: preMasks[i], post: postMasks[i] });
      }
    }
    if (diffs.length === 1) {
      const { pre, post } = diffs[0];
      if (pre.enabled !== post.enabled) {
        return { label: post.enabled ? "Enable Mask" : "Disable Mask", actionKey: `mask:en:${post.id}`, coalesce: false };
      }
      if (pre.invert !== post.invert) {
        return { label: "Invert Mask", actionKey: `mask:inv:${post.id}`, coalesce: false };
      }
      const adjKeysChanged = MASK_ADJUST_KEYS.filter(
        (k) => Math.round((pre.adjust?.[k] || 0) * 100) !== Math.round((post.adjust?.[k] || 0) * 100)
      );
      if (adjKeysChanged.length === 1) {
        const k = adjKeysChanged[0];
        return {
          label: `Mask: ${MASK_ADJ_LABELS[k] || k} ${fmtSigned(post.adjust[k] || 0)}`,
          actionKey: `mask:adj:${post.id}:${k}`,
          coalesce: true,
        };
      }
      if (adjKeysChanged.length > 1) {
        const allZero = MASK_ADJUST_KEYS.every((k) => (post.adjust?.[k] || 0) === 0);
        return {
          label: allZero ? "Reset Mask" : "Mask Adjustments",
          actionKey: `mask:adj:${post.id}:multi`,
          coalesce: false,
        };
      }
      if (post.type === "linear") {
        return { label: "Move Linear Gradient", actionKey: `mask:geom:${post.id}`, coalesce: true };
      }
      if (post.type === "radial") {
        return { label: "Edit Radial Mask", actionKey: `mask:geom:${post.id}`, coalesce: true };
      }
      if (post.type === "brush") {
        const ps = post.geom?.strokes || [];
        const prs = pre.geom?.strokes || [];
        if (ps.length > prs.length) {
          const last = ps[ps.length - 1];
          return {
            label: last?.mode === "erase" ? "Mask Erase Stroke" : "Mask Brush Stroke",
            actionKey: `mask:stroke:${post.id}`,
            coalesce: false,
          };
        }
        return {
          label: hint === "Move Brush Mask" ? "Move Brush Mask" : "Edit Brush Mask",
          actionKey: `mask:geom:${post.id}`,
          coalesce: true,
        };
      }
    }
    return { label: hint || "Edit Masks", actionKey: "mask:multi", coalesce: false };
  }

  if (stampChanged && !adjChanged && !cropChanged && !eyeChanged && !masksChanged) {
    if (postStamp.length > preStamp.length) {
      const added = postStamp[postStamp.length - 1];
      if (added?.mode === "remove") {
        const modeName = AI_MODE_LABELS[added.aiMode] || "";
        return {
          label: modeName ? `Remove Spot (${modeName})` : "Remove Spot",
          actionKey: "stamp:add:remove",
          coalesce: false,
        };
      }
      return { label: "Clone Stroke", actionKey: "stamp:add:clone", coalesce: false };
    }
    if (postStamp.length < preStamp.length) {
      const removed = preStamp.find((s, i) => JSON.stringify(s) !== JSON.stringify(postStamp[i]));
      const isRemove = removed?.mode === "remove";
      return {
        label: isRemove ? "Delete Remove Spot" : "Delete Clone Stroke",
        actionKey: "stamp:del",
        coalesce: false,
      };
    }
    for (let i = 0; i < postStamp.length; i++) {
      if (JSON.stringify(preStamp[i]) !== JSON.stringify(postStamp[i])) {
        const ps = postStamp[i];
        const isRemove = ps?.mode === "remove";
        if (preStamp[i]?.aiMode !== ps?.aiMode && isRemove) {
          return {
            label: `Remove Mode: ${AI_MODE_LABELS[ps.aiMode] || ps.aiMode}`,
            actionKey: `stamp:mode:${i}`,
            coalesce: false,
          };
        }
        if ((preStamp[i]?.variant || 0) !== (ps?.variant || 0) && isRemove) {
          return {
            label: `Regenerate Remove (v${(ps.variant || 0) + 1})`,
            actionKey: `stamp:regen:${i}:${ps.variant || 0}`,
            coalesce: false,
          };
        }
        return {
          label: isRemove ? "Edit Remove Spot" : "Edit Clone Stroke",
          actionKey: `stamp:edit:${i}`,
          coalesce: true,
        };
      }
    }
    return { label: "Retouch", actionKey: "stamp:edit", coalesce: false };
  }

  if (eyeChanged && !adjChanged && !cropChanged && !stampChanged && !masksChanged) {
    if (postEye.length > preEye.length) {
      return { label: "Red Eye Correction", actionKey: "redeye:add", coalesce: false };
    }
    if (postEye.length < preEye.length) {
      return { label: "Delete Red Eye", actionKey: "redeye:del", coalesce: false };
    }
    for (let i = 0; i < postEye.length; i++) {
      if (JSON.stringify(preEye[i]) !== JSON.stringify(postEye[i])) {
        return { label: "Edit Red Eye", actionKey: `redeye:edit:${i}`, coalesce: true };
      }
    }
    return { label: "Red Eye", actionKey: "redeye:edit", coalesce: false };
  }

  if (cropChanged && !adjChanged && !stampChanged && !eyeChanged && !masksChanged) {
    const cPre = normCropOf(preEdits, iw, ih);
    const cPost = normCropOf(postEdits, iw, ih);
    let dTheta = cPost.theta - cPre.theta;
    while (dTheta > 180) dTheta -= 360;
    while (dTheta < -180) dTheta += 360;
    if (hint === "Rotate 90° CW" || hint === "Rotate 90° CCW") {
      return { label: hint, actionKey: "crop:rotate", coalesce: false };
    }
    if (Math.abs(Math.abs(dTheta) - 90) < 1) {
      return { label: dTheta > 0 ? "Rotate 90° CW" : "Rotate 90° CCW", actionKey: "crop:rotate", coalesce: false };
    }
    const rotSteps = Math.round(cPost.theta / 90);
    const fine = Math.round((cPost.theta - rotSteps * 90) * 10) / 10;
    if (hint === "Auto Straighten") {
      return { label: `Auto Straighten ${fine > 0 ? "+" : ""}${fine.toFixed(1)}°`, actionKey: "crop:auto-straighten", coalesce: false };
    }
    if (Math.abs(dTheta) >= 0.02) {
      const sizeSame = Math.abs(cPost.cw - cPre.cw) < 1 && Math.abs(cPost.ch - cPre.ch) < 1;
      if (sizeSame || hint === "Straighten") {
        return {
          label: `Straighten ${fine > 0 ? "+" : ""}${fine.toFixed(1)}°`,
          actionKey: "crop:straighten",
          coalesce: true,
        };
      }
    }
    if (hint && hint.startsWith("Crop ")) {
      return { label: hint, actionKey: "crop:aspect", coalesce: false };
    }
    if (postAspect && preAspect && postAspect !== preAspect) {
      return { label: `Crop ${ASPECT_LABELS[postAspect] || postAspect}`, actionKey: "crop:aspect", coalesce: false };
    }
    if (postFlipped !== preFlipped) {
      return { label: "Crop Flip Aspect", actionKey: "crop:flip", coalesce: false };
    }
    return { label: "Crop Rectangle", actionKey: "crop:rect", coalesce: true };
  }

  if (adjChanged && !cropChanged && !stampChanged && !eyeChanged && !masksChanged) {
    return describeAdjDiff(preEdits?.adjust, postEdits?.adjust, hint);
  }

  if (hint) return { label: hint, actionKey: `hint:${hint}`, coalesce: false };
  return { label: "Multiple Adjustments", actionKey: "multi", coalesce: false };
}

function initHistoryForPhoto(photo) {
  const saved = photo?.history;
  if (saved && Array.isArray(saved.entries) && saved.entries.length > 0) {
    const entries = saved.entries.filter((x) => x && typeof x.label === "string").map((x) => ({
      id: x.id || uid(),
      label: x.label,
      actionKey: x.actionKey || "step",
      edits: cloneEdits(x.edits),
      aspect: x.aspect || "free",
      flipped: !!x.flipped,
      ts: typeof x.ts === "number" ? x.ts : Date.now(),
    }));
    if (entries.length > 0) {
      const rawCur = typeof saved.cursor === "number" ? saved.cursor : entries.length - 1;
      const cursor = Math.min(entries.length - 1, Math.max(0, rawCur));
      return { entries, cursor };
    }
  }
  const baseTs = photo?.addedAt || Date.now();
  const base = {
    id: uid(),
    label: "Import",
    actionKey: "import",
    edits: null,
    aspect: "free",
    flipped: false,
    ts: baseTs,
  };
  if (photo?.edits) {
    return {
      entries: [
        base,
        {
          id: uid(),
          label: "Previous Edits",
          actionKey: "prev",
          edits: cloneEdits(photo.edits),
          aspect: "free",
          flipped: false,
          ts: photo?.mtime || Date.now(),
        },
      ],
      cursor: 1,
    };
  }
  return { entries: [base], cursor: 0 };
}

function compactHistory(history) {
  if (!history || !Array.isArray(history.entries) || history.entries.length === 0) return null;
  if (history.entries.length === 1 && !history.entries[0].edits) return null;
  return {
    entries: history.entries,
    cursor: Math.min(history.entries.length - 1, Math.max(0, history.cursor)),
  };
}

function pushHistoryEntry(history, postEdits, desc, aspect = "free", flipped = false, iw = 0, ih = 0) {
  const base = history?.entries?.slice(0, (history?.cursor ?? 0) + 1) || [];
  const entries = base.length ? base : [{
    id: uid(), label: "Import", actionKey: "import", edits: null, aspect: "free", flipped: false, ts: Date.now(),
  }];
  const curIdx = entries.length - 1;
  const now = Date.now();

  if (desc.coalesce && curIdx > 0 && entries[curIdx].actionKey === desc.actionKey) {
    if (editsEqual(postEdits, entries[curIdx - 1].edits, iw, ih)) {
      entries.pop();
      return { entries, cursor: entries.length - 1 };
    }
    entries[curIdx] = {
      ...entries[curIdx],
      label: desc.label,
      edits: cloneEdits(postEdits),
      aspect: aspect || "free",
      flipped: !!flipped,
      ts: now,
    };
    return { entries, cursor: curIdx };
  }

  entries.push({
    id: uid(),
    label: desc.label,
    actionKey: desc.actionKey,
    edits: cloneEdits(postEdits),
    aspect: aspect || "free",
    flipped: !!flipped,
    ts: now,
  });

  if (entries.length > MAX_HISTORY) {
    entries.splice(1, entries.length - MAX_HISTORY);
  }
  return { entries, cursor: entries.length - 1 };
}

function appendExternalHistory(photo, nextEdits, label, actionKey) {
  const h = initHistoryForPhoto(photo);
  const next = pushHistoryEntry(
    h,
    nextEdits,
    { label, actionKey, coalesce: false },
    "free",
    false,
    photo?.w || 0,
    photo?.h || 0
  );
  return compactHistory(next);
}

function formatHistoryTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() &&
                  d.getMonth() === now.getMonth() &&
                  d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export {
  MAX_HISTORY,
  cloneEdits,
  cropEqual,
  editsEqual,
  describeEditChange,
  initHistoryForPhoto,
  compactHistory,
  pushHistoryEntry,
  appendExternalHistory,
  formatHistoryTime,
};
