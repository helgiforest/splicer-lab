import { useState, useMemo } from "react";
import { HSL_BANDS, defaultHsl, isDefaultHsl } from "../../electron/colorAdjust.mjs";
import { clamp } from "../utils/photoUtils.js";
import { Tip, RangeTrack, fmtSigned } from "./ui.jsx";

const BAND_GRAD = (field, bi) => {
  const prev = HSL_BANDS[(bi + 7) % 8].color;
  const cur = HSL_BANDS[bi].color;
  const next = HSL_BANDS[(bi + 1) % 8].color;
  if (field === "h") return `linear-gradient(90deg,${prev},${cur},${next})`;
  if (field === "s") return `linear-gradient(90deg,#5b5e66,${cur})`;
  return `linear-gradient(90deg,#191b1f,${cur},#f3f5f8)`;
};

function hueDist(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

export default function SelectiveColor({ hsl, onChange, onStart, hueBins }) {
  const [bandIdx, setBandIdx] = useState(0);
  const [editField, setEditField] = useState(null);
  const [editVal, setEditVal] = useState("");
  const cur = hsl || defaultHsl();
  const activeBand = HSL_BANDS[bandIdx];

  const setVal = (field, v) => {
    const next = { h: [...cur.h], s: [...cur.s], l: [...cur.l] };
    next[field][bandIdx] = v;
    onChange(isDefaultHsl(next) ? null : next);
  };

  const commitInline = (field) => {
    const n = parseFloat(editVal.replace("−", "-"));
    if (Number.isFinite(n)) {
      onStart && onStart();
      setVal(field, Math.round(clamp(n, -100, 100)));
    }
    setEditField(null);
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
      return { x: i * 3 + 1, deg, h, color: `hsl(${deg.toFixed(0)}, 82%, 58%)` };
    });
  }, [hueBins]);

  const hVal = cur.h[bandIdx] || 0;
  const sVal = cur.s[bandIdx] || 0;
  const lVal = cur.l[bandIdx] || 0;

  return (
    <div className="sc-wrap">
      {/* Photomator-style live rainbow Hue Histogram with active band highlight */}
      <div className="sc-hist">
        <svg viewBox="0 0 216 54" preserveAspectRatio="none" className="sc-hist-svg">
          {bars && bars.map((b, i) => {
            const inBand = hueDist(b.deg, activeBand.hue) <= 28;
            return (
              <rect
                key={i}
                x={b.x}
                y={54 - b.h}
                width="1.9"
                height={b.h}
                rx="0.9"
                fill={b.color}
                opacity={inBand ? "1" : "0.28"}
              />
            );
          })}
        </svg>
      </div>

      {/* 8-color rounded-square swatch pill strip */}
      <div className="sc-swatches" role="tablist" aria-label="Color range">
        {HSL_BANDS.map((band, bi) => {
          const active = bi === bandIdx;
          const mod = (cur.h[bi] || 0) !== 0 || (cur.s[bi] || 0) !== 0 || (cur.l[bi] || 0) !== 0;
          return (
            <Tip key={band.key} text={`${band.label} — click to select · double-click to reset`}>
              <button
                role="tab"
                aria-selected={active}
                className={`sc-sw ${active ? "on" : ""} ${mod ? "mod" : ""}`}
                onClick={() => { setEditField(null); setBandIdx(bi); }}
                onDoubleClick={() => resetBand(bi)}
              >
                <span className="sc-chip" style={{ background: band.color }} />
              </button>
            </Tip>
          );
        })}
      </div>

      <div className="sc-band-label">
        <span className="sc-band-dot" style={{ background: activeBand.color }} />
        <span>{activeBand.label}</span>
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
            {editField === row.key ? (
              <input
                className="sl-val-inp"
                type="text"
                autoFocus
                value={editVal}
                onChange={(e) => setEditVal(e.target.value)}
                onBlur={() => commitInline(row.key)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitInline(row.key);
                  else if (e.key === "Escape") setEditField(null);
                }}
              />
            ) : (
              <button
                type="button"
                className="sl-val sl-val-btn"
                onClick={() => { setEditField(row.key); setEditVal(String(Math.round(row.val))); }}
              >
                {fmtSigned(row.val)}
              </button>
            )}
          </div>
          <RangeTrack
            min={-100} max={100} origin={0} value={row.val}
            grad={BAND_GRAD(row.key, bandIdx)}
            bubble={fmtSigned(row.val)}
            className="adj"
            onPointerDown={onStart}
            onChange={(e) => setVal(row.key, parseFloat(e.target.value))}
            onDoubleClick={() => { if (row.val !== 0) { onStart && onStart(); setVal(row.key, 0); } }}
          />
        </div>
      ))}
    </div>
  );
}
