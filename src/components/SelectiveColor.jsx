import { useState, useMemo } from "react";
import { HSL_BANDS, defaultHsl, isDefaultHsl } from "../../electron/colorAdjust.mjs";
import { RangeTrack, fmtSigned } from "./ui.jsx";

const BAND_GRAD = (field, bi) => {
  const prev = HSL_BANDS[(bi + 7) % 8].color;
  const cur = HSL_BANDS[bi].color;
  const next = HSL_BANDS[(bi + 1) % 8].color;
  if (field === "h") return `linear-gradient(90deg,${prev},${cur},${next})`;
  if (field === "s") return `linear-gradient(90deg,#5b5e66,${cur})`;
  return `linear-gradient(90deg,#191b1f,${cur},#f3f5f8)`;
};

export default function SelectiveColor({ hsl, onChange, onStart, hueBins }) {
  const [bandIdx, setBandIdx] = useState(0);
  const cur = hsl || defaultHsl();

  const setVal = (field, v) => {
    const next = { h: [...cur.h], s: [...cur.s], l: [...cur.l] };
    next[field][bandIdx] = v;
    onChange(isDefaultHsl(next) ? null : next);
  };

  const resetBand = (bi) => {
    const next = { h: [...cur.h], s: [...cur.s], l: [...cur.l] };
    if (next.h[bi] === 0 && next.s[bi] === 0 && next.l[bi] === 0) return;
    onStart && onStart();
    next.h[bi] = 0; next.s[bi] = 0; next.l[bi] = 0;
    onChange(isDefaultHsl(next) ? null : next);
  };

  const bars = useMemo(() => {
    if (!hueBins || !hueBins.length) return null;
    const count = hueBins.length;
    let peak = 1;
    for (let i = 0; i < count; i++) if (hueBins[i] > peak) peak = hueBins[i];
    return Array.from({ length: count }, (_, i) => {
      const deg = (i / count) * 360;
      const h = Math.max(2, Math.round(Math.pow(hueBins[i] / peak, 0.72) * 48));
      return { x: i * 3 + 1, h, color: `hsl(${deg.toFixed(0)}, 82%, 58%)` };
    });
  }, [hueBins]);

  const hVal = cur.h[bandIdx] || 0;
  const sVal = cur.s[bandIdx] || 0;
  const lVal = cur.l[bandIdx] || 0;

  return (
    <div className="sc-wrap">
      {/* Photomator-style live rainbow Hue Histogram */}
      <div className="sc-hist">
        <svg viewBox="0 0 216 54" preserveAspectRatio="none" className="sc-hist-svg">
          {bars && bars.map((b, i) => (
            <rect
              key={i}
              x={b.x}
              y={54 - b.h}
              width="1.9"
              height={b.h}
              rx="0.9"
              fill={b.color}
              opacity="0.9"
            />
          ))}
        </svg>
      </div>

      {/* 8-color rounded-square swatch pill strip */}
      <div className="sc-swatches" role="tablist" aria-label="Color range">
        {HSL_BANDS.map((band, bi) => {
          const active = bi === bandIdx;
          const mod = (cur.h[bi] || 0) !== 0 || (cur.s[bi] || 0) !== 0 || (cur.l[bi] || 0) !== 0;
          return (
            <button
              key={band.key}
              role="tab"
              aria-selected={active}
              title={`${band.label} — click to select · double-click to reset`}
              className={`sc-sw ${active ? "on" : ""} ${mod ? "mod" : ""}`}
              onClick={() => setBandIdx(bi)}
              onDoubleClick={() => resetBand(bi)}
            >
              <span className="sc-chip" style={{ background: band.color }} />
            </button>
          );
        })}
      </div>

      {/* 3 clean sliders for the selected color range */}
      {[
        { key: "h", label: "Hue", val: hVal },
        { key: "s", label: "Saturation", val: sVal },
        { key: "l", label: "Brightness", val: lVal },
      ].map((row) => (
        <div className={`sl ${row.val !== 0 ? "mod" : ""}`} key={row.key}>
          <div className="sl-head">
            <span className="sl-label">{row.label}</span>
            <span className="sl-val">{fmtSigned(row.val)}%</span>
          </div>
          <RangeTrack
            min={-100} max={100} origin={0} value={row.val}
            grad={BAND_GRAD(row.key, bandIdx)}
            bubble={`${fmtSigned(row.val)}%`}
            className="adj"
            onPointerDown={onStart}
            onChange={(e) => setVal(row.key, parseFloat(e.target.value))}
            onDoubleClick={() => setVal(row.key, 0)}
          />
        </div>
      ))}
    </div>
  );
}
