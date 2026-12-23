import { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { findHealSource } from "../../electron/stampTool.mjs";
import { detectRedEye, REDEYE_DEFAULT_SIZE, REDEYE_DEFAULT_DARKEN } from "../../electron/redEyeTool.mjs";
import { clamp, rad, rot, irot } from "../utils/photoUtils.js";
import { MAX_STAMP_DABS } from "./GLImage.jsx";

const CLONE_OUTLINE = "rgba(130,215,255,.95)"; // unselected Clone stroke outline
const HEAL_OUTLINE = "rgba(120,230,140,.95)";  // unselected Heal stroke outline
const REMOVE_OUTLINE = "rgba(255,160,90,.95)";  // unselected Remove stroke outline
const STAMP_MODES = ["clone", "heal", "remove"];
const STAMP_MODE_LABEL = { clone: "Clone", heal: "Heal", remove: "Remove" };
const outlineFor = (mode) => (mode === "heal" ? HEAL_OUTLINE : mode === "remove" ? REMOVE_OUTLINE : CLONE_OUTLINE);
const STAMP_SOURCE_OFFSET_MULT = 2.5; // default source distance, as a multiple of radius
const STAMP_MIN_RADIUS = 3;           // image-px floor so a stroke never collapses to zero
const STAMP_DAB_SPACING = 0.5;        // new dab emitted once the pointer has moved radius*this
const STAMP_SRC_HIT_MIN = 22;         // screen-px floor for the draggable "move source" hit target — a small brush's own visual circle is otherwise too tiny to reliably grab

/* Self-overlap avoidance + auto-feather for the clone stamp — both driven
   off the same cheap 16-point ring statistic (mean color + variance)
   sampled from Editor's cached proxy-resolution buffer (editPixelsRef).
   Deliberately a local search, not a full nearest-neighbor-field search
   over the whole photo (PatchMatch/content-aware-fill territory) — a
   different, much bigger algorithm, not a drop-in replacement for
   "drag a source handle" precision clone-stamping. (Splicer briefly had
   an automatic Heal brush built on exactly that algorithm; it was
   removed — Clone Stamp's manual source point proved more reliable in
   practice, see this project's own memory if reviving it.) */
const STAMP_OVERLAP_MARGIN = 1.6;     // × radius — how close counts as "overlap" (a dab's feather reaches past its own radius too)
const STAMP_OFFSET_SEARCH_DEGREES = [15, -15, 30, -30, 45, -45, 60, -60, 75, -75, 90, -90, 105, -105, 120, -120, 135, -135, 150, -150, 165, -165, 180];
const STAMP_DIST_MULTS = [1, 1.4, 1.8, 2.2, 2.8, 3.5]; // candidate source distances, as a multiple of the stroke's own nominal distance
const STAMP_DIST_EASE_STEP = 0.15;    // max distance-multiplier change/dab easing back toward 1 (nominal)
const STAMP_ANGLE_EASE_STEP_DEG = 6;  // max degrees/dab a deviated offset eases back toward the stroke's own nominal angle
const STAMP_FEATHER_MIN = 0.15;
const STAMP_FEATHER_MAX = 0.6;
const STAMP_FEATHER_VARIANCE_NORM = 300; // local color variance at/above this maps to the tightest feather
const STAMP_INITIAL_ANGLES = [0, 22.5, 45, 67.5, 90, 112.5, 135, 157.5, 180, 202.5, 225, 247.5, 270, 292.5, 315, 337.5];

function angleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/* Mean RGB + color variance over a 16-point ring at `radius` around (x,y)
   (image-space), read from a cached { data, width, height, scale } proxy
   buffer. Nearest-neighbor sampling (not bilinear) — this only informs a
   heuristic decision, not the actual blended pixels. Returns null off-buffer. */
function sampleAreaStats(pixels, x, y, radius) {
  if (!pixels) return null;
  const { data, width, height, scale } = pixels;
  const bx = x * scale, by = y * scale, br = Math.max(1, radius * scale);
  const N = 16;
  let sr = 0, sg = 0, sb = 0, sr2 = 0, sg2 = 0, sb2 = 0, n = 0;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    const px = Math.round(bx + Math.cos(a) * br), py = Math.round(by + Math.sin(a) * br);
    if (px < 0 || py < 0 || px >= width || py >= height) continue;
    const o = (py * width + px) * 4;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    sr += r; sg += g; sb += b; sr2 += r * r; sg2 += g * g; sb2 += b * b; n++;
  }
  if (!n) return null;
  const mr = sr / n, mg = sg / n, mb = sb / n;
  const variance = (sr2 / n - mr * mr + (sg2 / n - mg * mg) + (sb2 / n - mb * mb)) / 3;
  return { mean: [mr, mg, mb], variance };
}

/* Chooses a NEW stroke's nominal source-offset DIRECTION (distance stays
   fixed at STAMP_SOURCE_OFFSET_MULT × radius). Always defaulting to due
   horizontal is fine when the thing being traced runs roughly vertically
   (the offset lands beside it, in clean surroundings) but actively wrong
   when it runs roughly horizontally — a wire, say — since the offset then
   points ALONG the wire's own length, so the "source" is just more of the
   same wire (or the pole it runs into), not the clean sky beside it.
   Candidates are scored by local variance measured AT the candidate
   itself: a clean patch of background reads as low variance, a patch
   still sitting on a thin linear feature reads as high variance no matter
   which color that feature is — so this works without any real edge or
   orientation detection. Falls back to the old fixed-horizontal default
   when the proxy buffer isn't ready yet or no candidate clearly wins. */
function pickInitialOffset(pixels, point, dist, obstacles, radius, iw, ih) {
  const fallback = { dx: dist, dy: 0 };
  if (!pixels) return fallback;
  const overlapsAny = (sx, sy) =>
    obstacles.some((q) => Math.hypot(sx - q.x, sy - q.y) < Math.max(radius, q.radius) * STAMP_OVERLAP_MARGIN);
  let best = null, bestScore = Infinity;
  for (const deg of STAMP_INITIAL_ANGLES) {
    const angle = (deg * Math.PI) / 180;
    const cx = point.x + Math.cos(angle) * dist, cy = point.y + Math.sin(angle) * dist;
    if (cx < 0 || cy < 0 || cx > iw || cy > ih || overlapsAny(cx, cy)) continue;
    const stats = sampleAreaStats(pixels, cx, cy, radius * 0.6);
    const score = stats ? stats.variance : 0;
    if (score < bestScore) { bestScore = score; best = { dx: cx - point.x, dy: cy - point.y }; }
  }
  return best || fallback;
}

