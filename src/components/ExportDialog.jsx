import { useState, useRef, useEffect, useCallback } from "react";
import {
  NATIVE, fmtMB, baseName, thumbURL, makeSizeSolver, bakeCanvas,
} from "../utils/photoUtils.js";
import { Tip, RangeTrack } from "./ui.jsx";

function fmtAspect(w, h) {
  if (!w || !h) return null;
  const r = w / h;
  const std = [
    [1, "1:1"], [4 / 3, "4:3"], [3 / 4, "3:4"],
    [3 / 2, "3:2"], [2 / 3, "2:3"],
    [5 / 4, "5:4"], [4 / 5, "4:5"],
    [16 / 9, "16:9"], [9 / 16, "9:16"],
    [16 / 10, "16:10"], [10 / 16, "10:16"],
    [2.39, "2.39:1"], [21 / 9, "21:9"],
  ];
  for (const [val, label] of std) {
    if (Math.abs(r - val) < 0.04) return label;
  }
  return r >= 1 ? `${r.toFixed(2)}:1` : `1:${(1 / r).toFixed(2)}`;
}

function fmtSizeParts(bytes) {
  const s = fmtMB(bytes); // e.g. "11.08 MB" or "420 KB"
  const m = String(s).trim().match(/^([\d.,]+)\s*(.*)$/);
  if (!m) return { num: s, unit: "" };
  return { num: m[1], unit: m[2] || "MB" };
}

function fmtPresetCompact(pr) {
  if (!pr) return { spec: "", dest: "" };
  const lim = pr.targetMB > 0
    ? `≤${Number.isInteger(pr.targetMB) ? pr.targetMB : pr.targetMB}M`
    : pr.quality > 0 ? `Q${pr.quality}` : "MAX";
  const sz = pr.longEdge > 0 ? `${pr.longEdge}px` : pr.scale && pr.scale !== 100 ? `${pr.scale}%` : "";
  const fmt = pr.format === "avif" ? "AVIF" : pr.format === "webp" ? "WebP" : "";
  const spec = [lim, sz, fmt].filter(Boolean).join(" · ");
  const dest = pr.dir ? baseName(pr.dir) : "";
  return { spec, dest };
}

const getThumb = (item) => {
  const p = item?.photo;
  if (!p) return null;
  return p.previewUrl || thumbURL(p);
};

/* ============================================================
   EXPORT DIALOG — 17A · Obsidia (Vertical Scope + Stacked Batch)
   ============================================================ */
