import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import {
  defaultAdjust, normalizeAdjust, isDefaultAdjust, neutralizeWhiteBalance,
} from "../../electron/colorAdjust.mjs";
import { normalizeStamp } from "../../electron/stampTool.mjs";
import { normalizeRedEye, REDEYE_DEFAULT_SIZE, REDEYE_DEFAULT_DARKEN } from "../../electron/redEyeTool.mjs";
import { fillsInProgress } from "../../electron/removeTool.mjs";
import {
  NATIVE, PROXY_LONG, FLIP_MAX_JUMP, EMPTY_STAMP, isFullResEligible, editSrcURL, proxyURL,
  bakePreview, cachePreviewToDisk,
  clamp, rad, rot, irot, imgCache, getCachedImage, loadImage, exifCache, ASPECTS, swapLabel, PAD, MIN_CROP, META_MIN_W, META_MAX_W,
} from "../utils/photoUtils.js";
import { I, Tip, Stars, RangeTrack, TOOL_ICON } from "../components/ui.jsx";
import { DevelopPanel, MetaPanel, Filmstrip } from "../components/EditorPanels.jsx";
import { GLImage, fillRedraws, AI_MODES, useFillsBusy, autoStraightenPhoto } from "./GLImage.jsx";
import {
  STAMP_MODES, STAMP_MODE_LABEL, StampOverlay, WBPickOverlay, RedEyeOverlay,
} from "./RetouchOverlays.jsx";

function computeFitLayout(stageW, stageH, iw, ih, edits) {
  const availW = stageW - 2 * PAD, availH = stageH - 2 * PAD;
  if (availW <= 0 || availH <= 0 || !iw || !ih) return null;
  const cw = edits ? edits.cw : iw, ch = edits ? edits.ch : ih, theta = edits ? edits.theta : 0;
  const k = Math.min(availW / cw, availH / ch);
  const rw = cw * k, rh = ch * k;
  const r = { x: (stageW - rw) / 2, y: (stageH - rh) / 2, w: rw, h: rh };
  const c = { x: r.x + rw / 2, y: r.y + rh / 2 };
  let icx = c.x, icy = c.y;
  if (edits) {
    const [ox, oy] = rot(k * edits.qcx, k * edits.qcy, rad(theta));
    icx = c.x - ox; icy = c.y - oy;
  }
  return { r, v: { icx, icy, k, theta }, k };
}

