import { useState, useRef, useEffect, useCallback } from "react";
import {
  defaultMaskAdjust, isDefaultMaskAdjust,
} from "../../electron/maskTool.mjs";
import { clamp, rad, rot, irot, uid } from "../utils/photoUtils.js";
import { I, Tip, RangeTrack, fmtSigned } from "../components/ui.jsx";

const IS_MAC = (typeof window !== "undefined" && window.meridian?.platform === "darwin")
  || (typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent));

const MASK_ICONS = {
  linear: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <rect x="3" y="4" width="18" height="16" rx="2.5" opacity=".45"/>
      <line x1="3" y1="10" x2="21" y2="10"/>
      <line x1="3" y1="14" x2="21" y2="14" strokeDasharray="2 2"/>
      <circle cx="12" cy="10" r="2" fill="currentColor" stroke="none"/>
    </svg>
  ),
  radial: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
      <ellipse cx="12" cy="12" rx="8.5" ry="6"/>
      <ellipse cx="12" cy="12" rx="4.8" ry="3.3" strokeDasharray="2 2" opacity=".7"/>
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/>
    </svg>
  ),
  brush: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.06 11.9l8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08"/>
      <path d="M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z"/>
    </svg>
  ),
};

const MASK_TYPE_LABEL = {
  linear: "Linear Gradient",
  radial: "Radial Gradient",
  brush: "Brush",
};

const MASK_SLIDERS = [
  { key: "exposure", label: "Exposure" },
  { key: "contrast", label: "Contrast" },
  { key: "highlights", label: "Highlights" },
  { key: "shadows", label: "Shadows" },
  { key: "whites", label: "Whites" },
  { key: "blacks", label: "Blacks" },
  { key: "temp", label: "Temperature", grad: "linear-gradient(90deg,#4f8fd9,#e8b23d)" },
  { key: "tint", label: "Tint", grad: "linear-gradient(90deg,#43b16a,#d6519b)" },
  { key: "saturation", label: "Saturation" },
  { key: "clarity", label: "Clarity" },
  { key: "dehaze", label: "Dehaze" },
];

function makeNewMask(type, existing) {
  const n = existing.filter((m) => m.type === type).length + 1;
  const baseName = `${MASK_TYPE_LABEL[type]} ${n}`;
  if (type === "linear") {
    return {
      id: uid(),
      name: baseName,
      type: "linear",
      invert: false,
      enabled: true,
      geom: { x0: 0.5, y0: 0.0, x1: 0.5, y1: 0.45 },
      adjust: defaultMaskAdjust(),
    };
  }
  if (type === "radial") {
    return {
      id: uid(),
      name: baseName,
      type: "radial",
      invert: false,
      enabled: true,
      geom: { cx: 0.5, cy: 0.5, rx: 0.24, ry: 0.24, angle: 0, feather: 0.5 },
      adjust: defaultMaskAdjust(),
    };
  }
  return {
    id: uid(),
    name: baseName,
    type: "brush",
    invert: false,
    enabled: true,
    geom: { strokes: [] },
    adjust: defaultMaskAdjust(),
  };
}