/* Picks this dab's source offset, and the effective {angle, distMult} to
   hand to the NEXT dab's call as `preferred` (both start at the stroke's
   own nominal angle/distMult=1). `obstacles` is every {x,y,radius} dab
   that already exists ANYWHERE on the photo — every OTHER stroke's own
   points (a later stroke's rigid offset can just as easily sample from an
   earlier, nearby stroke's already-stamped destination as from its own —
   two wires stamped close together is exactly this) plus this stroke's
   own points added so far in the SAME drag gesture.

   Three things this deliberately does NOT do, each because an earlier
   version did and it read as a new, invented artifact rather than a clean
   removal:
   1. Score candidates only against the stroke's ORIGINAL nominal angle.
      That let two adjacent dabs independently jump to two very different
      candidate angles whenever their own local overlap situations
      differed slightly — each individually "avoids overlap", but
      consecutive dabs sampling unrelated patches of the photo reads as
      banding/ghosting along the stroke. Scoring against `preferred` (what
      the PREVIOUS dab actually used) instead keeps any deviation as small
      and as continuous as possible dab-to-dab.
   2. Snap an already-deviated stroke straight back to nominal the instant
      it's clear to do so. Instead it eases back gradually — at most
      STAMP_ANGLE_EASE_STEP_DEG / STAMP_DIST_EASE_STEP per dab — and only
      if the eased position is itself still clear.
   3. Treat a ROTATED angle as an equally good fix as a LONGER distance
      along the SAME angle. Rotating samples a genuinely different part of
      the photo — risky even once technically non-overlapping (a nearby
      cloud edge, different lighting). The single most common way this
      whole thing gets triggered is tracing both edges of a linear defect
      (a wire) right next to each other to fully cover its width — the
      return pass is essentially "the same clean patch, just needs to
      reach a little further" for continuity with the first pass, not a
      different patch. distMult candidates are scored far cheaper than
      angle-rotation candidates so that's preferred whenever it's enough. */
function pickDabOffset(stroke, obstacles, point, preferred, pixels, iw, ih) {
  const nominalAngle = Math.atan2(stroke.dy, stroke.dx);
  const nominalDist = Math.hypot(stroke.dx, stroke.dy);
  if (!(nominalDist > 0)) return { angle: nominalAngle, distMult: 1, dx: stroke.dx, dy: stroke.dy };

  const overlapsAny = (sx, sy) =>
    obstacles.some((q) => Math.hypot(sx - q.x, sy - q.y) < Math.max(stroke.radius, q.radius) * STAMP_OVERLAP_MARGIN);
  const at = (angle, distMult) => ({ x: point.x + Math.cos(angle) * nominalDist * distMult, y: point.y + Math.sin(angle) * nominalDist * distMult });

  let { angle, distMult } = preferred;
  let p = at(angle, distMult);
  const stillClear = !overlapsAny(p.x, p.y);
  // only ease toward nominal while the CURRENT, un-eased vector is itself
  // still comfortably clear — easing regardless of that let it wander
  // into a boundary it couldn't yet see coming (a wire running
  // near-parallel to another for a while has a roughly constant safe
  // region, not a shrinking one), which then needed a fresh search a dab
  // or two later — a small jump, but an avoidable one.
  if (stillClear) {
    const angleGap = angleDiff(nominalAngle, angle), distGap = 1 - distMult;
    if (Math.abs(angleGap) > 1e-6 || Math.abs(distGap) > 1e-6) {
      const easedAngle = angle + Math.sign(angleGap) * Math.min(Math.abs(angleGap), (STAMP_ANGLE_EASE_STEP_DEG * Math.PI) / 180);
      const easedDist = distMult + Math.sign(distGap) * Math.min(Math.abs(distGap), STAMP_DIST_EASE_STEP);
      const pe = at(easedAngle, easedDist);
      if (!overlapsAny(pe.x, pe.y)) { angle = easedAngle; distMult = easedDist; p = pe; }
    }
    return { angle, distMult, dx: p.x - point.x, dy: p.y - point.y };
  }

  // the preferred vector itself no longer clears — search near IT, not the
  // stroke's original nominal angle/distance, so the fix stays local.
  const destStats = sampleAreaStats(pixels, point.x, point.y, stroke.radius);
  let best = null, bestScore = Infinity;
  for (const dm of STAMP_DIST_MULTS) {
    for (const deg of STAMP_OFFSET_SEARCH_DEGREES) {
      const cand = preferred.angle + (deg * Math.PI) / 180;
      const cp = at(cand, dm);
      if (cp.x < 0 || cp.y < 0 || cp.x > iw || cp.y > ih || overlapsAny(cp.x, cp.y)) continue;
      let score = Math.abs(deg) + (dm - 1) * 10;
      const srcStats = destStats && sampleAreaStats(pixels, cp.x, cp.y, stroke.radius);
      if (destStats && srcStats) {
        const [dr, dg, db] = destStats.mean, [sr, sg, sb] = srcStats.mean;
        score += Math.hypot(dr - sr, dg - sg, db - sb) * 0.6;
      }
      if (score < bestScore) { bestScore = score; best = { angle: cand, distMult: dm, dx: cp.x - point.x, dy: cp.y - point.y }; }
    }
  }
  // every candidate overlaps SOMETHING (a dense junction where several
  // strokes converge close together, e.g. wires meeting at a pole) — pick
  // whichever in-bounds candidate overlaps the LEAST (smallest penetration
  // past the overlap threshold) rather than silently keep using `preferred`
  // as-is, which can be the worst possible pick (squarely on top of
  // another stroke, or on structure that was never a reasonable source).
  if (!best) {
    let leastBadPenetration = Infinity;
    for (const dm of STAMP_DIST_MULTS) {
      for (const deg of STAMP_OFFSET_SEARCH_DEGREES) {
        const cand = preferred.angle + (deg * Math.PI) / 180;
        const cp = at(cand, dm);
        if (cp.x < 0 || cp.y < 0 || cp.x > iw || cp.y > ih) continue;
        const penetration = obstacles.reduce((worst, q) => {
          const threshold = Math.max(stroke.radius, q.radius) * STAMP_OVERLAP_MARGIN;
          return Math.max(worst, threshold - Math.hypot(cp.x - q.x, cp.y - q.y));
        }, 0);
        if (penetration < leastBadPenetration) { leastBadPenetration = penetration; best = { angle: cand, distMult: dm, dx: cp.x - point.x, dy: cp.y - point.y }; }
      }
    }
  }
  return best || { angle, distMult, dx: p.x - point.x, dy: p.y - point.y };
}

/* New-stroke feather default: wider on smooth/low-variance surroundings
   (sky, out-of-focus background — a soft edge disappears easily there),
   tighter on detailed/high-variance ones (foliage, brick — a wide feather
   would blur real detail into the blend instead of hiding a seam). Only
   ever runs once, for a stroke's first dab — later dabs of the same
   stroke keep whatever this decided, same as a real brush doesn't change
   softness mid-stroke. */
function autoFeather(pixels, point, radius, fallback) {
  const stats = sampleAreaStats(pixels, point.x, point.y, radius);
  if (!stats) return fallback;
  const t = Math.min(1, stats.variance / STAMP_FEATHER_VARIANCE_NORM);
  return STAMP_FEATHER_MAX - t * (STAMP_FEATHER_MAX - STAMP_FEATHER_MIN);
}