function ExportDialog({ items, onClose, onSavePreset, onDeletePreset, presets, onRunPreset, onExportNative, toast }) {
  const [format, setFormat] = useState("jpeg");
  const [targetMB, setTargetMB] = useState("");
  const [sizeMode, setSizeMode] = useState("scale"); // "scale" | "longEdge"
  const [scale, setScale] = useState(100);
  const [longEdge, setLongEdge] = useState(2048);
  const [longEdgeInput, setLongEdgeInput] = useState("2048");
  const [qualityByFmt, setQualityByFmt] = useState({ jpeg: 95, webp: 95, avif: 85 });
  const [suffix, setSuffix] = useState("");
  const [dir, setDir] = useState(null);
  const [estimate, setEstimate] = useState(null);
  const [calculating, setCalculating] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState(null);
  const [showPresetForm, setShowPresetForm] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [editingField, setEditingField] = useState(null); // null | "limit" | "suffix"
  const [template] = useState("{name}");
  const keepExif = false;

  const presetInputRef = useRef(null);
  const limitInputRef = useRef(null);
  const suffixInputRef = useRef(null);
  const longEdgeInputRef = useRef(null);
  const skipLongEdgeBlurRef = useRef(false);
  const savingPresetRef = useRef(false);
  const veilDownOnSelf = useRef(false);
  const canvasCache = useRef({});
  const solverCache = useRef({});

  const closeOnVeil = useCallback((e) => {
    if (e.target === e.currentTarget && veilDownOnSelf.current && !exporting) onClose();
    veilDownOnSelf.current = false;
  }, [exporting, onClose]);

  const single = items.length === 1;
  const mime = format === "avif" ? "image/avif" : format === "jpeg" ? "image/jpeg" : "image/webp";
  const parsedMB = parseFloat(targetMB);
  const hasLimit = targetMB.trim() !== "" && Number.isFinite(parsedMB) && parsedMB > 0;
  const targetMBn = hasLimit ? Math.max(0.05, parsedMB) : null;
  const targetBytes = hasLimit ? targetMBn * 1024 * 1024 : Infinity;
  const activeLongEdge = sizeMode === "longEdge" && longEdge > 0 ? Math.round(longEdge) : 0;
  const activeScale = sizeMode === "scale" ? scale : 100;
  const activeQuality = hasLimit ? 0 : (qualityByFmt[format] ?? (format === "avif" ? 85 : 95));
  const cleanSuffix = suffix.replace(/[\\/:*?"<>|]/g, "-");
  const sampleExt = format === "avif" ? "avif" : format === "webp" ? "webp" : "jpg";
  const sampleBase = items[0]?.photo?.name ? items[0].photo.name.replace(/\.[^.]+$/, "") : "photo";
  const previewName = `${sampleBase}${cleanSuffix || (items[0]?.edits ? "-edited" : "")}.${sampleExt}`;
  const specEcho = hasLimit ? `≤${targetMBn}M` : `Q${activeQuality}`;
  const sizeParts = estimate ? fmtSizeParts(estimate.size) : null;
  const aspectLabel = single
    ? fmtAspect(
        estimate?.w || items[0]?.edits?.cw || items[0]?.photo?.w,
        estimate?.h || items[0]?.edits?.ch || items[0]?.photo?.h,
      )
    : null;
  const srcExt = (items[0]?.photo?.name?.match(/\.([^.]+)$/)?.[1] || "IMG").toUpperCase();

  useEffect(() => {
    if (showPresetForm) presetInputRef.current?.focus();
  }, [showPresetForm]);

  useEffect(() => {
    if (editingField === "limit") limitInputRef.current?.focus();
    if (editingField === "suffix") suffixInputRef.current?.focus();
  }, [editingField]);

  const getSolver = useCallback(async (item, sc, mm, maxDim = Infinity) => {
    const cKey = `${sc}|${maxDim}`;
    let canvas = canvasCache.current[cKey];
    if (!canvas) {
      canvas = await bakeCanvas(item.photo, item.edits, sc, maxDim);
      canvasCache.current[cKey] = canvas;
    }
    const sKey = `${sc}|${maxDim}|${mm}`;
    if (!solverCache.current[sKey]) {
      solverCache.current[sKey] = { solve: makeSizeSolver(canvas, mm), canvas };
    }
    return solverCache.current[sKey];
  }, []);

  useEffect(() => {
    if (!single) return;
    let alive = true;
    setCalculating(true);
    const delay = estimate ? 350 : 0;
    const t = setTimeout(async () => {
      try {
        if (NATIVE && items[0].photo.path) {
          const res = await window.meridian.estimatePhoto(
            { path: items[0].photo.path, name: items[0].photo.name, edits: items[0].edits },
            { format, targetMB: targetMBn, scale: activeScale, longEdge: activeLongEdge, quality: activeQuality, keepExif }
          );
          if (alive) {
            setEstimate(res && !res.error
              ? { size: res.size, quality: res.quality / 100, over: res.over, maxed: res.maxed, w: res.w, h: res.h }
              : null);
            setCalculating(false);
          }
        } else {
          const { solve, canvas } = await getSolver(items[0], activeScale, mime, activeLongEdge || Infinity);
          const res = await solve(targetBytes);
          if (alive) {
            setEstimate(res?.blob ? { size: res.blob.size, blob: res.blob, quality: res.quality, over: res.over, w: canvas.width, h: canvas.height } : null);
            setCalculating(false);
          }
        }
      } catch {
        if (alive) { setEstimate(null); setCalculating(false); }
      }
    }, delay);
    return () => { alive = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [single, items, mime, format, targetBytes, targetMBn, scale, activeScale, activeLongEdge, activeQuality, getSolver]);

  const browserDownload = (blob, name) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };

  const doExport = async () => {
    if (NATIVE && items.every((it) => it.photo.path)) {
      const serial = items.map((it) => ({ path: it.photo.path, name: it.photo.name, edits: it.edits }));
      onClose();
      onExportNative(serial, { format, targetMB: targetMBn, scale: activeScale, longEdge: activeLongEdge, quality: activeQuality, suffix: cleanSuffix, dir, template, keepExif });
      return;
    }

    setExporting(true);
    try {
      const ext = format === "jpeg" ? "jpg" : "webp";
      const prepared = [];
      if (single && estimate && estimate.blob && !calculating) {
        const { photo, edits } = items[0];
        const base = photo.name.replace(/\.[^.]+$/, "");
        prepared.push({ name: `${base}${edits ? "-edited" : ""}.${ext}`, blob: estimate.blob });
      } else {
        for (let i = 0; i < items.length; i++) {
          setProgress(items.length > 1 ? `Compressing ${i + 1} / ${items.length}…` : "Compressing…");
          const { photo, edits } = items[i];
          const canvas = await bakeCanvas(photo, edits, activeScale, activeLongEdge || Infinity);
          const solve = makeSizeSolver(canvas, mime);
          const res = await solve(targetBytes);
          if (!res?.blob) continue;
          const base = photo.name.replace(/\.[^.]+$/, "");
          prepared.push({ name: `${base}${edits ? "-edited" : ""}.${ext}`, blob: res.blob });
        }
      }
      if (!prepared.length) {
        toast("Couldn't encode photo in this format");
        return;
      }
      for (const p of prepared) {
        browserDownload(p.blob, p.name);
        if (prepared.length > 1) await new Promise((r) => setTimeout(r, 350));
      }
      toast(prepared.length > 1 ? `Exported ${prepared.length} photos` : "Photo exported");
      onClose();
    } catch {
      toast("Export failed");
    } finally {
      setExporting(false);
      setProgress(null);
    }
  };

  const commitLongEdge = useCallback(() => {
    const n = parseInt(longEdgeInput, 10);
    const clamped = Number.isFinite(n) ? Math.min(20000, Math.max(128, n)) : longEdge;
    setLongEdge(clamped);
    setLongEdgeInput(String(clamped));
  }, [longEdgeInput, longEdge]);

  const handleSavePreset = async () => {
    if (!presetName.trim() || exporting || savingPresetRef.current) return;
    savingPresetRef.current = true;
    setSavingPreset(true);
    try {
      const ok = await onSavePreset({
        name: presetName.trim(), format, targetMB: targetMBn, scale: activeScale, longEdge: activeLongEdge, quality: activeQuality, suffix: cleanSuffix, dir, template, keepExif,
      });
      if (ok) {
        setPresetName("");
        setShowPresetForm(false);
      }
    } finally {
      savingPresetRef.current = false;
      setSavingPreset(false);
    }
  };

  const pickExportFolder = async () => {
    if (!NATIVE) return;
    const picked = await window.meridian.pickDir();
    if (picked) setDir(picked);
  };

  const doExportRef = useRef(doExport);
  doExportRef.current = doExport;
  useEffect(() => {
    const onKey = (e) => {
      if (exporting) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (confirmDelete) setConfirmDelete(null);
        else if (e.target === longEdgeInputRef.current) {
          skipLongEdgeBlurRef.current = true;
          setLongEdgeInput(String(longEdge));
          longEdgeInputRef.current.blur();
        }
        else if (editingField) setEditingField(null);
        else if (showPresetForm) setShowPresetForm(false);
        else onClose();
        return;
      }
      if (e.key === "Enter" && !confirmDelete) {
        const t = e.target;
        if (t === presetInputRef.current) return;
        if (t === longEdgeInputRef.current) {
          e.preventDefault();
          skipLongEdgeBlurRef.current = true;
          commitLongEdge();
          longEdgeInputRef.current.blur();
          return;
        }
        if (t === limitInputRef.current || t === suffixInputRef.current) {
          e.preventDefault();
          setEditingField(null);
          return;
        }
        const mod = e.metaKey || e.ctrlKey;
        if (mod) {
          e.preventDefault();
          doExportRef.current();
          return;
        }
        if (t?.tagName === "BUTTON") return;
        e.preventDefault();
        doExportRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [exporting, confirmDelete, editingField, showPresetForm, onClose, longEdge, commitLongEdge]);

  const thumbSrc = getThumb(items[0]);
  const thumb2 = !single && items[1] ? getThumb(items[1]) : null;
  const thumb3 = !single && items[2] ? getThumb(items[2]) : null;
  const qMax = format === "avif" ? 90 : 100;
  const qDisplay = activeQuality || (qualityByFmt[format] ?? (format === "avif" ? 85 : 95));

  return (
    <div
      className="veil ex-ob-veil"
      onPointerDown={(e) => { veilDownOnSelf.current = e.target === e.currentTarget; }}
      onPointerUp={closeOnVeil}
    >
      <div className="ex-dialog ex-obsidia" role="dialog" aria-label="Export">
        {/* HERO — Single Anamorphic Scope or Batch Stacked Deck */}
        <div className={`ob-hero ${single ? "" : "is-batch"}`}>
          {single ? (
            thumbSrc && <img className="ob-hero-img" src={thumbSrc} alt="" draggable={false} />
          ) : (
            <>
              {thumbSrc && (
                <div
                  className="ob-hero-ambient"
                  style={{ backgroundImage: `url("${thumbSrc}")` }}
                />
              )}
              <div className="ob-stack-stage">
                {thumb3 && (
                  <div className="ob-st-card ob-st-3">
                    <img src={thumb3} alt="" draggable={false} />
                  </div>
                )}
                {thumb2 && (
                  <div className="ob-st-card ob-st-2">
                    <img src={thumb2} alt="" draggable={false} />
                  </div>
                )}
                {thumbSrc && (
                  <div className="ob-st-card ob-st-1">
                    <img src={thumbSrc} alt="" draggable={false} />
                  </div>
                )}
              </div>
            </>
          )}

          <div className="ob-hero-fade" />
          <div className="ob-hero-rim" />

          <span className="ob-badge">
            <span className="ob-badge-dot" />
            {single ? (
              <>
                <span>{srcExt}</span>
                {aspectLabel && (
                  <>
                    <span className="ob-badge-sep">·</span>
                    <span className="ob-badge-dim">{aspectLabel}</span>
                  </>
                )}
              </>
            ) : (
              <>
                <span>BATCH</span>
                <span className="ob-badge-sep">·</span>
                <span className="ob-badge-dim">{items.length} FRAMES</span>
              </>
            )}
          </span>

          <button
            type="button"
            className="ob-close"
            onClick={onClose}
            disabled={exporting}
            aria-label="Close"
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>

          <div className="ob-hero-cap">
            {single ? (
              <>
                <div className={`ob-big ${hasLimit && estimate?.over && !calculating ? "warn" : ""}`}>
                  {calculating && !sizeParts && <span className="ob-spin" />}
                  {sizeParts ? (
                    <span style={calculating ? { opacity: 0.45 } : undefined}>
                      {estimate.maxed ? <span className="ob-max-prefix">MAX</span> : null}
                      {sizeParts.num}
                      <small>{sizeParts.unit}</small>
                    </span>
                  ) : calculating ? (
                    <small className="ob-calc">EST…</small>
                  ) : (
                    <small className="ob-calc">N/A</small>
                  )}
                </div>
                <span className="ob-res">
                  {estimate?.w && estimate?.h ? `${estimate.w} × ${estimate.h}` : ""}
                </span>
              </>
            ) : (
              <>
                <div className="ob-big">
                  {items.length}
                  <small>PHOTOS</small>
                </div>
                <span className="ob-res ob-res-caps">
                  {hasLimit
                    ? `≤ ${targetMBn} MB EACH`
                    : activeLongEdge > 0
                      ? `${activeLongEdge}PX EDGE`
                      : `${activeScale}% SCALE`}
                </span>
              </>
            )}
          </div>
        </div>

        {/* BODY */}
        <div className="ob-body">
          <div className="ob-sub-file">
            <span className="ob-fn" title={previewName}>
              {previewName}
              {!single && <b>{` + ${items.length - 1} more`}</b>}
            </span>
            {NATIVE && (
              <span className="ob-spec">
                <span>{format.toUpperCase()}</span>
                <span className="ob-dot-sep">·</span>
                <span>{specEcho}</span>
              </span>
            )}
          </div>

          {/* PRESETS */}
          {(NATIVE || (presets && presets.length > 0)) && (
            <div className={`ob-prs ${!presets || presets.length === 0 ? "is-empty" : ""}`}>
              <div className="ob-pr-head">
                <span className="ob-lbl">Presets</span>
                {onSavePreset && (
                  <button
                    type="button"
                    className={`ob-btn-save ${showPresetForm ? "on" : ""}`}
                    onClick={() => setShowPresetForm((s) => !s)}
                  >
                    <svg width="8.5" height="8.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                      {showPresetForm
                        ? <path d="M3.5 8h9" />
                        : <path d="M8 3v10M3 8h10" />}
                    </svg>
                    <span>{showPresetForm ? "Close" : "Save"}</span>
                  </button>
                )}
              </div>

              {showPresetForm && onSavePreset && (
                <div className="ob-save-row">
                  <input
                    ref={presetInputRef}
                    type="text"
                    placeholder={dir ? `Name → ${baseName(dir)}` : "Preset name…"}
                    value={presetName}
                    onChange={(e) => setPresetName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); handleSavePreset(); } }}
                  />
                  <button
                    type="button"
                    className="ob-save-confirm"
                    disabled={!presetName.trim() || exporting || savingPreset}
                    onClick={handleSavePreset}
                  >
                    {dir ? "Save" : "Save…"}
                  </button>
                </div>
              )}

              {presets && presets.length > 0 ? (
                <div className="ob-pr-list">
                  {presets.map((pr) => {
                    const { spec, dest } = fmtPresetCompact(pr);
                    return (
                      <div key={pr.id} className="ob-pr-wrap">
                        <button
                          type="button"
                          className="ob-pr-row"
                          disabled={exporting}
                          onClick={() => onRunPreset(pr)}
                        >
                          <span className="ob-pr-name">{pr.name}</span>
                          <span className="ob-pr-meta">
                            <span className="ob-pr-spec">
                              <span className="ob-limit-tok">{spec}</span>
                              {dest && (
                                <>
                                  <span className="ob-to-arrow">→</span>
                                  <span>{dest}</span>
                                </>
                              )}
                            </span>
                            <span className="ob-pr-go">
                              <svg width="10.5" height="10.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M3 8h10M9 4l4 4-4 4" />
                              </svg>
                            </span>
                          </span>
                        </button>
                        {onDeletePreset && (
                          <button
                            type="button"
                            className="ob-pr-del"
                            aria-label={`Delete preset ${pr.name}`}
                            disabled={exporting}
                            onClick={(e) => { e.stopPropagation(); setConfirmDelete(pr); }}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="ob-pr-empty">No presets saved yet</div>
              )}
            </div>
          )}

          {/* CORE CONTROLS */}
          <div className="ob-controls">
            <div className="ob-ctrl-row">
              <span className="ob-lbl">Format</span>
              <div className="ob-tabs ob-tabs-fmt">
                <button type="button" className={`ob-t ${format === "jpeg" ? "on" : ""}`} onClick={() => setFormat("jpeg")}>JPEG</button>
                <button type="button" className={`ob-t ${format === "webp" ? "on" : ""}`} onClick={() => setFormat("webp")}>WebP</button>
                {NATIVE && (
                  <button type="button" className={`ob-t ${format === "avif" ? "on" : ""}`} onClick={() => setFormat("avif")}>AVIF</button>
                )}
              </div>
            </div>

            <div className="ob-ctrl-row">
              <div className="ob-mode-switch" role="group" aria-label="Resize mode">
                <button
                  type="button"
                  className={`ob-mode-opt ${sizeMode === "scale" ? "on" : ""}`}
                  onClick={() => setSizeMode("scale")}
                >
                  Scale
                </button>
                <button
                  type="button"
                  className={`ob-mode-opt ${sizeMode === "longEdge" ? "on" : ""}`}
                  onClick={() => setSizeMode("longEdge")}
                >
                  Long Edge
                </button>
              </div>

              {sizeMode === "scale" ? (
                <div className="ob-tabs ob-tabs-scale">
                  {[100, 75, 50, 25].map((p) => (
                    <button
                      type="button"
                      key={p}
                      className={`ob-t ob-tn ${scale === p ? "on" : ""}`}
                      onClick={() => setScale(p)}
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              ) : (
                <div className="ob-edge-group">
                  <div className="ob-tabs ob-tabs-edge">
                    {[2048, 3000, 4096].map((px) => (
                      <button
                        type="button"
                        key={px}
                        className={`ob-t ob-tn ${longEdge === px ? "on" : ""}`}
                        onClick={() => { setLongEdge(px); setLongEdgeInput(String(px)); }}
                      >
                        {px}
                      </button>
                    ))}
                  </div>
                  <div className="ob-px-num">
                    <input
                      ref={longEdgeInputRef}
                      type="text"
                      inputMode="numeric"
                      value={longEdgeInput}
                      aria-label="Custom long edge pixels"
                      onChange={(e) => {
                        const raw = e.target.value.replace(/[^\d]/g, "");
                        setLongEdgeInput(raw);
                        const n = parseInt(raw, 10);
                        if (Number.isFinite(n) && n >= 128 && n <= 20000) setLongEdge(n);
                      }}
                      onBlur={() => {
                        if (skipLongEdgeBlurRef.current) { skipLongEdgeBlurRef.current = false; return; }
                        commitLongEdge();
                      }}
                    />
                    <span>px</span>
                  </div>
                </div>
              )}
            </div>

            {NATIVE && (
              <div className={`ob-ctrl-row ${hasLimit ? "ob-q-dim" : ""}`}>
                <span className="ob-lbl">Quality</span>
                <div className="ob-q-wrap">
                  <div className="ob-q-track">
                    <RangeTrack
                      min={50} max={qMax} step={1}
                      value={qDisplay}
                      disabled={hasLimit}
                      onChange={(e) => setQualityByFmt((prev) => ({ ...prev, [format]: parseInt(e.target.value, 10) }))}
                      aria-label="Export quality"
                    />
                  </div>
                  {hasLimit ? (
                    <span className="ob-auto-pill">AUTO</span>
                  ) : (
                    <span className="ob-qv">{activeQuality}</span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* SECONDARY PARAMETERS — 3 equal hairline-divided columns */}
          <div className={`ob-tri ${NATIVE ? "" : "single-col"}`}>
            {/* LIMIT */}
            <div
              className={`ob-tc ${editingField === "limit" ? "editing" : ""}`}
              onClick={() => { if (editingField !== "limit") setEditingField("limit"); }}
            >
              <span className="ob-lbl">Limit</span>
              {editingField === "limit" ? (
                <div className="ob-tc-edit">
                  <input
                    ref={limitInputRef}
                    type="number"
                    min="0.1"
                    step="0.1"
                    value={targetMB}
                    placeholder="No limit"
                    aria-label="Max file size in MB"
                    onChange={(e) => setTargetMB(e.target.value)}
                    onBlur={() => setEditingField(null)}
                  />
                  <span className="ob-tc-unit">MB</span>
                </div>
              ) : (
                <div className="ob-tc-val">
                  <span className="ob-val-group">
                    {hasLimit ? (
                      <>
                        <span className="ob-val-active">≤ {targetMBn} MB</span>
                      </>
                    ) : (
                      <>
                        <span className="ob-val-sym">∞</span>
                        <span className="ob-val-sub">No limit</span>
                      </>
                    )}
                  </span>
                  {hasLimit ? (
                    <button
                      type="button"
                      className="ob-tc-clear"
                      aria-label="Clear max file size"
                      onClick={(e) => { e.stopPropagation(); setTargetMB(""); }}
                    >
                      ×
                    </button>
                  ) : (
                    <span className="ob-tc-chev">
                      <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M4 6l4 4 4-4" />
                      </svg>
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* SUFFIX */}
            {NATIVE && (
              <div
                className={`ob-tc ${editingField === "suffix" ? "editing" : ""}`}
                onClick={() => { if (editingField !== "suffix") setEditingField("suffix"); }}
              >
                <span className="ob-lbl">Suffix</span>
                {editingField === "suffix" ? (
                  <div className="ob-tc-edit">
                    <input
                      ref={suffixInputRef}
                      type="text"
                      value={suffix}
                      placeholder={items[0]?.edits ? "-edited" : "None"}
                      aria-label="Filename suffix"
                      onChange={(e) => setSuffix(e.target.value)}
                      onBlur={() => setEditingField(null)}
                    />
                  </div>
                ) : (
                  <div className="ob-tc-val">
                    <span className="ob-val-group ob-val-ellipsis">
                      {cleanSuffix ? (
                        <span className="ob-val-active">{cleanSuffix}</span>
                      ) : items[0]?.edits ? (
                        <span className="ob-val-sub">-edited</span>
                      ) : (
                        <>
                          <span className="ob-val-sym ob-dash">—</span>
                          <span className="ob-val-sub">None</span>
                        </>
                      )}
                    </span>
                    {cleanSuffix ? (
                      <button
                        type="button"
                        className="ob-tc-clear"
                        aria-label="Clear suffix"
                        onClick={(e) => { e.stopPropagation(); setSuffix(""); }}
                      >
                        ×
                      </button>
                    ) : (
                      <span className="ob-tc-chev">
                        <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M4 6l4 4 4-4" />
                        </svg>
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* FOLDER */}
            {NATIVE && (
              <div className="ob-tc ob-tc-folder">
                <span className="ob-lbl">Folder</span>
                <div className="ob-tc-val">
                  <Tip text={dir || "Ask every time"}>
                    <button type="button" className="ob-folder-trigger" onClick={pickExportFolder}>
                      <svg className="ob-folder-ico" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M2 4.5a1 1 0 0 1 1-1h3.1l1.4 1.6H13a1 1 0 0 1 1 1v5.9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5Z" />
                      </svg>
                      <span className="ob-folder-name">{dir ? baseName(dir) : "Ask"}</span>
                    </button>
                  </Tip>
                  {dir ? (
                    <button
                      type="button"
                      className="ob-tc-clear"
                      aria-label="Clear folder"
                      onClick={() => setDir(null)}
                    >
                      ×
                    </button>
                  ) : (
                    <span className="ob-tc-chev bright" onClick={pickExportFolder}>
                      <svg width="9.5" height="9.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M4 6l4 4 4-4" />
                      </svg>
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {single && hasLimit && estimate?.over && !calculating && (
            <div className="ex-warn ob-warn">
              Smallest at {activeLongEdge > 0 ? `${activeLongEdge}px` : `${activeScale}%`} is <strong>{fmtMB(estimate.size)}</strong> — lower {activeLongEdge > 0 ? "Long Edge" : "Scale"} to hit {targetMBn} MB.
            </div>
          )}

          {/* FOOTER */}
          <div className="ob-foot">
            <button type="button" className="ob-btn-cancel" onClick={onClose} disabled={exporting}>
              Cancel
            </button>
            <button type="button" className="ob-btn-export" onClick={doExport} disabled={exporting}>
              {exporting ? (progress || "Exporting…") : `Export${single ? "" : ` ${items.length}`}`}
            </button>
          </div>
        </div>

        {/* Preset Delete Confirmation Pop-up */}
        {confirmDelete && (
          <div className="ex-confirm-veil ob-confirm-veil" onClick={() => setConfirmDelete(null)}>
            <div className="ex-confirm ob-confirm" role="alertdialog" aria-label="Delete preset" onClick={(e) => e.stopPropagation()}>
              <div className="ex-confirm-title">Delete preset “{confirmDelete.name}”?</div>
              <div className="ex-confirm-sub">This only removes the preset shortcut. Exported files stay on disk.</div>
              <div className="ex-confirm-actions">
                <button type="button" className="ob-confirm-cancel" onClick={() => setConfirmDelete(null)}>Cancel</button>
                <button
                  type="button"
                  className="ex-btn-danger"
                  onClick={() => {
                    onDeletePreset(confirmDelete.id);
                    setConfirmDelete(null);
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default ExportDialog;
