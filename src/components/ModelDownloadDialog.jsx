import { useEffect, useRef } from "react";
import { SPARKLE } from "./ui.jsx";

const MODEL_META = {
  max: {
    title: "Download LaMa AI Model",
    subtitle: "Local structural inpainting · 198 MB",
    purpose: "Rebuilds large removed objects, edges, shadows, and textures with Fourier convolutions — stronger than Fast (MI-GAN) on big areas.",
    source: "huggingface.co/Carve/LaMa-ONNX",
    license: "Open-source · Apache-2.0 · SHA-256 verified",
    privacy: "Runs 100% locally on your computer. No internet connection is used after download — your photos never leave this device.",
  },
};

function ModelDownloadDialog({ modelKey, onConfirm, onCancel }) {
  const veilDownOnSelf = useRef(false);
  const info = MODEL_META[modelKey];

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); onCancel(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  if (!info) return null;

  return (
    <div
      className="veil"
      onPointerDown={(e) => { veilDownOnSelf.current = e.target === e.currentTarget; }}
      onPointerUp={(e) => {
        if (e.target === e.currentTarget && veilDownOnSelf.current) onCancel();
        veilDownOnSelf.current = false;
      }}
    >
      <div className="ex-dialog mdl-dialog" role="dialog" aria-label={info.title}>
        <div className="ex-head">
          <div className="mdl-ico">{SPARKLE}</div>
          <div className="ex-meta">
            <div className="ex-title">{info.title}</div>
            <div className="ex-stat">{info.subtitle}</div>
          </div>
          <button className="ex-close" onClick={onCancel} aria-label="Close">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>

        <p className="mdl-desc">{info.purpose}</p>

        <div className="ex-group">
          <div className="mdl-row">
            <span className="mdl-k">Source</span>
            <span className="mdl-v">{info.source}</span>
          </div>
          <div className="mdl-row">
            <span className="mdl-k">License</span>
            <span className="mdl-v">{info.license}</span>
          </div>
          <div className="mdl-row">
            <span className="mdl-k">Privacy</span>
            <span className="mdl-v mdl-priv">{info.privacy}</span>
          </div>
        </div>

        <div className="ex-foot">
          <span className="mdl-note">Mode unlocks automatically once downloaded</span>
          <div className="ex-actions">
            <button type="button" className="ex-btn-cancel" onClick={onCancel}>Cancel</button>
            <button type="button" className="ex-btn-primary" onClick={() => onConfirm(modelKey)}>Download</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default ModelDownloadDialog;