/* Resamples a stroke's own recorded points to a fixed, dense arc-length
   spacing — purely for feeding strokeRing's disk-union circle centers, never
   touching stroke.points itself. The PAINTED dab spacing (STAMP_DAB_SPACING)
   is tuned for the clone algorithm's own cost, not for how smooth a disk
   union of that many circles looks once zoomed in close — a fast drag can
   also leave the recorded points coarser than that nominal spacing (the
   interpolation fills gaps by DISTANCE, but a quick flick can still land
   points further apart than intended). A disk union needs roughly even,
   closely-spaced centers to read as one smooth capsule rather than a chain
   of visibly separate circles — resampling first guarantees that regardless
   of how the actual paint-time points happened to land. Capped to a max
   point count so a very long stroke doesn't force rendering thousands of
   SVG circles. */
function resampleForOutline(points, radius) {
  if (points.length < 2) return points;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  const MAX_OUTLINE_POINTS = 400;
  const spacing = Math.max(radius * 0.25, total / MAX_OUTLINE_POINTS);
  const out = [points[0]];
  let prev = points[0];
  let dist = 0;
  for (let i = 1; i < points.length; i++) {
    let cur = points[i];
    let segLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    while (dist + segLen >= spacing) {
      const t = (spacing - dist) / segLen;
      prev = { x: prev.x + (cur.x - prev.x) * t, y: prev.y + (cur.y - prev.y) * t };
      out.push(prev);
      segLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
      dist = 0;
    }
    dist += segLen;
    prev = cur;
  }
  out.push(points[points.length - 1]);
  return out;
}

/* Clone-stamp brush painting overlay — rendered only in mode === "stamp",
   as a sibling of the (pointer-events:none) .imgspace/GLImage layers inside
   the same .viewclip box view mode already uses. `stamp` is an array of
   brush strokes (electron/stampTool.mjs): { points:[{x,y}], radius, dx, dy }
   — a path of small circular dabs sharing one radius and one rigid source
   offset (drag the source handle once, it applies to the whole stroke,
   same as Photoshop's Clone Stamp / Lightroom's Heal brush).
   screenToImage/imageToLocal reuse the exact same rot/irot + view.k/theta
   conversion the crop tool's own drag math and deep-zoom tile fetch use. */
/* Closest distance from (px,py) to the segment a->b — same projection-and-
   clamp technique as electron/stampTool.mjs's own closestOnSegment, used
   here for StampOverlay's stroke hit-testing (see nearestPointDist) so
   "can I grab this part of the stroke" matches "is this part of the
   stroke actually painted" exactly, rather than a coarser approximation. */
