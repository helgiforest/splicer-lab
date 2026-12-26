import { memo, useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import "./styles.css";
import { isDefaultAdjust } from "../electron/colorAdjust.mjs";
import { setNeuralMode } from "../electron/removeTool.mjs";
import {
  NATIVE, photoURL, thumbURL, editSrcURL,
  uid, clamp, fmtSize, fmtPresetSub, baseName, isUnder, isImageFile, deriveRoot, imgCache, getCachedImage, loadImage,
  bakePreview, cachePreviewToDisk, filesFromDataTransfer,
  FILMSTRIP_MIN_H, FILMSTRIP_MAX_H, SIDEBAR_MIN_W, SIDEBAR_MAX_W, META_MIN_W, META_MAX_W,
} from "./utils/photoUtils.js";
import { appendExternalHistory } from "./utils/historyUtils.js";
import { I, Tip, RatingStars, CtxMenu, Thumb } from "./components/ui.jsx";
import { AI_MODES, redrawFills } from "./editor/GLImage.jsx";
import Editor from "./editor/Editor.jsx";
import ExportDialog from "./components/ExportDialog.jsx";
import ModelDownloadDialog from "./components/ModelDownloadDialog.jsx";

const IS_MAC = NATIVE && window.meridian.platform === "darwin";

/* ============================================================
   VIRTUALIZED GRID CELL (memoized for smooth 120Hz scrolling)
   ============================================================ */
let gridHoverTimer = 0;
const GridCell = memo(function GridCell({
  photo, idx, left, top, size, isSel, selectActive, onClick, onContext, onToggle,
}) {
  const warmFull = (immediate) => {
    if (selectActive) return;
    const url = editSrcURL(photo);
    if (getCachedImage(url)) return;
    clearTimeout(gridHoverTimer);
    if (immediate) loadImage(url).catch(() => {});
    else gridHoverTimer = setTimeout(() => { loadImage(url).catch(() => {}); }, 80);
  };
  return (
    <div
      style={{ position: "absolute", left, top, width: size, height: size }}
      className={`cell ${photo.rating > 0 ? "has-rating" : ""} ${isSel ? "selected" : ""} ${selectActive ? "selectmode" : ""}`}
      onMouseEnter={() => warmFull(false)}
      onPointerDown={() => warmFull(true)}
      onClick={(e) => onClick(photo, idx, e)}
      onContextMenu={(e) => onContext(photo.id, e)}
      onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
    >
      <Thumb src={photo.previewUrl || thumbURL(photo)} alt={photo.name} />
      <div
        className="check"
        onClick={(e) => { e.stopPropagation(); onToggle(photo.id, idx); }}
      >
        {isSel && I.check}
      </div>
      {photo.edits && <span className="cell-edited" aria-label="Edited" />}
      {photo.rating > 0 && <RatingStars count={photo.rating} size={10.5} gap={1.5} className="rbadge" />}
    </div>
  );
});

/* Fanned mini-print cover stack for sidebar folders (Option 3) */
function diskPathForFolder(label, items) {
  if (!label || label === "__imported__") return null;
  const p = items.find((x) => x.path && (x.folder === label || x.folder?.startsWith(label + "/")));
  if (!p) return null;
  const extra = p.folder === label ? 0 : p.folder.slice(label.length + 1).split("/").length;
  let cur = p.path.replace(/[\\/]+$/, "");
  for (let i = 0; i <= extra; i++) {
    const sep = Math.max(cur.lastIndexOf("/"), cur.lastIndexOf("\\"));
    if (sep <= 0) return null;
    cur = cur.slice(0, sep);
  }
  return cur;
}

function pickFolderPreviews(list) {
  const n = list.length;
  if (n === 0) return [];
  if (n === 1) return [list[0]];
  if (n === 2) return [list[1], list[0]];
  if (n === 3) return [list[1], list[2]];
  const lo = n >= 8 ? 2 : 1;
  const hi = n >= 8 ? n - 2 : n - 1;
  const i1 = lo + Math.floor((hi - lo) * 0.28);
  let i2 = lo + Math.floor((hi - lo) * 0.68);
  if (i2 === i1) i2 = Math.min(hi, i1 + 1);
  return [list[i1], list[i2]];
}

function FolderStack({ previews }) {
  if (!previews || !previews.length) return I.folder;
  const front = previews[0].previewUrl || thumbURL(previews[0]);
  const back = previews.length >= 2 ? (previews[1].previewUrl || thumbURL(previews[1])) : null;
  if (!back) {
    return (
      <span className="side-thumb">
        <img src={front} alt="" loading="lazy" decoding="async" />
      </span>
    );
  }
  return (
    <span className="side-stack" aria-hidden="true">
      <img className="st-back" src={back} alt="" loading="lazy" decoding="async" />
      <img className="st-front" src={front} alt="" loading="lazy" decoding="async" />
    </span>
  );
}

/* ============================================================
   APP
   ============================================================ */
export default function App() {
  const [photos, setPhotos] = useState([]);
  const [libLoaded, setLibLoaded] = useState(!NATIVE);
  const [selected, setSelected] = useState(new Set());
  const [activeFolder, setActiveFolder] = useState("__all__");
  const [thumb, setThumb] = useState(() => {
    try {
      const v = parseInt(localStorage.getItem("splicer.grid.thumb"), 10);
      return Number.isFinite(v) ? clamp(v, 88, 340) : 164;
    } catch { return 164; }
  });
  const [editingId, setEditingId] = useState(null);
  const [exportItems, setExportItems] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [toastMsg, setToastMsg] = useState(null);
  const [watchedRoots, setWatchedRoots] = useState([]);
  const [copiedAdjust, setCopiedAdjust] = useState(null);
  // AI for Remove (see AI_MODES): null until the user has chosen; aiInfo is
  // main's { cpus, memGB, lamaReady, lamaBytes }; lamaDl: { pct } while
  // LaMa downloads
  const [aiMode, setAiMode] = useState(null);
  const [aiInfo, setAiInfo] = useState(null);
  const [lamaDl, setLamaDl] = useState(null); // { model: "max", name: string, pct: number }
  const [pendingModelDl, setPendingModelDl] = useState(null); // "max" | null
  const [appUpdate, setAppUpdate] = useState(null); // { state: "available"|"downloading"|"ready", version, pct }
  const [presets, setPresets] = useState([]);      // export presets {id,name,format,targetMB,scale,dir}
  const [filmstripHeight, setFilmstripHeight] = useState(78); // persisted like theme — see the settings load/save effects below
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_MIN_W);         // persisted the same way — see the settings load/save effects below
  const [metaWidth, setMetaWidth] = useState(268);
  const [ctxMenu, setCtxMenu] = useState(null);    // {x, y, ids}
  const [collapsedFolders, setCollapsedFolders] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem("splicer.folders.collapsed") || "[]")); }
    catch { return new Set(); }
  });
  const toggleFolderCollapse = useCallback((label) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      try { localStorage.setItem("splicer.folders.collapsed", JSON.stringify([...next])); } catch {}
      return next;
    });
  }, []);
  const [minRating, setMinRating] = useState(0);   // sidebar rating filter
  const [busyExport, setBusyExport] = useState(null);
  const fileInput = useRef(null);
  const dragCount = useRef(0);
  const toastTimer = useRef(null);
  const busyExportTimer = useRef(null);
  const loadedOnce = useRef(false);
  const libLoadedRef = useRef(false);
  const globalUndoBusyRef = useRef(false);
  const watchedRootsRef = useRef([]);
  const sidebarResizeCleanupRef = useRef(null);
  const photosRef = useRef([]);
  const presetsRef = useRef([]);
  const undoStackRef = useRef([]);
  const redoStackRef = useRef([]);
  const MAX_GLOBAL_UNDO = 50;
  const saveMetaRef = useRef({ exportPresets: [], filmstripHeight: FILMSTRIP_MIN_H, sidebarWidth: SIDEBAR_MIN_W, metaWidth: 268, aiMode: null });
  useEffect(() => { photosRef.current = photos; }, [photos]);
  useEffect(() => { presetsRef.current = presets; }, [presets]);
  useEffect(() => { watchedRootsRef.current = watchedRoots; }, [watchedRoots]);
  useEffect(() => () => { if (sidebarResizeCleanupRef.current) sidebarResizeCleanupRef.current(); }, []);
  useEffect(() => {
    saveMetaRef.current = { exportPresets: presets, filmstripHeight, sidebarWidth, metaWidth, aiMode };
  }, [presets, filmstripHeight, sidebarWidth, metaWidth, aiMode]);

  useEffect(() => {
    const onMouseDown = (e) => {
      if (e.target?.closest?.("button")) {
        const ae = document.activeElement;
        if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) ae.blur();
        e.preventDefault();
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, []);

  const toast = useCallback((msg, action = null, ttl = 2600) => {
    setToastMsg(msg ? { text: msg, action } : null);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), action ? Math.max(ttl, 6000) : ttl);
  }, []);

  /* shows a result message (e.g. "Photo exported") in the same top-bar slot
     export progress already uses, instead of the bottom toast — so export
     feedback stays where the user was already looking, then clears itself */
  const flashBusy = useCallback((msg, ttl = 2600) => {
    clearTimeout(busyExportTimer.current);
    setBusyExport(msg);
    busyExportTimer.current = setTimeout(() => setBusyExport(null), ttl);
  }, []);

  const pushGlobalUndo = useCallback((entry) => {
    undoStackRef.current.push(entry);
    if (undoStackRef.current.length > MAX_GLOBAL_UNDO) {
      undoStackRef.current.splice(0, undoStackRef.current.length - MAX_GLOBAL_UNDO);
    }
    redoStackRef.current = [];
  }, []);

  const runGlobalUndo = useCallback(async (scopeFilter = null) => {
    if (globalUndoBusyRef.current) return false;
    const stack = undoStackRef.current;
    if (!stack.length) return false;
    const top = stack[stack.length - 1];
    if (scopeFilter && top.scope !== scopeFilter) return false;
    globalUndoBusyRef.current = true;
    stack.pop();
    try {
      await top.undo();
      redoStackRef.current.push(top);
      toast(`Undid: ${top.label}`);
      return true;
    } catch {
      stack.push(top);
      toast(`Couldn't undo: ${top.label}`);
      return false;
    } finally {
      globalUndoBusyRef.current = false;
    }
  }, [toast]);

  const runGlobalRedo = useCallback(async (scopeFilter = null) => {
    if (globalUndoBusyRef.current) return false;
    const stack = redoStackRef.current;
    if (!stack.length) return false;
    const top = stack[stack.length - 1];
    if (scopeFilter && top.scope !== scopeFilter) return false;
    globalUndoBusyRef.current = true;
    stack.pop();
    try {
      await top.redo();
      undoStackRef.current.push(top);
      toast(`Redid: ${top.label}`);
      return true;
    } catch {
      stack.push(top);
      toast(`Couldn't redo: ${top.label}`);
      return false;
    } finally {
      globalUndoBusyRef.current = false;
    }
  }, [toast]);

  const undoRemoval = useCallback(async (removedPhotos, roots, silent = false) => {
    setPhotos((prev) => {
      const have = new Set(prev.map((p) => p.id));
      return [...prev, ...removedPhotos.filter((p) => !have.has(p.id))];
    });
    if (NATIVE && roots.length) {
      const updated = await window.meridian.watchRoots(roots);
      watchedRootsRef.current = updated;
      setWatchedRoots(updated);
    }
    if (!silent) toast("Restored");
  }, [toast]);


  /* ---- persistent library (native) ---- */
  useEffect(() => {
    if (!NATIVE || loadedOnce.current) return;
    loadedOnce.current = true;
    (async () => {
      const { items, missing, watchedRoots: roots, settings } = await window.meridian.loadLibrary();
      const loadedItems = items.map((rec) => ({
        ...rec,
        sizeBytes: rec.sizeBytes ?? rec.size ?? 0,
        mtime: rec.mtime ?? 0,
        rating: rec.rating ?? 0,
        url: photoURL(rec.path),
      }));
      photosRef.current = loadedItems;
      setPhotos(loadedItems);
      const nextPresets = Array.isArray(settings?.exportPresets)
        ? settings.exportPresets.filter((pr) => !(pr?.name === "Max Quality" && pr?.targetMB === 0.05))
        : [];
      if (Array.isArray(settings?.exportPresets)) setPresets(nextPresets);
      const nextStrip = typeof settings?.filmstripHeight === "number" ? clamp(settings.filmstripHeight, FILMSTRIP_MIN_H, FILMSTRIP_MAX_H) : FILMSTRIP_MIN_H;
      const nextSide = typeof settings?.sidebarWidth === "number" ? clamp(settings.sidebarWidth, SIDEBAR_MIN_W, SIDEBAR_MAX_W) : SIDEBAR_MIN_W;
      const nextMeta = typeof settings?.metaWidth === "number" ? clamp(settings.metaWidth, META_MIN_W, META_MAX_W) : 268;
      const nextAi = AI_MODES.some((m) => m.key === settings?.aiMode) ? settings.aiMode : null;
      if (typeof settings?.filmstripHeight === "number") setFilmstripHeight(nextStrip);
      if (typeof settings?.sidebarWidth === "number") setSidebarWidth(nextSide);
      if (typeof settings?.metaWidth === "number") setMetaWidth(nextMeta);
      if (nextAi) setAiMode(nextAi);
      saveMetaRef.current = { exportPresets: nextPresets, filmstripHeight: nextStrip, sidebarWidth: nextSide, metaWidth: nextMeta, aiMode: nextAi };
      const nextRoots = roots || [];
      watchedRootsRef.current = nextRoots;
      setWatchedRoots(nextRoots);
      libLoadedRef.current = true;
      setLibLoaded(true);
      window.meridian.rescanRoots?.();
      if (missing > 0) toast(`${missing} photo${missing > 1 ? "s" : ""} removed — files no longer on disk`);
      const needPv = items.filter((it) => it.edits && !it.previewUrl && it.path && it.w && it.h);
      if (needPv.length) {
        (async () => {
          for (const it of needPv) {
            try {
              const url = await bakePreview(editSrcURL(it), it.w, it.h, it.edits, 560, null);
              if (url) {
                const cur = photosRef.current.find((x) => x.id === it.id);
                if (cur && cur.edits === it.edits && !cur.previewUrl) {
                  cachePreviewToDisk(it.path, url);
                  setPhotos((prev) => prev.map((x) => (x.id === it.id && x.edits === it.edits && !x.previewUrl ? { ...x, previewUrl: url } : x)));
                }
              }
            } catch {}
            await new Promise((r) => setTimeout(r, 16));
          }
        })();
      }
    })();
  }, [toast]);

  /* ---- helper: records [{path,name,folder,w?,h?}] -> photo objects with dims ---- */
  const loadRecords = useCallback(async (records) => {
    const base = Date.now();
    const loaded = [];
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const url = photoURL(r.path);
      if (r.w > 0 && r.h > 0) {
        loaded.push({
          id: uid(), path: r.path, name: r.name, folder: r.folder || "",
          url, w: r.w, h: r.h,
          sizeBytes: r.size || 0, mtime: r.mtime || 0, rating: 0,
          addedAt: base + i, edits: null, previewUrl: null,
        });
        continue;
      }
      try {
        const img = await loadImage(url);
        loaded.push({
          id: uid(), path: r.path, name: r.name, folder: r.folder || "",
          url, w: img.naturalWidth, h: img.naturalHeight,
          sizeBytes: r.size || 0, mtime: r.mtime || 0, rating: 0,
          addedAt: base + i, edits: null, previewUrl: null,
        });
      } catch {
        imgCache.delete(url);
      }
    }
    return loaded;
  }, []);

  /* ---- live folder sync: watched folders push changes from disk ---- */
  useEffect(() => {
    if (!NATIVE) return;
    const off = window.meridian.onFolderScan(async ({ root, records }) => {
      if (!watchedRootsRef.current.includes(root)) return;
      const present = new Set(records.map((r) => r.path));
      const currentPaths = new Set(photosRef.current.map((p) => p.path));
      const fresh = records.filter((r) => !currentPaths.has(r.path));
      const loaded = await loadRecords(fresh);
      if (!watchedRootsRef.current.includes(root)) return;

      const latest = photosRef.current;
      const removedIds = new Set(
        latest
          .filter((p) => p.path && isUnder(p.path, root) && !present.has(p.path))
          .map((p) => p.id)
      );
      const removed = removedIds.size;
      const recByPath = new Map(records.map((r) => [r.path, r]));
      setPhotos((prev) => {
        const kept = prev
          .filter((p) => !p.path || !isUnder(p.path, root) || present.has(p.path))
          .map((p) => {
            const r = p.path && recByPath.get(p.path);
            if (r && (r.size !== p.sizeBytes || r.mtime !== p.mtime)) {
              return { ...p, sizeBytes: r.size, mtime: r.mtime };
            }
            return p;
          });
        const keptPaths = new Set(kept.map((p) => p.path));
        const add = loaded.filter((p) => !keptPaths.has(p.path));
        return add.length ? [...kept, ...add] : kept;
      });
      if (removed > 0) {
        if (editingIdRef.current && removedIds.has(editingIdRef.current)) setEditingId(null);
        setSelected((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const id of removedIds) if (next.delete(id)) changed = true;
          return changed ? next : prev;
        });
      }

      if (loaded.length || removed) {
        const parts = [];
        if (loaded.length) parts.push(`+${loaded.length}`);
        if (removed) parts.push(`−${removed}`);
        toast(`"${baseName(root)}" synced (${parts.join(", ")})`);
      }
    });
    return off;
  }, [loadRecords, toast]);

  const saveTimerRef = useRef(null);
  useEffect(() => {
    if (!NATIVE || !libLoaded) return;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      const serializable = photos.map(({ url, previewUrl, ...rest }) => rest);
      window.meridian.saveLibrary(serializable, { exportPresets: presets, filmstripHeight, sidebarWidth, metaWidth, aiMode });
    }, 400);
    return () => clearTimeout(saveTimerRef.current);
  }, [photos, libLoaded, presets, filmstripHeight, sidebarWidth, metaWidth, aiMode]);

  useEffect(() => {
    if (!NATIVE) return;
    const flush = () => {
      if (!libLoadedRef.current) return;
      clearTimeout(saveTimerRef.current);
      const serializable = photosRef.current.map(({ url, previewUrl, ...rest }) => rest);
      window.meridian.saveLibrary(serializable, saveMetaRef.current);
    };
    window.addEventListener("beforeunload", flush);
    return () => window.removeEventListener("beforeunload", flush);
  }, []);

  /* ---- AI for Remove: mode → the fill code here and in main (export),
     then re-render the fills with the new engine ---- */
  useEffect(() => {
    if (!NATIVE) return;
    window.meridian.aiInfo().then(setAiInfo).catch(() => {});
    const offLama = window.meridian.onLamaDownloadProgress(({ received, total }) => {
      setLamaDl({ model: "max", name: "LaMa", pct: Math.floor((received / total) * 100) });
    });
    const offUpd = window.meridian.onUpdateStatus?.((st) => setAppUpdate(st));
    return () => { offLama?.(); offUpd?.(); };
  }, []);
  useEffect(() => {
    if (!NATIVE) return;
    setNeuralMode(aiMode, !!aiInfo?.lamaReady);
    window.meridian.aiSetMode(aiMode);
    redrawFills();
  }, [aiMode, aiInfo?.lamaReady]);
  const startModelDownload = useCallback(async (m) => {
    setPendingModelDl(null);
    if (lamaDl || m !== "max") return;
    setLamaDl({ model: "max", name: "LaMa", pct: 0 });
    const r = await window.meridian.downloadLama().catch((err) => ({ ok: false, error: String(err?.message || err) }));
    setLamaDl(null);
    if (r.ok) {
      setAiInfo((i) => ({ ...i, lamaReady: true }));
      setAiMode("max");
      toast("LaMa downloaded — Max mode is ready");
    } else {
      toast(`Couldn't download LaMa (${r.error})`);
    }
  }, [lamaDl, toast]);
  const chooseAiMode = useCallback((m) => {
    if (m === "max" && !aiInfo?.lamaReady) {
      if (lamaDl) { toast(`Downloading ${lamaDl.name} (${lamaDl.pct}%)…`); return; }
      setPendingModelDl("max");
      return;
    }
    setAiMode(m);
  }, [aiInfo, lamaDl, toast]);

  /* ---- import: native records [{path, name, folder}] ---- */
  const addNativeRecords = useCallback(async (records) => {
    if (!records || !records.length) { toast("No supported images found"); return; }
    const existing = new Set(photosRef.current.map((p) => p.path));
    const fresh = records.filter((r) => !existing.has(r.path));
    if (!fresh.length) { toast("These photos are already in the library"); return; }
    const loaded = await loadRecords(fresh);
    if (!loaded.length) { toast("Couldn't decode those files"); return; }
    setPhotos((prev) => {
      const havePaths = new Set(prev.map((p) => p.path));
      const add = loaded.filter((p) => !havePaths.has(p.path));
      return add.length ? [...prev, ...add] : prev;
    });
    if (loaded.every((p) => !p.folder)) setActiveFolder("__imported__");
    toast(`Imported ${loaded.length} photo${loaded.length > 1 ? "s" : ""}`);
  }, [loadRecords, toast]);

  /* ---- import: browser fallback [{file, folder}] ---- */
  const addBrowserFiles = useCallback(async (entries) => {
    if (!entries.length) { toast("No supported images found"); return; }
    const base = Date.now();
    const loaded = [];
    for (let i = 0; i < entries.length; i++) {
      const { file, folder } = entries[i];
      const url = URL.createObjectURL(file);
      try {
        const img = await loadImage(url);
        loaded.push({
          id: uid(), name: file.name, folder: folder || "",
          url, w: img.naturalWidth, h: img.naturalHeight,
          sizeBytes: file.size || 0, mtime: file.lastModified || 0, rating: 0,
          addedAt: base + i, edits: null, previewUrl: null,
        });
      } catch {
        URL.revokeObjectURL(url);
        imgCache.delete(url);
      }
    }
    if (!loaded.length) { toast("Couldn't decode those files"); return; }
    setPhotos((prev) => [...prev, ...loaded]);
    if (loaded.every((p) => !p.folder)) setActiveFolder("__imported__");
    toast(`Imported ${loaded.length} photo${loaded.length > 1 ? "s" : ""}`);
  }, [toast]);

  const importPhotosOrFolder = async () => {
    if (NATIVE) {
      const paths = await window.meridian.pickFilesOrFolder();
      if (!paths?.length) return;
      const { records, roots } = await window.meridian.importPaths(paths);
      if (roots?.length) {
        const merged = [...watchedRootsRef.current, ...roots.filter((r) => !watchedRootsRef.current.includes(r))];
        watchedRootsRef.current = merged;
        setWatchedRoots(merged);
      }
      await addNativeRecords(records);
    } else {
      fileInput.current?.click();
    }
  };

  const onPickFiles = (e) => {
    const list = Array.from(e.target.files || [])
      .filter(isImageFile)
      .map((file) => {
        const rel = file.webkitRelativePath || "";
        const folder = rel.includes("/") ? rel.split("/").slice(0, -1).join("/") : "";
        return { file, folder };
      });
    addBrowserFiles(list);
    e.target.value = "";
  };

  const onDrop = async (e) => {
    e.preventDefault();
    dragCount.current = 0;
    setDragOver(false);
    if (NATIVE) {
      const paths = Array.from(e.dataTransfer.files || [])
        .map((f) => {
          try { return window.meridian.getPathForFile(f); } catch { return null; }
        })
        .filter(Boolean);
      const { records, roots } = await window.meridian.importPaths(paths);
      if (roots?.length) {
        const merged = [...watchedRootsRef.current, ...roots.filter((r) => !watchedRootsRef.current.includes(r))];
        watchedRootsRef.current = merged;
        setWatchedRoots(merged);
      }
      addNativeRecords(records);
    } else {
      const entries = await filesFromDataTransfer(e.dataTransfer);
      addBrowserFiles(entries);
    }
  };

  /* ---- library derived state: hierarchical folder tree ---- */
  const folderTree = useMemo(() => {
    const buckets = new Map(); // label -> photos[] in the whole subtree
    for (const p of photos) {
      if (!p.folder) continue;
      const parts = p.folder.split("/");
      let acc = "";
      for (let i = 0; i < parts.length; i++) {
        acc = i ? `${acc}/${parts[i]}` : parts[i];
        let arr = buckets.get(acc);
        if (!arr) { arr = []; buckets.set(acc, arr); }
        arr.push(p);
      }
    }
    const sorted = [...buckets.keys()].sort((a, b) => a.localeCompare(b));
    const hasChildSet = new Set();
    for (const label of sorted) {
      const slash = label.lastIndexOf("/");
      if (slash > 0) hasChildSet.add(label.slice(0, slash));
    }
    return sorted.map((label) => {
      const list = buckets.get(label) || [];
      const previews = pickFolderPreviews(list);
      return {
        label,
        depth: label.split("/").length - 1,
        name: label.split("/").pop(),
        count: list.length,
        hasChildren: hasChildSet.has(label),
        cover: previews[0] || null,
        previews,
      };
    });
  }, [photos]);

  /* ---- loose photos imported individually (no folder) → virtual "Imported" folder ---- */
  const looseNode = useMemo(() => {
    const list = photos.filter((p) => !p.folder);
    if (!list.length) return null;
    const previews = pickFolderPreviews(list);
    return {
      label: "__imported__",
      depth: 0,
      name: "Imported",
      count: list.length,
      hasChildren: false,
      cover: previews[0] || null,
      previews,
    };
  }, [photos]);

  const visible = useMemo(() => {
    let list = photos;
    if (activeFolder === "__edited__") list = list.filter((p) => p.edits);
    else if (activeFolder === "__imported__") list = list.filter((p) => !p.folder);
    else if (activeFolder !== "__all__") {
      // a folder node shows its whole subtree
      list = list.filter(
        (p) => p.folder === activeFolder || (p.folder && p.folder.startsWith(activeFolder + "/"))
      );
    }
    if (minRating > 0) list = list.filter((p) => (p.rating || 0) >= minRating);
    return [...list].sort((a, b) => a.addedAt - b.addedAt);
  }, [photos, activeFolder, minRating]);

  useEffect(() => {
    if (activeFolder !== "__all__" && activeFolder !== "__edited__" &&
        !(activeFolder === "__imported__" && looseNode) &&
        !folderTree.some((n) => n.label === activeFolder)) {
      setActiveFolder("__all__");
    }
  }, [folderTree, looseNode, activeFolder]);

  /* ---- selection / delete ---- */
  const toggleSelect = (id) => {
    setSelected((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  };
  const clearSelection = () => { setSelected(new Set()); };

  const copyAdjust = useCallback((adj) => {
    if (!adj || isDefaultAdjust(adj)) { toast("No develop edits to copy"); return; }
    setCopiedAdjust(JSON.parse(JSON.stringify(adj)));
    toast("Develop settings copied (Cmd+Shift+V to paste)");
  }, [toast]);

  const pasteAdjustToIds = useCallback((ids) => {
    if (!copiedAdjust || !ids || !ids.length) return;
    const idSet = new Set(ids);
    const cloned = JSON.parse(JSON.stringify(copiedAdjust));
    const targets = photosRef.current.filter((p) => idSet.has(p.id));
    if (!targets.length) return;
    const prevState = targets.map((p) => ({
      id: p.id, path: p.path, edits: p.edits, previewUrl: p.previewUrl, history: p.history,
    }));
    const nextMap = new Map();
    for (const p of targets) {
      const baseEdits = p.edits || { theta: 0, qcx: 0, qcy: 0, cw: p.w, ch: p.h };
      const nextEdits = { ...baseEdits, adjust: cloned };
      const history = appendExternalHistory(p, nextEdits, "Paste Develop Settings", "hint:Paste Develop Settings");
      nextMap.set(p.id, { id: p.id, path: p.path, edits: nextEdits, previewUrl: p.previewUrl, history: history || undefined });
    }
    let undone = false;
    setPhotos((prev) => prev.map((p) => {
      const nxt = nextMap.get(p.id);
      return nxt ? { ...p, edits: nxt.edits, history: nxt.history } : p;
    }));
    const label = `Paste edits (${targets.length} ${targets.length === 1 ? "photo" : "photos"})`;
    const restorePrevPreviews = (list) => {
      for (const s of list) {
        if (!s.edits) {
          cachePreviewToDisk(s.path, null);
        } else if (typeof s.previewUrl === "string" && s.previewUrl.startsWith("data:")) {
          cachePreviewToDisk(s.path, s.previewUrl);
        } else if (s.path && s.w && s.h) {
          bakePreview(editSrcURL(s), s.w, s.h, s.edits, 560, null).then((url) => {
            if (!url) return;
            const cur = photosRef.current.find((x) => x.id === s.id);
            if (cur && cur.edits === s.edits) {
              cachePreviewToDisk(s.path, url);
              setPhotos((prev) => prev.map((x) => (x.id === s.id && x.edits === s.edits ? { ...x, previewUrl: url } : x)));
            }
          }).catch(() => {});
        }
      }
    };
    const prevWithDims = targets.map((p) => ({
      id: p.id, path: p.path, w: p.w, h: p.h, url: p.url, edits: p.edits, previewUrl: p.previewUrl, history: p.history,
    }));
    pushGlobalUndo({
      label,
      scope: "library",
      undo: () => {
        undone = true;
        const byId = new Map(prevWithDims.map((s) => [s.id, s]));
        setPhotos((prev) => prev.map((p) => {
          const s = byId.get(p.id);
          if (!s) return p;
          const pv = s.edits && !(typeof s.previewUrl === "string" && s.previewUrl.startsWith("data:")) ? null : s.previewUrl;
          return { ...p, edits: s.edits, previewUrl: pv, history: s.history };
        }));
        restorePrevPreviews(prevWithDims);
      },
      redo: () => {
        undone = false;
        setPhotos((prev) => prev.map((p) => {
          const nxt = nextMap.get(p.id);
          return nxt ? { ...p, edits: nxt.edits, previewUrl: nxt.previewUrl, history: nxt.history } : p;
        }));
        for (const nxt of nextMap.values()) {
          if (typeof nxt.previewUrl === "string" && nxt.previewUrl.startsWith("data:")) cachePreviewToDisk(nxt.path, nxt.previewUrl);
        }
      },
    });
    toast(`Pasted edits to ${targets.length} ${targets.length === 1 ? "photo" : "photos"}`);
    (async () => {
      for (const p of targets) {
        const nxt = nextMap.get(p.id);
        if (!nxt) continue;
        try {
          const url = await bakePreview(editSrcURL(p), p.w, p.h, nxt.edits, 560, null);
          if (url) {
            nxt.previewUrl = url;
            if (!undone) {
              const cur = photosRef.current.find((x) => x.id === p.id);
              if (cur && cur.edits === nxt.edits) {
                if (p.path) cachePreviewToDisk(p.path, url);
                setPhotos((prev) => prev.map((x) => (x.id === p.id && x.edits === nxt.edits ? { ...x, previewUrl: url } : x)));
              }
            }
          }
        } catch {}
      }
    })();
  }, [copiedAdjust, toast, pushGlobalUndo]);

  /* Global Library keyboard shortcuts:
     Cmd+Z / Cmd+Shift+Z undo/redo Library actions (and preset deletions inside ExportDialog);
     Esc clears selection; Cmd+Shift+C / Cmd+Shift+V copy & batch-paste Develop settings. */
  useEffect(() => {
    if (editingId || ctxMenu) return;
    const onKey = (e) => {
      const tag = e.target?.tagName;
      const inTextField = (tag === "INPUT" && e.target.type !== "range") || tag === "TEXTAREA";
      if (inTextField) return;
      if ((e.metaKey || e.ctrlKey) && e.code === "KeyZ" && !e.altKey) {
        const scopeFilter = exportItems ? "preset" : null;
        if (e.shiftKey) {
          const top = redoStackRef.current[redoStackRef.current.length - 1];
          if (top && (!scopeFilter || top.scope === scopeFilter)) {
            e.preventDefault();
            runGlobalRedo(scopeFilter);
          }
        } else {
          const top = undoStackRef.current[undoStackRef.current.length - 1];
          if (top && (!scopeFilter || top.scope === scopeFilter)) {
            e.preventDefault();
            runGlobalUndo(scopeFilter);
          }
        }
        return;
      }
      if (exportItems) return;
      if (e.key === "Escape" && selected.size > 0) {
        clearSelection();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyC" && selected.size === 1) {
        e.preventDefault();
        const id = [...selected][0];
        const p = photosRef.current.find((x) => x.id === id);
        if (p) copyAdjust(p.edits?.adjust);
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyV" && selected.size > 0 && copiedAdjust) {
        e.preventDefault();
        pasteAdjustToIds([...selected]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingId, ctxMenu, exportItems, selected, copiedAdjust, copyAdjust, pasteAdjustToIds, runGlobalUndo, runGlobalRedo]);

  const undoResetSelected = useCallback((prevState, silent = false) => {
    const byId = new Map(prevState.map((x) => [x.id, x]));
    setPhotos((prev) => prev.map((p) => {
      const found = byId.get(p.id);
      if (!found) return p;
      const pv = found.edits && !(typeof found.previewUrl === "string" && found.previewUrl.startsWith("data:")) ? null : found.previewUrl;
      return { ...p, edits: found.edits, previewUrl: pv, history: found.history };
    }));
    for (const p of prevState) {
      if (!p.edits) continue;
      if (typeof p.previewUrl === "string" && p.previewUrl.startsWith("data:")) {
        cachePreviewToDisk(p.path, p.previewUrl);
      } else if (p.path && p.w && p.h) {
        bakePreview(editSrcURL(p), p.w, p.h, p.edits, 560, null).then((url) => {
          if (!url) return;
          const cur = photosRef.current.find((x) => x.id === p.id);
          if (cur && cur.edits === p.edits) {
            cachePreviewToDisk(p.path, url);
            setPhotos((prev) => prev.map((x) => (x.id === p.id && x.edits === p.edits ? { ...x, previewUrl: url } : x)));
          }
        }).catch(() => {});
      }
    }
    if (!silent) toast("Restored edits");
  }, [toast]);

  const resetSelected = () => {
    const targets = photosRef.current.filter((p) => selected.has(p.id) && p.edits);
    if (!targets.length) return;
    const prevState = targets.map((p) => ({ id: p.id, path: p.path, w: p.w, h: p.h, url: p.url, edits: p.edits, previewUrl: p.previewUrl, history: p.history }));
    const nextHistMap = new Map();
    for (const p of targets) {
      nextHistMap.set(p.id, appendExternalHistory(p, null, "Reset All", "reset:all") || undefined);
    }
    const idSet = new Set(targets.map((p) => p.id));
    const applyReset = () => {
      setPhotos((prev) => prev.map((p) => (
        idSet.has(p.id) ? { ...p, edits: null, previewUrl: null, history: nextHistMap.get(p.id) } : p
      )));
      for (const p of targets) cachePreviewToDisk(p.path, null);
    };
    applyReset();
    pushGlobalUndo({
      label: `Reset ${targets.length} ${targets.length === 1 ? "photo" : "photos"}`,
      scope: "library",
      undo: () => undoResetSelected(prevState, true),
      redo: applyReset,
    });
    toast(
      `Reset ${targets.length} photo${targets.length === 1 ? "" : "s"}`,
      { label: "Undo", fn: () => runGlobalUndo() }
    );
  };

  /* ---- migrate: folders imported before watching existed start syncing
         automatically, without re-adding them ---- */
  const migrated = useRef(false);
  useEffect(() => {
    if (!NATIVE || !libLoaded || migrated.current) return;
    migrated.current = true;
    (async () => {
      const have = new Set(watchedRoots.map((r) => r.replace(/\\/g, "/")));
      const roots = new Set();
      for (const p of photosRef.current) {
        const r = deriveRoot(p);
        if (r && !have.has(r)) roots.add(r);
      }
      if (roots.size) {
        const updated = await window.meridian.watchRoots([...roots]);
        watchedRootsRef.current = updated;
        setWatchedRoots(updated);
      }
    })();
  }, [libLoaded, watchedRoots]);

  /* ---- per-folder sync toggle (sidebar) ---- */
  const rootForGroup = useCallback((group) =>
    watchedRoots.find((r) => baseName(r) === group) || null,
  [watchedRoots]);

  /* ---- remove a whole folder from the library ---- */
  const removeFolder = useCallback(async (folderLabel) => {
    const pruneSelectionAndEditor = (idSet) => {
      if (editingIdRef.current && idSet.has(editingIdRef.current)) setEditingId(null);
      setSelected((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of idSet) if (next.delete(id)) changed = true;
        return changed ? next : prev;
      });
    };
    if (folderLabel === "__imported__") {
      const targets = photosRef.current.filter((p) => !p.folder);
      if (!targets.length) return;
      const idSet = new Set(targets.map((p) => p.id));
      const doRemove = () => {
        setPhotos((prev) => prev.filter((p) => !idSet.has(p.id)));
        pruneSelectionAndEditor(idSet);
      };
      doRemove();
      pushGlobalUndo({
        label: `Remove "Imported" (${targets.length})`,
        scope: "library",
        undo: () => undoRemoval(targets, [], true),
        redo: doRemove,
      });
      toast(
        `Removed "Imported" (${targets.length} photo${targets.length > 1 ? "s" : ""})${NATIVE ? " — files stay on disk" : ""}`,
        { label: "Undo", fn: () => runGlobalUndo() }
      );
      return;
    }
    const group = folderLabel.split("/")[0];
    const inFolder = (p) =>
      p.folder === folderLabel || (p.folder && p.folder.startsWith(folderLabel + "/"));
    const targets = photosRef.current.filter(inFolder);
    if (!targets.length) return;
    const isRoot = !folderLabel.includes("/");
    const unwatched = [];
    if (NATIVE && isRoot) {
      const watched = rootForGroup(group);
      if (watched) {
        const nextRoots = watchedRootsRef.current.filter((r) => r !== watched);
        watchedRootsRef.current = nextRoots;
        setWatchedRoots(nextRoots);
        await window.meridian.unwatchRoot(watched);
        unwatched.push(watched);
      }
    }
    const idSet = new Set(targets.map((p) => p.id));
    const doRemove = async () => {
      if (NATIVE && unwatched.length) {
        const nextRoots = watchedRootsRef.current.filter((r) => !unwatched.includes(r));
        watchedRootsRef.current = nextRoots;
        setWatchedRoots(nextRoots);
        for (const w of unwatched) await window.meridian.unwatchRoot(w);
      }
      setPhotos((prev) => prev.filter((p) => !idSet.has(p.id)));
      pruneSelectionAndEditor(idSet);
    };
    setPhotos((prev) => prev.filter((p) => !idSet.has(p.id)));
    pruneSelectionAndEditor(idSet);
    pushGlobalUndo({
      label: `Remove "${folderLabel.split("/").pop()}"`,
      scope: "library",
      undo: () => undoRemoval(targets, unwatched, true),
      redo: doRemove,
    });
    toast(
      `Removed "${folderLabel.split("/").pop()}" (${targets.length} photo${targets.length > 1 ? "s" : ""})${NATIVE ? " — files stay on disk" : ""}`,
      { label: "Undo", fn: () => runGlobalUndo() }
    );
  }, [rootForGroup, toast, undoRemoval, pushGlobalUndo, runGlobalUndo]);

  /* ---- ratings ---- */
  const setRatingMany = useCallback((ids, rating, recordUndo = true) => {
    const idSet = new Set(ids);
    const targets = photosRef.current.filter((p) => idSet.has(p.id));
    if (!targets.length) return;
    const prevRatings = targets.map((p) => ({ id: p.id, rating: p.rating || 0 }));
    if (prevRatings.every((r) => r.rating === rating)) return;
    setPhotos((prev) => prev.map((p) => (idSet.has(p.id) ? { ...p, rating } : p)));
    if (recordUndo) {
      pushGlobalUndo({
        label: rating ? `Rate ${rating}★` : "Clear rating",
        scope: "library",
        undo: () => {
          const byId = new Map(prevRatings.map((r) => [r.id, r.rating]));
          setPhotos((prev) => prev.map((p) => (byId.has(p.id) ? { ...p, rating: byId.get(p.id) } : p)));
        },
        redo: () => {
          setPhotos((prev) => prev.map((p) => (idSet.has(p.id) ? { ...p, rating } : p)));
        },
      });
    }
  }, [pushGlobalUndo]);

  const setRating = useCallback((id, rating) => {
    // Inside Editor, Editor owns Cmd+Z (via metaUndo) so stars don't enter photo History
    setRatingMany([id], rating, !editingIdRef.current);
  }, [setRatingMany]);

  /* ---- export presets & context menu ---- */
  useEffect(() => {
    if (!NATIVE || !window.meridian.onExportProgress) return;
    const off = window.meridian.onExportProgress(({ done, total, name }) => {
      clearTimeout(busyExportTimer.current);
      if (done < total) setBusyExport(`Exporting ${done + 1} / ${total}${name ? ` — ${name}` : ""}…`);
      else setBusyExport(null);
    });
    return off;
  }, []);

  const openContextMenu = useCallback((photoId, x, y) => {
    const ids = selected.has(photoId) && selected.size > 0 ? [...selected] : [photoId];
    setCtxMenu({ x, y, type: "export", ids });
  }, [selected]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e) => { if (e.key === "Escape") close(); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("click", close); window.removeEventListener("keydown", onKey); };
  }, [ctxMenu]);

  const serializeItems = useCallback((ids) =>
    photosRef.current
      .filter((p) => ids.includes(p.id) && p.path)
      .map((p) => ({ path: p.path, name: p.name, edits: p.edits })),
  []);

  const removePhotosByIds = useCallback((ids) => {
    const idSet = new Set(ids);
    const targets = photosRef.current.filter((p) => idSet.has(p.id));
    if (!targets.length) return;
    const doRemove = () => {
      if (editingIdRef.current && idSet.has(editingIdRef.current)) setEditingId(null);
      setPhotos((prev) => prev.filter((p) => !idSet.has(p.id)));
      setSelected((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of idSet) if (next.delete(id)) changed = true;
        return changed ? next : prev;
      });
    };
    doRemove();
    pushGlobalUndo({
      label: `Remove ${targets.length} ${targets.length === 1 ? "photo" : "photos"}`,
      scope: "library",
      undo: () => undoRemoval(targets, [], true),
      redo: doRemove,
    });
    toast(
      `Removed ${targets.length} photo${targets.length > 1 ? "s" : ""}${NATIVE ? " — files stay on disk" : ""}`,
      { label: "Undo", fn: () => runGlobalUndo() }
    );
  }, [toast, undoRemoval, pushGlobalUndo, runGlobalUndo]);

  const resetPhotosByIds = useCallback((ids) => {
    const idSet = new Set(ids);
    const targets = photosRef.current.filter((p) => idSet.has(p.id) && p.edits);
    if (!targets.length) return;
    const prevState = targets.map((p) => ({ id: p.id, path: p.path, w: p.w, h: p.h, url: p.url, edits: p.edits, previewUrl: p.previewUrl, history: p.history }));
    const nextHistMap = new Map();
    for (const p of targets) {
      nextHistMap.set(p.id, appendExternalHistory(p, null, "Reset All", "reset:all") || undefined);
    }
    const targetIds = new Set(targets.map((p) => p.id));
    const applyReset = () => {
      setPhotos((prev) => prev.map((p) => (
        targetIds.has(p.id) ? { ...p, edits: null, previewUrl: null, history: nextHistMap.get(p.id) } : p
      )));
      for (const p of targets) cachePreviewToDisk(p.path, null);
    };
    applyReset();
    pushGlobalUndo({
      label: `Reset ${targets.length} ${targets.length === 1 ? "photo" : "photos"}`,
      scope: "library",
      undo: () => undoResetSelected(prevState, true),
      redo: applyReset,
    });
    toast(
      `Reset ${targets.length} photo${targets.length === 1 ? "" : "s"}`,
      { label: "Undo", fn: () => runGlobalUndo() }
    );
  }, [toast, pushGlobalUndo, runGlobalUndo, undoResetSelected]);

  const runPreset = useCallback(async (preset, ids) => {
    setCtxMenu(null);
    const items = serializeItems(ids);
    if (!items.length) return;
    clearTimeout(busyExportTimer.current);
    setBusyExport(`Exporting ${items.length}…`);
    try {
      const res = await window.meridian.exportPhotos(items, {
        format: preset.format, targetMB: preset.targetMB, scale: preset.scale,
        longEdge: preset.longEdge || 0, quality: preset.quality || 0, suffix: preset.suffix || "",
        dir: preset.dir, template: preset.template || "{name}", keepExif: !!preset.keepExif,
      });
      if (res.ok) {
        const msg = `"${preset.name}": exported ${res.exported}${res.failed ? `, ${res.failed} failed` : ""} → ${baseName(res.dir)}`;
        flashBusy(msg);
        const revealPath = res.filePath || res.dir;
        if (revealPath && window.meridian.showInFolder) {
          toast(msg, { label: "Show in Finder", fn: () => window.meridian.showInFolder(revealPath) });
        }
      } else {
        setBusyExport(null);
      }
    } catch {
      setBusyExport(null);
    }
  }, [serializeItems, flashBusy, toast]);

  /* fires from ExportDialog's Export button, which closes itself immediately
     — this runs the actual native export in the background, independent of
     the (by-then-unmounted) dialog, with progress surfaced through the same
     persistent busyExport indicator runPreset above already uses */
  const runExport = useCallback(async (serial, opts) => {
    clearTimeout(busyExportTimer.current);
    setBusyExport(serial.length > 1 ? `Exporting ${serial.length}…` : "Exporting…");
    try {
      const res = await window.meridian.exportPhotos(serial, {
        format: opts.format, targetMB: opts.targetMB, scale: opts.scale,
        longEdge: opts.longEdge || 0, quality: opts.quality || 0, suffix: opts.suffix || "",
        dir: opts.dir || null, template: opts.template, keepExif: opts.keepExif,
      });
      if (res.canceled) { setBusyExport(null); return; }
      const msg = serial.length > 1
        ? `Exported ${res.exported}${res.failed ? `, ${res.failed} failed` : ""}`
        : "Photo exported";
      flashBusy(msg);
      const revealPath = res.filePath || res.dir;
      if (revealPath && window.meridian.showInFolder) {
        toast(msg, { label: "Show in Finder", fn: () => window.meridian.showInFolder(revealPath) });
      }
    } catch {
      setBusyExport(null);
    }
  }, [flashBusy, toast]);

  const savePreset = useCallback(async (draft) => {
    const dir = draft.dir || await window.meridian.pickDir();
    if (!dir) return false;
    setPresets((prev) => [...prev, { ...draft, dir, id: uid() }]);
    toast(`Preset "${draft.name}" saved → ${baseName(dir)}`);
    return true;
  }, [toast]);

  const deletePreset = useCallback((id) => {
    const idx = presetsRef.current.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const removed = presetsRef.current[idx];
    setPresets((prev) => prev.filter((p) => p.id !== id));
    pushGlobalUndo({
      label: `Delete preset "${removed.name}"`,
      scope: "preset",
      undo: () => {
        setPresets((prev) => {
          if (prev.some((p) => p.id === removed.id)) return prev;
          const next = prev.slice();
          next.splice(Math.min(idx, next.length), 0, removed);
          return next;
        });
      },
      redo: () => setPresets((prev) => prev.filter((p) => p.id !== removed.id)),
    });
    toast(`Deleted preset "${removed.name}"`, { label: "Undo", fn: () => runGlobalUndo("preset") });
  }, [pushGlobalUndo, runGlobalUndo, toast]);

  /* ---- editor plumbing ---- */
  const editingPhoto = photos.find((p) => p.id === editingId) || null;
  useEffect(() => {
    if (libLoaded && editingId && !editingPhoto) setEditingId(null);
  }, [libLoaded, editingId, editingPhoto]);

  const editorSiblings = useMemo(() => {
    if (!editingPhoto) return [];
    if (visible.some((p) => p.id === editingPhoto.id)) return visible;
    return photos
      .filter((p) => p.folder === editingPhoto.folder)
      .sort((a, b) => a.addedAt - b.addedAt);
  }, [photos, visible, editingPhoto]);

  const applyEdits = (edits, previewUrl, targetId = editingId) => {
    setPhotos((prev) => prev.map((p) => (p.id === targetId ? { ...p, edits, previewUrl } : p)));
  };

  const setPhotoHistory = useCallback((id, history) => {
    setPhotos((prev) => prev.map((p) => (p.id === id ? { ...p, history: history || undefined } : p)));
  }, []);

  /* previewUrl === undefined: the Editor is baking the new preview in the
     background (see setPhotoPreview) — keep the old one meanwhile so the
     switch itself never waits on a bake. */
  const switchEditing = (prevId, edits, previewUrl, nextId, history) => {
    setPhotos((prev) => prev.map((p) => (p.id === prevId
      ? {
          ...p,
          edits,
          previewUrl: previewUrl === undefined ? (edits ? p.previewUrl : null) : previewUrl,
          ...(history !== undefined ? { history: history || undefined } : null),
        }
      : p)));
    setEditingId(nextId);
  };

  const setPhotoPreview = useCallback((id, previewUrl) => {
    setPhotos((prev) => prev.map((p) => (p.id === id ? { ...p, previewUrl: p.edits ? previewUrl : null } : p)));
  }, []);

  const openExportFromEditor = (liveEdits) => {
    if (!editingPhoto) return;
    setExportItems([{ photo: editingPhoto, edits: liveEdits }]);
  };

  /* overrideId/overrideEdits: the Editor's Export button calls onApply()
     (an async setPhotos) immediately before this — since that update isn't
     flushed yet, `photos` here would still hold the pre-edit version of
     whichever photo is currently open. The override lets that one call site
     hand over the edits it just computed directly, instead of this reading
     stale state a render behind. */
  const exportSelected = (overrideId, overrideEdits) => {
    const items = photos
      .filter((p) => selected.has(p.id))
      .map((p) => ({ photo: p, edits: p.id === overrideId ? overrideEdits : p.edits }));
    if (items.length) setExportItems(items);
  };

  const anchorIdx = useRef(null);

  /* ---- virtualized grid: only visible cells are rendered ---- */
  const gridRef = useRef(null);
  const galHeadRef = useRef(null);
  const headHRef = useRef(0);
  const [scrollRow, setScrollRow] = useState(0);
  const [gridSize, setGridSize] = useState({ w: 0, h: 0 });
  const scrollRaf = useRef(false);
  const rowHRef = useRef(170);
  const thumbFloatRef = useRef(thumb);
  const thumbRafRef = useRef(0);
  const zoomAnchorRef = useRef(null);
  const colsRef = useRef(1);
  const visibleLenRef = useRef(0);
  const editingIdRef = useRef(null);
  editingIdRef.current = editingId;
  visibleLenRef.current = visible.length;
  const gridMounted = photos.length > 0 && visible.length > 0;
  const galTitle = activeFolder === "__all__"
    ? "All Photos"
    : activeFolder === "__edited__"
      ? "Edited"
      : activeFolder === "__imported__"
        ? "Imported"
        : activeFolder.split("/").pop();
  const galEditedCount = activeFolder === "__edited__" ? 0 : visible.filter((p) => p.edits).length;
  const galSub = [
    `${visible.length} ${visible.length === 1 ? "photo" : "photos"}`,
    galEditedCount > 0 ? `${galEditedCount} edited` : null,
    minRating > 0 ? `★${minRating}+` : null,
  ].filter(Boolean).join(" · ");
  useLayoutEffect(() => {
    headHRef.current = galHeadRef.current?.offsetHeight || 0;
  }, [gridMounted, galTitle, galSub]);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => {
      headHRef.current = galHeadRef.current?.offsetHeight || 0;
      setGridSize({ w: el.clientWidth, h: el.clientHeight });
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [gridMounted]);
  useEffect(() => {
    if (gridRef.current) gridRef.current.scrollTop = 0;
    setScrollRow(0);
  }, [activeFolder, minRating]);
  const GAP = 16, PADG = 20;
  const cols = Math.max(1, Math.floor((gridSize.w - PADG * 2 + GAP) / (thumb + GAP)));
  const cellW = cols > 0 ? (gridSize.w - PADG * 2 - GAP * (cols - 1)) / cols : thumb;
  const rowH = cellW + GAP;
  rowHRef.current = rowH;
  colsRef.current = cols;
  /* Trackpad pinch (ctrlKey) and Ctrl/Cmd + mouse wheel zoom the library grid */
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (editingIdRef.current) return;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      if (!dy) return;
      const isPinch = e.ctrlKey && !e.metaKey && Math.abs(dy) < 25;
      const factor = isPinch
        ? Math.exp(-dy * 0.012)
        : Math.exp(-clamp(dy, -120, 120) * 0.0022);
      const nextFloat = clamp(thumbFloatRef.current * factor, 88, 340);
      thumbFloatRef.current = nextFloat;
      if (el.scrollTop > 2 && !zoomAnchorRef.current) {
        const relY = clamp(e.clientY - el.getBoundingClientRect().top, 0, el.clientHeight);
        const docY = el.scrollTop + relY - headHRef.current;
        const oldRowH = Math.max(1, rowHRef.current);
        const oldCols = Math.max(1, colsRef.current);
        const anchorRow = Math.max(0, Math.floor(docY / oldRowH));
        const anchorIdx = Math.min(Math.max(0, visibleLenRef.current - 1), anchorRow * oldCols);
        const fracY = clamp((docY - anchorRow * oldRowH) / oldRowH, 0, 1);
        zoomAnchorRef.current = { idx: anchorIdx, fracY, viewY: relY };
      }
      if (!thumbRafRef.current) {
        thumbRafRef.current = requestAnimationFrame(() => {
          thumbRafRef.current = 0;
          const rounded = Math.round(thumbFloatRef.current);
          setThumb((prev) => {
            if (prev === rounded) {
              zoomAnchorRef.current = null;
              return prev;
            }
            return rounded;
          });
          try { localStorage.setItem("splicer.grid.thumb", String(rounded)); } catch {}
        });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (thumbRafRef.current) {
        cancelAnimationFrame(thumbRafRef.current);
        thumbRafRef.current = 0;
      }
    };
  }, [gridMounted]);
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const el = gridRef.current;
    if (!anchor || !el) return;
    const newRow = Math.floor(anchor.idx / cols);
    const targetTop = Math.max(0, headHRef.current + (newRow + anchor.fracY) * rowH - anchor.viewY);
    el.scrollTop = targetTop;
    const nextScrollRow = Math.max(0, Math.floor((targetTop - headHRef.current) / Math.max(1, rowH)));
    setScrollRow((prev) => (prev === nextScrollRow ? prev : nextScrollRow));
    zoomAnchorRef.current = null;
  }, [thumb, cols, rowH]);
  const onGridScroll = useCallback(() => {
    if (scrollRaf.current) return;
    scrollRaf.current = true;
    requestAnimationFrame(() => {
      scrollRaf.current = false;
      const el = gridRef.current;
      if (!el) return;
      const next = Math.max(0, Math.floor((el.scrollTop - headHRef.current) / Math.max(1, rowHRef.current)));
      setScrollRow((prev) => (prev === next ? prev : next));
    });
  }, []);
  const totalRows = Math.ceil(visible.length / cols);
  const totalH = Math.max(0, totalRows * rowH - GAP) + PADG;
  const visRows = Math.ceil(gridSize.h / Math.max(1, rowH));
  const startRow = Math.max(0, scrollRow - 3);
  const endRow = Math.min(totalRows, scrollRow + visRows + 4);
  const winStart = startRow * cols;
  const winEnd = Math.min(visible.length, endRow * cols);

  const rangeSelect = useCallback((ids) => {
    setSelected((s) => new Set([...s, ...ids]));
  }, []);

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const selectedSizeRef = useRef(selected.size);
  selectedSizeRef.current = selected.size;

  const cellClick = useCallback((p, idx, e) => {
    if (e.shiftKey && anchorIdx.current !== null) {
      const [a, b] = [Math.min(anchorIdx.current, idx), Math.max(anchorIdx.current, idx)];
      rangeSelect(visibleRef.current.slice(a, b + 1).map((x) => x.id));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      toggleSelect(p.id);
      anchorIdx.current = idx;
      return;
    }
    if (selectedSizeRef.current > 0) {
      toggleSelect(p.id);
      anchorIdx.current = idx;
    } else {
      setEditingId(p.id);
    }
  }, [rangeSelect]);

  const cellContext = useCallback((photoId, e) => {
    if (!NATIVE) return;
    e.preventDefault();
    openContextMenu(photoId, e.clientX, e.clientY);
  }, [openContextMenu]);

  const cellToggle = useCallback((photoId, idx) => {
    toggleSelect(photoId);
    anchorIdx.current = idx;
  }, []);

  return (
    <div
      className={`app ${IS_MAC ? "mac" : ""}`}
      onDragEnter={(e) => { e.preventDefault(); dragCount.current++; setDragOver(true); }}
      onDragLeave={() => { dragCount.current--; if (dragCount.current <= 0) { dragCount.current = 0; setDragOver(false); } }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
    >
      {IS_MAC && <div className="mac-titlebar" aria-hidden="true" />}

      {!editingPhoto && (busyExport || appUpdate) && (
        <div className="lib-status-float">
          {busyExport ? (
            <div className="topbar-progress">{busyExport}</div>
          ) : appUpdate.state === "downloading" ? (
            <div className="upd-pill">
              <span>Updating v{appUpdate.version}… {appUpdate.pct || 0}%</span>
              <span className="dl-bar"><i style={{ width: `${Math.max(4, appUpdate.pct || 0)}%` }} /></span>
            </div>
          ) : appUpdate.state === "installing" ? (
            <div className="upd-pill">
              <i className="spin" />
              <span>Installing v{appUpdate.version}…</span>
            </div>
          ) : appUpdate.state === "ready" ? (
            <button
              className="upd-pill ready"
              onClick={() => window.meridian.installUpdate().then((r) => { if (r && !r.ok) toast(`Update failed: ${r.error || "unknown error"}`); })}
            >
              Restart to update v{appUpdate.version}
            </button>
          ) : appUpdate.state === "error" ? (
            <button className="upd-pill" onClick={() => window.meridian.downloadUpdate()}>
              Retry update v{appUpdate.version}
            </button>
          ) : (
            <button className="upd-pill" onClick={() => window.meridian.downloadUpdate()}>
              Update v{appUpdate.version} ↓
            </button>
          )}
        </div>
      )}

      <div className="body">
        <div className="sidebar" style={{ width: sidebarWidth }}>
          <div className="sidebar-scroll">
          <button className={`side-item ${activeFolder === "__all__" ? "active" : ""}`} onClick={() => setActiveFolder("__all__")}>
            {I.photos} All Photos <span className="count">{photos.length}</span>
          </button>
          <button className={`side-item ${activeFolder === "__edited__" ? "active" : ""}`} onClick={() => setActiveFolder("__edited__")}>
            {I.edited} Edited <span className="count">{photos.filter((p) => p.edits).length}</span>
          </button>
          <div className="side-label">Rating</div>
          <div className="side-rating">
            {[1, 2, 3, 4, 5].map((n) => (
              <Tip key={n} text={`Show ★${n} and up`}>
                <button
                  className={n <= minRating ? "lit" : ""}
                  onClick={() => setMinRating((m) => (m === n ? 0 : n))}
                >
                  ★
                </button>
              </Tip>
            ))}
            {minRating > 0 && (
              <Tip text="Clear filter">
                <button className="clear" onClick={() => setMinRating(0)} aria-label="Clear filter">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
                </button>
              </Tip>
            )}
          </div>
          {(looseNode || folderTree.length > 0) && <div className="side-label">Folders</div>}
          {looseNode && (
            <button
              key="__imported__"
              className={`side-item side-folder ${activeFolder === "__imported__" ? "active" : ""}`}
              style={{ paddingLeft: 6 }}
              onClick={() => setActiveFolder("__imported__")}
              onContextMenu={(e) => {
                e.preventDefault();
                setCtxMenu({ x: e.clientX, y: e.clientY, type: "folder", label: "__imported__", name: "Imported" });
              }}
            >
              <span className="side-chev-spacer" aria-hidden="true" />
              <FolderStack previews={looseNode.previews} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Imported</span>
              <span className="count">{looseNode.count}</span>
            </button>
          )}
          {folderTree.filter((node) => {
            if (!collapsedFolders.size) return true;
            const parts = node.label.split("/");
            let acc = "";
            for (let i = 0; i < parts.length - 1; i++) {
              acc = i ? `${acc}/${parts[i]}` : parts[i];
              if (collapsedFolders.has(acc)) return false;
            }
            return true;
          }).map((node) => {
            const { label: f, depth, name, count, previews, hasChildren } = node;
            const isCollapsed = collapsedFolders.has(f);
            return (
              <button
                key={f}
                className={`side-item side-folder ${activeFolder === f ? "active" : ""}`}
                style={{ paddingLeft: 6 + depth * 12 }}
                onClick={() => setActiveFolder(f)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtxMenu({ x: e.clientX, y: e.clientY, type: "folder", label: f, name });
                }}
              >
                {hasChildren ? (
                  <span
                    className={`side-chev ${isCollapsed ? "closed" : ""}`}
                    role="button"
                    aria-label={isCollapsed ? `Expand ${name}` : `Collapse ${name}`}
                    onClick={(e) => { e.stopPropagation(); toggleFolderCollapse(f); }}
                  >
                    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 4.5 6 7.5 9 4.5"/></svg>
                  </span>
                ) : (
                  <span className="side-chev-spacer" aria-hidden="true" />
                )}
                <FolderStack previews={previews} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
                <span className="count">{count}</span>
              </button>
            );
          })}
          </div>
          {!NATIVE && (
            <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={onPickFiles} />
          )}
          {photos.length > 0 && (
            <div className="sidebar-foot">
              <button
                type="button"
                className={`import-drop ${dragOver ? "drag" : ""}`}
                onClick={importPhotosOrFolder}
              >
                <span className="import-drop-ico">{I.import}</span>
                <span className="import-drop-txt">
                  <strong>Import</strong>
                  <span>Drop photos or folders</span>
                </span>
              </button>
            </div>
          )}
        </div>

        <div
          className="sidebar-resize"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            if (sidebarResizeCleanupRef.current) sidebarResizeCleanupRef.current();
            const startX = e.clientX;
            const startW = sidebarWidth;
            const move = (ev) => {
              const dx = ev.clientX - startX; // dragging right grows the sidebar
              setSidebarWidth(clamp(startW + dx, SIDEBAR_MIN_W, SIDEBAR_MAX_W));
            };
            const cleanup = () => {
              window.removeEventListener("pointermove", move);
              window.removeEventListener("pointerup", cleanup);
              window.removeEventListener("pointercancel", cleanup);
              window.removeEventListener("blur", cleanup);
              sidebarResizeCleanupRef.current = null;
            };
            sidebarResizeCleanupRef.current = cleanup;
            window.addEventListener("pointermove", move);
            window.addEventListener("pointerup", cleanup, { once: true });
            window.addEventListener("pointercancel", cleanup, { once: true });
            window.addEventListener("blur", cleanup, { once: true });
          }}
        />

        <div className="main">
          {photos.length === 0 ? (
            <div className="empty">
              <div className="empty-card">
                <div className="empty-ico" aria-hidden="true">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M21 15l-5-5-9 9"/></svg>
                </div>
                <h2>{libLoaded ? "Your library is empty" : "Loading library…"}</h2>
                {libLoaded && (
                  <>
                    <p>Drop photos or folders anywhere in this window, or use the import button. Originals on disk are never modified — every edit can be reverted.</p>
                    <div className="row">
                      <button className="btn primary" onClick={importPhotosOrFolder}>{I.import} Import photos or a folder</button>
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : visible.length === 0 ? (
            <div className="empty-filter">
              <p>No photos match the current filter.</p>
              <div className="ef-tags">
                {activeFolder !== "__all__" && (
                  <span className="ef-tag">
                    {activeFolder === "__edited__" ? "Edited" : activeFolder === "__imported__" ? "Imported" : activeFolder.split("/").pop()}
                  </span>
                )}
                {minRating > 0 && <span className="ef-tag">★{minRating}+</span>}
              </div>
              <button
                className="btn ghost"
                onClick={() => { setActiveFolder("__all__"); setMinRating(0); }}
              >
                Reset filters
              </button>
            </div>
          ) : (
            <div className="gridwrap" ref={gridRef} onScroll={onGridScroll} style={{ padding: 0 }}>
              <div className="gal-head" ref={galHeadRef}>
                <div className="gal-head-text">
                  <h1 className="gal-title">{galTitle}</h1>
                  <div className="gal-sub">{galSub}</div>
                </div>
              </div>
              <div style={{ position: "relative", height: totalH }}>
                {visible.slice(winStart, winEnd).map((p, i) => {
                  const idx = winStart + i;
                  const row = Math.floor(idx / cols), col = idx % cols;
                  return (
                    <GridCell
                      key={p.id}
                      photo={p}
                      idx={idx}
                      left={PADG + col * (cellW + GAP)}
                      top={row * rowH}
                      size={cellW}
                      isSel={selected.has(p.id)}
                      selectActive={selected.size > 0}
                      onClick={cellClick}
                      onContext={cellContext}
                      onToggle={cellToggle}
                    />
                  );
                })}
              </div>
            </div>
          )}
          {selected.size > 0 && !editingPhoto && (
            <div className="sel-dock glass" role="toolbar" aria-label="Selection actions">
              <span className="sel-dock-count"><strong>{selected.size}</strong> selected</span>
              <span className="sel-dock-sep" aria-hidden="true" />
              {copiedAdjust && (
                <button
                  type="button"
                  className="sel-dock-btn"
                  onClick={() => pasteAdjustToIds([...selected])}
                >
                  Paste
                </button>
              )}
              <button
                type="button"
                className="sel-dock-btn"
                onClick={resetSelected}
              >
                Reset Edits
              </button>
              <button
                type="button"
                className="sel-dock-export"
                onClick={() => exportSelected()}
              >
                {I.export}
                <span>Export</span>
              </button>
              <button
                type="button"
                className="sel-dock-x"
                aria-label="Cancel selection"
                onClick={clearSelection}
              >
                {I.close}
              </button>
            </div>
          )}
          {dragOver && <div className="dropveil">Drop photos or folders to import</div>}
        </div>
      </div>

      {editingPhoto && (
        <Editor
          photo={editingPhoto}
          siblings={editorSiblings}
          suppressKeys={!!exportItems || !!pendingModelDl || !!ctxMenu}
          busyExport={busyExport}
          appUpdate={appUpdate}
          onClose={() => setEditingId(null)}
          onApply={applyEdits}
          onSwitch={switchEditing}
          onHistoryChange={setPhotoHistory}
          onPreviewReady={setPhotoPreview}
          onExport={openExportFromEditor}
          onExportSelected={exportSelected}
          selected={selected}
          onToggleSel={toggleSelect}
          onRangeSel={rangeSelect}
          onClearSel={clearSelection}
          onContextExport={NATIVE ? openContextMenu : null}
          onRate={setRating}
          toast={toast}
          filmstripHeight={filmstripHeight}
          onFilmstripResize={setFilmstripHeight}
          metaWidth={metaWidth}
          onMetaResize={setMetaWidth}
          aiMode={aiMode}
          aiInfo={aiInfo}
          lamaDl={lamaDl}
          onAiMode={chooseAiMode}
          copiedAdjust={copiedAdjust}
          onCopyAdjust={copyAdjust}
        />
      )}

      {pendingModelDl && (
        <ModelDownloadDialog
          modelKey={pendingModelDl}
          onConfirm={startModelDownload}
          onCancel={() => setPendingModelDl(null)}
        />
      )}

      {exportItems && (
        <ExportDialog
          items={exportItems}
          onClose={() => setExportItems(null)}
          onSavePreset={NATIVE ? savePreset : null}
          onDeletePreset={NATIVE ? deletePreset : null}
          presets={NATIVE ? presets : []}
          onRunPreset={(pr) => {
            const ids = exportItems.map((i) => i.photo.id);
            setExportItems(null);
            runPreset(pr, ids);
          }}
          onExportNative={runExport}
          toast={toast}
        />
      )}

      {ctxMenu && ctxMenu.type === "folder" && (() => {
        const folderDiskPath = NATIVE ? diskPathForFolder(ctxMenu.label, photosRef.current) : null;
        return (
          <CtxMenu x={ctxMenu.x} y={ctxMenu.y}>
            <div className="cm-title">{ctxMenu.name}</div>
            {folderDiskPath && (
              <>
                <div
                  className="cm-item"
                  onClick={() => { setCtxMenu(null); window.meridian.showInFolder?.(folderDiskPath); }}
                >
                  <div className="cm-main">
                    <span className="cm-name">{IS_MAC ? "Reveal in Finder" : "Show in folder"}</span>
                  </div>
                </div>
                <div className="cm-sep" />
              </>
            )}
            <div
              className="cm-item"
              onClick={() => { const f = ctxMenu.label; setCtxMenu(null); removeFolder(f); }}
            >
              <div className="cm-main">
                <span className="cm-name" style={{ color: "var(--danger)" }}>Remove folder from library</span>
                <span className="cm-sub">files stay on disk</span>
              </div>
            </div>
          </CtxMenu>
        );
      })()}

      {ctxMenu && ctxMenu.type === "export" && (
        <CtxMenu x={ctxMenu.x} y={ctxMenu.y}>
          <div className="cm-title">{ctxMenu.ids.length > 1 ? `${ctxMenu.ids.length} photos` : "Photo"}</div>
          <div className="cm-stars">
            {[1, 2, 3, 4, 5].map((n) => {
              const first = photosRef.current.find((x) => x.id === ctxMenu.ids[0]);
              const lit = first && (first.rating || 0) >= n;
              return (
                <button
                  key={n}
                  className={lit ? "lit" : ""}
                  onClick={() => {
                    const ids = ctxMenu.ids;
                    const nextVal = first && first.rating === n ? 0 : n;
                    setCtxMenu(null);
                    setRatingMany(ids, nextVal, true);
                  }}
                >
                  ★
                </button>
              );
            })}
          </div>
          <div className="cm-sep" />
          {ctxMenu.ids.length === 1 && (() => {
            const p = photosRef.current.find((x) => x.id === ctxMenu.ids[0]);
            return p?.edits?.adjust && !isDefaultAdjust(p.edits.adjust) ? (
              <div className="cm-item" onClick={() => { setCtxMenu(null); copyAdjust(p.edits.adjust); }}>
                <div className="cm-main"><span className="cm-name">Copy Develop settings</span></div>
              </div>
            ) : null;
          })()}
          {copiedAdjust && !(editingId && ctxMenu.ids.includes(editingId)) && (
            <div className="cm-item" onClick={() => { const ids = ctxMenu.ids; setCtxMenu(null); pasteAdjustToIds(ids); }}>
              <div className="cm-main">
                <span className="cm-name">Paste Develop settings{ctxMenu.ids.length > 1 ? ` (${ctxMenu.ids.length})` : ""}</span>
              </div>
            </div>
          )}
          {!(editingId && ctxMenu.ids.includes(editingId)) && ctxMenu.ids.some((id) => photosRef.current.find((x) => x.id === id)?.edits) && (
            <div className="cm-item" onClick={() => { const ids = ctxMenu.ids; setCtxMenu(null); resetPhotosByIds(ids); }}>
              <div className="cm-main"><span className="cm-name">Reset edits</span></div>
            </div>
          )}
          {NATIVE && ctxMenu.ids.length === 1 && (() => {
            const p = photosRef.current.find((x) => x.id === ctxMenu.ids[0]);
            return p?.path ? (
              <div className="cm-item" onClick={() => { setCtxMenu(null); window.meridian.showInFolder?.(p.path); }}>
                <div className="cm-main"><span className="cm-name">Reveal in Finder</span></div>
              </div>
            ) : null;
          })()}
          {presets.length > 0 && (
            <>
              <div className="cm-sep" />
              <div className="cm-title">Export {ctxMenu.ids.length > 1 ? `${ctxMenu.ids.length} photos` : "photo"}</div>
              {presets.map((pr) => (
                <Tip key={pr.id} text={`Export → ${baseName(pr.dir)}`}>
                  <div className="cm-item" onClick={() => runPreset(pr, ctxMenu.ids)}>
                    <div className="cm-main cm-inline">
                      <span className="cm-name">{pr.name}</span>
                      <span className="cm-sub">{fmtPresetSub(pr)}</span>
                    </div>
                    <Tip text="Delete preset">
                      <button
                        className="cm-del"
                        onClick={(e) => { e.stopPropagation(); deletePreset(pr.id); }}
                        aria-label="Delete preset"
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
                      </button>
                    </Tip>
                  </div>
                </Tip>
              ))}
            </>
          )}
          <div className="cm-sep" />
          <div
            className="cm-item"
            onClick={() => {
              const items = photosRef.current
                .filter((p) => ctxMenu.ids.includes(p.id))
                .map((p) => ({ photo: p, edits: p.edits }));
              setCtxMenu(null);
              if (items.length) setExportItems(items);
            }}
          >
            <div className="cm-main"><span className="cm-name">Export with settings…</span></div>
          </div>
          <div className="cm-sep" />
          <div
            className="cm-item"
            onClick={() => { const ids = ctxMenu.ids; setCtxMenu(null); removePhotosByIds(ids); }}
          >
            <div className="cm-main">
              <span className="cm-name" style={{ color: "var(--danger)" }}>Remove from library</span>
              {NATIVE && <span className="cm-sub">files stay on disk</span>}
            </div>
          </div>
        </CtxMenu>
      )}

      {toastMsg && (
        <div className={`toast ${(exportItems || pendingModelDl) ? "over-modal" : editingPhoto ? "in-editor" : selected.size > 0 ? "above-dock" : ""}`}>
          {toastMsg.text}
          {toastMsg.action && (
            <button
              className="toast-act"
              onClick={() => { const fn = toastMsg.action.fn; setToastMsg(null); fn(); }}
            >
              {toastMsg.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

