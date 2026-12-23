import { useState, useRef, useEffect, useCallback } from "react";
import {
  NATIVE, fmtMB, fmtPresetSub, baseName, thumbURL, makeSizeSolver, bakeCanvas,
} from "../utils/photoUtils.js";
import { Tip, RangeTrack } from "./ui.jsx";

/* ============================================================
   EXPORT DIALOG — Two-Pane Pro Studio (Option B)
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
  const [confirmDelete, setConfirmDelete] = useState(null); // preset object awaiting delete confirmation
  const [template] = useState("{name}");
  const [keepExif, setKeepExif] = useState(false);
  const presetInputRef = useRef(null);
  const veilDownOnSelf = useRef(false);
  const closeOnVeil = useCallback((e) => {
    if (e.target === e.currentTarget && veilDownOnSelf.current && !exporting) onClose();
    veilDownOnSelf.current = false;
  }, [exporting, onClose]);
  const canvasCache = useRef({}); // scale -> canvas (browser fallback)
  const solverCache = useRef({}); // `${scale}|${mime}` -> solve() (browser fallback)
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
  const summaryEcho = [
    format.toUpperCase(),
    activeLongEdge > 0 ? `${activeLongEdge}px` : `${activeScale}%`,
    hasLimit ? `≤ ${targetMBn} MB` : `Q ${activeQuality}`,
  ].join(" · ");

  useEffect(() => {
    if (showPresetForm) presetInputRef.current?.focus();
  }, [showPresetForm]);

  const getSolver = useCallback(async (item, sc, mm) => {
    const cKey = `${sc}`;
    let canvas = canvasCache.current[cKey];
    if (!canvas) {
      canvas = await bakeCanvas(item.photo, item.edits, sc);
      canvasCache.current[cKey] = canvas;
    }
    const sKey = `${sc}|${mm}`;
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
          const { solve, canvas } = await getSolver(items[0], scale, mime);
          const res = await solve(targetBytes);
          if (alive) {
            setEstimate(res ? { size: res.blob.size, blob: res.blob, quality: res.quality, over: res.over, w: canvas.width, h: canvas.height } : null);
            setCalculating(false);
          }
        }
      } catch {
        if (alive) { setEstimate(null); setCalculating(false); }
      }
    }, delay);
    return () => { alive = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [single, items, mime, format, targetBytes, targetMBn, scale, activeScale, activeLongEdge, activeQuality, keepExif, getSolver]);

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
          const canvas = await bakeCanvas(photo, edits, scale);
          const solve = makeSizeSolver(canvas, mime);
          const res = await solve(targetBytes);
          if (!res) continue;
          const base = photo.name.replace(/\.[^.]+$/, "");
          prepared.push({ name: `${base}${edits ? "-edited" : ""}.${ext}`, blob: res.blob });
        }
      }
      for (const p of prepared) {
        browserDownload(p.blob, p.name);
        if (prepared.length > 1) await new Promise((r) => setTimeout(r, 350));
      }
      toast(prepared.length > 1 ? `Exported ${prepared.length} photos` : "Photo exported");
      onClose();
    } finally {
      setExporting(false);
      setProgress(null);
    }
  };

  const handleSavePreset = async () => {
    if (!presetName.trim() || exporting) return;
    const ok = await onSavePreset({
      name: presetName.trim(), format, targetMB: targetMBn, scale: activeScale, longEdge: activeLongEdge, quality: activeQuality, suffix: cleanSuffix, dir, template, keepExif,
    });
    if (ok) {
      setPresetName("");
      setShowPresetForm(false);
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
        else if (showPresetForm) setShowPresetForm(false);
        else onClose();
        return;
      }
      if (e.key === "Enter" && !confirmDelete) {
        const mod = e.metaKey || e.ctrlKey;
        if (mod) {
          e.preventDefault();
          doExportRef.current();
          return;
        }
        const t = e.target;
        if (t === presetInputRef.current) return;
        if (t?.tagName === "BUTTON") return;
        e.preventDefault();
        doExportRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [exporting, confirmDelete, showPresetForm, onClose]);

  const firstPhoto = items[0]?.photo;
  const thumbSrc = firstPhoto ? (firstPhoto.previewUrl || thumbURL(firstPhoto)) : null;

  return (
    <div
      className="veil"
      onPointerDown={(e) => { veilDownOnSelf.current = e.target === e.currentTarget; }}
      onPointerUp={closeOnVeil}
    >
      <div className="ex-dialog ex-studio" role="dialog" aria-label="Export">
        {/* LEFT PANE — Preview stage + Quick Presets */}
        <div className="ex-pane-left">
          <div className="ex-stage">
            {thumbSrc && <img src={thumbSrc} alt="" />}
            {!single && <span className="ex-thumb-badge">{items.length}</span>}
          </div>

          <div className="ex-left-meta">
            <div className="ex-title">
              {single ? firstPhoto.name : `Export ${items.length} Photos`}
            </div>
            <div className={`ex-stat ${hasLimit && estimate?.over && !calculating ? "warn" : ""}`}>
              {single ? (
                <>
                  {calculating && <span className="ex-spin" />}
                  {estimate ? (
                    <span style={calculating ? { opacity: 0.5 } : undefined}>
                      {estimate.maxed ? "Max · " : "~"}
                      <strong>{fmtMB(estimate.size)}</strong>
                      {" · "}Q {Math.round(estimate.quality * 100)}
                      {" · "}{estimate.w}×{estimate.h}
                    </span>
                  ) : calculating ? (
                    <span>Calculating…</span>
                  ) : (
                    <span>Estimate unavailable</span>
                  )}
                </>
              ) : (
                <span>
                  {hasLimit ? <>≤ <strong>{targetMBn} MB</strong> each</> : <strong>Q {activeQuality}</strong>}
                  {" · "}{format.toUpperCase()} · {activeLongEdge > 0 ? `${activeLongEdge}px` : `${activeScale}%`}
                </span>
              )}
            </div>
          </div>

          <div className="ex-presets-pane">
            <div className="ex-label">Quick Presets</div>
            {presets && presets.length > 0 ? (
              <div className="ex-preset-list">
                {presets.map((pr) => {
                  const sub = [fmtPresetSub(pr), pr.dir ? `→ ${baseName(pr.dir)}` : ""].filter(Boolean).join(" ");
                  return (
                    <div key={pr.id} className="ex-preset-wrap">
                      <button
                        type="button"
                        className="ex-preset-row"
                        disabled={exporting}
                        onClick={() => onRunPreset(pr)}
                      >
                        <span className="ex-pr-name">{pr.name}</span>
                        <span className="ex-pr-sub">{sub}</span>
                      </button>
                      {onDeletePreset && (
                        <button
                          type="button"
                          className="ex-pr-del"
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
              <div className="ex-presets-empty">No presets saved yet</div>
            )}
          </div>

          {onSavePreset && (
            <div className="ex-left-foot">
              {showPresetForm ? (
                <div className="ex-save-row">
                  <input
                    ref={presetInputRef}
                    type="text"
                    placeholder={dir ? `Name → ${baseName(dir)}` : "Preset name…"}
                    value={presetName}
                    onChange={(e) => setPresetName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); handleSavePreset(); } }}
                  />
                  <button
                    type="button"
                    className="ex-save-btn"
                    disabled={!presetName.trim() || exporting}
                    onClick={handleSavePreset}
                  >
                    {dir ? "Save" : "Save…"}
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                className={`ex-link ${showPresetForm ? "on" : ""}`}
                onClick={() => setShowPresetForm((s) => !s)}
              >
                {showPresetForm ? "Hide preset form" : "+ Save as preset"}
              </button>
            </div>
          )}
        </div>

        {/* RIGHT PANE — Settings form + footer */}
        <div className="ex-pane-right">
          <div className="ex-right-head">
            <span className="ex-right-title">Export Settings</span>
            <button
              type="button"
              className="ex-close"
              onClick={onClose}
              disabled={exporting}
              aria-label="Close"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
            </button>
          </div>

          <div className="ex-form">
            <div className="ex-frow">
              <span className="ex-row-k">Format</span>
              <div className="ex-fctrl">
                <div className="ex-seg ex-seg-full">
                  <button type="button" className={format === "jpeg" ? "on" : ""} onClick={() => setFormat("jpeg")}>JPEG</button>
                  <button type="button" className={format === "webp" ? "on" : ""} onClick={() => setFormat("webp")}>WebP</button>
                  {NATIVE && <button type="button" className={format === "avif" ? "on" : ""} onClick={() => setFormat("avif")}>AVIF</button>}
                </div>
              </div>
            </div>

            <div className="ex-frow ex-frow-top">
              <span className="ex-row-k">Dimensions</span>
              <div className="ex-fctrl ex-dim-stack">
                <div className="ex-seg ex-seg-full">
                  <button type="button" className={sizeMode === "scale" ? "on" : ""} onClick={() => setSizeMode("scale")}>Scale</button>
                  <button type="button" className={sizeMode === "longEdge" ? "on" : ""} onClick={() => setSizeMode("longEdge")}>Long Edge</button>
                </div>
                {sizeMode === "scale" ? (
                  <div className="ex-seg ex-seg-full">
                    {[100, 75, 50, 25].map((p) => (
                      <button type="button" key={p} className={scale === p ? "on" : ""} onClick={() => setScale(p)}>{p}%</button>
                    ))}
                  </div>
                ) : (
                  <div className="ex-dim-edge">
                    <div className="ex-seg">
                      {[2048, 3000, 4096].map((px) => (
                        <button
                          type="button"
                          key={px}
                          className={longEdge === px ? "on" : ""}
                          onClick={() => { setLongEdge(px); setLongEdgeInput(String(px)); }}
                        >
                          {px}
                        </button>
                      ))}
                    </div>
                    <div className="ex-px-num">
                      <input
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
                          const n = parseInt(longEdgeInput, 10);
                          const clamped = Number.isFinite(n) ? Math.min(20000, Math.max(128, n)) : longEdge;
                          setLongEdge(clamped);
                          setLongEdgeInput(String(clamped));
                        }}
                      />
                      <span>px</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {NATIVE && (
              <div className="ex-frow">
                <span className="ex-row-k">Quality</span>
                <div className={`ex-fctrl ex-q-row ${hasLimit ? "ex-row-dim" : ""}`}>
                  <div className="ex-q-track">
                    <RangeTrack
                      min={50} max={format === "avif" ? 90 : 100} step={1}
                      value={activeQuality || (qualityByFmt[format] ?? (format === "avif" ? 85 : 95))}
                      disabled={hasLimit}
                      onChange={(e) => setQualityByFmt((prev) => ({ ...prev, [format]: parseInt(e.target.value, 10) }))}
                      aria-label="Export quality"
                    />
                  </div>
                  {hasLimit ? (
                    <span className="ex-auto-pill">Auto ≤ {targetMBn} MB</span>
                  ) : (
                    <span className="ex-q-val">{activeQuality}</span>
                  )}
                </div>
              </div>
            )}

            <div className="ex-frow">
              <span className="ex-row-k">
                Max File Size <span className="ex-opt">optional</span>
              </span>
              <div className="ex-fctrl ex-fctrl-right">
                <div className={`ex-num ${hasLimit ? "" : "muted"}`}>
                  <input
                    type="number" min="0.1" step="0.1" value={targetMB}
                    placeholder="No limit"
                    onChange={(e) => setTargetMB(e.target.value)}
                    aria-label="Max file size in MB (optional)"
                  />
                  {hasLimit && <span>MB{single ? "" : " ea"}</span>}
                </div>
              </div>
            </div>

            {NATIVE && <div className="ex-divider" />}

            {NATIVE && (
              <div className="ex-frow ex-frow-top">
                <span className="ex-row-k" style={{ paddingTop: 4 }}>
                  Suffix <span className="ex-opt">optional</span>
                </span>
                <div className="ex-fctrl ex-suffix">
                  <input
                    type="text"
                    value={suffix}
                    placeholder={items[0]?.edits ? "-edited" : "None"}
                    onChange={(e) => setSuffix(e.target.value)}
                    aria-label="Filename suffix (optional)"
                  />
                  <span className="ex-suf-preview" title={previewName}>{previewName}</span>
                </div>
              </div>
            )}

            {NATIVE && (
              <div className="ex-frow">
                <Tip text="Adds camera, lens and date metadata to the exported file">
                  <span className="ex-row-k">Keep EXIF</span>
                </Tip>
                <div className="ex-fctrl ex-fctrl-right">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={keepExif}
                    aria-label="Keep EXIF"
                    className={`mac-toggle ${keepExif ? "on" : ""}`}
                    onClick={() => setKeepExif((v) => !v)}
                  />
                </div>
              </div>
            )}

            {NATIVE && (
              <div className="ex-frow">
                <span className="ex-row-k">
                  Folder <span className="ex-opt">optional</span>
                </span>
                <div className="ex-fctrl ex-fctrl-right">
                  <div className="ex-folder">
                    {dir ? (
                      <>
                        <Tip text={dir}>
                          <button type="button" className="ex-folder-btn set" onClick={pickExportFolder}>
                            {baseName(dir)}
                          </button>
                        </Tip>
                        <button
                          type="button"
                          className="ex-folder-clear"
                          aria-label="Clear folder"
                          onClick={() => setDir(null)}
                        >
                          ×
                        </button>
                      </>
                    ) : (
                      <button type="button" className="ex-folder-btn" onClick={pickExportFolder}>
                        Ask every time
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {single && hasLimit && estimate?.over && !calculating && (
            <div className="ex-warn">
              Smallest possible at {activeLongEdge > 0 ? `${activeLongEdge}px` : `${activeScale}%`} is <strong>{fmtMB(estimate.size)}</strong> — lower {activeLongEdge > 0 ? "Long Edge" : "Scale"} to hit {targetMBn} MB.
            </div>
          )}

          <div className="ex-right-spacer" />

          <div className="ex-foot">
            <span className="ex-echo">{summaryEcho}</span>
            <div className="ex-actions">
              <button type="button" className="ex-btn-cancel" onClick={onClose} disabled={exporting}>Cancel</button>
              <button type="button" className="ex-btn-export" onClick={doExport} disabled={exporting}>
                {exporting ? (progress || "Exporting…") : `Export${single ? "" : ` ${items.length}`}`}
              </button>
            </div>
          </div>
        </div>

        {/* Preset Delete Confirmation Pop-up */}
        {confirmDelete && (
          <div className="ex-confirm-veil" onClick={() => setConfirmDelete(null)}>
            <div className="ex-confirm" role="alertdialog" aria-label="Delete preset" onClick={(e) => e.stopPropagation()}>
              <div className="ex-confirm-title">Delete preset “{confirmDelete.name}”?</div>
              <div className="ex-confirm-sub">This only removes the preset shortcut. Exported files stay on disk.</div>
              <div className="ex-confirm-actions">
                <button type="button" className="ex-btn-cancel" onClick={() => setConfirmDelete(null)}>Cancel</button>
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