function distToSegment(px, py, ax, ay, bx, by) {
  const abx = bx - ax, aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  let t = lenSq > 0 ? ((px - ax) * abx + (py - ay) * aby) / lenSq : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function StampOverlay({ stamp, setStamp, draft, setDraft, selectedStroke, setSelectedStroke, snapshot, view, rect, iw, ih, stageRef, toast, brushRadius, feather, opacity, gesturing, editPixelsRef, spaceRef, stampMode, aiMode }) {
  // reads the CURRENT view (viewRef), not the one this render closed over:
  // a drag's window listeners keep the screenToImage of its pointerdown,
  // and a wheel zoom mid-drag used to map the rest of the drag through the
  // old zoom (the stroke ran ahead of / behind the pointer)
  const viewRef = useRef(view);
  viewRef.current = view;
  const screenToImage = useCallback((clientX, clientY) => {
    const v = viewRef.current;
    const box = stageRef.current.getBoundingClientRect();
    const sx = clientX - box.left, sy = clientY - box.top;
    const [ux, uy] = irot(sx - v.icx, sy - v.icy, rad(v.theta));
    return { x: ux / v.k + iw / 2, y: uy / v.k + ih / 2 };
  }, [iw, stageRef]);

  const imageToLocal = useCallback((x, y) => {
    const [ox, oy] = rot(x - iw / 2, y - ih / 2, rad(view.theta));
    return { left: view.icx + ox * view.k - rect.x, top: view.icy + oy * view.k - rect.y };
  }, [view, iw, rect]);

  const clampToImage = (x, y) => [Math.min(Math.max(x, 0), iw), Math.min(Math.max(y, 0), ih)];

  /* Space bar = temporary hand tool, same convention as Photoshop/Lightroom:
     hold it to pan (and double-click to zoom-to-fit) without switching out
     of the stamp brush. The canonical down/up state (`spaceRef`, a prop —
     see Editor) is now tracked in Editor, not here, since crop mode needs
     to read it too and has no StampOverlay mounted at all; this effect only
     handles the cursor-style side effects that ARE local to this overlay. */
  const overlayRef = useRef(null);
  useEffect(() => {
    const down = (ev) => {
      if (ev.code !== "Space" || ev.repeat) return;
      if (overlayRef.current) overlayRef.current.style.cursor = "grab";
      if (cursorRef.current) cursorRef.current.style.opacity = "0";
    };
    const up = (ev) => {
      if (ev.code !== "Space") return;
      if (overlayRef.current) overlayRef.current.style.cursor = "none";
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Brush-size cursor preview: a circle matching the current brush radius
     that follows the pointer, so sizing is visible before the first dab
     lands. Position is written straight to the DOM on every move (bypasses
     React state — the same pattern the codebase already uses for drag.current
     elsewhere) so hovering doesn't cause a re-render per pixel of movement;
     only the circle's diameter is a normal React-driven style, since that
     only changes when the brush-size slider or the zoom level changes.
     Hidden while space is held (hand tool, not painting) or while a wheel/
     trackpad zoom gesture is in progress — trackpad pinch-zoom can report
     tiny incidental pointer movement, which otherwise reads as the brush
     cursor jittering around while the user is only trying to zoom. */
  const cursorRef = useRef(null);
  // last pointer position over the overlay (client px), null once it left
  const pointerRef = useRef(null);
  const placeCursor = (clientX, clientY, hideWhileGesturing) => {
    const el = cursorRef.current;
    if (!el) return;
    if (spaceRef.current || (hideWhileGesturing && gesturing)) { el.style.opacity = "0"; return; }
    const box = stageRef.current.getBoundingClientRect();
    const p = screenToImage(clientX, clientY);
    // hovering an existing stroke would grab+move it on click, not paint —
    // show a grab cursor and hide the brush-size circle there instead
    const overStroke = stamp.some((s) => nearestPointDist(s, p.x, p.y) <= s.radius);
    if (overlayRef.current) overlayRef.current.style.cursor = overStroke ? "grab" : "none";
    if (overStroke) { el.style.opacity = "0"; return; }
    el.style.left = `${clientX - box.left - rect.x}px`;
    el.style.top = `${clientY - box.top - rect.y}px`;
    el.style.opacity = "1";
  };
  const onOverlayMove = (e) => {
    pointerRef.current = { x: e.clientX, y: e.clientY };
    placeCursor(e.clientX, e.clientY, true);
  };
  // The circle is placed inside the overlay, which moves and scales with
  // the photo: a wheel/pinch zoom with the mouse standing still used to
  // carry the circle away from the pointer (it only followed pointermove).
  // Re-place it under the pointer after every zoom/pan step instead.
  useLayoutEffect(() => {
    const p = pointerRef.current;
    if (p) placeCursor(p.x, p.y, false);
    const d = dragRef.current;
    if (d && d.ev) d.onMove(d.ev);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, rect]);
  const showCursor = () => { if (cursorRef.current && !spaceRef.current && !gesturing) cursorRef.current.style.opacity = "1"; };
  const hideCursor = () => { pointerRef.current = null; if (cursorRef.current) cursorRef.current.style.opacity = "0"; };

  // The stroke currently being drawn/extended — kept OUT of `stamp` itself
  // until pointerup (undo/redo and persistence only ever see a finished
  // stroke), but lifted up to Editor (not local state here) so the
  // sibling GLImage instances can fold it into their own live composite —
  // see GLImage's uploadTexture. Drives the destination-outline preview
  // below AND, via that lift, the actual live cloned-pixel preview; no
  // source ring/handles until the stroke commits (those still only make
  // sense for a finished, selectable stroke).
  const totalDabs = stamp.reduce((n, s) => n + s.points.length, 0);
  // Distance to the stroke's own CAPSULE (nearest point on any segment of
  // its polyline, matching applyStrokeToBuffer's own closest-segment
  // footprint test in electron/stampTool.mjs) — not just distance to its
  // stored points. A stroke's visible/painted coverage is the whole swept
  // capsule, including the area BETWEEN two points, not a chain of small
  // circles centered exactly on each stored point; checking only stored
  // points meant part of what's visibly stamped (anywhere more than one
  // point's own radius from the nearest single point, but still within the
  // capsule between two points) couldn't be clicked to grab/move the
  // stroke, even though the exact same spot could have been clicked to
  // start painting a stamp there in the first place.
  const nearestPointDist = (stroke, x, y) => {
    const pts = stroke.points;
    if (pts.length < 2) return Math.hypot(pts[0].x - x, pts[0].y - y);
    let min = Infinity;
    for (let i = 0; i < pts.length - 1; i++) {
      const d = distToSegment(x, y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
      if (d < min) min = d;
    }
    return min;
  };

  const updateStroke = (index, patch) => {
    setStamp((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  };

  // the drag in progress and its last pointer event — replayed when the
  // view changes mid-drag (see the zoom layout effect), so what's being
  // dragged stays under the pointer while a wheel zoom moves the photo
  const dragRef = useRef(null);
  const beginWindowDrag = (onMove, onUp) => {
    const drag = dragRef.current = { onMove, ev: null };
    const move = (ev) => { drag.ev = ev; onMove(ev); };
    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (dragRef.current === drag) dragRef.current = null;
      if (onUp) onUp(ev);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  };

  const removeStroke = (i) => {
    snapshot();
    setStamp((prev) => prev.filter((_, idx) => idx !== i));
    setSelectedStroke(null);
  };

  const onHandleDown = (e, index, part) => {
    e.preventDefault(); e.stopPropagation();
    setSelectedStroke(index);
    snapshot();
    const startStroke = stamp[index];
    const anchor = startStroke.points[0];
    const startPt = screenToImage(e.clientX, e.clientY);
    if (part === "move") {
      beginWindowDrag((ev) => {
        const cur = screenToImage(ev.clientX, ev.clientY);
        const ddx = cur.x - startPt.x, ddy = cur.y - startPt.y;
        updateStroke(index, { points: startStroke.points.map((p) => ({ x: p.x + ddx, y: p.y + ddy })) });
      });
    } else if (part === "src") {
      beginWindowDrag((ev) => {
        const cur = screenToImage(ev.clientX, ev.clientY);
        updateStroke(index, { dx: startStroke.dx + (cur.x - startPt.x), dy: startStroke.dy + (cur.y - startPt.y) });
      });
    } else if (part === "resize") {
      beginWindowDrag((ev) => {
        const cur = screenToImage(ev.clientX, ev.clientY);
        const radius = Math.max(STAMP_MIN_RADIUS, Math.hypot(cur.x - anchor.x, cur.y - anchor.y));
        updateStroke(index, { radius });
      });
    }
  };

  /* A single, deliberate drag along a diagonal line can arrive as several
     separate pointerdown/pointerup pairs instead of one continuous
     press-move-release (observed with trackpad click-drag, where a brief
     pressure dip mid-swipe reads to the OS as a release+re-press) — without
     this, one intended brush stroke fractures into several disconnected
     strokes, each getting its own (wrong, default-offset) source. If a new
     pointerdown lands soon after and close to where the previous stroke's
     last dab was, continue that stroke instead of starting a new one. */
  const lastStrokeEndRef = useRef(null); // { index, point: {x,y}, at: timestamp }
  const STROKE_CONTINUE_MS = 400;
  const STROKE_CONTINUE_DIST_MULT = 3; // × brushRadius

  const onOverlayDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (spaceRef.current) return; // hand tool: let it bubble to .stage's own pan-drag

    e.preventDefault();
    e.stopPropagation();

    // clicking an existing stroke's path selects + drags it, rather than
    // starting a new stroke on top of it
    const p0 = screenToImage(e.clientX, e.clientY);
    const hitIndex = stamp.findIndex((s) => nearestPointDist(s, p0.x, p0.y) <= s.radius);
    if (hitIndex !== -1) {
      onHandleDown(e, hitIndex, "move");
      return;
    }

    const cont = lastStrokeEndRef.current;
    const canContinue =
      cont &&
      cont.index < stamp.length &&
      performance.now() - cont.at < STROKE_CONTINUE_MS &&
      Math.hypot(p0.x - cont.point.x, p0.y - cont.point.y) < brushRadius * STROKE_CONTINUE_DIST_MULT;

    // every OTHER stroke's dabs count as obstacles too, not just this
    // stroke's own — two strokes stamped near each other (two wires a
    // few pixels apart) can sample from one another just as easily as a
    // single curved stroke can sample from itself.
    const otherStrokesObstacles = (excludeIndex) =>
      stamp.flatMap((s, i) => (i === excludeIndex ? [] : s.points.map((p) => ({ x: p.x, y: p.y, radius: s.radius }))));
    // Heal has no user-chosen source: electron/stampTool.mjs findHealSource
    // picks it from the photo (on the cached proxy buffer, then scaled back
    // to original-image px). null if the buffer isn't decoded yet or nothing
    // fits — callers keep whatever offset they already had.
    const autoHealOffset = (points, radius, strokeFeatherVal, excludeIndex) => {
      const px = editPixelsRef.current;
      if (!px || !points.length) return null;
      const s = px.scale;
      const found = findHealSource(
        px.data, px.width, px.height, 4,
        points.map((p) => ({ x: p.x * s, y: p.y * s })), radius * s, strokeFeatherVal,
        otherStrokesObstacles(excludeIndex).map((o) => ({ x: o.x * s, y: o.y * s, radius: o.radius * s })),
      );
      return found ? { dx: found.dx / s, dy: found.dy / s } : null;
    };

    // strokeMeta (dx/dy/radius), obstacles (a plain mutable list of every
    // existing dab, own-stroke and other-strokes alike, updated in
    // lockstep with `last` below rather than read back from React state),
    // and preferred (this stroke's current effective {angle, distMult}, so
    // it can ease smoothly rather than jump per dab — see pickDabOffset)
    // are local for the whole gesture regardless of when it commits.
    // `newPoints` accumulates ONLY this gesture's own new dabs — never
    // written to `stamp` until pointerup (see beginWindowDrag's onUp
    // below); `setDraft` drives the destination-only outline preview in
    // the meantime, so no cloned pixels appear and no source ring/handles
    // show until the stroke is actually finished.
    let index, isNew, last, strokeMeta, obstacles, preferred, newPoints, strokeFeather;
    // fixed for the whole gesture (a mid-drag H press must not split a
    // stroke into two modes); undefined = Clone, the stored default
    const strokeMode = stampMode === "clone" ? undefined : stampMode;
    // a NEW stroke follows the brush mode; continuing one keeps its own
    let healStroke = strokeMode === "heal";
    let removeStroke = strokeMode === "remove";
    // heal: one automatic offset for the whole stroke, re-searched as it
    // grows; remove: no source at all. Neither uses per-dab overrides —
    // those exist for Clone's manual source.
    const placeDab = (np) => {
      if (healStroke || removeStroke) return np;
      const result = pickDabOffset(strokeMeta, obstacles, np, preferred, editPixelsRef.current, iw, ih);
      preferred = result;
      const isNominal = Math.hypot(result.dx - strokeMeta.dx, result.dy - strokeMeta.dy) < 0.01;
      return isNominal ? np : { ...np, dx: result.dx, dy: result.dy };
    };
    const allPoints = () => (isNew ? newPoints : [...stamp[index].points.map((p) => ({ x: p.x, y: p.y })), ...newPoints]);
    const reHeal = () => {
      if (!healStroke) return;
      const o = autoHealOffset(allPoints(), strokeMeta.radius, strokeFeather, index);
      if (o) strokeMeta = { ...strokeMeta, dx: o.dx, dy: o.dy };
    };
    if (canContinue) {
      index = cont.index;
      isNew = false;
      last = cont.point;
      const existing = stamp[index];
      healStroke = existing.mode === "heal";
      removeStroke = existing.mode === "remove";
      strokeFeather = existing.feather;
      strokeMeta = { dx: existing.dx, dy: existing.dy, radius: existing.radius };
      preferred = { angle: Math.atan2(strokeMeta.dy, strokeMeta.dx), distMult: 1 };
      obstacles = [
        ...otherStrokesObstacles(index),
        ...existing.points.map((p) => ({ x: p.x, y: p.y, radius: strokeMeta.radius })),
      ];
      newPoints = [];
      setSelectedStroke(index);
      const [cx, cy] = clampToImage(p0.x, p0.y);
      if (Math.hypot(cx - last.x, cy - last.y) >= brushRadius * STAMP_DAB_SPACING) {
        const finalPoint = placeDab({ x: cx, y: cy });
        last = { x: cx, y: cy };
        obstacles.push({ x: finalPoint.x, y: finalPoint.y, radius: strokeMeta.radius });
        newPoints = [finalPoint];
      }
      reHeal();
      setDraft({ index, isNew: false, points: newPoints, radius: strokeMeta.radius, dx: strokeMeta.dx, dy: strokeMeta.dy });
    } else {
      setSelectedStroke(null);
      if (totalDabs >= MAX_STAMP_DABS) {
        if (toast) toast(`Clone stamp is limited to ${MAX_STAMP_DABS} dabs per photo`);
        return;
      }
      const [sx, sy] = clampToImage(p0.x, p0.y);
      index = stamp.length;
      isNew = true;
      const initialObstacles = otherStrokesObstacles(index);
      // direction picked contextually (see pickInitialOffset) instead of
      // always defaulting to due horizontal — that default only happens to
      // work when the thing being traced runs roughly vertically.
      const initOffset = pickInitialOffset(editPixelsRef.current, { x: sx, y: sy }, brushRadius * STAMP_SOURCE_OFFSET_MULT, initialObstacles, brushRadius, iw, ih);
      strokeMeta = { dx: initOffset.dx, dy: initOffset.dy, radius: brushRadius };
      preferred = { angle: Math.atan2(strokeMeta.dy, strokeMeta.dx), distMult: 1 };
      const firstPoint = { x: sx, y: sy };
      obstacles = [...initialObstacles, { x: sx, y: sy, radius: brushRadius }];
      // auto-feather: decided once, from what's actually around the first
      // dab, instead of the flat session default — see autoFeather's own
      // comment. Falls back to the session slider value if the proxy
      // buffer hasn't finished decoding yet.
      strokeFeather = autoFeather(editPixelsRef.current, firstPoint, brushRadius, feather);
      newPoints = [firstPoint];
      last = firstPoint;
      if (removeStroke) strokeMeta = { ...strokeMeta, dx: 0, dy: 0 };
      reHeal();
      setDraft({ index, isNew: true, points: newPoints, radius: brushRadius, dx: strokeMeta.dx, dy: strokeMeta.dy, feather: strokeFeather, opacity, mode: strokeMode });
    }

    beginWindowDrag((ev) => {
      const cur = screenToImage(ev.clientX, ev.clientY);
      const [cx, cy] = clampToImage(cur.x, cur.y);
      const spacing = brushRadius * STAMP_DAB_SPACING;
      const dist = Math.hypot(cx - last.x, cy - last.y);
      // a fast drag can jump much further than one dab-spacing between two
      // consecutive pointermove events (the browser simply samples less
      // often than the mouse moves) — placing only one dab at the new
      // position, as this used to do, left a gap the eye reads as separate
      // circles instead of one continuous stroke. Resampling the straight
      // segment from the last dab to here at fixed spacing fills that gap
      // regardless of how far a single tick's jump was.
      const steps = Math.floor(dist / spacing);
      if (steps < 1) return;
      const interpolated = [];
      for (let i = 1; i <= steps; i++) {
        const t = (i * spacing) / dist;
        const np = { x: last.x + (cx - last.x) * t, y: last.y + (cy - last.y) * t };
        const finalPoint = placeDab(np);
        interpolated.push(finalPoint);
        obstacles.push({ x: finalPoint.x, y: finalPoint.y, radius: strokeMeta.radius });
      }
      last = { x: interpolated[interpolated.length - 1].x, y: interpolated[interpolated.length - 1].y };
      newPoints = [...newPoints, ...interpolated];
      reHeal();
      setDraft((d) => (d ? { ...d, points: newPoints, dx: strokeMeta.dx, dy: strokeMeta.dy } : d));
    }, () => {
      lastStrokeEndRef.current = { index, point: last, at: performance.now() };
      if (newPoints.length === 0) { setDraft(null); return; }
      if (isNew) {
        snapshot();
        const dabCount = stamp.reduce((n, s) => n + s.points.length, 0);
        const room = MAX_STAMP_DABS - dabCount;
        const toAdd = newPoints.slice(0, Math.max(0, room));
        if (toAdd.length === 0) { setDraft(null); return; }
        setStamp((prev) => [...prev, { points: toAdd, radius: strokeMeta.radius, dx: strokeMeta.dx, dy: strokeMeta.dy, feather: strokeFeather, opacity, ...(strokeMode ? { mode: strokeMode } : null), ...(strokeMode === "remove" ? { aiMode: aiMode || "off" } : null) }]);
      } else {
        setStamp((prev) => {
          const dabCount = prev.reduce((n, s) => n + s.points.length, 0);
          const room = MAX_STAMP_DABS - dabCount;
          if (room <= 0) return prev;
          const toAdd = newPoints.slice(0, room);
          // heal: the whole stroke's automatic source was re-searched (reHeal)
          return prev.map((s, i) => (i === index ? { ...s, points: [...s.points, ...toAdd], ...(healStroke ? { dx: strokeMeta.dx, dy: strokeMeta.dy } : null) } : s));
        });
      }
      setSelectedStroke(index);
      setDraft(null);
    });
  };

  const onOverlayDoubleClick = (e) => {
    if (spaceRef.current) return; // hand tool: let it bubble to .stage's own zoom-to-fit
    e.preventDefault(); e.stopPropagation();
    const p0 = screenToImage(e.clientX, e.clientY);
    const hitIndex = stamp.findIndex((s) => nearestPointDist(s, p0.x, p0.y) <= s.radius);
    if (hitIndex !== -1) removeStroke(hitIndex);
  };

  /* Hollow outline of a stroke's silhouette, drawn as the boundary of the
     UNION of a filled circle at every dab — one continuous "capsule" shape,
     not a separate circle at each end plus a ribbon between them (a real
     brush stroke's ends are just its first/last dab, already circles).
     Built via a <mask> the same way the very first version of this overlay
     was, but with one crucial difference: the mask's shapes are plain
     filled CIRCLES per dab, never a stroked centerline. Overlapping filled
     circles always union into one clean blob with no interior seam, no
     matter how a path loops back over itself (scrubbing the brush, or
     re-entering near its own start) — that's what a self-crossing STROKED
     line failed at (it produced broken/garbled artifacts, since a stroke's
     own outline is a more complex shape that a self-intersecting centerline
     can render inconsistently). A disk union has no such failure mode, and
     it automatically gives just the one true OUTER boundary even when the
     path loops back on itself — no inner-loop seams to filter out.

     The band is a thin two-tone contour — a slightly wider dark casing
     directly behind a thinner bright line, both centered tightly on the
     TRUE silhouette radius (rPx) — not two independently-sized bands. An
     earlier version scaled the dark casing's OUTER edge outward by up to
     8% of rPx with no matching cap, so on a large/zoomed-in stroke the
     "outline" visibly bulged past the stroke's real edge and ate a good
     chunk of its interior — reported directly ("аутлайн гигантский на
     контуре"). Both bands now derive from the same small `ringW`, so the
     whole contour stays a few px thin and hugs the real boundary
     regardless of stroke size or zoom. */
  const strokeRing = (idPrefix, stroke, dx, dy, rPx, ringW, color) => {
    const centers = resampleForOutline(stroke.points, stroke.radius).map((p) => imageToLocal(p.x + dx, p.y + dy));
    // the hole punched out of the middle must NEVER reach (let alone clamp
    // to) 0 — that would leave the outer circle fully unmasked, rendering
    // as a SOLID filled disc instead of a ring. `Math.max(0.1, …)` below
    // guarantees a hole always exists even for a tiny rPx.
    const lineHalf = ringW * 0.5;
    const casingHalf = lineHalf + 1;
    const casingOuter = rPx + casingHalf;
    const casingInner = Math.max(0.1, rPx - casingHalf);
    const lineOuter = rPx + lineHalf;
    const lineInner = Math.max(0.1, rPx - lineHalf);
    const haloId = `${idPrefix}-halo`, ringId = `${idPrefix}-ring`;
    return (
      <g>
        <mask id={haloId}>
          {centers.map((c, k) => <circle key={`ho${k}`} cx={c.left} cy={c.top} r={casingOuter} fill="#fff" />)}
          {centers.map((c, k) => <circle key={`hi${k}`} cx={c.left} cy={c.top} r={casingInner} fill="#000" />)}
        </mask>
        <g mask={`url(#${haloId})`}>
          {centers.map((c, k) => <circle key={`hc${k}`} cx={c.left} cy={c.top} r={casingOuter} fill="rgba(0,0,0,.6)" />)}
        </g>
        <mask id={ringId}>
          {centers.map((c, k) => <circle key={`ro${k}`} cx={c.left} cy={c.top} r={lineOuter} fill="#fff" />)}
          {centers.map((c, k) => <circle key={`ri${k}`} cx={c.left} cy={c.top} r={lineInner} fill="#000" />)}
        </mask>
        <g mask={`url(#${ringId})`}>
          {centers.map((c, k) => <circle key={`rc${k}`} cx={c.left} cy={c.top} r={lineOuter} fill={color} />)}
        </g>
      </g>
    );
  };

  const cursorPx = brushRadius * view.k * 2;
  return (
    <div
      ref={overlayRef}
      className="stamp-overlay"
      onPointerDown={onOverlayDown}
      onPointerMove={onOverlayMove}
      onPointerEnter={showCursor}
      onPointerLeave={hideCursor}
      onDoubleClick={onOverlayDoubleClick}
    >
      <div
        ref={cursorRef}
        className="stamp-cursor"
        style={{ width: cursorPx, height: cursorPx, opacity: 0 }}
      />
      <svg className="stamp-svg">
        {stamp.map((stroke, i) => {
          // a stroke actively being EXTENDED (continuation drag in
          // progress — see `draft`) shows just its destination outline,
          // same as everything else while the mouse is held; the source
          // ring/line/handles reappear once that drag commits.
          const draftActiveHere = draft && !draft.isNew && draft.index === i;
          const isSel = i === selectedStroke && !draftActiveHere;
          const rPx = stroke.radius * view.k;
          // ring/halo thickness scale down for a small brush radius, capped
          // for a large one — a fixed pixel width made a thin brush (e.g.
          // tracing a pole/wire) look almost solid rather than hollow.
          const ringW = Math.max(1.25, Math.min(2.25, rPx * 0.05));
          // a plain white outline all but vanishes against a bright sky —
          // a light cyan reads clearly against both light and dark content;
          // Heal strokes get green instead, so Clone vs Heal is visible at a glance
          const dstColor = isSel ? "#f3c34f" : outlineFor(stroke.mode);
          const anchorLocal = imageToLocal(stroke.points[0].x, stroke.points[0].y);
          const srcAnchorLocal = isSel ? imageToLocal(stroke.points[0].x + stroke.dx, stroke.points[0].y + stroke.dy) : null;
          return (
            <g key={i}>
              {strokeRing(`stamp-dst-${i}`, stroke, 0, 0, rPx, ringW, dstColor)}
              {isSel && stroke.mode !== "heal" && stroke.mode !== "remove" && (
                <>
                  {strokeRing(`stamp-src-${i}`, stroke, stroke.dx, stroke.dy, rPx, ringW, "#f3c34f")}
                  <line
                    x1={anchorLocal.left} y1={anchorLocal.top}
                    x2={srcAnchorLocal.left} y2={srcAnchorLocal.top}
                    stroke="rgba(243,195,79,.85)" strokeWidth={1.5}
                  />
                </>
              )}
            </g>
          );
        })}
        {draft && draft.points.length > 0 && (() => {
          const rPx = draft.radius * view.k;
          const ringW = Math.max(1.25, Math.min(2.25, rPx * 0.05));
          return <g key="stamp-draft">{strokeRing("stamp-draft", draft, 0, 0, rPx, ringW, outlineFor(draft.mode))}</g>;
        })()}
      </svg>
      {stamp.map((stroke, i) => {
        if (i !== selectedStroke || (draft && draft.index === i)) return null;
        const rPx = stroke.radius * view.k;
        const anchor = stroke.points[0];
        const anchorLocal = imageToLocal(anchor.x, anchor.y);
        const src = imageToLocal(anchor.x + stroke.dx, anchor.y + stroke.dy);
        // grabbable regardless of how small the brush's own visual circle
        // is on screen — the hit target is only ever the SAME size as or
        // BIGGER than the visual ring, never smaller, so it stays honest
        // about what it does without needing its own separate outline.
        const hitR = Math.max(rPx, STAMP_SRC_HIT_MIN);
        return (
          <div key={i}>
            {/* Heal's source is automatic and Remove has none — nothing to grab */}
            {stroke.mode !== "heal" && stroke.mode !== "remove" && (
              <div
                className="stamp-hit src"
                style={{ left: src.left - hitR, top: src.top - hitR, width: hitR * 2, height: hitR * 2 }}
                onPointerDown={(e) => onHandleDown(e, i, "src")}
              />
            )}
            <div
              className="stamp-handle"
              style={{ left: anchorLocal.left + rPx * Math.SQRT1_2 - 5, top: anchorLocal.top - rPx * Math.SQRT1_2 - 5 }}
              onPointerDown={(e) => onHandleDown(e, i, "resize")}
            />
          </div>
        );
      })}
    </div>
  );
}

/* ============================================================
   White Balance Selector overlay (Lightroom's "W" eyedropper) — shown
   over the photo while picking. A click samples the ORIGINAL pixels (the
   cached proxy, editPixelsRef — the sliders are absolute, so the sample
   must be the input, not the already-balanced preview) averaged over a
   small square in linear light, and hands it to onPick. Space = hand
   tool, Esc (Editor's key handler) cancels.
   ============================================================ */
const WB_SAMPLE_RADIUS = 2; // proxy px each side → a 5×5 average, steadier than one noisy pixel

function WBPickOverlay({ view, iw, ih, stageRef, editPixelsRef, spaceRef, onPick, toast }) {
  const onDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (spaceRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const b = stageRef.current.getBoundingClientRect();
    const [ux, uy] = irot(e.clientX - b.left - view.icx, e.clientY - b.top - view.icy, rad(view.theta));
    const x = ux / view.k + iw / 2, y = uy / view.k + ih / 2;
    if (x < 0 || y < 0 || x >= iw || y >= ih) return;
    const px = editPixelsRef.current;
    if (!px) { toast("Still loading the photo — try again in a moment"); return; }
    const cx = Math.round(x * px.scale), cy = Math.round(y * px.scale);
    const lin = [0, 0, 0];
    let n = 0;
    for (let j = -WB_SAMPLE_RADIUS; j <= WB_SAMPLE_RADIUS; j++) {
      for (let i = -WB_SAMPLE_RADIUS; i <= WB_SAMPLE_RADIUS; i++) {
        const sx = cx + i, sy = cy + j;
        if (sx < 0 || sy < 0 || sx >= px.width || sy >= px.height) continue;
        const o = (sy * px.width + sx) * 4;
        for (let c = 0; c < 3; c++) {
          const v = px.data[o + c] / 255;
          lin[c] += v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        }
        n++;
      }
    }
    if (!n) return;
    // back to an sRGB byte triple (what neutralizeWhiteBalance expects)
    const rgb = lin.map((v) => {
      const l = v / n;
      return 255 * (l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055);
    });
    onPick(rgb);
  };
  return <div className="wbpick-overlay" onPointerDown={onDown} />;
}

/* ============================================================
   Red-eye overlay — rendered only in mode === "redeye". Drag a box
   around an eye (or just click on it: a default-sized box is used) and
   electron/redEyeTool.mjs's detectRedEye() finds the pupil inside it on
   Editor's cached proxy buffer (editPixelsRef — same one StampOverlay
   reads); the fitted ellipse is stored in original-image px. Click an
   existing correction to select it (Size/Darken then edit it, Delete
   removes it), double-click to remove. Space = hand tool, same as Stamp.
   ============================================================ */
const REDEYE_CLICK_BOX = 0.05;   // click without a drag: box side as a fraction of the image's short edge
const REDEYE_DRAG_MIN_PX = 4;    // screen px of movement before a press counts as a box drag
const REDEYE_OUTLINE_STEPS = 48;

function RedEyeOverlay({ redeye, setRedEye, selectedEye, setSelectedEye, snapshot, view, rect, iw, ih, stageRef, toast, editPixelsRef, spaceRef, newSize, newDarken }) {
  const [box, setBox] = useState(null); // in-progress drag, image px { x0, y0, x1, y1 }
  const [hoverCursor, setHoverCursor] = useState("crosshair");

  // the current view, not the pointerdown render's (see StampOverlay's)
  const viewRef = useRef(view);
  viewRef.current = view;
  // a box drag in progress: re-run with its last pointer event when a
  // wheel zoom changes the view, so the box corner stays under the pointer
  const boxDragRef = useRef(null);
  useLayoutEffect(() => {
    const d = boxDragRef.current;
    if (d) d.move(d.ev);
  }, [view]);
  const screenToImage = useCallback((clientX, clientY) => {
    const v = viewRef.current;
    const b = stageRef.current.getBoundingClientRect();
    const [ux, uy] = irot(clientX - b.left - v.icx, clientY - b.top - v.icy, rad(v.theta));
    return { x: ux / v.k + iw / 2, y: uy / v.k + ih / 2 };
  }, [iw, ih, stageRef]);
  const imageToLocal = useCallback((x, y) => {
    const [ox, oy] = rot(x - iw / 2, y - ih / 2, rad(view.theta));
    return { left: view.icx + ox * view.k - rect.x, top: view.icy + oy * view.k - rect.y };
  }, [view, iw, ih, rect]);

  // normalized Mahalanobis radius u for point p relative to ellipse e (u = 1 at outline)
  const eyeDist = (e, p) => {
    const sx = e.sx * e.size, sy = e.sy * e.size;
    const dx = (p.x - e.x) / sx, dy = (p.y - e.y) / sy;
    return Math.sqrt((dx * dx - 2 * e.rho * dx * dy + dy * dy) / (1 - e.rho * e.rho)) / 2;
  };

  // hit test: returns { idx, part: "move" | "resize" } or null
  const hitEyeDetail = (p) => {
    const k = viewRef.current?.k || 1;
    for (let i = redeye.length - 1; i >= 0; i--) {
      const e = redeye[i];
      const u = eyeDist(e, p);
      // screen-space ring thickness (~7 px) so small pupils are still easy to resize
      const avgScreenR = Math.max(8, 2 * Math.sqrt(e.sx * e.sy) * e.size * k);
      const rimBand = Math.min(0.35, 7 / avgScreenR);
      if (Math.abs(u - 1) <= rimBand) return { idx: i, part: "resize" };
      if (u < 1 - rimBand) return { idx: i, part: "move" };
    }
    return null;
  };
  const hitEye = (p) => {
    const h = hitEyeDetail(p);
    return h ? h.idx : -1;
  };

  const addFromBox = (b) => {
    const px = editPixelsRef.current;
    if (!px) { toast("Still loading the photo — try again in a moment"); return; }
    const s = px.scale;
    const found = detectRedEye(px.data, px.width, px.height, 4, { x0: b.x0 * s, y0: b.y0 * s, x1: b.x1 * s, y1: b.y1 * s });
    if (!found) { toast("No red eye found there — drag a box around the whole eye"); return; }
    snapshot();
    setSelectedEye(redeye.length);
    setRedEye((prev) => [...prev, { x: found.x / s, y: found.y / s, sx: found.sx / s, sy: found.sy / s, rho: found.rho, size: newSize, darken: newDarken }]);
  };

  const onHover = (e) => {
    if (spaceRef.current) { setHoverCursor("grab"); return; }
    const h = hitEyeDetail(screenToImage(e.clientX, e.clientY));
    setHoverCursor(!h ? "crosshair" : h.part === "resize" ? "nesw-resize" : "move");
  };

  const onDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (spaceRef.current) return; // hand tool: let it bubble to .stage's own pan-drag
    e.preventDefault();
    e.stopPropagation();
    const p0 = screenToImage(e.clientX, e.clientY);
    const hit = hitEyeDetail(p0);
    if (hit) {
      const { idx, part } = hit;
      setSelectedEye(idx);
      const orig = redeye[idx];
      const sx0 = e.clientX, sy0 = e.clientY;
      let dragging = false;
      const move = (ev) => {
        if (!dragging && Math.hypot(ev.clientX - sx0, ev.clientY - sy0) < REDEYE_DRAG_MIN_PX) return;
        if (!dragging) { dragging = true; snapshot(); }
        const p = screenToImage(ev.clientX, ev.clientY);
        if (part === "move") {
          const nx = clamp(orig.x + (p.x - p0.x), 0, iw);
          const ny = clamp(orig.y + (p.y - p0.y), 0, ih);
          setRedEye((prev) => prev.map((item, i) => (i === idx ? { ...item, x: nx, y: ny } : item)));
        } else {
          // resize: compute Mahalanobis distance at unit size=1
          const dx = (p.x - orig.x) / orig.sx, dy = (p.y - orig.y) / orig.sy;
          const u1 = Math.sqrt((dx * dx - 2 * orig.rho * dx * dy + dy * dy) / (1 - orig.rho * orig.rho)) / 2;
          const nsize = clamp(Math.round(u1 * 100) / 100, 0.35, 2.5);
          setRedEye((prev) => prev.map((item, i) => (i === idx ? { ...item, size: nsize } : item)));
        }
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      return;
    }
    setSelectedEye(null);
    const sx0 = e.clientX, sy0 = e.clientY;
    let dragging = false;
    const move = (ev) => {
      if (!dragging && Math.hypot(ev.clientX - sx0, ev.clientY - sy0) < REDEYE_DRAG_MIN_PX) return;
      dragging = true;
      boxDragRef.current = { move, ev };
      const p = screenToImage(ev.clientX, ev.clientY);
      setBox({ x0: p0.x, y0: p0.y, x1: p.x, y1: p.y });
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      boxDragRef.current = null;
      setBox(null);
      if (dragging) {
        const p = screenToImage(ev.clientX, ev.clientY);
        addFromBox({ x0: Math.min(p0.x, p.x), y0: Math.min(p0.y, p.y), x1: Math.max(p0.x, p.x), y1: Math.max(p0.y, p.y) });
      } else {
        const h = (Math.min(iw, ih) * REDEYE_CLICK_BOX) / 2;
        addFromBox({ x0: p0.x - h, y0: p0.y - h, x1: p0.x + h, y1: p0.y + h });
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const onDouble = (e) => {
    const hit = hitEye(screenToImage(e.clientX, e.clientY));
    if (hit === -1) return;
    e.stopPropagation(); // not a zoom-to-fit
    snapshot();
    setRedEye((prev) => prev.filter((_, i) => i !== hit));
    setSelectedEye(null);
  };

  // ellipse outline: center + 2·size·L·(cos t, sin t), L = Cholesky factor
  // of the stored covariance — so a tilted pupil draws tilted, and the
  // image→screen mapping (incl. view rotation) is applied per point
  const outline = (e) => {
    const r = 2 * e.size;
    const l11 = e.sx, l21 = e.rho * e.sy, l22 = e.sy * Math.sqrt(1 - e.rho * e.rho);
    const pts = [];
    for (let k = 0; k < REDEYE_OUTLINE_STEPS; k++) {
      const t = (k / REDEYE_OUTLINE_STEPS) * Math.PI * 2;
      const c = Math.cos(t), s = Math.sin(t);
      const q = imageToLocal(e.x + r * l11 * c, e.y + r * (l21 * c + l22 * s));
      pts.push(`${q.left},${q.top}`);
    }
    return pts.join(" ");
  };

  let boxEl = null;
  if (box) {
    const corners = [[box.x0, box.y0], [box.x1, box.y0], [box.x1, box.y1], [box.x0, box.y1]].map(([x, y]) => imageToLocal(x, y));
    boxEl = <polygon points={corners.map((q) => `${q.left},${q.top}`).join(" ")} fill="none" stroke="#fff" strokeWidth="1.2" strokeDasharray="4 3" />;
  }

  return (
    <div className="redeye-overlay" style={{ cursor: hoverCursor }} onPointerMove={onHover} onPointerDown={onDown} onDoubleClick={onDouble}>
      <svg className="stamp-svg">
        {redeye.map((e, i) => (
          <g key={i}>
            <polygon points={outline(e)} fill="none" stroke="rgba(0,0,0,.55)" strokeWidth="3" />
            <polygon points={outline(e)} fill="none" stroke={i === selectedEye ? "var(--accent)" : "#fff"} strokeWidth="1.4" />
          </g>
        ))}
        {boxEl}
      </svg>
    </div>
  );
}

export {
  CLONE_OUTLINE, HEAL_OUTLINE, REMOVE_OUTLINE, STAMP_MODES, STAMP_MODE_LABEL,
  outlineFor, StampOverlay, WBPickOverlay, RedEyeOverlay,
};