function MaskOverlay({
  masks, activeMaskId, maskTool, setMasks, setActiveMaskId, setMaskTool,
  setTempOverlay, view, stage, iw, ih, stageRef, spaceRef, spaceHeld, brush,
  snapshot, draft, setDraft, showOverlay,
}) {
  const [hoverPos, setHoverPos] = useState(null); // { x, y } in .stage coords
  const [altHeld, setAltHeld] = useState(false);
  const masksRef = useRef(masks);
  masksRef.current = masks;
  const activeIdRef = useRef(activeMaskId);
  activeIdRef.current = activeMaskId;
  const viewRef = useRef(view);
  viewRef.current = view;
  const rafRef = useRef(0);
  const cleanupDragRef = useRef(null);

  const attachDrag = (move, onEnd) => {
    if (cleanupDragRef.current) cleanupDragRef.current();
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0; }
      cleanupDragRef.current = null;
    };
    const finish = (ev) => {
      cleanup();
      onEnd(ev);
    };
    cleanupDragRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish, { once: true });
    window.addEventListener("pointercancel", finish, { once: true });
  };

  useEffect(() => {
    const down = (e) => { if (e.key === "Alt") setAltHeld(true); };
    const up = (e) => { if (e.key === "Alt") setAltHeld(false); };
    const blur = () => setAltHeld(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
      if (cleanupDragRef.current) cleanupDragRef.current();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const uvToLocal = useCallback((u, v) => {
    const vw = viewRef.current;
    if (!vw) return { x: 0, y: 0 };
    const [ox, oy] = rot((u - 0.5) * iw * vw.k, (v - 0.5) * ih * vw.k, rad(vw.theta));
    return { x: vw.icx + ox, y: vw.icy + oy };
  }, [iw, ih]);

  const screenToUv = useCallback((clientX, clientY) => {
    const el = stageRef.current;
    const vw = viewRef.current;
    if (!el || !vw || !iw || !ih) return [0.5, 0.5];
    const b = el.getBoundingClientRect();
    const sx = clientX - b.left, sy = clientY - b.top;
    const [ux, uy] = irot(sx - vw.icx, sy - vw.icy, rad(vw.theta));
    return [0.5 + ux / (iw * vw.k), 0.5 + uy / (ih * vw.k)];
  }, [stageRef, iw, ih]);

  const radialLocalToUv = (g, lx, ly) => {
    const cs = Math.cos(g.angle || 0), sn = Math.sin(g.angle || 0);
    const dx = lx * cs - ly * sn;
    const dy = lx * sn + ly * cs;
    return [g.cx + dx / iw, g.cy + dy / ih];
  };

  const uvDeltaToRadialLocal = (g, du, dv) => {
    const dx = du * iw, dy = dv * ih;
    const cs = Math.cos(g.angle || 0), sn = Math.sin(g.angle || 0);
    return [dx * cs + dy * sn, -dx * sn + dy * cs];
  };

  const activeMask = masks.find((m) => m.id === activeMaskId) || null;
  const effBrushMode = altHeld ? (brush.mode === "erase" ? "add" : "erase") : brush.mode;

  const scheduleUpdate = (fn) => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      fn();
    });
  };

  const startLinearDrag = (mask, part) => (e) => {
    if (e.button !== 0 || spaceRef.current) return;
    e.preventDefault(); e.stopPropagation();
    setActiveMaskId(mask.id);
    setMaskTool("linear");
    const [u0, v0] = screenToUv(e.clientX, e.clientY);
    const g0 = { ...mask.geom };
    let moved = false;
    const move = (ev) => {
      const [u, v] = screenToUv(ev.clientX, ev.clientY);
      const du = u - u0, dv = v - v0;
      if (!moved && Math.hypot(du * iw * viewRef.current.k, dv * ih * viewRef.current.k) < 2) return;
      if (!moved) {
        moved = true;
        snapshot("Move Linear Gradient");
        setTempOverlay(mask.id);
      }
      scheduleUpdate(() => {
        setMasks((prev) => prev.map((m) => {
          if (m.id !== mask.id) return m;
          if (part === "move") {
            return { ...m, geom: { x0: g0.x0 + du, y0: g0.y0 + dv, x1: g0.x1 + du, y1: g0.y1 + dv } };
          }
          if (part === "p0") {
            return { ...m, geom: { ...g0, x0: g0.x0 + du, y0: g0.y0 + dv } };
          }
          return { ...m, geom: { ...g0, x1: g0.x1 + du, y1: g0.y1 + dv } };
        }));
      });
    };
    attachDrag(move, () => {
      setTempOverlay(null);
    });
  };

  const startRadialDrag = (mask, part) => (e) => {
    if (e.button !== 0 || spaceRef.current) return;
    e.preventDefault(); e.stopPropagation();
    setActiveMaskId(mask.id);
    setMaskTool("radial");
    const [u0, v0] = screenToUv(e.clientX, e.clientY);
    const g0 = { ...mask.geom };
    let moved = false;
    const move = (ev) => {
      const [u, v] = screenToUv(ev.clientX, ev.clientY);
      const du = u - u0, dv = v - v0;
      if (!moved && Math.hypot(du * iw * viewRef.current.k, dv * ih * viewRef.current.k) < 2) return;
      if (!moved) {
        moved = true;
        snapshot("Edit Radial Mask");
        setTempOverlay(mask.id);
      }
      scheduleUpdate(() => {
        setMasks((prev) => prev.map((m) => {
          if (m.id !== mask.id) return m;
          if (part === "move") {
            return { ...m, geom: { ...g0, cx: g0.cx + du, cy: g0.cy + dv } };
          }
          if (part === "rotate") {
            const dx = (u - g0.cx) * iw, dy = (v - g0.cy) * ih;
            const angle = Math.atan2(dy, dx) + Math.PI / 2;
            return { ...m, geom: { ...g0, angle } };
          }
          const [lx, ly] = uvDeltaToRadialLocal(g0, u - g0.cx, v - g0.cy);
          if (part === "feather") {
            const erx = Math.max(1e-3, g0.rx * iw);
            const ery = Math.max(1e-3, g0.ry * ih);
            const d = Math.hypot(lx / erx, ly / ery);
            return { ...m, geom: { ...g0, feather: clamp(d - 1, 0, 1) } };
          }
          let rx = g0.rx, ry = g0.ry;
          if (part === "e" || part === "w") {
            rx = Math.max(0.01, Math.abs(lx) / iw);
            if (ev.shiftKey) ry = (rx * iw) / ih;
          } else {
            ry = Math.max(0.01, Math.abs(ly) / ih);
            if (ev.shiftKey) rx = (ry * ih) / iw;
          }
          return { ...m, geom: { ...g0, rx, ry } };
        }));
      });
    };
    attachDrag(move, () => {
      setTempOverlay(null);
    });
  };

  const startBrushDrag = (mask) => (e) => {
    if (e.button !== 0 || spaceRef.current) return;
    e.preventDefault(); e.stopPropagation();
    setActiveMaskId(mask.id);
    setMaskTool("brush");
    const [u0, v0] = screenToUv(e.clientX, e.clientY);
    const origStrokes = mask.geom?.strokes || [];
    if (!origStrokes.length) return;
    let moved = false;
    const move = (ev) => {
      const [u, v] = screenToUv(ev.clientX, ev.clientY);
      const du = u - u0, dv = v - v0;
      if (!moved && Math.hypot(du * iw * viewRef.current.k, dv * ih * viewRef.current.k) < 2) return;
      if (!moved) {
        moved = true;
        snapshot("Move Brush Mask");
        setTempOverlay(mask.id);
      }
      scheduleUpdate(() => {
        setMasks((prev) => prev.map((m) => (
          m.id === mask.id
            ? {
                ...m,
                geom: {
                  strokes: origStrokes.map((s) => ({
                    ...s,
                    points: s.points.map(([px, py]) => [px + du, py + dv]),
                  })),
                },
              }
            : m
        )));
      });
    };
    attachDrag(move, () => {
      setTempOverlay(null);
    });
  };

  const onCanvasDown = (e) => {
    if (e.button !== 0 || spaceRef.current) return;
    e.preventDefault(); e.stopPropagation();
    const [u0, v0] = screenToUv(e.clientX, e.clientY);

    if (maskTool === "brush") {
      let target = masksRef.current.find((m) => m.id === activeIdRef.current && m.type === "brush") || null;
      const modeNow = effBrushMode;
      const pts = [[clamp(u0, -0.05, 1.05), clamp(v0, -0.05, 1.05)]];
      const strokeDraft = {
        maskId: target ? target.id : null,
        mode: modeNow,
        size: brush.size,
        feather: brush.feather,
        flow: brush.flow,
        density: brush.density,
        points: pts,
      };
      const isNew = !target;
      const targetId = target ? target.id : null;
      setDraft(strokeDraft);
      if (targetId) setTempOverlay(targetId);

      const minDist = Math.max(0.002, brush.size * 0.14);
      const move = (ev) => {
        const [u, v] = screenToUv(ev.clientX, ev.clientY);
        const last = pts[pts.length - 1];
        if (Math.hypot(u - last[0], v - last[1]) < minDist) return;
        pts.push([clamp(u, -0.05, 1.05), clamp(v, -0.05, 1.05)]);
        setDraft({ ...strokeDraft, points: pts.slice() });
      };
      attachDrag(move, () => {
        const finalStroke = {
          mode: strokeDraft.mode,
          size: strokeDraft.size,
          feather: strokeDraft.feather,
          flow: strokeDraft.flow,
          density: strokeDraft.density,
          points: pts.slice(),
        };
        if (isNew) {
          const fresh = makeNewMask("brush", masksRef.current);
          fresh.geom = { strokes: [finalStroke] };
          snapshot("Add Brush Mask");
          setMasks((prev) => [...prev, fresh]);
          setActiveMaskId(fresh.id);
        } else {
          snapshot(finalStroke.mode === "erase" ? "Mask Erase Stroke" : "Mask Brush Stroke");
          setMasks((prev) => prev.map((m) => (
            m.id === targetId
              ? { ...m, geom: { strokes: [...(m.geom?.strokes || []), finalStroke] } }
              : m
          )));
        }
        setDraft(null);
        setTempOverlay(null);
      });
      return;
    }

    // Drag on empty canvas to create a new Linear or Radial gradient mask
    let created = null;
    const sx0 = e.clientX, sy0 = e.clientY;
    const move = (ev) => {
      const [u, v] = screenToUv(ev.clientX, ev.clientY);
      if (!created) {
        if (Math.hypot(ev.clientX - sx0, ev.clientY - sy0) < 4) return;
        created = makeNewMask(maskTool, masksRef.current);
        if (maskTool === "linear") {
          created.geom = { x0: u0, y0: v0, x1: u, y1: v };
          snapshot("Add Linear Gradient");
        } else {
          const rx = Math.max(0.01, Math.abs(u - u0));
          const ry = ev.shiftKey ? (rx * iw) / ih : Math.max(0.01, Math.abs(v - v0));
          created.geom = { cx: u0, cy: v0, rx, ry, angle: 0, feather: 0.5 };
          snapshot("Add Radial Gradient");
        }
        const id = created.id;
        setMasks((prev) => [...prev, created]);
        setActiveMaskId(id);
        setTempOverlay(id);
        return;
      }
      const id = created.id;
      scheduleUpdate(() => {
        setMasks((prev) => prev.map((m) => {
          if (m.id !== id) return m;
          if (m.type === "linear") {
            return { ...m, geom: { x0: u0, y0: v0, x1: u, y1: v } };
          }
          const rx = Math.max(0.01, Math.abs(u - u0));
          const ry = ev.shiftKey ? (rx * iw) / ih : Math.max(0.01, Math.abs(v - v0));
          return { ...m, geom: { ...m.geom, cx: u0, cy: v0, rx, ry } };
        }));
      });
    };
    attachDrag(move, () => {
      setTempOverlay(null);
    });
  };

  const onHoverMove = (e) => {
    const el = stageRef.current;
    if (!el) return;
    const b = el.getBoundingClientRect();
    setHoverPos({ x: e.clientX - b.left, y: e.clientY - b.top });
  };

  const renderLinearGuides = (mask) => {
    const p0 = uvToLocal(mask.geom.x0, mask.geom.y0);
    const p1 = uvToLocal(mask.geom.x1, mask.geom.y1);
    const pm = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
    const dx = p1.x - p0.x, dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * 2400, ny = (dx / len) * 2400;
    return (
      <g key={mask.id} className="mask-guide">
        <line x1={p0.x - nx} y1={p0.y - ny} x2={p0.x + nx} y2={p0.y + ny} className="mask-line" />
        <line x1={pm.x - nx} y1={pm.y - ny} x2={pm.x + nx} y2={pm.y + ny} className="mask-line mid" />
        <line x1={p1.x - nx} y1={p1.y - ny} x2={p1.x + nx} y2={p1.y + ny} className="mask-line dash" />
        <circle cx={p0.x} cy={p0.y} r="5.5" className="mask-handle-svg" onPointerDown={startLinearDrag(mask, "p0")} />
        <circle cx={p1.x} cy={p1.y} r="5.5" className="mask-handle-svg" onPointerDown={startLinearDrag(mask, "p1")} />
      </g>
    );
  };

  const renderRadialGuides = (mask) => {
    const g = mask.geom;
    const c = uvToLocal(g.cx, g.cy);
    const rxPx = g.rx * iw * view.k;
    const ryPx = g.ry * ih * view.k;
    const f = clamp(g.feather ?? 0.5, 0, 1);
    const rOut = 1 + f;
    const deg = view.theta + ((g.angle || 0) * 180) / Math.PI;

    const ptLocal = (lx, ly) => {
      const [u, v] = radialLocalToUv(g, lx, ly);
      return uvToLocal(u, v);
    };
    const erx = g.rx * iw, ery = g.ry * ih;
    const pE = ptLocal(erx, 0), pW = ptLocal(-erx, 0);
    const pN = ptLocal(0, -ery), pS = ptLocal(0, ery);
    const pRotBase = ptLocal(0, -ery * rOut);
    const pRot = ptLocal(0, -ery * rOut - 22 / Math.max(0.001, view.k));
    const pFeath = ptLocal(erx * rOut * 0.7071, -ery * rOut * 0.7071);

    return (
      <g key={mask.id} className="mask-guide">
        {f > 0.01 && (
          <ellipse
            cx={c.x} cy={c.y} rx={Math.max(1, rxPx * rOut)} ry={Math.max(1, ryPx * rOut)}
            transform={`rotate(${deg} ${c.x} ${c.y})`}
            className="mask-line dash"
          />
        )}
        <ellipse
          cx={c.x} cy={c.y} rx={Math.max(1, rxPx)} ry={Math.max(1, ryPx)}
          transform={`rotate(${deg} ${c.x} ${c.y})`}
          className="mask-line"
        />
        <line x1={pRotBase.x} y1={pRotBase.y} x2={pRot.x} y2={pRot.y} className="mask-line thin" />
        <circle cx={pRot.x} cy={pRot.y} r="5" className="mask-handle-svg rot" onPointerDown={startRadialDrag(mask, "rotate")} />
        <circle cx={pE.x} cy={pE.y} r="5" className="mask-handle-svg" onPointerDown={startRadialDrag(mask, "e")} />
        <circle cx={pW.x} cy={pW.y} r="5" className="mask-handle-svg" onPointerDown={startRadialDrag(mask, "w")} />
        <circle cx={pN.x} cy={pN.y} r="5" className="mask-handle-svg" onPointerDown={startRadialDrag(mask, "n")} />
        <circle cx={pS.x} cy={pS.y} r="5" className="mask-handle-svg" onPointerDown={startRadialDrag(mask, "s")} />
        <circle cx={pFeath.x} cy={pFeath.y} r="5" className="mask-handle-svg feather" onPointerDown={startRadialDrag(mask, "feather")} />
      </g>
    );
  };

  const renderDraftBrush = () => {
    if (!draft || !draft.points?.length) return null;
    const ptsStr = draft.points.map(([u, v]) => {
      const p = uvToLocal(u, v);
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    }).join(" ");
    const rCore = Math.max(2, draft.size * Math.min(iw, ih) * view.k);
    const rPx = rCore * (1 + 0.5 * clamp(draft.feather ?? 0.5, 0, 1));
    const isErase = draft.mode === "erase";
    const alpha = clamp(draft.density * (0.28 + 0.35 * draft.flow), 0.18, 0.62);
    if (draft.points.length === 1) {
      const p = uvToLocal(draft.points[0][0], draft.points[0][1]);
      return (
        <circle
          cx={p.x} cy={p.y} r={rPx}
          fill={isErase ? "rgba(255,255,255,.22)" : `rgba(235,56,56,${alpha})`}
          stroke={isErase ? "rgba(255,255,255,.7)" : "none"}
          strokeDasharray={isErase ? "3 3" : undefined}
          pointerEvents="none"
        />
      );
    }
    return (
      <polyline
        points={ptsStr}
        fill="none"
        stroke={isErase ? "rgba(255,255,255,.55)" : `rgba(235,56,56,${alpha})`}
        strokeWidth={rPx * 2}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={isErase ? "6 6" : undefined}
        pointerEvents="none"
      />
    );
  };

  // Outward feather (Lightroom convention): solid inner circle = Size,
  // outer dashed ring extends outward to Size * (1 + Feather).
  const brushCoreR = brush.size * Math.min(iw, ih) * view.k;
  const brushFeatherR = brushCoreR * (1 + clamp(brush.feather, 0, 1));

  return (
    <div
      className={`mask-overlay ${spaceHeld ? "pan" : maskTool === "brush" ? "brush" : "cross"}`}
      onPointerDown={onCanvasDown}
      onPointerMove={onHoverMove}
      onPointerLeave={() => setHoverPos(null)}
      onDoubleClick={(e) => { if (!spaceRef.current) { e.preventDefault(); e.stopPropagation(); } }}
    >
      <svg className="mask-svg" width={stage?.w || 0} height={stage?.h || 0}>
        {activeMask && activeMask.type === "linear" && renderLinearGuides(activeMask)}
        {activeMask && activeMask.type === "radial" && renderRadialGuides(activeMask)}
        {renderDraftBrush()}
        {maskTool === "brush" && hoverPos && !spaceHeld && !spaceRef.current && (
          <g pointerEvents="none">
            {brush.feather > 0.01 && (
              <circle cx={hoverPos.x} cy={hoverPos.y} r={Math.max(2, brushFeatherR)} className="mask-cursor-feather" />
            )}
            <circle cx={hoverPos.x} cy={hoverPos.y} r={Math.max(2, brushCoreR)} className="mask-cursor-core" />
            <text
              x={hoverPos.x} y={hoverPos.y + 4}
              textAnchor="middle"
              className="mask-cursor-sign"
            >
              {effBrushMode === "erase" ? "−" : "+"}
            </text>
          </g>
        )}
      </svg>

      {masks.map((m) => {
        if (m.type === "brush") {
          const first = m.geom?.strokes?.[0]?.points?.[0];
          if (!first) return null;
          const p = uvToLocal(first[0], first[1]);
          const isAct = m.id === activeMaskId;
          return (
            <button
              key={m.id}
              type="button"
              className={`mask-pin ${isAct ? "active" : ""} ${m.enabled === false ? "off" : ""} ${showOverlay && isAct ? "ov" : ""}`}
              style={{ left: p.x, top: p.y }}
              onPointerDown={startBrushDrag(m)}
              aria-label={m.name}
            />
          );
        }
        const cx = m.type === "linear" ? (m.geom.x0 + m.geom.x1) / 2 : m.geom.cx;
        const cy = m.type === "linear" ? (m.geom.y0 + m.geom.y1) / 2 : m.geom.cy;
        const p = uvToLocal(cx, cy);
        const isAct = m.id === activeMaskId;
        return (
          <button
            key={m.id}
            type="button"
            className={`mask-pin ${isAct ? "active" : ""} ${m.enabled === false ? "off" : ""} ${showOverlay && isAct ? "ov" : ""}`}
            style={{ left: p.x, top: p.y }}
            onPointerDown={m.type === "linear" ? startLinearDrag(m, "move") : startRadialDrag(m, "move")}
            aria-label={m.name}
          />
        );
      })}
    </div>
  );
}

