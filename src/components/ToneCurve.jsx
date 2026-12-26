import { useState, useRef, useMemo, useEffect } from "react";
import { defaultCurve, evalCurveLUT } from "../../electron/colorAdjust.mjs";
import { clamp } from "../utils/photoUtils.js";

const CHANNELS = [
  { key: "rgb", label: "RGB", stroke: "#eceef2", dot: "#eceef2" },
  { key: "r", label: "R", stroke: "#ef5350", dot: "#ef5350" },
  { key: "g", label: "G", stroke: "#52c46a", dot: "#52c46a" },
  { key: "b", label: "B", stroke: "#4f8ef7", dot: "#4f8ef7" },
];

const SIZE = 196;
const PAD = 8;
const INNER = SIZE - PAD * 2;
const toSvgX = (x) => PAD + x * INNER;
const toSvgY = (y) => PAD + (1 - y) * INNER;

const isModCh = (c, key) =>
  Array.isArray(c?.[key]) && (c[key].length !== 2 || c[key][0][1] !== 0 || c[key][1][1] !== 1 || c[key][0][0] !== 0 || c[key][1][0] !== 1);

/* Compact channel switcher — lives in the Tone Curve card header:
   "RGB" + three pure color dots, no boxed bar. Double-click resets. */
export function CurveChannels({ curve, ch, onCh, onStart, onChange }) {
  return (
    <div className="curve-chs" onClick={(e) => e.stopPropagation()}>
      {CHANNELS.map((item) => {
        const mod = isModCh(curve, item.key);
        return (
          <button
            key={item.key}
            className={`curve-chb ${item.key === "rgb" ? "txt" : ""} ${ch === item.key ? "on" : ""} ${mod ? "mod" : ""}`}
            title={`${item.key === "rgb" ? "RGB" : item.label} — double-click to reset`}
            onClick={() => onCh(item.key)}
            onDoubleClick={() => {
              if (!mod) return;
              onStart && onStart();
              const base = { ...defaultCurve(), ...(curve || {}) };
              base[item.key] = [[0, 0], [1, 1]];
              onChange(base);
            }}
          >
            {item.key === "rgb" ? "RGB" : <i style={{ background: item.dot }} />}
          </button>
        );
      })}
    </div>
  );
}

