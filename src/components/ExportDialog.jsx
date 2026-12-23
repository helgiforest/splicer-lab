import { useState, useRef, useEffect, useCallback } from "react";
import {
  NATIVE, fmtMB, baseName, thumbURL, makeSizeSolver, bakeCanvas,
} from "../utils/photoUtils.js";
import { Tip } from "./ui.jsx";

/* ============================================================
   EXPORT DIALOG — Photomator Glass (Option A)
   ============================================================ */
function ExportDialog({ items, onClose, onSavePreset, onDeletePreset, presets, onRunPreset, onExportNative, toast }) {
  const [format, setFormat] = useState("jpeg");
  const [targetMB, setTargetMB] = useState("");
  const [scale, setScale] = useState(100);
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

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape" && !exporting) {
        e.preventDefault();
        if (confirmDelete) setConfirmDelete(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [exporting, confirmDelete, onClose]);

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
            { format, targetMB: targetMBn, scale, keepExif }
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
  }, [single, items, mime, format, targetBytes, targetMBn, scale, keepExif, getSolver]);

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
      onExportNative(serial, { format, targetMB: targetMBn, scale, dir, template, keepExif });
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
      name: presetName.trim(), format, targetMB: targetMBn, scale, dir, template, keepExif,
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

  const firstPhoto = items[0]?.photo;
  const thumbSrc = firstPhoto ? (firstPhoto.previewUrl || thumbURL(firstPhoto)) : null;

  return (
    <div
      className="veil"
      onPointerDown={(e) => { veilDownOnSelf.current = e.target === e.currentTarget; }}
      onPointerUp={closeOnVeil}
    >
      <div className="ex-dialog" role="dialog" aria-label="Export">
        {/* Header: thumbnail + title + live estimate */}
        <div className="ex-head">
          <div className="ex-thumb">
            {thumbSrc && <img src={thumbSrc} alt="" />}
            {!single && <span className="ex-thumb-badge">{items.length}</span>}
          </div>
          <div className="ex-meta">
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
                  {hasLimit ? <>≤ <strong>{targetMBn} MB</strong> each</> : <strong>Max quality</strong>}
                  {" · "}{format.toUpperCase()} · {scale}%
                </span>
              )}
            </div>
          </div>
          <button
            className="ex-close"
            onClick={onClose}
            disabled={exporting}
            aria-label="Close"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>

        {/* Horizontal Quick Presets */}
        {presets && presets.length > 0 && (
          <div className="ex-section">
            <div className="ex-label">Quick Presets</div>
            <div className="ex-presets">
              {presets.map((pr) => {
                const fmtLabel = pr.format === "avif" ? "AVIF" : pr.format === "webp" ? "WebP" : "JPG";
                return (
                  <div key={pr.id} className="ex-preset-wrap">
                    <Tip text={`One-click export → ${baseName(pr.dir)}`}>
                      <button
                        className="ex-preset-card"
                        disabled={exporting}
                        onClick={() => onRunPreset(pr)}
                      >
                        <span className="ex-pr-name">{pr.name}</span>
                        <span className="ex-pr-sub">{pr.targetMB > 0 ? `≤${pr.targetMB} MB` : "Max"} · {fmtLabel}</span>
                      </button>
                    </Tip>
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
          </div>
        )}

        {/* Grouped macOS Settings Card */}
        <div className="ex-group">
          <div className="ex-row">
            <span className="ex-row-k">Format</span>
            <div className="ex-seg">
              <button className={format === "jpeg" ? "on" : ""} onClick={() => setFormat("jpeg")}>JPEG</button>
              <button className={format === "webp" ? "on" : ""} onClick={() => setFormat("webp")}>WebP</button>
              {NATIVE && <button className={format === "avif" ? "on" : ""} onClick={() => setFormat("avif")}>AVIF</button>}
            </div>
          </div>

          <div className="ex-row">
            <span className="ex-row-k">Scale</span>
            <div className="ex-seg">
              {[100, 75, 50, 25].map((p) => (
                <button key={p} className={scale === p ? "on" : ""} onClick={() => setScale(p)}>{p}%</button>
              ))}
            </div>
          </div>

          <div className="ex-row">
            <span className="ex-row-k">
              Max File Size <span className="ex-opt">optional</span>
            </span>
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

          {NATIVE && (
            <div className="ex-row">
              <Tip text="Adds camera, lens and date metadata to the exported file">
                <span className="ex-row-k">Keep EXIF</span>
              </Tip>
              <button
                type="button"
                role="switch"
                aria-checked={keepExif}
                aria-label="Keep EXIF"
                className={`mac-toggle ${keepExif ? "on" : ""}`}
                onClick={() => setKeepExif((v) => !v)}
              />
            </div>
          )}

          {NATIVE && (
            <div className="ex-row">
              <span className="ex-row-k">
                Folder <span className="ex-opt">optional</span>
              </span>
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
          )}
        </div>

        {/* Contextual warning only when target cannot be met at current scale */}
        {single && hasLimit && estimate?.over && !calculating && (
          <div className="ex-warn">
            Smallest possible at {scale}% is <strong>{fmtMB(estimate.size)}</strong> — lower Scale to hit {targetMBn} MB.
          </div>
        )}

        {/* Collapsible Save Preset Row */}
        {onSavePreset && showPresetForm && (
          <div className="ex-save-row">
            <input
              ref={presetInputRef}
              type="text"
              placeholder={dir ? `Preset name → ${baseName(dir)}` : "Preset name (picks folder on save)"}
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") handleSavePreset(); }}
            />
            <button
              className="ex-save-btn"
              disabled={!presetName.trim() || exporting}
              onClick={handleSavePreset}
            >
              {dir ? "Save" : "Save…"}
            </button>
          </div>
        )}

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

        {/* Footer */}
        <div className="ex-foot">
          {onSavePreset ? (
            <button
              type="button"
              className={`ex-link ${showPresetForm ? "on" : ""}`}
              onClick={() => setShowPresetForm((s) => !s)}
            >
              {showPresetForm ? "Hide preset" : "+ Save as preset"}
            </button>
          ) : <span />}
          <div className="ex-actions">
            <button type="button" className="ex-btn-cancel" onClick={onClose} disabled={exporting}>Cancel</button>
            <button type="button" className="ex-btn-primary" onClick={doExport} disabled={exporting}>
              {exporting ? (progress || "Exporting…") : `Export${single ? "" : ` ${items.length}`}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default ExportDialog;