function MaskPanel({
  masks, activeMaskId, onSelectMask, maskTool, onPickTool, onAddMask,
  onUpdateMask, onReorderMasks, onDeleteMask, onInvertMask, onToggleMask, onResetMaskAdjust,
  showOverlay, onToggleOverlay, brush, setBrush, onSliderStart, onDone,
}) {
  const [dragId, setDragId] = useState(null);
  const [dropInfo, setDropInfo] = useState(null); // { id, pos: 'before' | 'after' }
  const activeMask = masks.find((m) => m.id === activeMaskId) || null;
  const hasAdjChanges = activeMask && !isDefaultMaskAdjust(activeMask.adjust);
  // Display top-to-bottom by priority: top item renders LAST (highest priority)
  const orderedMasks = [...masks].reverse();

  const setAdj = (key, v) => {
    if (!activeMask) return;
    onUpdateMask(activeMask.id, (m) => ({
      ...m,
      adjust: { ...(m.adjust || defaultMaskAdjust()), [key]: v },
    }));
  };

  const commitDrop = (fromId, toId, pos) => {
    if (!fromId || !toId || fromId === toId || !onReorderMasks) return;
    const ui = [...masks].reverse();
    const fromIdx = ui.findIndex((m) => m.id === fromId);
    if (fromIdx < 0) return;
    const [moved] = ui.splice(fromIdx, 1);
    const toIdx = ui.findIndex((m) => m.id === toId);
    if (toIdx < 0) return;
    ui.splice(pos === "after" ? toIdx + 1 : toIdx, 0, moved);
    const next = ui.reverse();
    if (next.some((m, i) => m.id !== masks[i]?.id)) {
      onReorderMasks(next);
    }
  };

  return (
    <div className="mask-tab" aria-label="Masking">
      <div className="mask-head">
        <span className="mask-title">Masking</span>
        <button className="hud-done" onClick={onDone}>Done</button>
      </div>

      <div className="mask-tools" role="group" aria-label="Mask tools">
        {["linear", "radial", "brush"].map((t) => (
          <button
            key={t}
            className={`mask-tool-btn ${maskTool === t ? "on" : ""}`}
            onClick={() => onPickTool(t)}
            aria-pressed={maskTool === t}
          >
            {MASK_ICONS[t]}
            <span>{t === "linear" ? "Linear" : t === "radial" ? "Radial" : "Brush"}</span>
          </button>
        ))}
      </div>

      <div className="mask-list-head">
        <span>Masks {masks.length > 0 ? `(${masks.length})` : ""}</span>
        <Tip text={`Create new ${MASK_TYPE_LABEL[maskTool]}`}>
          <button className="mask-add-btn" onClick={() => onAddMask(maskTool)}>+ New</button>
        </Tip>
      </div>

      {masks.length === 0 ? (
        <div className="mask-empty">
          {maskTool === "linear" && "Drag across the photo to add a Linear Gradient."}
          {maskTool === "radial" && "Drag on the photo to add a Radial Gradient."}
          {maskTool === "brush" && "Paint on the photo to create a Brush mask."}
        </div>
      ) : (
        <div
          className="mask-list"
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setDropInfo(null);
          }}
        >
          {orderedMasks.map((m) => {
            const isAct = m.id === activeMaskId;
            const isDrag = dragId === m.id;
            const dropCls = dropInfo && dropInfo.id === m.id && dragId !== m.id
              ? (dropInfo.pos === "before" ? "drop-before" : "drop-after")
              : "";
            return (
              <div
                key={m.id}
                draggable={orderedMasks.length > 1}
                className={`mask-row ${isAct ? "active" : ""} ${m.enabled === false ? "disabled" : ""} ${isDrag ? "dragging" : ""} ${dropCls}`}
                onClick={() => onSelectMask(m.id)}
                onDragStart={(e) => {
                  if (e.target?.closest?.("button")) { e.preventDefault(); return; }
                  setDragId(m.id);
                  e.dataTransfer.effectAllowed = "move";
                  try { e.dataTransfer.setData("text/plain", m.id); } catch {}
                }}
                onDragOver={(e) => {
                  if (!dragId || dragId === m.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const r = e.currentTarget.getBoundingClientRect();
                  const pos = e.clientY - r.top < r.height / 2 ? "before" : "after";
                  setDropInfo((cur) => (cur && cur.id === m.id && cur.pos === pos ? cur : { id: m.id, pos }));
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const fromId = dragId || e.dataTransfer.getData("text/plain");
                  const r = e.currentTarget.getBoundingClientRect();
                  const pos = e.clientY - r.top < r.height / 2 ? "before" : "after";
                  commitDrop(fromId, m.id, pos);
                  setDragId(null);
                  setDropInfo(null);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDropInfo(null);
                }}
              >
                {orderedMasks.length > 1 && (
                  <span className="mask-grip" aria-hidden="true">
                    <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor">
                      <circle cx="2" cy="2.5" r="1"/><circle cx="6" cy="2.5" r="1"/>
                      <circle cx="2" cy="6" r="1"/><circle cx="6" cy="6" r="1"/>
                      <circle cx="2" cy="9.5" r="1"/><circle cx="6" cy="9.5" r="1"/>
                    </svg>
                  </span>
                )}
                <span className="mask-row-ico">{MASK_ICONS[m.type]}</span>
                <span className="mask-row-name">{m.name}</span>
                <div className="mask-row-acts" onClick={(e) => e.stopPropagation()}>
                  <Tip text={m.enabled === false ? "Enable mask" : "Disable mask"}>
                    <button
                      className={`mask-ico-btn ${m.enabled === false ? "dim" : ""}`}
                      onClick={() => onToggleMask(m.id)}
                      aria-label={m.enabled === false ? "Enable mask" : "Disable mask"}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                        <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/>
                        <circle cx="12" cy="12" r="2.6"/>
                        {m.enabled === false && <path d="M4 4l16 16"/>}
                      </svg>
                    </button>
                  </Tip>
                  <Tip text="Invert mask (I)">
                    <button
                      className={`mask-ico-btn ${m.invert ? "inv" : ""}`}
                      onClick={() => onInvertMask(m.id)}
                      aria-label="Invert mask"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
                        <circle cx="12" cy="12" r="8"/>
                        <path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none"/>
                      </svg>
                    </button>
                  </Tip>
                  <Tip text="Delete mask (Delete)">
                    <button
                      className="mask-ico-btn del"
                      onClick={() => onDeleteMask(m.id)}
                      aria-label="Delete mask"
                    >
                      <svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>
                      </svg>
                    </button>
                  </Tip>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <button
        className={`mask-ov-btn ${showOverlay ? "on" : ""}`}
        onClick={onToggleOverlay}
        aria-pressed={showOverlay}
      >
        <i className="mask-ov-dot" />
        <span>Show Overlay</span>
        <kbd>O</kbd>
      </button>

      {activeMask?.type === "radial" && (
        <div className="mask-sec">
          <div className="mask-sec-title">Radial Feather</div>
          <div className="sl">
            <div className="sl-head">
              <span className="sl-label">Feather</span>
              <span className="sl-val">{Math.round((activeMask.geom.feather ?? 0.5) * 100)}</span>
            </div>
            <RangeTrack
              min={0} max={100} step={1} origin={0}
              value={Math.round((activeMask.geom.feather ?? 0.5) * 100)}
              onPointerDown={() => onSliderStart("Edit Radial Mask")}
              onChange={(e) => {
                const v = clamp(parseFloat(e.target.value) / 100, 0, 1);
                onUpdateMask(activeMask.id, (m) => ({ ...m, geom: { ...m.geom, feather: v } }));
              }}
            />
          </div>
        </div>
      )}

      {(maskTool === "brush" || activeMask?.type === "brush") && (
        <div className="mask-sec">
          <div className="mask-sec-head">
            <span className="mask-sec-title">Brush</span>
            <div className="mask-brush-mode">
              <button
                className={brush.mode === "add" ? "on" : ""}
                onClick={() => setBrush((b) => ({ ...b, mode: "add" }))}
              >Add</button>
              <button
                className={brush.mode === "erase" ? "on" : ""}
                onClick={() => setBrush((b) => ({ ...b, mode: "erase" }))}
              >Erase</button>
            </div>
          </div>
          {[
            { key: "size", label: "Size", min: 1, max: 35, val: Math.round(brush.size * 100), set: (v) => v / 100 },
            { key: "feather", label: "Feather", min: 0, max: 100, val: Math.round(brush.feather * 100), set: (v) => v / 100 },
            { key: "flow", label: "Flow", min: 5, max: 100, val: Math.round(brush.flow * 100), set: (v) => v / 100 },
            { key: "density", label: "Density", min: 5, max: 100, val: Math.round(brush.density * 100), set: (v) => v / 100 },
          ].map((f) => (
            <div className="sl" key={f.key}>
              <div className="sl-head">
                <span className="sl-label">{f.label}</span>
                <span className="sl-val">{f.val}</span>
              </div>
              <RangeTrack
                min={f.min} max={f.max} step={1} origin={f.min}
                value={f.val}
                onChange={(e) => setBrush((b) => ({ ...b, [f.key]: f.set(parseFloat(e.target.value)) }))}
              />
            </div>
          ))}
          <div className="mask-hint">{IS_MAC ? "Hold ⌥ Option" : "Hold Alt"} to toggle Erase · [ ] size · {"{ }"} feather</div>
        </div>
      )}

      {activeMask && (
        <div className="mask-sec mask-sl-list">
          <div className="mask-sec-head">
            <span className="mask-sec-title">Adjustments</span>
            <button
              className="ib"
              disabled={!hasAdjChanges}
              onClick={() => onResetMaskAdjust(activeMask.id)}
              aria-label="Reset mask adjustments"
              title="Reset mask adjustments"
            >
              {I.reset}
            </button>
          </div>
          {MASK_SLIDERS.map((f) => {
            const v = activeMask.adjust?.[f.key] ?? 0;
            return (
              <div className={`sl ${v !== 0 ? "mod" : ""}`} key={f.key}>
                <div className="sl-head">
                  <span className="sl-label">{f.label}</span>
                  <span className="sl-val">{fmtSigned(v)}</span>
                </div>
                <RangeTrack
                  min={-100} max={100} step={1} origin={0}
                  grad={f.grad}
                  value={v}
                  onPointerDown={() => onSliderStart(`Mask: ${f.label}`)}
                  onChange={(e) => setAdj(f.key, parseFloat(e.target.value))}
                  onDoubleClick={() => { onSliderStart(`Mask: ${f.label}`); setAdj(f.key, 0); }}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export { MaskOverlay, MaskPanel, makeNewMask, MASK_TYPE_LABEL };
