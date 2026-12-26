import { memo, useState, useRef, useEffect, useLayoutEffect, cloneElement, Children } from "react";
import { createPortal } from "react-dom";
import { clamp } from "../utils/photoUtils.js";

/* ============ icons ============ */
const I = {
  photos: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M21 15l-5-5-9 9"/></svg>,
  folder: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>,
  upload: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4m0 0l-4 4m4-4l4 4"/><path d="M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2"/></svg>,
  import: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4v11m0 0l-4-4m4 4l4-4"/><path d="M4 17v2a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19v-2"/></svg>,
  export: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 15V3m0 0l-4 4m4-4l4 4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>,
  back: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M15 5l-7 7 7 7"/></svg>,
  level: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.5 14.5l17-5"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>,
  edited: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h3.8M12.2 7H20M4 12h9.3M17.7 12H20M4 17h2.3M10.7 17H20"/><circle cx="10" cy="7" r="2.2"/><circle cx="15.5" cy="12" r="2.2"/><circle cx="8.5" cy="17" r="2.2"/></svg>,
  flip: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="8" width="16" height="10" rx="1.5"/><path d="M8 4h10a2 2 0 0 1 2 2" opacity=".5"/></svg>,
  rotateLeft: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M9 4 6 7l3 3"/><path d="M6 7h8a5 5 0 1 1 0 10H8"/></svg>,
  rotateRight: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M15 4l3 3-3 3"/><path d="M18 7h-8a5 5 0 1 0 0 10h6"/></svg>,
  check: <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent-ink)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 13l4 4 10-10"/></svg>,
  sort: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M7 4v14m0 0l-3-3m3 3l3-3M17 20V6m0 0l-3 3m3-3l3 3"/></svg>,
  compare: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 4.5H12V19.5H6a2.5 2.5 0 0 1-2.5-2.5V7A2.5 2.5 0 0 1 6 4.5z" fill="currentColor" fillOpacity=".10" stroke="none"/><path d="M4.3 9.2 9 4.7M4 13.7l7.6-7.6M4.2 18l7.4-7.4M7.7 19l3.9-3.9" strokeWidth="1.35" opacity=".58"/><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M12 2v20" strokeWidth="1.8"/></svg>,
  reset: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 9a9 9 0 1 1-1 6.5"/><path d="M3.5 3.5v5.5h5.5"/></svg>,
  done: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 13l4 4 10-10"/></svg>,
  select: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M8 12.5l2.5 2.5L16 9.5"/></svg>,
  close: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>,
};

/* Custom hover tooltip: the browser's native `title` attribute has an
   inconsistent, engine-controlled delay (worse inside Electron) — this
   gives every hint the same reliable 1s-hold-to-show behavior instead.
   Clones the single child to attach a measuring ref + mouse handlers, so
   it adds no wrapper element/box to the layout; the bubble itself renders
   through a portal so it always sits above everything, positioned from
   the trigger's live bounding box rather than any local stacking context. */