function Editor({ photo, siblings, onClose, onApply, onSwitch, onPreviewReady, onExport, onExportSelected, onRate, selected, onToggleSel, onRangeSel, onClearSel, onContextExport, suppressKeys, toast, busyExport, filmstripHeight, onFilmstripResize, metaWidth, onMetaResize, aiMode, aiInfo, lamaDl, onAiMode, copiedAdjust, onCopyAdjust }) {
  const stageRef = useRef(null);
  const glCaptureRef = useRef(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [rect, setRect] = useState(null);
  const [view, setView] = useState(null); // { icx, icy, k, theta }
  // Live refs so high-frequency 120Hz wheel/pan handlers read latest geometry
  // without tearing down listeners or piling up redundant React renders.
  const rectRef = useRef(rect);
  rectRef.current = rect;
  const viewRef = useRef(view);
  viewRef.current = view;
  const stageRefSize = useRef(stage);
  stageRefSize.current = stage;
  const panRafRef = useRef(0);
  const wheelRafRef = useRef(0);
  const [aspect, setAspect] = useState("free");
  const [flipped, setFlipped] = useState(false);
  const [mode, setMode] = useState("view"); // 'view' = clean cropped photo, 'crop' = editing UI, 'stamp' = clone stamp / heal, 'redeye' = red-eye
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // normalizeAdjust, not a bare spread over defaultAdjust(): an adjust saved
  // before process versions must keep pv 1 (see colorAdjust.mjs)
  const [adjust, setAdjust] = useState(() => normalizeAdjust(photo.edits?.adjust));
  const [stamp, setStamp] = useState(() => normalizeStamp(photo.edits?.stamp ?? photo.edits?.heal));
  const [selectedStroke, setSelectedStroke] = useState(null); // index into stamp, local-only (not persisted)
  // red-eye corrections (electron/redEyeTool.mjs), original-image px
  const [redeye, setRedEye] = useState(() => normalizeRedEye(photo.edits?.redeye));
  const [selectedEye, setSelectedEye] = useState(null); // index into redeye, local-only
  // new stamp strokes are Clone (raw copy), Heal (automatic source, re-
  // toned) or Remove (content-aware fill, no source) — session-local brush
  // setting like radius/feather; each stroke keeps its own mode
  const [stampMode, setStampMode] = useState("clone");
  /* Clone/Heal/Remove picker (tool rail, the HUD's mode chip, H): sets the
     BRUSH only — what the following strokes will be. It never touches a
     stroke already painted: it used to convert the selected one too, and
     since painting auto-selects the stroke just made, picking Heal after
     a Remove stroke silently turned that stroke into a Heal. */
  const pickStampMode = (next) => setStampMode(next);
  // Size/Darken for the NEXT red-eye correction (a selected one is edited
  // directly instead — same split as the stamp's Feather/Opacity)
  const [newEyeSize, setNewEyeSize] = useState(REDEYE_DEFAULT_SIZE);
  // White Balance Selector (W): picking a neutral point on the photo
  const [wbPicking, setWbPicking] = useState(false);
  // right panel: Develop sliders or file Info
  const [sideTab, setSideTab] = useState("develop");
  const [newEyeDarken, setNewEyeDarken] = useState(REDEYE_DEFAULT_DARKEN);
  // The clone-stamp stroke currently being drawn/extended, while a drag is
  // still down — lifted up here (not local to StampOverlay) so GLImage can
  // fold it into its live composite too; see GLImage's uploadTexture and
  // StampOverlay's own comment above its pointer handlers. Never part of
  // undo/redo history or `currentEdits()` — only a finished, committed
  // stroke in `stamp` itself is either of those things.
  const [draft, setDraft] = useState(null);
  // Before/After: hold to preview the photo with adjust/stamp reverted to
  // their untouched state, crop/rotation left exactly as-is (comparing
  // color+retouch work, not re-flowing the whole framing). State, not a
  // ref like spaceRef — this needs to actually trigger a re-render (GLImage
  // redraws off an `adjust` reference change, see its own [adjust,
  // scheduleDraw] effect), not just change how a pointer handler routes.
  const [compareBefore, setCompareBefore] = useState(false);
  // Lightroom clipping overlay (J): highlights >= 254 red, shadows <= 1 blue
  const [showClipping, setShowClipping] = useState(false);
  const toggleClipping = useCallback(() => setShowClipping((c) => !c), []);
  // Floating glass histogram on the photo canvas when the inspector is scrolled down & user adjusts color/light
  const floatHistCanvasRef = useRef(null);
  const histScrolledOutRef = useRef(false);
  const floatHistTimerRef = useRef(null);
  const floatHistInitRef = useRef(true);
  const metaResizeCleanupRef = useRef(null);
  useEffect(() => () => { if (metaResizeCleanupRef.current) metaResizeCleanupRef.current(); }, []);
  const startMetaResize = (e) => {
    if (!onMetaResize) return;
    e.preventDefault();
    if (metaResizeCleanupRef.current) metaResizeCleanupRef.current();
    const startX = e.clientX;
    const startW = metaWidth || 268;
    const move = (ev) => {
      onMetaResize(clamp(startW + (startX - ev.clientX), META_MIN_W, META_MAX_W));
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", cleanup);
      metaResizeCleanupRef.current = null;
    };
    metaResizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", cleanup, { once: true });
  };
  const [floatHistShow, setFloatHistShow] = useState(false);
  const onMetaScroll = useCallback((e) => {
    const out = e.currentTarget.scrollTop > 88;
    histScrolledOutRef.current = out;
    if (!out) {
      clearTimeout(floatHistTimerRef.current);
      setFloatHistShow(false);
    }
  }, []);
  const floatHistPhotoRef = useRef(photo.id);
  useEffect(() => {
    if (floatHistInitRef.current) { floatHistInitRef.current = false; floatHistPhotoRef.current = photo.id; return; }
    if (floatHistPhotoRef.current !== photo.id) { floatHistPhotoRef.current = photo.id; return; }
    if (!histScrolledOutRef.current || sideTab !== "develop") return;
    setFloatHistShow(true);
    clearTimeout(floatHistTimerRef.current);
    floatHistTimerRef.current = setTimeout(() => setFloatHistShow(false), 1500);
  }, [photo.id, adjust, sideTab]);
  useEffect(() => () => clearTimeout(floatHistTimerRef.current), []);
  const [gesturing, setGesturing] = useState(false); // GPU-compositing hint during zoom/pan
  const [tile, setTile] = useState(null);            // deep-zoom sharpness overlay
  const [exif, setExif] = useState(null);
  const [straightening, setStraightening] = useState(false);
  const tileTimer = useRef(null);
  const tileUrl = useRef(null);
  const tileToken = useRef(0);
  const worldRef = useRef(null);
  const flipSeq = useRef(0);
  const flipBusyUntil = useRef(0);
  const [flipReq, setFlipReq] = useState(null);
  const gestTimer = useRef(null);
  const gestureOn = useCallback(() => {
    setGesturing(true);
    clearTimeout(gestTimer.current);
    gestTimer.current = setTimeout(() => setGesturing(false), 240);
  }, []);

  /* Retiring the deep-zoom tile used to be an instant setTile(null): the
     sharp tile vanished the instant a zoom-out fired, popping the view back
     to the (now hugely upscaled) blurry proxy for the first frame of the
     flip animation -- most visible on a double-click zoom-out from a tight
     zoom, where the proxy/tile quality gap is largest. Cross-fading it out
     instead hides that pop behind a quick opacity transition, and the
     motion of the flip itself masks the rest. */
  const fadeOutTile = useCallback(() => {
    clearTimeout(tileTimer.current);
    tileToken.current++;
    setTile((t) => (t && !t.fading ? { ...t, fading: true } : t));
    const url = tileUrl.current;
    tileUrl.current = null;
    if (url) {
      setTimeout(() => {
        setTile((cur) => (cur && cur.fading ? null : cur));
        imgCache.delete(url);
        URL.revokeObjectURL(url);
      }, 180);
    }
  }, []);

  /* refit()'s "FLIP" trick puts a raw, un-React-managed transform on
     .world that animates via a CSS transition running outside any render.
     Any OTHER path that jumps rect/view straight to a new value (wheel
     zoom, drag, rotate, aspect change, undo) races that transition: the
     imgspace inside recomputes its own transform for the new state
     immediately, while .world is still mid-flight from the OLD one, so the
     two compose into a bogus combined transform for a frame or more —
     visible as a jitter, or the image swinging off-screen entirely. Every
     entry point that can change rect/view outside of refit's own animation
     must cancel any in-flight flip first. */
  const cancelFlip = useCallback(() => {
    flipSeq.current++;
    flipBusyUntil.current = 0;
    const el = worldRef.current;
    if (el) {
      el.style.transition = "none";
      el.style.transform = "none";
      el.style.willChange = "auto";
    }
  }, []);

  /* --- crop history (Ctrl+Z / Ctrl+Shift+Z) --- */
  const hist = useRef({ undo: [], redo: [] });
  const snapshot = useCallback(() => {
    if (!rect || !view) return;
    hist.current.undo.push({ rect: { ...rect }, view: { ...view }, aspect, flipped, adjust: { ...adjust }, stamp: [...stamp], redeye: [...redeye] });
    if (hist.current.undo.length > 50) hist.current.undo.shift();
    hist.current.redo = [];
  }, [rect, view, aspect, flipped, adjust, stamp, redeye]);

  const restoreSnap = useCallback((s) => {
    cancelFlip();
    zoomBase.current = s.view.k;
    setRect(s.rect);
    setView(s.view);
    setAspect(s.aspect);
    setFlipped(s.flipped);
    if (s.adjust) setAdjust(s.adjust);
    if (s.stamp) setStamp(s.stamp);
    if (s.redeye) setRedEye(s.redeye);
    setSelectedStroke(null);
    setSelectedEye(null);
  }, [cancelFlip]);

  const undo = useCallback(() => {
    const s = hist.current.undo.pop();
    if (!s || !rect || !view) return;
    hist.current.redo.push({ rect: { ...rect }, view: { ...view }, aspect, flipped, adjust: { ...adjust }, stamp: [...stamp], redeye: [...redeye] });
    restoreSnap(s);
  }, [rect, view, aspect, flipped, adjust, stamp, redeye, restoreSnap]);

  const redo = useCallback(() => {
    const s = hist.current.redo.pop();
    if (!s || !rect || !view) return;
    hist.current.undo.push({ rect: { ...rect }, view: { ...view }, aspect, flipped, adjust: { ...adjust }, stamp: [...stamp], redeye: [...redeye] });
    restoreSnap(s);
  }, [rect, view, aspect, flipped, adjust, stamp, redeye, restoreSnap]);
  const zoomBase = useRef(1);
  const drag = useRef(null);
  const refitTimer = useRef(null);
  const iw = photo.w, ih = photo.h;

  /* Space bar = temporary hand tool (Photoshop/Lightroom convention), read
     by StampOverlay's own pointer handlers AND by the crop-frame/handle
     drag starters below (dragOrPan) so holding it pans the whole workspace
     instead of painting/dragging-the-photo-under-a-fixed-frame/resizing —
     needs to live here, not inside StampOverlay, since crop mode has no
     StampOverlay mounted at all. A ref, not state: changes on every keydown/
     keyup and doesn't need a re-render, only imperative reads. */
  const spaceRef = useRef(false);
  useEffect(() => {
    const down = (ev) => {
      if (ev.code !== "Space" || ev.repeat || suppressKeys) return;
      const tag = ev.target?.tagName;
      if ((tag === "INPUT" && ev.target.type !== "range") || tag === "TEXTAREA") return;
      spaceRef.current = true;
    };
    const up = (ev) => {
      if (ev.code !== "Space") return;
      spaceRef.current = false;
    };
    const onBlur = () => { spaceRef.current = false; };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", onBlur);
    };
  }, [suppressKeys]);

  /* Before/After: hold Backslash (same key Lightroom uses for this exact
     purpose) to compare against the untouched photo — mirrors the Space
     effect just above (down/up pair, same suppressKeys/text-field guard),
     but sets real STATE rather than a ref, since this needs to trigger a
     redraw, not just change how a pointer handler routes. */
  useEffect(() => {
    const down = (ev) => {
      if (ev.code !== "Backslash" || ev.repeat || suppressKeys) return;
      const tag = ev.target?.tagName;
      if ((tag === "INPUT" && ev.target.type !== "range") || tag === "TEXTAREA") return;
      ev.preventDefault();
      setCompareBefore(true);
    };
    const up = (ev) => {
      if (ev.code !== "Backslash") return;
      setCompareBefore(false);
    };
    // an OS-level app switch (Cmd+Tab etc.) mid-hold never delivers the
    // matching keyup — without this, releasing the key after refocusing
    // wouldn't be seen either, leaving the compare stuck on indefinitely.
    const onBlur = () => setCompareBefore(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", onBlur);
    };
  }, [suppressKeys]);

  // clone stamp brush settings — session-local (not persisted; each
  // already-painted stroke keeps its own radius/feather/opacity regardless
  // of later slider changes, same as real brush tools). feather is the
  // falloff-zone width as a fraction of radius (0 = hard edge, more = softer);
  // opacity caps how fully the clone replaces the original at full strength
  // (less than 1 blends toward the original — softening rather than erasing).
  const [brushRadius, setBrushRadius] = useState(() => Math.round(Math.min(iw, ih) * 0.03));
  const [feather, setFeather] = useState(0.3);
  const [stampOpacity, setStampOpacity] = useState(1);
  const [autoFeatherOn, setAutoFeatherOn] = useState(true);
  const [hideOverlays, setHideOverlays] = useState(false);

  // Persistent Editor across photo switches: reset per-photo state synchronously
  // during render so children (GLImage, DevelopPanel, Filmstrip) never unmount
  // and never see a single frame of mismatched old-photo state on the new photo.
  const [prevPhotoId, setPrevPhotoId] = useState(photo.id);
  if (photo.id !== prevPhotoId) {
    setPrevPhotoId(photo.id);
    const fit = stage.w > 0 && stage.h > 0 ? computeFitLayout(stage.w, stage.h, photo.w, photo.h, photo.edits) : null;
    setRect(fit ? fit.r : null);
    setView(fit ? fit.v : null);
    setAspect("free");
    setFlipped(false);
    setMode("view");
    setAdjust(normalizeAdjust(photo.edits?.adjust));
    setStamp(normalizeStamp(photo.edits?.stamp ?? photo.edits?.heal));
    setSelectedStroke(null);
    setRedEye(normalizeRedEye(photo.edits?.redeye));
    setSelectedEye(null);
    setWbPicking(false);
    setDraft(null);
    setCompareBefore(false);
    setFloatHistShow(false);
    setGesturing(false);
    setTile(null);
    setFlipReq(null);
    setStraightening(false);
    setBrushRadius(Math.round(Math.min(photo.w, photo.h) * 0.03));
  }

  /* Read-only proxy-resolution pixel buffer for StampOverlay's own use —
     picking a source offset that avoids a stroke overlapping its own
     already-painted area, and auto-sizing a new stroke's feather to the
     local texture (see StampOverlay's pickDabOffset/autoFeather). Decoded
     once per photo, from the PRISTINE proxy — deliberately not the live,
     progressively-stamped buffer GLImage recomposites: this only needs to
     be "roughly what's around here", the same way a person eyeballing the
     photo would decide where to drag the source handle, not a precise
     up-to-the-last-dab preview (that stays GLImage's job for the actual
     pixels that get blended). */
  const editPixelsRef = useRef(null); // { data, width, height, scale } — scale = buffer px per original-image px
  useEffect(() => {
    editPixelsRef.current = null; // always clear on photo change — never stamp against a stale buffer
  }, [photo.id, photo.path]);
  // Decoding this is a full proxy-resolution canvas draw + getImageData (up
  // to 3200x3200, ~40MB) — real CPU/memory cost that's wasted on every
  // single photo view if the user never opens Stamp. Gated on the retouch
  // modes (stamp, and red-eye — whose pupil detection reads it too) so it
  // only pays for itself when actually needed; low-end-hardware win since
  // most viewing is crop/develop, not retouching.
  useEffect(() => {
    if (mode !== "stamp" && mode !== "redeye" && !wbPicking) return;
    let alive = true;
    loadImage(proxyURL(photo)).then((img) => {
      if (!alive) return;
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      editPixelsRef.current = {
        data: ctx.getImageData(0, 0, c.width, c.height).data,
        width: c.width, height: c.height,
        scale: c.width / iw,
      };
    }).catch(() => {});
    return () => { alive = false; };
  }, [photo.id, photo.path, iw, mode, wbPicking]);

  // stable object identities (GLImage's redraw effect depends on texRegion)
  const baseTexRegion = useMemo(() => ({ sx: 0, sy: 0, sw: iw }), [iw]);
  const tileTexRegion = useMemo(
    () => (tile ? { sx: tile.sx, sy: tile.sy, sw: tile.sw } : undefined),
    [tile],
  );
  const tileTexRect = useMemo(
    () => (tile ? [tile.sx / iw, tile.sy / ih, tile.sw / iw, tile.sh / ih] : null),
    [tile, iw, ih],
  );

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const b = el.getBoundingClientRect();
      setStage({ w: b.width, h: b.height });
    });
    ro.observe(el);
    const b = el.getBoundingClientRect();
    setStage({ w: b.width, h: b.height });
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!stage.w || !stage.h || rect) return;
    const fit = computeFitLayout(stage.w, stage.h, iw, ih, photo.edits);
    if (!fit) return;
    zoomBase.current = fit.k;
    setRect(fit.r);
    setView(fit.v);
  }, [stage, rect, photo, iw, ih]);

  // margin defaults to a small POSITIVE tolerance (checks pass a hair
  // outside the true edge) — right for one-shot checks like a resize
  // candidate or a wheel-zoom step, which are used immediately and never
  // rescaled afterward. maximizedRect (below) passes a small NEGATIVE
  // margin instead: its search result is always fed straight into refit(),
  // which can rescale by an arbitrary factor (>1 as often as <1 — a narrow
  // aspect on a wide stage genuinely needs to zoom IN to fill it), and that
  // rescale multiplies whatever margin the search settled for by the same
  // factor. A result found riding the positive-tolerance edge can land
  // outside true bounds after a >1x rescale (confirmed empirically —
  // scratchpad/verify_aspect_switch_freeze.mjs — up to ~0.9px over on
  // ordinary photo/window sizes), which then fails EVERY resize-handle
  // candidate's own coverageOK(r0) check, including the no-op one, so
  // dragging looked completely dead after switching aspect ratios. A
  // strictly-negative margin guarantees genuine geometric slack that
  // stays positive under any positive rescale factor, however large.
  const coverageOK = useCallback((r, v, margin = 0.5) => {
    const t = rad(v.theta);
    const hw = (iw * v.k) / 2 + margin, hh = (ih * v.k) / 2 + margin;
    const corners = [
      [r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h],
    ];
    for (const [cx, cy] of corners) {
      const [vx, vy] = irot(cx - v.icx, cy - v.icy, t);
      if (Math.abs(vx) > hw || Math.abs(vy) > hh) return false;
    }
    return true;
  }, [iw, ih]);

  const clampCenter = useCallback((icx, icy, r, k, thetaDeg) => {
    const t = rad(thetaDeg);
    const hw = (iw * k) / 2, hh = (ih * k) / 2;
    const corners = [
      [r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h],
    ];
    let minUx = Infinity, maxUx = -Infinity, minUy = Infinity, maxUy = -Infinity;
    for (const [cx, cy] of corners) {
      const [ux, uy] = irot(cx, cy, t);
      minUx = Math.min(minUx, ux); maxUx = Math.max(maxUx, ux);
      minUy = Math.min(minUy, uy); maxUy = Math.max(maxUy, uy);
    }
    let [tx, ty] = irot(icx, icy, t);
    const loX = maxUx - hw, hiX = minUx + hw;
    const loY = maxUy - hh, hiY = minUy + hh;
    tx = loX > hiX ? (loX + hiX) / 2 : clamp(tx, loX, hiX);
    ty = loY > hiY ? (loY + hiY) / 2 : clamp(ty, loY, hiY);
    const [nx, ny] = rot(tx, ty, t);
    return [nx, ny];
  }, [iw, ih]);

  const minK = useCallback((r, thetaDeg) => {
    const t = rad(thetaDeg);
    const co = Math.abs(Math.cos(t)), si = Math.abs(Math.sin(t));
    return Math.max((r.w * co + r.h * si) / iw, (r.w * si + r.h * co) / ih);
  }, [iw, ih]);

  const applyRotation = useCallback((deg) => {
    cancelFlip();
    setView((v) => {
      if (!v || !rect) return v;
      const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
      const [qx, qy] = irot(c.x - v.icx, c.y - v.icy, rad(v.theta));
      const q = [qx / v.k, qy / v.k];
      const k = Math.max(zoomBase.current, minK(rect, deg) * 1.0005);
      const [ox, oy] = rot(k * q[0], k * q[1], rad(deg));
      let icx = c.x - ox, icy = c.y - oy;
      [icx, icy] = clampCenter(icx, icy, rect, k, deg);
      return { icx, icy, k, theta: deg };
    });
  }, [rect, minK, clampCenter, cancelFlip]);

  /* Re-fit uses the FLIP technique: state jumps straight to the final
     layout, and ONE GPU transform on the .world wrapper animates from the
     old geometry to identity. Zero layout work per frame, and the huge
     dim shadow is rasterized once and just composited — no more judder. */
  const refit = useCallback((r, v, animate = true) => {
    if (animate && performance.now() < flipBusyUntil.current) return;
    cancelFlip();
    const availW = stage.w - 2 * PAD, availH = stage.h - 2 * PAD;
    if (availW <= 0 || availH <= 0) return;
    const f = Math.min(availW / r.w, availH / r.h);
    const nw = r.w * f, nh = r.h * f;
    const nr = { x: (stage.w - nw) / 2, y: (stage.h - nh) / 2, w: nw, h: nh };
    const oc = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    const nc = { x: nr.x + nw / 2, y: nr.y + nh / 2 };
    const nv = {
      icx: nc.x + (v.icx - oc.x) * f,
      icy: nc.y + (v.icy - oc.y) * f,
      k: v.k * f,
      theta: v.theta,
    };
    zoomBase.current = nv.k;
    rectRef.current = nr;
    viewRef.current = nv;
    if (animate && f < 1) {
      // zooming out: retire the deep-zoom tile now, in the same render as
      // the rect/view jump, so it never draws a frame with stale
      // coordinates against the new geometry — fade it rather than pop it
      // so the resolution drop isn't a jolt in itself.
      fadeOutTile();
    }
    setRect(nr);
    setView(nv);
    if (animate && Math.abs(f - 1) > 1e-4) {
      const jump = Math.max(f, 1 / f); // magnitude of the scale change, >=1
      // Past FLIP_MAX_JUMP, skip the animated transition entirely and just
      // snap (state already jumped above either way) — a CSS transform
      // animating such a large scale change in a fixed ~460ms window is
      // what caused visible compositing glitches before (see kHigh's own
      // comment on the wheel-zoom ceiling this call can now reach). This
      // decouples "how close you're allowed to zoom" from "how big an
      // animated fit-to-screen jump ever has to render" — instead of
      // capping the former to avoid the latter, the latter just stops
      // animating past a safe magnitude.
      if (jump <= FLIP_MAX_JUMP) {
        const dur = clamp(260 + Math.log2(jump) * 55, 260, 460);
        flipBusyUntil.current = performance.now() + dur + 60;
        setFlipReq({ tx: oc.x - nc.x / f, ty: oc.y - nc.y / f, s: 1 / f, n: ++flipSeq.current, dur });
      }
    }
  }, [stage, fadeOutTile, cancelFlip]);

  /* Double-clicking empty space around the crop selection (crop mode) zooms
     out to show the whole original photo WITHOUT touching the crop
     selection itself. refit() above is built to make whatever rect it's
     given become the new crop (exactly right for "fit the current crop
     selection to the screen") — feeding it a whole-photo rect instead
     overwrites the actual crop selection with the whole photo's bounds,
     which is indistinguishable from the crop having been reset. This
     instead reads the crop's own image-space coordinates first, computes a
     view that fits the whole photo, then re-projects that SAME crop
     through the new view so it lands in the right place — now surrounded
     by more visible photo instead of filling the screen. */
  const zoomToWholePhoto = useCallback(() => {
    if (!rect || !view || !stage.w || !stage.h) return;
    cancelFlip();
    const t = rad(view.theta);
    const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    const [qx, qy] = irot(c.x - view.icx, c.y - view.icy, t);
    const qcx = qx / view.k, qcy = qy / view.k;
    const cw = rect.w / view.k, ch = rect.h / view.k;
    const availW = stage.w - 2 * PAD, availH = stage.h - 2 * PAD;
    if (availW <= 0 || availH <= 0) return;
    const k = Math.min(availW / iw, availH / ih);
    const nv = { icx: stage.w / 2, icy: stage.h / 2, k, theta: view.theta };
    const [ox, oy] = rot(qcx * k, qcy * k, t);
    const nr = { x: nv.icx + ox - (cw * k) / 2, y: nv.icy + oy - (ch * k) / 2, w: cw * k, h: ch * k };
    zoomBase.current = k;
    setRect(nr);
    setView(nv);
  }, [rect, view, stage, iw, ih, cancelFlip]);

  useLayoutEffect(() => {
    if (!flipReq) return;
    const el = worldRef.current;
    if (!el) return;
    const n = flipReq.n;
    el.style.transition = "none";
    el.style.willChange = "transform";
    el.style.transform = `translate(${flipReq.tx}px, ${flipReq.ty}px) scale(${flipReq.s})`;
    const dur = flipReq.dur || 340;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (flipSeq.current !== n || !worldRef.current) return;
      el.style.transition = `transform ${dur}ms cubic-bezier(.22,.85,.32,1)`;
      el.style.transform = "none";
      setTimeout(() => {
        if (flipSeq.current !== n || !worldRef.current) return;
        el.style.transition = "none";
        el.style.willChange = "auto";
      }, dur + 60);
    }));
  }, [flipReq]);

  /* Switching mode toggles the bottom toolbelt (crop/stamp controls), which
     changes .stage's own available height/width as a side effect — that
     resize would otherwise trip the auto-refit below and rescale whatever
     zoom the user was deliberately at, purely because a panel appeared.
     This flag, set synchronously right as the mode-driven layout change
     commits, tells the very next stage-resize to skip the refit once.

     EXCEPT entering crop mode. Crop renders the FULL original photo (not
     just the current rect) through the same view transform that was tuned
     to fit the smaller, toolbelt-less view-mode stage — without refitting
     here, the photo hangs off the bottom behind the crop toolbelt that
     just appeared, and stays that way (nothing else re-triggers a refit)
     until an unrelated later resize happens to fire one, e.g. releasing a
     dragged crop handle 180ms after pointerup. So don't arm the
     suppression for that specific transition: let the resize-triggered
     refit below run immediately and correct it before the crop tools are
     even usable. */
  const suppressRefitRef = useRef(false);
  useLayoutEffect(() => {
    suppressRefitRef.current = mode !== "crop";
  }, [mode]);

  const prevLayoutPhotoIdRef = useRef(photo.id);
  useLayoutEffect(() => {
    if (prevLayoutPhotoIdRef.current === photo.id) return;
    prevLayoutPhotoIdRef.current = photo.id;
    cancelFlip();
    suppressRefitRef.current = false;
    clearTimeout(autoCommitTimer.current);
    clearTimeout(floatHistTimerRef.current);
    clearTimeout(refitTimer.current);
    clearTimeout(tileTimer.current);
    tileToken.current++;
    if (tileUrl.current) {
      imgCache.delete(tileUrl.current);
      URL.revokeObjectURL(tileUrl.current);
      tileUrl.current = null;
    }
    if (panRafRef.current) { cancelAnimationFrame(panRafRef.current); panRafRef.current = 0; }
    if (wheelRafRef.current) { cancelAnimationFrame(wheelRafRef.current); wheelRafRef.current = 0; }
    drag.current = null;
    rebakeArmed.current = false;
    hist.current = { undo: [], redo: [] };
    const st = stageRefSize.current;
    if (st.w > 0 && st.h > 0) {
      const fit = computeFitLayout(st.w, st.h, photo.w, photo.h, photo.edits);
      if (fit) zoomBase.current = fit.k;
    }
  }, [photo.id, photo.w, photo.h, photo.edits, cancelFlip]);

  useEffect(() => {
    if (suppressRefitRef.current) {
      suppressRefitRef.current = false;
      return;
    }
    if (rect && view && stage.w && stage.h) {
      const availW = stage.w - 2 * PAD, availH = stage.h - 2 * PAD;
      if (rect.w > availW || rect.h > availH || (rect.w < availW - 1 && rect.h < availH - 1)) {
        refit(rect, view, false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage.w, stage.h]);

  const startDrag = (mode) => (e) => {
    if (e.button !== undefined && e.button !== 0) return; // left button only
    e.preventDefault(); e.stopPropagation();
    if (!rect || !view) return;
    cancelFlip();
    drag.current = {
      mode,
      sx: e.clientX, sy: e.clientY,
      rect: { ...rect }, view: { ...view },
    };
    if (mode !== "pan") snapshot();
    clearTimeout(refitTimer.current);
    setGesturing(true);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  /* Crop mode's hand tool: while Space is held, dragging .cropframe or a
     handle pans the photo under the screen-fixed crop selection instead of
     doing whatever that element normally does (reposition-photo-under-frame
     is ALSO exactly what this is, or resize) — reusing "image" mode's own
     existing math and clampCenter coverage guarantee (the photo can never
     be dragged so far that part of the crop rect would show outside it) —
     deliberately NOT an unclamped free-look mode (tried, reverted: let the
     crop selection extend past the photo's own edges, not what was asked
     for). This just gives that same clamped pan a second entry point,
     available from Space anywhere, not only from a plain drag starting
     exactly inside the frame. */
  const dragOrPan = (mode) => (e) => {
    if (spaceRef.current) { startDrag("image")(e); return; }
    startDrag(mode)(e);
  };

  /* "Original" aspect means "this photo's own aspect ratio, as currently
     oriented" — after a quarter-turn (rotate90, portrait<->landscape), that's
     ih/iw, not iw/ih. A small fine-leveling angle doesn't flip it (only a
     90/270 turn does), same distinction coverageOK already draws elsewhere
     between "rotate the frame" and "level a few degrees". */
  const origAspect = useCallback(
    (theta) => (((Math.round(theta / 90) % 2) + 2) % 2 === 1 ? ih / iw : iw / ih),
    [iw, ih],
  );

  const aspectValue = useMemo(() => {
    const a = ASPECTS.find((x) => x.key === aspect);
    let v = null;
    if (a?.key === "orig") v = origAspect(view?.theta || 0);
    else if (a?.v) v = a.v;
    if (v && flipped && aspect !== "1:1") v = 1 / v;
    return v;
  }, [aspect, flipped, view, origAspect]);

  const onMove = useCallback((e) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;

    if (d.mode === "image") {
      d.pendingDx = dx; d.pendingDy = dy;
      if (!panRafRef.current) {
        panRafRef.current = requestAnimationFrame(() => {
          panRafRef.current = 0;
          const cur = drag.current;
          if (!cur || cur.mode !== "image") return;
          setView((v) => {
            if (!v) return v;
            let icx = cur.view.icx + cur.pendingDx, icy = cur.view.icy + cur.pendingDy;
            [icx, icy] = clampCenter(icx, icy, cur.rect, cur.view.k, cur.view.theta);
            return { ...v, icx, icy };
          });
        });
      }
      return;
    }

    if (d.mode === "pan") {
      // move the whole workspace (frame + image together) — coalesced to rAF
      // for locked 120Hz GPU compositing via translate3d on .viewclip
      d.pendingDx = dx; d.pendingDy = dy;
      if (!panRafRef.current) {
        panRafRef.current = requestAnimationFrame(() => {
          panRafRef.current = 0;
          const cur = drag.current;
          if (!cur || cur.mode !== "pan") return;
          const nr = { x: cur.rect.x + cur.pendingDx, y: cur.rect.y + cur.pendingDy, w: cur.rect.w, h: cur.rect.h };
          const nv = { ...cur.view, icx: cur.view.icx + cur.pendingDx, icy: cur.view.icy + cur.pendingDy };
          rectRef.current = nr;
          viewRef.current = nv;
          setRect(nr);
          setView(nv);
        });
      }
      return;
    }

    const r0 = d.rect;
    const a = aspectValue;
    let cand = { ...r0 };
    const right = r0.x + r0.w, bottom = r0.y + r0.h;
    const cx0 = r0.x + r0.w / 2, cy0 = r0.y + r0.h / 2;
    const m = d.mode;

    const sized = (w, h) => ({ w: Math.max(MIN_CROP, w), h: Math.max(MIN_CROP, h) });

    if (m === "se" || m === "nw" || m === "ne" || m === "sw") {
      let w1 = m === "se" || m === "ne" ? r0.w + dx : r0.w - dx;
      let h1 = m === "se" || m === "sw" ? r0.h + dy : r0.h - dy;
      if (a) {
        if (w1 / a >= h1) h1 = w1 / a; else w1 = h1 * a;
      }
      const { w, h } = a ? (() => {
        let W = Math.max(w1, MIN_CROP), H = W / a;
        if (H < MIN_CROP) { H = MIN_CROP; W = H * a; }
        return { w: W, h: H };
      })() : sized(w1, h1);
      cand.w = w; cand.h = h;
      cand.x = m === "se" || m === "ne" ? r0.x : right - w;
      cand.y = m === "se" || m === "sw" ? r0.y : bottom - h;
    } else if (m === "e" || m === "w") {
      let w1 = m === "e" ? r0.w + dx : r0.w - dx;
      w1 = Math.max(MIN_CROP, w1);
      let h1 = a ? w1 / a : r0.h;
      if (a && h1 < MIN_CROP) { h1 = MIN_CROP; w1 = h1 * a; }
      cand.w = w1; cand.h = h1;
      cand.x = m === "e" ? r0.x : right - w1;
      cand.y = a ? cy0 - h1 / 2 : r0.y;
    } else if (m === "n" || m === "s") {
      let h1 = m === "s" ? r0.h + dy : r0.h - dy;
      h1 = Math.max(MIN_CROP, h1);
      let w1 = a ? h1 * a : r0.w;
      if (a && w1 < MIN_CROP) { w1 = MIN_CROP; h1 = w1 / a; }
      cand.w = w1; cand.h = h1;
      cand.y = m === "s" ? r0.y : bottom - h1;
      cand.x = a ? cx0 - w1 / 2 : r0.x;
    }

    // Only the photo's own actual bounds (coverageOK) are a real constraint
    // on a resize candidate — requiring the WHOLE rect to also stay within
    // the visible .stage viewport (an earlier `inStage` check) is wrong
    // once the user is zoomed in past "fit": the committed rect can then
    // already extend beyond the stage on its own (wheel-zoom scales rect
    // freely, with no stage-size ceiling), so `inStage` was false even for
    // the UNCHANGED starting rect — every resize candidate the binary
    // search below tried was rejected, including ones a hair's breadth
    // from the start, so it always converged back to ~no visible change at
    // all. Dropping it lets resize work at any zoom; panning/the
    // release-triggered re-fit-to-100% (see the wheel handler's own
    // comment) is what brings an off-screen edge back into view.
    const valid = (r) => coverageOK(r, d.view);
    const lerp = (t) => ({
      x: r0.x + (cand.x - r0.x) * t,
      y: r0.y + (cand.y - r0.y) * t,
      w: r0.w + (cand.w - r0.w) * t,
      h: r0.h + (cand.h - r0.h) * t,
    });
    let applied = cand;
    if (!valid(cand)) {
      let lo = 0, hi = 1;
      for (let i = 0; i < 8; i++) {
        const mid = (lo + hi) / 2;
        if (valid(lerp(mid))) lo = mid; else hi = mid;
      }
      applied = lerp(lo);
    }
    rectRef.current = applied;
    setRect(applied);
  }, [aspectValue, clampCenter, coverageOK]);

  const onUp = useCallback(() => {
    window.removeEventListener("pointermove", onMove);
    const wasResize = drag.current && drag.current.mode !== "image" && drag.current.mode !== "pan";
    drag.current = null;
    setGesturing(false);
    if (wasResize) {
      refitTimer.current = setTimeout(() => {
        const r = rectRef.current, v = viewRef.current;
        if (r && v) refit(r, v, false);
      }, 180);
    }
  }, [onMove, refit]);

  useEffect(() => () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    if (panRafRef.current) cancelAnimationFrame(panRafRef.current);
    clearTimeout(refitTimer.current);
    clearTimeout(gestTimer.current);
    clearTimeout(tileTimer.current);
  }, [onMove, onUp]);

  /* --- exact largest rect of a given aspect ratio `v = w/h` that fits
         strictly inside the rotated image, centered on the image itself --- */
  const maximizedRect = useCallback((v, vw) => {
    const t = rad(vw.theta);
    const co = Math.abs(Math.cos(t)), si = Math.abs(Math.sin(t));
    // Exact analytical inscribed rectangle in rotated image bounds:
    // H * (v * |cos θ| + |sin θ|) <= iw  and  H * (v * |sin θ| + |cos θ|) <= ih
    const hImg = Math.min(iw / (v * co + si), ih / (v * si + co)) * 0.9995;
    const wImg = hImg * v;
    const rw = Math.max(MIN_CROP, wImg * vw.k);
    const rh = Math.max(MIN_CROP, hImg * vw.k);
    return { x: vw.icx - rw / 2, y: vw.icy - rh / 2, w: rw, h: rh };
  }, [iw, ih]);

  /* --- rotate the crop frame itself by a quarter turn (portrait <-> landscape),
         e.g. for photos shot with the camera on its side. Separate from the
         fine leveling slider below: it swaps the frame's own w/h and carries
         the current fine angle straight through, so a 90 deg turn plus a
         small horizon tweak compose cleanly (baked angle = rot90 + fine,
         wrapped to -180..180). --- */
  const rotate90 = useCallback((dir = 1) => {
    if (!rect || !view) return;
    snapshot();
    cancelFlip();
    const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
    const nr = { x: cx - rect.h / 2, y: cy - rect.w / 2, w: rect.h, h: rect.w };
    let deg = view.theta + dir * 90;
    if (deg > 180) deg -= 360;
    if (deg < -180) deg += 360;
    const k = Math.max(zoomBase.current, minK(nr, deg) * 1.0005);
    const [rdx, rdy] = rot(view.icx - cx, view.icy - cy, rad(dir * 90));
    let icx = cx + rdx, icy = cy + rdy;
    [icx, icy] = clampCenter(icx, icy, nr, k, deg);
    refit(nr, { icx, icy, k, theta: deg }, false);
  }, [rect, view, snapshot, minK, clampCenter, refit, cancelFlip]);

  /* --- aspect selection: expand to the largest crop the whole image
         allows, then synchronously refit both rect and view together --- */
  const pickAspect = (key) => {
    snapshot();
    cancelFlip();
    setAspect(key);
    const noFlip = key === "free" || key === "orig" || key === "1:1";
    if (noFlip && flipped) setFlipped(false);
    if (!rect || !view) return;
    const def = ASPECTS.find((x) => x.key === key);
    let v = def?.key === "orig" ? origAspect(view.theta) : def?.v || null;
    if (v && flipped && !noFlip) v = 1 / v;
    if (!v) return;
    const nr = maximizedRect(v, view);
    refit(nr, view, false);
  };

  const toggleFlip = () => {
    if (!rect || !view || aspect === "1:1" || aspect === "free" || aspect === "orig") return;
    snapshot();
    cancelFlip();
    const nf = !flipped;
    setFlipped(nf);
    const def = ASPECTS.find((x) => x.key === aspect);
    let v = def?.key === "orig" ? origAspect(view.theta) : def?.v || null;
    if (!v) {
      v = rect.h / rect.w;
    } else if (nf) {
      v = 1 / v;
    }
    const nr = maximizedRect(v, view);
    refit(nr, view, false);
  };

  /* --- mouse-wheel: zoom the whole canvas (frame + image together).
         Zooming out shrinks the working area so the entire photo fits
         on screen; zooming in magnifies for precision. Uniform scaling
         keeps the crop-coverage invariant, so no clamping is needed.
         Releasing a handle drag still re-fits to 100%. --- */
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e) => {
      if (modeRef.current === "crop") { e.preventDefault(); return; }
      const r = rectRef.current, v = viewRef.current, st = stageRefSize.current;
      if (!r || !v || !st.w) return;
      e.preventDefault();
      const b = el.getBoundingClientRect();
      const m = { x: e.clientX - b.left, y: e.clientY - b.top };
      // Snappy macOS trackpad pinch (ctrlKey) and scroll-wheel zoom multipliers
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.018 : 0.0055));
      const availW = st.w - 2 * PAD, availH = st.h - 2 * PAD;
      const kFit = v.k * Math.min(availW / r.w, availH / r.h);
      const kLow = Math.min(v.k, kFit);
      const kHigh = Math.max(v.k, kFit * 20);
      const k2 = clamp(v.k * factor, kLow, kHigh);
      const f = k2 / v.k;
      if (Math.abs(f - 1) < 1e-6) return;
      cancelFlip();
      gestureOn();
      if (v.k > kFit && k2 <= kFit + 1e-9) {
        if (wheelRafRef.current) { cancelAnimationFrame(wheelRafRef.current); wheelRafRef.current = 0; }
        refit(r, v, false);
        return;
      }
      const nr = {
        x: m.x + (r.x - m.x) * f,
        y: m.y + (r.y - m.y) * f,
        w: r.w * f,
        h: r.h * f,
      };
      const nv = {
        icx: m.x + (v.icx - m.x) * f,
        icy: m.y + (v.icy - m.y) * f,
        k: k2,
        theta: v.theta,
      };
      // Update refs immediately so consecutive ticks within one 120Hz frame
      // compose losslessly, then commit once per animation frame.
      zoomBase.current = k2;
      rectRef.current = nr;
      viewRef.current = nv;
      if (!wheelRafRef.current) {
        wheelRafRef.current = requestAnimationFrame(() => {
          wheelRafRef.current = 0;
          setRect(rectRef.current);
          setView(viewRef.current);
        });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (wheelRafRef.current) { cancelAnimationFrame(wheelRafRef.current); wheelRafRef.current = 0; }
    };
  }, [gestureOn, cancelFlip, refit]);

  /* --- deep-zoom sharpness: when the gesture settles and the view is
     zoomed past the proxy's resolution, fetch a tile of the visible
     region from the full-resolution original --- */
  useEffect(() => {
    // already editing the full original (see editSrcURL/isFullResEligible)
    // — no lower-resolution proxy ceiling exists for a tile to patch in.
    if (isFullResEligible(photo)) return;
    if (!NATIVE || !photo.path || !view || !rect || !stage.w) return;
    const kProxy = PROXY_LONG / Math.max(iw, ih);
    if (view.k <= kProxy * 1.08 || gesturing) {
      if (view.k <= kProxy * 1.08 && tile && !tile.fading) fadeOutTile();
      return;
    }
    clearTimeout(tileTimer.current);
    const token = ++tileToken.current;
    tileTimer.current = setTimeout(async () => {
      const t = rad(view.theta);
      const corners = [[0, 0], [stage.w, 0], [0, stage.h], [stage.w, stage.h]];
      let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
      for (const [cx, cy] of corners) {
        const [ux, uy] = irot(cx - view.icx, cy - view.icy, t);
        const x = ux / view.k + iw / 2, y = uy / view.k + ih / 2;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
      const padX = (maxX - minX) * 0.08, padY = (maxY - minY) * 0.08;
      const sx = clamp(Math.floor(minX - padX), 0, iw - 4);
      const sy = clamp(Math.floor(minY - padY), 0, ih - 4);
      const sw = clamp(Math.ceil(maxX + padX) - sx, 4, iw - sx);
      const sh = clamp(Math.ceil(maxY + padY) - sy, 4, ih - sy);
      const dw = Math.min(4096, Math.round(sw * view.k * (window.devicePixelRatio || 1)));
      if (dw <= 8) return;
      const data = await window.meridian.renderTile(photo.path, { sx, sy, sw, sh, dw });
      if (!data || token !== tileToken.current) return;
      const url = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
      // Pre-decode before swapping: setTile() below flips .tileimg's CSS
      // position/size to the new tile's bounds immediately, but GLImage's
      // own texture upload only starts once its `src` prop changes and
      // loadImage() resolves — a visible frame or two of the OLD texture
      // stretched into the NEW bounds otherwise (the "stutter" on rapid
      // zoom). loadImage() is cache-backed, so warming it here means
      // GLImage's own call resolves instantly once `tile` actually flips.
      await loadImage(url);
      if (token !== tileToken.current) { imgCache.delete(url); URL.revokeObjectURL(url); return; }
      if (tileUrl.current) { imgCache.delete(tileUrl.current); URL.revokeObjectURL(tileUrl.current); }
      tileUrl.current = url;
      setTile({ url, sx, sy, sw, sh });
    }, 160);
    return () => clearTimeout(tileTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, rect, gesturing, stage, iw, ih, photo.path]);

  useEffect(() => () => {
    if (tileUrl.current) { imgCache.delete(tileUrl.current); URL.revokeObjectURL(tileUrl.current); }
  }, []);

  const hasEdits = useMemo(() => {
    if (!rect || !view) return !!photo.edits;
    const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    const [qx, qy] = irot(c.x - view.icx, c.y - view.icy, rad(view.theta));
    const isFull =
      Math.abs(view.theta) < 0.05 &&
      Math.abs(qx / view.k) < 1 && Math.abs(qy / view.k) < 1 &&
      Math.min(iw, rect.w / view.k) > iw - 2 && Math.min(ih, rect.h / view.k) > ih - 2;
    return !isFull || !isDefaultAdjust(adjust) || stamp.length > 0 || redeye.length > 0;
  }, [rect, view, iw, ih, adjust, stamp, redeye, photo.edits]);

  const reset = () => {
    const prevRect = rect ? { ...rect } : null;
    const prevView = view ? { ...view } : null;
    const prevAspect = aspect;
    const prevFlipped = flipped;
    const prevAdjust = { ...adjust };
    const prevStamp = [...stamp];
    const prevRedEye = [...redeye];
    snapshot();
    cancelFlip();
    setAspect("free"); setFlipped(false);
    setAdjust(defaultAdjust());
    setStamp([]);
    setSelectedStroke(null);
    setRedEye([]);
    setSelectedEye(null);
    setDraft(null);
    const availW = stage.w - 2 * PAD, availH = stage.h - 2 * PAD;
    const k = Math.min(availW / iw, availH / ih);
    const rw = iw * k, rh = ih * k;
    const r = { x: (stage.w - rw) / 2, y: (stage.h - rh) / 2, w: rw, h: rh };
    zoomBase.current = k;
    setRect(r);
    setView({ icx: stage.w / 2, icy: stage.h / 2, k, theta: 0 });
    onApply(null, null, photo.id); // reverting is applied immediately
    cachePreviewToDisk(photo.path, null);
    toast("Restored to original", {
      label: "Undo",
      fn: () => {
        if (prevRect && prevView) restoreSnap({ rect: prevRect, view: prevView, aspect: prevAspect, flipped: prevFlipped, adjust: prevAdjust, stamp: prevStamp, redeye: prevRedEye });
      },
    });
  };

  const currentEdits = useCallback(() => {
    if (!rect || !view) return null;
    const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    const [qx, qy] = irot(c.x - view.icx, c.y - view.icy, rad(view.theta));
    const e = {
      theta: view.theta,
      qcx: qx / view.k,
      qcy: qy / view.k,
      cw: Math.min(iw, rect.w / view.k),
      ch: Math.min(ih, rect.h / view.k),
    };
    const isFull =
      Math.abs(e.theta) < 0.05 &&
      Math.abs(e.qcx) < 1 && Math.abs(e.qcy) < 1 &&
      e.cw > iw - 2 && e.ch > ih - 2;
    if (isFull && isDefaultAdjust(adjust) && stamp.length === 0 && redeye.length === 0) return null;
    if (!isDefaultAdjust(adjust)) e.adjust = { ...adjust };
    if (stamp.length > 0) e.stamp = stamp;
    if (redeye.length > 0) e.redeye = redeye;
    return e;
  }, [rect, view, iw, ih, adjust, stamp, redeye]);

  // Same crop/rotate math as currentEdits() above, kept as its own memo
  // (deliberately NOT folding `adjust` in, unlike currentEdits) so the
  // histogram's crop-region decode below only re-triggers on an actual
  // crop/rotate/stamp change — not on every slider tick, which needs to
  // stay cheap and synchronous (see Histogram's own draw()).
  // Rounded scalar keys stabilize histCrop/vigCrop during sub-pixel pans
  const hcTheta = rect && view ? Math.round(view.theta * 100) / 100 : 0;
  const hcQcx = rect && view ? (() => {
    const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    return Math.round(irot(c.x - view.icx, c.y - view.icy, rad(view.theta))[0] / view.k * 2) / 2;
  })() : 0;
  const hcQcy = rect && view ? (() => {
    const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    return Math.round(irot(c.x - view.icx, c.y - view.icy, rad(view.theta))[1] / view.k * 2) / 2;
  })() : 0;
  const hcCw = rect && view ? Math.round(Math.min(iw, rect.w / view.k) * 2) / 2 : 0;
  const hcCh = rect && view ? Math.round(Math.min(ih, rect.h / view.k) * 2) / 2 : 0;
  const hasCropReady = !!(rect && view);
  const histCrop = useMemo(() => {
    if (!hasCropReady) return null;
    return { theta: hcTheta, qcx: hcQcx, qcy: hcQcy, cw: hcCw, ch: hcCh, stamp, redeye };
  }, [hasCropReady, hcTheta, hcQcx, hcQcy, hcCw, hcCh, stamp, redeye]);

  const buildEdits = async (bg = null) => {
    const e = currentEdits();
    let preview = null;
    if (e) {
      const srcUrl = editSrcURL(photo);
      preview = glCaptureRef.current?.capturePreview(srcUrl, iw, ih, e, 560) || null;
      if (!preview) {
        preview = await bakePreview(srcUrl, iw, ih, e, 560, bg || {});
      }
    }
    cachePreviewToDisk(photo.path, preview);
    return [e, preview];
  };

  /* Unlike crop (an explicit mode with its own Done button), color sliders
     and clone-stamp strokes are always-live with no discrete "commit"
     moment — so auto-commit them into shared state shortly after the user
     stops adjusting. Without this, any export trigger that isn't this
     Editor's own Export/Done/Escape path (the library toolbar, a right-click
     on the grid or on this photo's own filmstrip thumbnail while still
     mid-edit) reads the shared `photos` array directly and would see stale,
     pre-adjustment data. */
  const autoCommitMounted = useRef(false);
  const autoCommitPhotoRef = useRef(photo.id);
  const autoCommitTimer = useRef(null);
  // the preview is baked with background fills (bakePreview's bg): if a
  // Remove stroke was left out, bake again once the fills land
  const [rebakeTick, setRebakeTick] = useState(0);
  const rebakeArmed = useRef(false);
  useEffect(() => {
    const onFill = () => { if (rebakeArmed.current && fillsInProgress() === 0) { rebakeArmed.current = false; setRebakeTick((t) => t + 1); } };
    fillRedraws.add(onFill);
    return () => { fillRedraws.delete(onFill); };
  }, []);
  useEffect(() => {
    if (!autoCommitMounted.current) { autoCommitMounted.current = true; autoCommitPhotoRef.current = photo.id; return undefined; }
    if (autoCommitPhotoRef.current !== photo.id) { autoCommitPhotoRef.current = photo.id; return undefined; }
    const targetPhoto = photo;
    clearTimeout(autoCommitTimer.current);
    autoCommitTimer.current = setTimeout(() => {
      const targetSrc = editSrcURL(targetPhoto);
      if (fillsInProgress() > 0 || glCaptureRef.current?.isPending(targetSrc)) {
        rebakeArmed.current = true;
        return;
      }
      const e = currentEdits();
      if (!e) {
        cachePreviewToDisk(targetPhoto.path, null);
        onApply(null, null, targetPhoto.id);
        return;
      }
      const fastPv = glCaptureRef.current?.capturePreview(targetSrc, targetPhoto.w, targetPhoto.h, e, 560) || null;
      if (fastPv) {
        cachePreviewToDisk(targetPhoto.path, fastPv);
        onApply(e, fastPv, targetPhoto.id);
        return;
      }
      const bg = {};
      bakePreview(targetSrc, targetPhoto.w, targetPhoto.h, e, 560, bg).then((preview) => {
        cachePreviewToDisk(targetPhoto.path, preview);
        onApply(e, preview, targetPhoto.id);
        if (bg.deferred) rebakeArmed.current = true;
      });
    }, 500);
    return () => clearTimeout(autoCommitTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photo.id, adjust, stamp, redeye, rebakeTick]);

  /* Done / Enter: apply the crop, hide the crop UI, show the clean result */
  const apply = async () => {
    const targetId = photo.id;
    const bg = {};
    const [e, preview] = await buildEdits(bg);
    onApply(e, preview, targetId);
    if (bg.deferred) rebakeArmed.current = true;
    // Only re-fit after committing a CROP: the frame itself just changed, so
    // normalizing the view to the new crop is expected. Applying from stamp
    // mode (or from view mode, e.g. just color-adjusting) must leave zoom/pan
    // exactly as-is — the user is often applying specifically to check the
    // result of a stamp edit at the zoom they were just working at.
    // animate=false: this was the actual source of a nasty bug — its ~260-
    // 460ms flip animation was still mid-flight when the user quickly
    // re-entered crop mode and picked an aspect, whose own cancelFlip() froze
    // .world's transform on a half-finished frame, visually detaching
    // .cropframe's handles from where they really were (see
    // feedback_flip_animation_interruption.md for the full mechanism).
    if (mode === "crop" && rect && view) refit(rect, view, false);
    setMode("view");
    setDraft(null);
    setSelectedStroke(null);
    setSelectedEye(null);
    if (!e) toast("Restored to original");
  };

  /* Back / Escape: apply and return to the library — nothing is lost */
  const exit = async () => {
    clearTimeout(autoCommitTimer.current);
    const e = currentEdits();
    const unchanged = JSON.stringify(e) === JSON.stringify(photo.edits ?? null);
    if (unchanged && (!e || photo.previewUrl)) {
      onClose();
      return;
    }
    const targetId = photo.id;
    const [editsOut, preview] = await buildEdits();
    onApply(editsOut, preview, targetId);
    onClose();
  };

  /* filmstrip navigation: edits are applied automatically, Lightroom-style.
     Switch IMMEDIATELY; if edits actually changed, bake the leaving photo's
     small preview in the background so navigation never stalls. */
  const switchTo = (nextId) => {
    if (nextId === photo.id) return;
    clearTimeout(autoCommitTimer.current);
    const e = currentEdits();
    const leaving = photo;
    const unchanged = JSON.stringify(e) === JSON.stringify(leaving.edits ?? null);
    if (unchanged && (!e || leaving.previewUrl)) {
      onSwitch(leaving.id, e, leaving.previewUrl, nextId);
      return;
    }
    if (!e) {
      onSwitch(leaving.id, null, null, nextId);
      cachePreviewToDisk(leaving.path, null);
      return;
    }
    const leavingSrc = editSrcURL(leaving);
    const fastPv = glCaptureRef.current?.capturePreview(leavingSrc, leaving.w, leaving.h, e, 560) || null;
    if (fastPv) {
      onSwitch(leaving.id, e, fastPv, nextId);
      cachePreviewToDisk(leaving.path, fastPv);
      return;
    }
    onSwitch(leaving.id, e, undefined, nextId);
    bakePreview(leavingSrc, leaving.w, leaving.h, e, 560, {}).then((preview) => {
      cachePreviewToDisk(leaving.path, preview);
      if (preview && onPreviewReady) onPreviewReady(leaving.id, preview);
    }).catch(() => {});
  };

  /* warm surrounding neighbors into decoded imgReady cache so filmstrip /
     arrow-key switches swap synchronously on Frame 1 with zero load screen */
  useEffect(() => {
    if (!siblings || siblings.length < 2) return undefined;
    const t = setTimeout(() => {
      const idx = siblings.findIndex((s) => s.id === photo.id);
      if (idx < 0) return;
      for (const d of [1, -1, 2, -2, 3, -3]) {
        const p = siblings[idx + d];
        if (!p || p.id === photo.id) continue;
        const url = editSrcURL(p);
        if (!getCachedImage(url)) loadImage(url).catch(() => {});
      }
    }, 60);
    return () => clearTimeout(t);
  }, [photo.id, siblings]);

  /* EXIF for the metadata panel (cached per path) */
  useEffect(() => {
    let alive = true;
    setExif(null);
    if (NATIVE && photo.path && window.meridian.readExif) {
      if (exifCache.has(photo.path)) {
        setExif(exifCache.get(photo.path));
      } else {
        window.meridian.readExif(photo.path).then((d) => {
          exifCache.set(photo.path, d);
          if (alive) setExif(d);
        });
      }
    }
    return () => { alive = false; };
  }, [photo.path]);

  const toggleZoomFit = useCallback(() => {
    if (!rect || !view || !stage.w || !stage.h) return;
    if (modeRef.current === "crop") return;
    const availW = stage.w - 2 * PAD, availH = stage.h - 2 * PAD;
    const kFit = view.k * Math.min(availW / rect.w, availH / rect.h);
    const isAtFit = Math.abs(view.k - kFit) < 0.02 * Math.max(0.01, kFit);
    if (!isAtFit) {
      refit(rect, view, true);
      return;
    }
    const targetK = Math.max(kFit * 2, 1);
    const f = targetK / view.k;
    if (Math.abs(f - 1) < 0.02) return;
    cancelFlip();
    const cx = stage.w / 2, cy = stage.h / 2;
    const nr = { x: cx + (rect.x - cx) * f, y: cy + (rect.y - cy) * f, w: rect.w * f, h: rect.h * f };
    const nv = { icx: cx + (view.icx - cx) * f, icy: cy + (view.icy - cy) * f, k: targetK, theta: view.theta };
    zoomBase.current = targetK;
    rectRef.current = nr;
    viewRef.current = nv;
    setRect(nr);
    setView(nv);
  }, [rect, view, stage, refit, cancelFlip]);

  useEffect(() => {
    const onKey = (ev) => {
      if (suppressKeys) return;
      const tag = ev.target?.tagName;
      // a slider keeps keyboard focus after a drag — Enter/Escape must still
      // act as confirm/cancel then, so only text-entry fields block them
      const inTextField = (tag === "INPUT" && ev.target.type !== "range") || tag === "TEXTAREA";
      // Esc while picking white balance only cancels the picker
      if (ev.key === "Escape" && wbPicking) { ev.preventDefault(); setWbPicking(false); return; }
      if (ev.key === "Enter" && !inTextField) { ev.preventDefault(); apply(); return; }
      if (ev.key === "Escape" && !inTextField) { ev.preventDefault(); exit(); return; }
      if (inTextField) return;
      // a slider keeps focus after a drag (see inTextField above), so without
      // this a stray Delete/[/]/etc. right after adjusting Brush size/Feather/
      // Opacity would silently do nothing — only arrow keys still need to be
      // left alone here, since those are the native way to nudge a focused
      // range input and must not be hijacked for sibling-photo navigation.
      if (tag === "INPUT" && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) return;
      // `ev.code` (the physical key, e.g. "BracketLeft") is used for every
      // shortcut below that's normally a printable character — `ev.key`
      // reflects whatever character the ACTIVE layout maps that key to
      // (e.g. Cyrillic "х" for the same physical key as "[" on a Russian
      // layout), which silently broke every one of these on a non-US
      // layout. Pure control keys (Enter/Escape/Arrow*/Delete/Backspace)
      // aren't remapped by layout, so `ev.key` stays correct for those.
      if ((ev.ctrlKey || ev.metaKey) && ev.code === "KeyZ") {
        ev.preventDefault();
        ev.shiftKey ? redo() : undo();
        return;
      }
      if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
        if (!siblings || siblings.length < 2) return;
        ev.preventDefault();
        const idx = siblings.findIndex((s) => s.id === photo.id);
        const next = siblings[(idx + (ev.key === "ArrowRight" ? 1 : -1) + siblings.length) % siblings.length];
        if (next) switchTo(next.id);
        return;
      }
      if ((ev.code === "BracketLeft" || ev.code === "BracketRight") && mode === "stamp") {
        ev.preventDefault();
        const min = Math.max(2, Math.round(Math.min(iw, ih) * 0.0012));
        const max = Math.round(Math.min(iw, ih) * 0.15);
        setBrushRadius((r) => Math.round(Math.min(max, Math.max(min, r * (ev.code === "BracketRight" ? 1.15 : 1 / 1.15)))));
      }
      else if ((ev.code === "Equal" || ev.code === "Minus") && mode === "stamp") {
        ev.preventDefault();
        const min = Math.max(2, Math.round(Math.min(iw, ih) * 0.0012));
        const max = Math.round(Math.min(iw, ih) * 0.15);
        const grow = ev.code === "Equal";
        setBrushRadius((r) => Math.round(Math.min(max, Math.max(min, r * (grow ? 1.15 : 1 / 1.15)))));
      }
      else if (ev.code === "BracketLeft" || ev.code === "BracketRight") {
        // available in view mode too, not just crop — rotate90 only touches
        // rect/view (the same state view mode already renders from), so it
        // works identically without needing to open the crop UI first; stamp
        // mode still claims [ / ] for brush size (handled above, returns
        // before reaching here).
        if (mode !== "crop" && mode !== "view") return;
        ev.preventDefault();
        rotate90(ev.code === "BracketRight" ? 1 : -1);
      }
      else if ((ev.code === "KeyC" || ev.code === "KeyR") && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        if (mode === "crop") apply();
        else { setDraft(null); setSelectedStroke(null); setSelectedEye(null); setMode("crop"); }
      }
      else if (ev.code === "KeyZ" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        toggleZoomFit();
      }
      else if (ev.code === "KeyS" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        if (mode === "stamp") apply();
        else { setDraft(null); setSelectedEye(null); setMode("stamp"); }
      }
      else if (ev.code === "KeyW" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        // White Balance Selector — over the finished view, like Lightroom's
        // Develop W; from a retouch/crop mode it switches to view first
        ev.preventDefault();
        if (mode !== "view") setMode("view");
        setWbPicking((p) => !p);
      }
      else if (ev.code === "KeyJ" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        setShowClipping((c) => !c);
      }
      else if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.code === "KeyC") {
        ev.preventDefault();
        if (onCopyAdjust) onCopyAdjust(adjust);
      }
      else if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.code === "KeyV") {
        if (!copiedAdjust) return;
        ev.preventDefault();
        snapshot();
        setAdjust(normalizeAdjust(JSON.parse(JSON.stringify(copiedAdjust))));
        toast("Develop settings pasted");
      }
      else if (ev.code === "KeyE" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        if (mode === "redeye") apply();
        else { setDraft(null); setSelectedStroke(null); setMode("redeye"); }
      }
      else if (ev.code === "KeyH" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && mode === "stamp") {
        ev.preventDefault();
        // H cycles Clone ↔ Remove
        pickStampMode(STAMP_MODES[(STAMP_MODES.indexOf(stampMode) + 1) % STAMP_MODES.length]);
      }
      else if ((ev.key === "Delete" || ev.key === "Backspace") && mode === "stamp" && selectedStroke != null) {
        ev.preventDefault();
        snapshot();
        setStamp((prev) => prev.filter((_, i) => i !== selectedStroke));
        setSelectedStroke(null);
      }
      else if ((ev.key === "Delete" || ev.key === "Backspace") && mode === "redeye" && selectedEye != null) {
        ev.preventDefault();
        snapshot();
        setRedEye((prev) => prev.filter((_, i) => i !== selectedEye));
        setSelectedEye(null);
      }
      else if (/^Digit[0-5]$/.test(ev.code)) {
        const n = parseInt(ev.code.slice(5), 10);
        onRate(photo.id, n);
        toast(n ? `Rated ${"★".repeat(n)}` : "Rating cleared");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRate, photo.id, suppressKeys, toast, rect, view, mode, siblings, undo, redo, selectedStroke, selectedEye, snapshot, stampMode, stamp, wbPicking, adjust, copiedAdjust, onCopyAdjust, toggleZoomFit]);

  useEffect(() => { if (mode !== "view") setWbPicking(false); }, [mode]);

  const pickWhiteBalance = (rgb) => {
    const wb = neutralizeWhiteBalance(rgb, adjust.pv);
    snapshot();
    setAdjust({ ...adjust, temp: Math.round(wb.temp), tint: Math.round(wb.tint) });
    setWbPicking(false);
    toast(`White balance: Temperature ${Math.round(wb.temp) > 0 ? "+" : ""}${Math.round(wb.temp)}, Tint ${Math.round(wb.tint) > 0 ? "+" : ""}${Math.round(wb.tint)}`);
  };

  const theta = view ? view.theta : 0;
  // Before/After: what GLImage actually renders — untouched adjust/stamp
  // while comparing, the real ones otherwise. Crop/rotation (rect/view)
  // stay exactly as-is either way, so this compares color+retouch work
  // against the original within the SAME framing, not the literal
  // as-shot file. `adjust`/`stamp` unchanged (new object/array only
  // allocated while actually comparing) so this never affects anything
  // else that reads Editor's own `adjust`/`stamp` state directly (undo,
  // currentEdits, the DevelopPanel sliders, …).
  const displayAdjust = compareBefore ? defaultAdjust() : adjust;
  const displayStamp = compareBefore ? EMPTY_STAMP : stamp;
  const displayRedEye = compareBefore ? EMPTY_STAMP : redeye;
  const vigCrop = useMemo(() => {
    if (!histCrop || !iw || !ih) return null;
    const maxDim = Math.max(iw, ih);
    const t = rad(histCrop.theta || 0);
    return {
      cx: 0.5 + (histCrop.qcx || 0) / iw,
      cy: 0.5 + (histCrop.qcy || 0) / ih,
      hx: Math.max(1e-4, ((histCrop.cw || iw) / 2) / maxDim),
      hy: Math.max(1e-4, ((histCrop.ch || ih) / 2) / maxDim),
      cs: Math.cos(t),
      sn: Math.sin(t),
      ax: iw / maxDim,
      ay: ih / maxDim,
    };
  }, [histCrop, iw, ih]);
  const origDiag = Math.hypot(iw, ih);
  const rot90Steps = Math.round(theta / 90);
  const fineTheta = Math.round((theta - rot90Steps * 90) * 10) / 10;
  const outW = rect && view ? Math.round(Math.min(iw, rect.w / view.k)) : 0;
  const outH = rect && view ? Math.round(Math.min(ih, rect.h / view.k)) : 0;

  /* ---- Auto Straighten (crop HUD's Auto): Lightroom's Upright roll,
     applied through the same applyRotation as the Straighten slider ---- */
  const autoStraighten = async () => {
    if (straightening) return;
    setStraightening(true);
    try {
      const angle = await autoStraightenPhoto(proxyURL(photo), rot90Steps, exif?.focal35);
      if (angle == null) { toast("Nothing to level by — no clear verticals or horizon"); return; }
      const fine = Math.round(angle * 100) / 100;
      if (Math.abs(fine - (theta - rot90Steps * 90)) < 0.05) {
        toast("Photo is already level");
        return;
      }
      snapshot();
      applyRotation(rot90Steps * 90 + fine);
    } catch {
      toast("Couldn't analyze the photo");
    } finally {
      setStraightening(false);
    }
  };

  /* ---- AI for Remove ----
     Picking Remove loads its networks in the background, so the first
     stroke doesn't also wait for the load (LaMa ~4.5 s). */
  useEffect(() => {
    if (!NATIVE || mode !== "stamp" || stampMode !== "remove" || !aiMode || aiMode === "off") return;
    window.meridian.neuralWarm("migan");
    if (aiMode === "max" && aiInfo?.lamaReady) window.meridian.neuralWarm("lama");
  }, [mode, stampMode, aiMode, aiInfo?.lamaReady]);
  const fillsBusy = useFillsBusy();
  const aiRecommend = aiInfo && aiInfo.cpus >= 8 && aiInfo.memGB >= 7.5 ? "max" : "fast";
  const lamaMB = Math.round((aiInfo?.lamaBytes || 208e6) / 1e6);
  // first time in Remove: ask before any network runs (null = never asked)
  const aiPrompt = NATIVE && aiInfo && aiMode == null && mode === "stamp" && stampMode === "remove" && (
    <div className="ai-card glass" role="dialog" aria-label="Use AI for Remove?">
      <div className="ai-title">Use AI for Remove?</div>
      <p className="ai-text">
        A neural network rebuilds what was behind the removed area — shapes, edges, light — far better than the plain fill.
        It runs on this computer (nothing is uploaded) and works in the background, a few seconds per stroke.
      </p>
      <div className="ai-opts">
        {[
          { key: "max", name: "Max quality", sub: aiInfo.lamaReady ? "MI-GAN + LaMa for big objects" : `MI-GAN + LaMa for big objects · one-time ${lamaMB} MB download` },
          { key: "fast", name: "Fast", sub: "MI-GAN · included, quick on any computer" },
          { key: "off", name: "No AI", sub: "Plain content-aware fill only" },
        ].map((o) => (
          <button key={o.key} className={`ai-opt ${o.key === aiRecommend ? "rec" : ""}`} onClick={() => onAiMode(o.key)}>
            <span className="ai-opt-name">{o.name}{o.key === aiRecommend && <em>Recommended</em>}</span>
            <span className="ai-opt-sub">{o.sub}</span>
          </button>
        ))}
      </div>
      <div className="ai-foot">You can change this anytime in the Remove toolbar.</div>
    </div>
  );
  const fillPill = fillsBusy > 0 && stamp.some((s) => s.mode === "remove") && (
    <div className="fill-pill glass">
      <i className="spin" />
      Filling…
    </div>
  );

  /* ---- tool rail (left of the canvas) ----
     Same entry points as before: a tool starts only from view mode (what
     the old topbar buttons / S / E did), clicking the active tool applies
     it (= Done / Enter), Clone/Heal/Remove inside stamp mode switch the
     brush mode exactly like the old chips (pickStampMode). Tools of
     another mode are disabled until the current one is applied. */
  const toggleWB = () => { if (mode !== "view") setMode("view"); setWbPicking((p) => !p); };
  const railTool = (m, stampM) => {
    if (mode === m) {
      if (stampM && stampM !== stampMode) pickStampMode(stampM);
      else apply();
      return;
    }
    if (mode === "crop" && rect && view) refit(rect, view, false);
    setDraft(null);
    setSelectedStroke(null);
    setSelectedEye(null);
    if (stampM) setStampMode(stampM);
    setMode(m);
  };
  const railBtn = (key, tip, pressed, onClick) => (
    <Tip text={tip} side="right" key={key}>
      <button className="tool" aria-pressed={pressed} aria-label={tip.split(" — ")[0]} onClick={onClick}>
        {TOOL_ICON[key]}
      </button>
    </Tip>
  );
  const railUI = (
    <div className="rail-dock">
      <div className="rail glass">
        {railBtn("crop", mode === "crop" ? "Apply crop (Enter)" : "Crop & straighten (C)", mode === "crop", () => railTool("crop"))}
        <div className="rail-sep" />
        <div className={`rail-group ${mode === "stamp" ? "engaged" : ""}`}>
          {railBtn("clone", "Clone (S) — exact copy of a source you place · H switches mode", mode === "stamp" && stampMode === "clone", () => railTool("stamp", "clone"))}
          {railBtn("remove", "Remove — content-aware fill, rebuilds the area from around it · H switches mode", mode === "stamp" && stampMode === "remove", () => railTool("stamp", "remove"))}
        </div>
        <div className="rail-sep" />
        {railBtn("redeye", "Red eye (E)", mode === "redeye", () => railTool("redeye"))}
      </div>
    </div>
  );

  /* ---- HUD: the options of the active tool, docked under the photo ----
     Every control is the same native input with the same handlers as the
     old toolbelt rows; only the layout and drawing changed. */
  const doneBtn = (
    <Tip text="Apply (Enter)">
      <button className="hud-done" onClick={apply}>Done</button>
    </Tip>
  );
  const brushMin = Math.max(2, Math.round(Math.min(iw, ih) * 0.0012));
  const brushMax = Math.round(Math.min(iw, ih) * 0.15);
  const selStroke = mode === "stamp" && selectedStroke != null ? stamp[selectedStroke] : null;
  const curFeather = selStroke ? selStroke.feather : feather;
  const curOpacity = selStroke ? selStroke.opacity : stampOpacity;
  const prevSize = 8 + 22 * Math.sqrt(clamp((brushRadius - brushMin) / Math.max(1, brushMax - brushMin), 0, 1));
  const hudField = (label, value, unit, sel, track, wide) => (
    <div className={`hfield ${wide ? "wide" : ""}`}>
      <div className="hf-head">
        <span className="lab">{sel && <i className="sdot" />}{label}</span>
        <span className="val">{value}{unit && <em>{unit}</em>}</span>
      </div>
      {track}
    </div>
  );
  let hudUI = null;
  if (mode === "stamp") {
    const next = STAMP_MODES[(STAMP_MODES.indexOf(stampMode) + 1) % STAMP_MODES.length];
    hudUI = (
      <div className="hud glass">
        <Tip text={`Switch to ${STAMP_MODE_LABEL[next]} (H)`}>
          <button className="hud-chip" onClick={() => pickStampMode(next)}>
            <span className="chip-ico">{TOOL_ICON[stampMode]}</span>
            <span className="chip-text">
              <span className="chip-name">{STAMP_MODE_LABEL[stampMode]}</span>
              <span className="dots">{STAMP_MODES.map((m) => <i key={m} className={m === stampMode ? "on" : ""} />)}</span>
            </span>
          </button>
        </Tip>
        <div className="hsep" />
        <div className="brush-prev">
          <i style={{
            width: prevSize, height: prevSize, opacity: 0.35 + 0.65 * curOpacity,
            background: `radial-gradient(circle closest-side, var(--text) ${Math.round((1 - curFeather) * 100)}%, transparent 100%)`,
          }} />
        </div>
        {hudField("Size", Math.round(brushRadius), "px", false,
          <RangeTrack
            min={brushMin} max={brushMax} step={1} value={brushRadius}
            onChange={(e) => setBrushRadius(parseFloat(e.target.value))}
          />)}
        {/* Remove picks its own edge automatically — no Feather/Opacity needed */}
        {!(selStroke ? selStroke.mode === "remove" : stampMode === "remove") && (
          <>
          {hudField("Feather", Math.round(curFeather * 100), "%", !!selStroke,
            <RangeTrack
              min={0} max={80} step={1} value={Math.round(curFeather * 100)}
              onPointerDown={snapshot}
              onChange={(e) => {
                const v = parseFloat(e.target.value) / 100;
                if (selectedStroke != null) {
                  setStamp((prev) => prev.map((s, i) => (i === selectedStroke ? { ...s, feather: v } : s)));
                } else {
                  setFeather(v);
                }
              }}
            />)}
          {!selStroke && (
            <Tip text="Auto-adjust feather from local texture">
              <button
                className={`hud-chip-mini ${autoFeatherOn ? "on" : ""}`}
                onClick={() => setAutoFeatherOn((v) => !v)}
                aria-pressed={autoFeatherOn}
              >
                Auto
              </button>
            </Tip>
          )}
          {hudField("Opacity", Math.round(curOpacity * 100), "%", !!selStroke,
            <RangeTrack
              min={10} max={100} step={1} value={Math.round(curOpacity * 100)}
              onPointerDown={snapshot}
              onChange={(e) => {
                const v = parseFloat(e.target.value) / 100;
                if (selectedStroke != null) {
                  setStamp((prev) => prev.map((s, i) => (i === selectedStroke ? { ...s, opacity: v } : s)));
                } else {
                  setStampOpacity(v);
                }
              }}
            />)}
          </>
        )}
        {NATIVE && stampMode === "remove" && (() => {
          const selRemove = selectedStroke != null && stamp[selectedStroke]?.mode === "remove" ? stamp[selectedStroke] : null;
          const activeAiMode = (selRemove?.aiMode ?? aiMode) || "off";
          return (
            <>
              <div className="hsep" />
              <div className="hud-seg">
                {AI_MODES.map((m) => {
                  const needsDl = m.key === "max" && aiInfo && !aiInfo.lamaReady;
                  const isAi = m.key !== "off";
                  return (
                    <Tip key={m.key} text={needsDl ? `${m.tip} · click to review & download` : m.tip}>
                      <button
                        aria-pressed={activeAiMode === m.key}
                        onClick={() => {
                          if (needsDl) { onAiMode(m.key); return; }
                          if (selRemove) {
                            snapshot();
                            setStamp((prev) => prev.map((s, i) => (i === selectedStroke ? { ...s, aiMode: m.key } : s)));
                          }
                          onAiMode(m.key);
                        }}
                      >
                        {isAi && <span className="ai-spark">✦</span>}
                        {m.label}{needsDl && !lamaDl && " ↓"}
                      </button>
                    </Tip>
                  );
                })}
              </div>
            </>
          );
        })()}
        {stamp.length > 0 && (
          <Tip text={hideOverlays ? "Show stroke outlines" : "Hide stroke outlines"}>
            <button
              className={`ib ${hideOverlays ? "on" : ""}`}
              onClick={() => setHideOverlays((h) => !h)}
              aria-pressed={hideOverlays}
              aria-label="Toggle stroke outlines"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/>
                <circle cx="12" cy="12" r="2.8"/>
                {hideOverlays && <path d="M4 4l16 16"/>}
              </svg>
            </button>
          </Tip>
        )}
        {selStroke && (
          <Tip text="Delete selected stroke (Delete)">
            <button
              className="ib"
              onClick={() => {
                snapshot();
                setStamp((prev) => prev.filter((_, i) => i !== selectedStroke));
                setSelectedStroke(null);
              }}
              aria-label="Delete selected stroke"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
            </button>
          </Tip>
        )}
        <div className="hsep" />
        {doneBtn}
      </div>
    );
  } else if (mode === "crop") {
    hudUI = (
      <div className="hud glass">
        <div className="hud-chip">
          <span className="chip-ico">{TOOL_ICON.crop}</span>
          <span className="chip-name">Crop</span>
        </div>
        <div className="hsep" />
        <div className="hud-seg">
          {ASPECTS.map((a) => (
            <button key={a.key} aria-pressed={aspect === a.key} onClick={() => pickAspect(a.key)}>
              {flipped && a.v && a.v !== 1 ? swapLabel(a.label) : a.label}
            </button>
          ))}
        </div>
        <Tip text="Swap portrait / landscape">
          <button
            className="ib"
            onClick={toggleFlip}
            disabled={aspect === "1:1" || aspect === "free" || aspect === "orig"}
            aria-pressed={flipped}
            aria-label="Swap portrait / landscape"
          >
            {I.flip}
          </button>
        </Tip>
        <Tip text="Rotate 90° left">
          <button className="ib" onClick={() => rotate90(-1)} aria-label="Rotate 90° left">{I.rotateLeft}</button>
        </Tip>
        <Tip text="Rotate 90° right">
          <button className="ib" onClick={() => rotate90(1)} aria-label="Rotate 90° right">{I.rotateRight}</button>
        </Tip>
        <div className="hsep" />
        <div className="hfield wide">
          <div className="hf-head">
            <span className="lab">Straighten</span>
            <span className={`val ${Math.abs(fineTheta) < 0.05 ? "zero" : ""}`}>{fineTheta > 0 ? "+" : ""}{fineTheta.toFixed(1)}°</span>
          </div>
          <RangeTrack
            min={-45} max={45} step={0.1} origin={0}
            value={fineTheta}
            onPointerDown={snapshot}
            onChange={(e) => applyRotation(rot90Steps * 90 + parseFloat(e.target.value))}
            onDoubleClick={() => { snapshot(); applyRotation(rot90Steps * 90); }}
          />
        </div>
        <Tip text="Auto — level the photo by its lines">
          <button className="hud-auto" onClick={autoStraighten} disabled={straightening}>
            {straightening ? "…" : "Auto"}
          </button>
        </Tip>
        <div className="hsep" />
        {doneBtn}
      </div>
    );
  } else if (mode === "redeye") {
    const sel = selectedEye != null ? redeye[selectedEye] : null;
    hudUI = (
      <div className="hud glass">
        <div className="hud-chip">
          <span className="chip-ico">{TOOL_ICON.redeye}</span>
          <span className="chip-name">Red eye</span>
        </div>
        <div className="hsep" />
        <div className="hud-hint">
          {redeye.length === 0
            ? "Drag a box around a red eye, or click on it"
            : "Drag around another eye · click one to select · Delete removes it"}
        </div>
        {[
          { key: "size", label: "Pupil size", min: 50, max: 200, value: newEyeSize, set: setNewEyeSize },
          { key: "darken", label: "Darken", min: 0, max: 100, value: newEyeDarken, set: setNewEyeDarken },
        ].map((f) => {
          const v = sel ? sel[f.key] : f.value;
          return (
            <div key={f.key} style={{ display: "contents" }}>
              {hudField(f.label, Math.round(v * 100), "%", !!sel,
                <RangeTrack
                  min={f.min} max={f.max} step={1} value={Math.round(v * 100)}
                  onPointerDown={sel ? snapshot : undefined}
                  onChange={(e) => {
                    const nv = parseFloat(e.target.value) / 100;
                    if (sel) setRedEye((prev) => prev.map((x, i) => (i === selectedEye ? { ...x, [f.key]: nv } : x)));
                    else f.set(nv);
                  }}
                />)}
            </div>
          );
        })}
        <div className="hsep" />
        {sel && (
          <Tip text="Delete selected eye (Delete)">
            <button
              className="ib"
              onClick={() => {
                snapshot();
                setRedEye((prev) => prev.filter((_, i) => i !== selectedEye));
                setSelectedEye(null);
              }}
              aria-label="Delete selected eye"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
            </button>
          </Tip>
        )}
        {doneBtn}
      </div>
    );
  }
  // White balance picking happens over the finished view: its HUD floats
  // over the canvas instead of docking, so the stage never resizes (a
  // resize there would re-fit the zoom the user is picking at)
  const wbHud = mode === "view" && wbPicking && (
    <div className="hud glass hud-float">
      <div className="hud-chip">
        <span className="chip-ico">{TOOL_ICON.wb}</span>
        <span className="chip-name">White balance</span>
      </div>
      <div className="hsep" />
      <div className="hud-hint">Click something that should be neutral gray or white</div>
      <button className="hud-btn" onClick={() => setWbPicking(false)}>Cancel <span className="kbd">Esc</span></button>
    </div>
  );
  const folderName = (photo.folder || "").split(/[\\/]/).filter(Boolean).pop();

  return (
    <div className="editor">
      <div className="topbar">
        <Tip text="Back to Library">
          <button className="btn ghost icon" onClick={exit} aria-label="Back to Library">{I.back}</button>
        </Tip>
        <div className="crumbs">
          {folderName && <><span className="roll">{folderName}</span><span className="sep">/</span></>}
          <span className="file">{photo.name}</span>
        </div>
        <div className="spacer" />
        {busyExport && <div className="topbar-progress">{busyExport}</div>}
        {!busyExport && lamaDl && (
          <div className="topbar-progress dl-pill">
            <span>Downloading {lamaDl.name}… {lamaDl.pct}%</span>
            <span className="dl-bar"><i style={{ width: `${Math.max(4, lamaDl.pct)}%` }} /></span>
          </div>
        )}
        <div className="topbar-stars">
          <Stars value={photo.rating || 0} onChange={(r) => onRate(photo.id, r)} />
        </div>
        {rect && view && stage.w > 0 && mode !== "crop" && (() => {
          const availW = stage.w - 2 * PAD, availH = stage.h - 2 * PAD;
          const kFit = view.k * Math.min(availW / rect.w, availH / rect.h);
          const atFit = Math.abs(view.k - kFit) < 0.02 * Math.max(0.01, kFit);
          return (
            <Tip text={atFit ? "Zoom in (Z)" : "Fit to screen (Z)"}>
              <button className="zoom-pill" onClick={toggleZoomFit}>
                {atFit ? "FIT" : `${Math.round(view.k * 100)}%`}
              </button>
            </Tip>
          );
        })()}
        {(!isDefaultAdjust(adjust) || stamp.length > 0 || redeye.length > 0) && (
          <Tip text="Hold to compare with the original (\)">
            <button
              className={`btn ghost icon ${compareBefore ? "active" : ""}`}
              onPointerDown={(e) => { e.preventDefault(); setCompareBefore(true); }}
              onPointerUp={() => setCompareBefore(false)}
              onPointerLeave={() => setCompareBefore(false)}
              onPointerCancel={() => setCompareBefore(false)}
              aria-label="Hold to compare with the original"
            >
              {I.compare}
            </button>
          </Tip>
        )}
        <Tip text="Reset all edits">
          <button className="btn ghost icon" onClick={reset} disabled={!hasEdits} aria-label="Reset all edits">{I.reset}</button>
        </Tip>
        {selected && selected.size > 0 && onClearSel && (
          <Tip text="Clear selection">
            <button className="sel-clear-btn" onClick={onClearSel} aria-label="Clear selection">
              {selected.size} ×
            </button>
          </Tip>
        )}
        <Tip text={selected && selected.size > 0 ? `Export ${selected.size} selected photos` : "Export this photo"}>
          <button
            className="btn-export"
            onClick={async () => {
              const targetId = photo.id;
              const [e, preview] = await buildEdits();
              onApply(e, preview, targetId);
              if (selected && selected.size > 0) onExportSelected(targetId, e);
              else onExport(e);
            }}
            aria-label="Export"
          >
            {I.export}{selected && selected.size > 0 ? `Export (${selected.size})` : "Export"}
          </button>
        </Tip>
      </div>

      <div className="ed-body">
      {railUI}
      <div className="workspace">
      <div
        className="stage"
        ref={stageRef}
        onPointerDown={mode === "crop" ? startDrag("image") : startDrag("pan")}
        onDoubleClick={() => {
          if (!view) return;
          // in crop mode, .cropframe's own onDoubleClick (fit-to-crop-area)
          // stops propagation before this fires — reaching here means the
          // double-click landed outside the crop selection, so zoom out to
          // the whole original photo instead (zoomToWholePhoto leaves the
          // crop selection itself untouched — see its own comment above).
          if (mode === "crop") {
            zoomToWholePhoto();
            return;
          }
          if (rect) refit(rect, view, true);
        }}
        onContextMenu={(e) => {
          if (!onContextExport) return;
          e.preventDefault();
          onContextExport(photo.id, e.clientX, e.clientY);
        }}
      >
        <div className="world" ref={worldRef}>
        {rect && view && (
          <div
            className={`viewclip ${mode === "crop" ? "unclipped" : ""} ${gesturing ? "gpu" : ""}`}
            style={{ width: rect.w, height: rect.h, transform: `translate3d(${rect.x}px, ${rect.y}px, 0)` }}
          >
            <div
              className={`imgspace ${gesturing ? "gpu" : ""}`}
              style={{
                width: iw, height: ih,
                transform: `translate3d(${view.icx - rect.x - iw / 2}px, ${view.icy - rect.y - ih / 2}px, 0) rotate(${theta}deg) scale(${view.k})`,
              }}
            >
              <GLImage
                className="base"
                src={editSrcURL(photo)}
                smoothLoad
                captureRef={glCaptureRef}
                adjust={displayAdjust}
                stamp={displayStamp}
                redeye={displayRedEye}
                texRegion={baseTexRegion}
                origDiag={origDiag}
                showClipping={showClipping && !compareBefore}
                vigCrop={vigCrop}
                draggable={false}
              />
              {tile && (
                <GLImage
                  className="tileimg"
                  src={tile.url}
                  adjust={displayAdjust}
                  stamp={displayStamp}
                  redeye={displayRedEye}
                  texRegion={tileTexRegion}
                  origDiag={origDiag}
                  showClipping={showClipping && !compareBefore}
                  vigCrop={vigCrop}
                  texRect={tileTexRect}
                  draggable={false}
                  style={{ left: tile.sx, top: tile.sy, width: tile.sw, height: tile.sh, opacity: tile.fading ? 0 : 1 }}
                />
              )}
            </div>
            {mode === "stamp" && (
              <StampOverlay
                stamp={stamp}
                setStamp={setStamp}
                draft={draft}
                setDraft={setDraft}
                selectedStroke={selectedStroke}
                setSelectedStroke={setSelectedStroke}
                snapshot={snapshot}
                view={view}
                rect={rect}
                iw={iw}
                ih={ih}
                stageRef={stageRef}
                toast={toast}
                brushRadius={brushRadius}
                feather={feather}
                opacity={stampOpacity}
                autoFeatherOn={autoFeatherOn}
                hideOverlays={hideOverlays}
                gesturing={gesturing}
                editPixelsRef={editPixelsRef}
                spaceRef={spaceRef}
                stampMode={stampMode}
                aiMode={aiMode}
              />
            )}
            {mode === "view" && wbPicking && (
              <WBPickOverlay
                view={view}
                iw={iw}
                ih={ih}
                stageRef={stageRef}
                editPixelsRef={editPixelsRef}
                spaceRef={spaceRef}
                onPick={pickWhiteBalance}
                toast={toast}
              />
            )}
            {mode === "redeye" && (
              <RedEyeOverlay
                redeye={redeye}
                setRedEye={setRedEye}
                selectedEye={selectedEye}
                setSelectedEye={setSelectedEye}
                snapshot={snapshot}
                view={view}
                rect={rect}
                iw={iw}
                ih={ih}
                stageRef={stageRef}
                toast={toast}
                editPixelsRef={editPixelsRef}
                spaceRef={spaceRef}
                newSize={newEyeSize}
                newDarken={newEyeDarken}
                hideOverlays={hideOverlays}
              />
            )}
          </div>
        )}
        {rect && mode === "crop" && (
          <div
            className={`cropframe ${drag.current?.mode === "image" ? "grabbing" : ""}`}
            style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
            onPointerDown={dragOrPan("image")}
            onDoubleClick={(e) => {
              e.stopPropagation(); // otherwise bubbles to .stage's own onDoubleClick below, which fits the whole photo instead
              // animate=false: an animated refit here is a big, frequent
              // enough scale jump that a second quick double-click (e.g.
              // trying the crop-area vs. empty-area behaviors back to back)
              // fires cancelFlip() while the first flip's CSS transition is
              // still mid-flight, which snaps .world's transform straight to
              // "none" on top of a half-finished transition — freezing the
              // crop frame at a wrong intermediate size/position instead of
              // its correct final one, which reads as "the crop reset".
              // Snapping instantly (matching how wheel-zoom already always
              // works, with no animation at all) removes that window
              // entirely.
              if (view) refit(rect, view, false);
            }}
          >
            <div className="thirds">
              <div className="v" style={{ left: "33.333%" }} />
              <div className="v" style={{ left: "66.666%" }} />
              <div className="h" style={{ top: "33.333%" }} />
              <div className="h" style={{ top: "66.666%" }} />
            </div>
            <div className="handle corner h-nw" onPointerDown={dragOrPan("nw")} />
            <div className="handle corner h-ne" onPointerDown={dragOrPan("ne")} />
            <div className="handle corner h-sw" onPointerDown={dragOrPan("sw")} />
            <div className="handle corner h-se" onPointerDown={dragOrPan("se")} />
            <div className="handle edge h-n" onPointerDown={dragOrPan("n")} />
            <div className="handle edge h-s" onPointerDown={dragOrPan("s")} />
            <div className="handle edge h-e" onPointerDown={dragOrPan("e")} />
            <div className="handle edge h-w" onPointerDown={dragOrPan("w")} />
          </div>
        )}
        </div>
      </div>
      {hudUI && <div className="hud-dock">{hudUI}</div>}
      {siblings && siblings.length >= 2 && (
        <Filmstrip
          items={siblings}
          currentId={photo.id}
          onSelect={switchTo}
          selectedIds={selected}
          onToggleSel={onToggleSel}
          onRangeSel={onRangeSel}
          onContext={onContextExport}
          height={filmstripHeight}
          onResize={onFilmstripResize}
        />
      )}
      {wbHud}
      {aiPrompt}
      {fillPill}
      <div className={`float-hist ${floatHistShow ? "show" : ""}`} aria-hidden={!floatHistShow}>
        <canvas ref={floatHistCanvasRef} className="float-hist-canvas" />
      </div>
      </div>
      <div className="meta-resize" onPointerDown={startMetaResize} />
      <div className="meta" style={metaWidth ? { width: metaWidth } : undefined}>
        <div className="meta-scroll" onScroll={onMetaScroll}>
          <div className="side-tabs" role="tablist">
            <button role="tab" aria-selected={sideTab === "develop"} onClick={() => setSideTab("develop")}>Develop</button>
            <button role="tab" aria-selected={sideTab === "info"} onClick={() => setSideTab("info")}>Info</button>
          </div>
          {sideTab === "develop" ? (
            <DevelopPanel
              photo={photo} iw={iw} ih={ih} crop={histCrop} adjust={adjust} onAdjustChange={setAdjust} onSliderStart={snapshot}
              wbPicking={wbPicking}
              onToggleWBPick={toggleWB}
              showClipping={showClipping}
              onToggleClipping={toggleClipping}
              mirrorCanvasRef={floatHistCanvasRef}
            />
          ) : (
            <MetaPanel photo={photo} outW={outW} outH={outH} theta={theta} exif={exif} />
          )}
        </div>
      </div>
      </div>
    </div>
  );
}

export default Editor;