export default function ToneCurve({ curve, onChange, onStart, hist, ch = "rgb" }) {
  const [activeIdx, setActiveIdx] = useState(-1);
  const [hoverIdx, setHoverIdx] = useState(-1);
  const svgRef = useRef(null);
  const dragRef = useRef(null);
  const lastClickRef = useRef({ time: 0, idx: -1, x: 0, y: 0 });
  useEffect(() => { dragRef.current = null; setActiveIdx(-1); setHoverIdx(-1); }, [ch]);
  useEffect(() => () => { dragRef.current = null; }, []);

  const c = curve || defaultCurve();
  const pts = Array.isArray(c[ch]) && c[ch].length >= 2 ? c[ch] : [[0, 0], [1, 1]];
  const activeMeta = CHANNELS.find((x) => x.key === ch) || CHANNELS[0];

  const lut = useMemo(() => evalCurveLUT(pts), [pts]);

  const pathD = useMemo(() => {
    let d = "";
    for (let i = 0; i < 256; i += 2) {
      const x = toSvgX(i / 255);
      const y = toSvgY(lut[i] / 255);
      d += (i === 0 ? "M" : "L") + x.toFixed(1) + "," + y.toFixed(1);
    }
    const xl = toSvgX(1), yl = toSvgY(lut[255] / 255);
    d += `L${xl.toFixed(1)},${yl.toFixed(1)}`;
    return d;
  }, [lut]);

  const commitPts = (nextPts, channelKey = ch) => {
    const base = { ...defaultCurve(), ...(curve || {}) };
    base[channelKey] = nextPts;
    onChange(base);
  };

  // Exact screen → SVG viewBox mapping using native getScreenCTM()
  // (immune to CSS aspect-ratio letterboxing or DPI scaling)
  const clientToNorm = (clientX, clientY) => {
    const svg = svgRef.current;
    if (!svg) return [0, 0];
    const ctm = svg.getScreenCTM?.();
    let sx = NaN, sy = NaN;
    if (ctm) {
      try {
        const pt = svg.createSVGPoint();
        pt.x = clientX;
        pt.y = clientY;
        const loc = pt.matrixTransform(ctm.inverse());
        sx = loc.x;
        sy = loc.y;
      } catch {
        sx = NaN;
        sy = NaN;
      }
    }
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
      const b = svg.getBoundingClientRect();
      sx = ((clientX - b.left) / Math.max(1, b.width)) * SIZE;
      sy = ((clientY - b.top) / Math.max(1, b.height)) * SIZE;
    }
    return [clamp((sx - PAD) / INNER, 0, 1), clamp(1 - (sy - PAD) / INNER, 0, 1)];
  };

  const evalCurveAt = (x) => {
    const f = clamp(x * 255, 0, 255);
    const i0 = Math.floor(f), i1 = Math.min(255, i0 + 1);
    return (lut[i0] + (lut[i1] - lut[i0]) * (f - i0)) / 255;
  };

  const findHit = (nx, ny, radiusSvg = 14) => {
    let hit = -1, bestD = radiusSvg / INNER;
    for (let i = 0; i < pts.length; i++) {
      const d = Math.hypot(pts[i][0] - nx, pts[i][1] - ny);
      if (d < bestD) { bestD = d; hit = i; }
    }
    return hit;
  };

  const resetOrRemoveAt = (hit) => {
    if (hit < 0 || hit >= pts.length) return false;
    if (hit === 0) {
      if (pts[0][0] === 0 && pts[0][1] === 0) return false;
      onStart && onStart();
      const next = pts.map((p) => [p[0], p[1]]);
      next[0] = [0, 0];
      commitPts(next);
      return true;
    }
    if (hit === pts.length - 1) {
      const last = pts[pts.length - 1];
      if (last[0] === 1 && last[1] === 1) return false;
      onStart && onStart();
      const next = pts.map((p) => [p[0], p[1]]);
      next[next.length - 1] = [1, 1];
      commitPts(next);
      return true;
    }
    onStart && onStart();
    commitPts(pts.filter((_, j) => j !== hit));
    return true;
  };

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const [nx, ny] = clientToNorm(e.clientX, e.clientY);
    const hit = findHit(nx, ny, 15);

    // Reliable double-click detection (PointerEvent.detail is 0 in Chromium!)
    const now = performance.now();
    const prev = lastClickRef.current;
    const isDbl = now - prev.time < 340 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 12;
    if (isDbl && hit !== -1) {
      lastClickRef.current = { time: 0, idx: -1, x: 0, y: 0 };
      resetOrRemoveAt(hit);
      setActiveIdx(-1);
      setHoverIdx(-1);
      dragRef.current = null;
      return;
    }
    lastClickRef.current = { time: now, idx: hit, x: e.clientX, y: e.clientY };

    onStart && onStart();
    let working = pts.map((p) => [p[0], p[1]]);
    let idx = hit;
    if (idx === -1) {
      const nearX = working.findIndex((p) => Math.abs(p[0] - nx) < 0.02);
      if (nearX !== -1) {
        idx = nearX;
      } else {
        if (working.length >= 16) return;
        const px = clamp(nx, 0.02, 0.98);
        const cy = evalCurveAt(px);
        working.push([px, cy]);
        working.sort((a, b) => a[0] - b[0]);
        idx = working.findIndex((p) => p[0] === px && p[1] === cy);
        commitPts(working);
      }
    }

    dragRef.current = {
      pointerId: e.pointerId,
      channelKey: ch,
      idx,
      isFirst: idx === 0,
      isLast: idx === working.length - 1,
      working,
      sx0: e.clientX,
      sy0: e.clientY,
      moved: false,
    };
    setActiveIdx(idx);
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  };

  const onPointerMove = (e) => {
    const d = dragRef.current;
    const [mx, my] = clientToNorm(e.clientX, e.clientY);
    if (!d) {
      setHoverIdx(findHit(mx, my, 15));
      return;
    }
    e.preventDefault();
    if (!d.moved && Math.hypot(e.clientX - d.sx0, e.clientY - d.sy0) < 2) return;
    d.moved = true;
    const next = d.working.map((p) => [p[0], p[1]]);
    if (d.isFirst) {
      const maxX = next.length > 1 ? Math.max(0, next[1][0] - 0.02) : 0;
      next[0] = [mx < 0.03 ? 0 : clamp(mx, 0, maxX), my];
    } else if (d.isLast) {
      const minX = next.length > 1 ? Math.min(1, next[next.length - 2][0] + 0.02) : 1;
      next[d.idx] = [mx > 0.97 ? 1 : clamp(mx, minX, 1), my];
    } else {
      const leftX = next[d.idx - 1][0];
      const rightX = next[d.idx + 1][0];
      const minX = leftX + 0.02;
      const maxX = rightX - 0.02;
      const safeX = minX <= maxX ? clamp(mx, minX, maxX) : (leftX + rightX) * 0.5;
      next[d.idx] = [clamp(safeX, 0, 1), my];
    }
    d.working = next;
    commitPts(next, d.channelKey);
  };

  const endDrag = (e) => {
    const d = dragRef.current;
    if (!d) return;
    try { e.currentTarget.releasePointerCapture(d.pointerId); } catch {}
    dragRef.current = null;
    setActiveIdx(-1);
  };

  const onContextMenu = (e) => {
    e.preventDefault();
    dragRef.current = null;
    const [nx, ny] = clientToNorm(e.clientX, e.clientY);
    const hit = findHit(nx, ny, 18);
    if (hit !== -1) {
      resetOrRemoveAt(hit);
      setActiveIdx(-1);
      setHoverIdx(-1);
    }
  };

  const readoutPt = activeIdx >= 0 && pts[activeIdx] ? pts[activeIdx] : hoverIdx >= 0 && pts[hoverIdx] ? pts[hoverIdx] : null;

  return (
    <div className="curve-wrap">
      <div className="curve-box">
        <svg
          ref={svgRef}
          className="curve-svg"
          viewBox={`0 0 ${SIZE} ${SIZE}`}
          style={{ cursor: activeIdx >= 0 ? "grabbing" : hoverIdx >= 0 ? "grab" : "crosshair" }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerLeave={() => { if (!dragRef.current) setHoverIdx(-1); }}
          onContextMenu={onContextMenu}
        >
          {hist && ch === "rgb" && (
            <g className="curve-hist-rgb" pointerEvents="none">
              <path d={hist.l} className="ch-l" />
              <path d={hist.r} className="ch-r" />
              <path d={hist.g} className="ch-g" />
              <path d={hist.b} className="ch-b" />
            </g>
          )}
          {hist && ch !== "rgb" && hist.solo?.[ch] && (
            <path d={hist.solo[ch]} className={`curve-hist-solo ch-${ch}`} pointerEvents="none" />
          )}
          {[0.25, 0.5, 0.75].map((f) => (
            <g key={f} pointerEvents="none">
              <line x1={toSvgX(f)} y1={PAD} x2={toSvgX(f)} y2={SIZE - PAD} className="curve-grid" />
              <line x1={PAD} y1={toSvgY(f)} x2={SIZE - PAD} y2={toSvgY(f)} className="curve-grid" />
            </g>
          ))}
          <line x1={toSvgX(0)} y1={toSvgY(0)} x2={toSvgX(1)} y2={toSvgY(1)} className="curve-diag" pointerEvents="none" />
          <path d={pathD} fill="none" stroke={activeMeta.stroke} strokeWidth="1.4" strokeLinejoin="round" pointerEvents="none" />
          {pts.map(([x, y], i) => {
            const isHot = i === activeIdx || i === hoverIdx;
            return (
              <circle
                key={i}
                cx={toSvgX(x)}
                cy={toSvgY(y)}
                r={isHot ? "3.6" : "2.8"}
                fill={i === activeIdx ? activeMeta.stroke : "var(--bg2)"}
                stroke={activeMeta.stroke}
                strokeWidth="1.3"
                pointerEvents="none"
              />
            );
          })}
        </svg>
        {readoutPt && (
          <div className="curve-readout">
            {Math.round(readoutPt[0] * 255)} / {Math.round(readoutPt[1] * 255)}
          </div>
        )}
      </div>
    </div>
  );
}