function Tip({ text, children, side }) {
  const [pos, setPos] = useState(null);   // trigger anchor {x, y} once shown
  const [box, setBox] = useState(null);   // measured, viewport-clamped {left, top}
  const nodeRef = useRef(null);
  const bubbleRef = useRef(null);
  const timerRef = useRef(null);

  const cancel = () => { clearTimeout(timerRef.current); timerRef.current = null; };
  const onEnter = () => {
    cancel();
    timerRef.current = setTimeout(() => {
      const r = nodeRef.current?.getBoundingClientRect();
      if (!r) return;
      setBox(null);
      setPos(side === "right"
        ? { x: r.right + 10, y: r.top + r.height / 2, right: true, leftEdge: r.left }
        : { x: r.left + r.width / 2, y: r.bottom + 8, topEdge: r.top });
    }, 1000);
  };
  const onLeave = () => { cancel(); setPos(null); setBox(null); };
  useEffect(() => cancel, []);

  // runs before paint, so the un-clamped first-pass position (below) is
  // never actually visible — this only matters once the bubble's real
  // rendered width is known, which is exactly what was missing before:
  // a fixed 54px guess clipped any tooltip wider than ~110px at the edge.
  useLayoutEffect(() => {
    if (!pos || !bubbleRef.current) return;
    const r = bubbleRef.current.getBoundingClientRect();
    const margin = 8;
    const clampY = (t) => Math.max(margin, Math.min(t, window.innerHeight - margin - r.height));
    if (pos.right) {
      // no room on the right: the trigger's left side instead
      const left = pos.x + r.width > window.innerWidth - margin ? pos.leftEdge - 10 - r.width : pos.x;
      setBox({ left, top: clampY(pos.y - r.height / 2) });
      return;
    }
    const left = Math.max(margin, Math.min(pos.x - r.width / 2, window.innerWidth - margin - r.width));
    // no room below (the filmstrip at the window's bottom edge): above it
    const top = pos.y + r.height > window.innerHeight - margin ? pos.topEdge - 8 - r.height : pos.y;
    setBox({ left, top: clampY(top) });
  }, [pos, text]);

  const childDisabled = !Array.isArray(children) && children?.props?.disabled;
  useEffect(() => {
    if (!text || childDisabled) {
      cancel();
      setPos(null);
      setBox(null);
    }
  }, [text, childDisabled]);
  useEffect(() => {
    if (!pos) return undefined;
    const hide = () => { cancel(); setPos(null); setBox(null); };
    window.addEventListener("blur", hide);
    return () => window.removeEventListener("blur", hide);
  }, [pos]);

  if (!text) return children;
  const child = Children.only(children);
  const merged = cloneElement(child, {
    ref: (node) => {
      nodeRef.current = node;
      const r = child.ref;
      if (typeof r === "function") r(node);
      else if (r && typeof r === "object") r.current = node;
    },
    onMouseEnter: (e) => { child.props.onMouseEnter?.(e); onEnter(); },
    onMouseLeave: (e) => { child.props.onMouseLeave?.(e); onLeave(); },
    onPointerDown: (e) => { child.props.onPointerDown?.(e); onLeave(); },
  });

  return (
    <>
      {merged}
      {pos && createPortal(
        <div ref={bubbleRef} className="tip-bubble" style={{ left: box ? box.left : pos.x, top: box ? box.top : pos.y }}>
          {text}
        </div>,
        document.body
      )}
    </>
  );
}

/* ============================================================
   RATING STARS / METADATA PANEL / FILMSTRIP
   ============================================================ */
function Stars({ value = 0, onChange, readonly }) {
  return (
    <div className={`stars ${readonly ? "readonly" : ""}`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Tip key={n} text={`${n}`}>
          <button
            className={n <= value ? "lit" : ""}
            onClick={() => onChange && onChange(n === value ? 0 : n)}
          >
            ★
          </button>
        </Tip>
      ))}
    </div>
  );
}

/* A styled native range input: the track, fill and thumb are drawn
   underneath and the real <input type="range"> sits on top, transparent,
   with a thumb of the same 14px width — so dragging, clicking the track,
   keyboard nudges and every onPointerDown/onChange/onDoubleClick handler
   behave exactly as the bare input did; only the look changes. `origin`
   is where the accent fill starts (0 for ±100 sliders, else the min). */
function RangeTrack({ value, min, max, step = 1, origin = min, grad, bubble, ...inputProps }) {
  const span = max - min || 1;
  const p = clamp((value - min) / span, 0, 1);
  const o = clamp((origin - min) / span, 0, 1);
  return (
    <div
      className={`track ${grad ? "grad" : ""}`}
      style={{ "--p": p, "--a": Math.min(p, o), "--b": Math.max(p, o), "--ea": Math.min(p, o) > 0 ? 1 : 0, "--eb": Math.max(p, o) < 1 ? 1 : 0, ...(grad ? { "--g": grad } : null) }}
    >
      <div className="line" />
      {!grad && Math.abs(p - o) > 1e-4 && <div className="fill" />}
      {o > 0 && o < 1 && <div className="mid" style={{ left: `calc(3px + (100% - 6px) * ${o})` }} />}
      <div className="thumb" />
      {bubble != null && <div className="bubble">{bubble}</div>}
      <input type="range" min={min} max={max} step={step} value={value} {...inputProps} />
    </div>
  );
}

const fmtSigned = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(Math.round(v))}`;

const CHEVRON = <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="chev"><path d="M6 9l6 6 6-6"/></svg>;
const EYEDROPPER = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14.5 4.5l5 5"/><path d="M17 7l2.6-2.6a1.9 1.9 0 0 0-2.7-2.7L14.3 4.3"/><path d="M15.5 8.5L6 18l-3 1 1-3 9.5-9.5"/></svg>;

const SPARKLE = <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" className="spark"><path d="M12 2.5l1.9 5.6a3 3 0 0 0 1.9 1.9l5.6 1.9-5.6 1.9a3 3 0 0 0-1.9 1.9L12 21.5l-1.9-5.6a3 3 0 0 0-1.9-1.9L2.6 12l5.6-1.9a3 3 0 0 0 1.9-1.9z"/></svg>;

const svgTool = (children) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{children}</svg>;
const TOOL_ICON = {
  crop: svgTool(<><path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/></>),
  // "echo copy": the paint, with a fainter dashed duplicate behind it (the source)
  clone: svgTool(<><circle cx="15" cy="9" r="5.3" strokeDasharray="2 2" opacity=".55"/><circle cx="10" cy="14" r="5.3"/></>),
  remove: svgTool(<><path d="M8 20h12"/><path d="M5.3 14.7 13.6 6.4a2 2 0 0 1 2.8 0l3.2 3.2a2 2 0 0 1 0 2.8L12.4 19.6a1.4 1.4 0 0 1-1 .4H8.8a1.4 1.4 0 0 1-1-.4l-2.5-2.5a1.7 1.7 0 0 1 0-2.4z"/><path d="M9.5 10.5l4.9 4.9"/></>),
  // auto straighten: a spirit level — the bubble centered between its marks
  level: svgTool(<><rect x="2.5" y="8" width="19" height="8" rx="4"/><path d="M9.2 9.6v4.8M14.8 9.6v4.8"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/></>),
  redeye: svgTool(<><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3" fill="currentColor"/></>),
  mask: svgTool(<><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><circle cx="12" cy="12" r="4" fill="currentColor" fillOpacity=".35"/></>),
  wb: svgTool(<><path d="M14.5 4.5l5 5"/><path d="M17 7l2.6-2.6a1.9 1.9 0 0 0-2.7-2.7L14.3 4.3"/><path d="M15.5 8.5L6 18l-3 1 1-3 9.5-9.5"/></>),
};

/* context menu that never falls off-screen and never "jumps":
   it is remounted per position (key), measured synchronously before
   the first paint, and only then made visible */
function CtxMenuInner({ x, y, anchorTop, children }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: x, top: y, visibility: "hidden" });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let left = x, top = y;
    if (left + r.width > window.innerWidth - 12) left = Math.max(12, window.innerWidth - r.width - 12);
    if (top + r.height > window.innerHeight - 12) {
      top = anchorTop != null ? Math.max(12, anchorTop - r.height - 4) : Math.max(12, y - r.height);
    }
    setPos({ left, top, visibility: "visible" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="ctxmenu" ref={ref} style={pos} onClick={(e) => e.stopPropagation()}>
      {children}
    </div>
  );
}
function CtxMenu(props) {
  return <CtxMenuInner key={`${props.x}:${props.y}`} {...props} />;
}

/* image that fades in over the skeleton shimmer; no flash for cached files */
const Thumb = memo(function Thumb({ src, alt }) {
  const [loaded, setLoaded] = useState(false);
  const r = useRef(null);
  useLayoutEffect(() => {
    if (r.current?.complete && r.current.naturalWidth > 0) setLoaded(true);
    else setLoaded(false);
  }, [src]);
  return (
    <img
      ref={r}
      src={src}
      alt={alt || ""}
      loading="lazy"
      decoding="async"
      draggable={false}
      className={loaded ? "thumb-img loaded" : "thumb-img"}
      onLoad={() => setLoaded(true)}
      onError={() => setLoaded(true)}
    />
  );
});

const STAR_PATH = "M6 1.1l1.48 3.06 3.37.47-2.45 2.36.59 3.35L6 8.74l-2.99 1.6.59-3.35L1.15 4.63l3.37-.47z";
function RatingStars({ count, size = 10, gap = 1.5, className }) {
  if (!count || count <= 0) return null;
  return (
    <div className={className} style={{ gap }} aria-label={`${count} stars`}>
      {Array.from({ length: count }, (_, i) => (
        <svg key={i} width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
          <path d={STAR_PATH} fill="currentColor" />
        </svg>
      ))}
    </div>
  );
}

export {
  I, Tip, Stars, RatingStars, RangeTrack, fmtSigned, CHEVRON, EYEDROPPER, SPARKLE, TOOL_ICON,
  CtxMenu, Thumb,
};
