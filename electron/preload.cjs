const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("meridian", {
  platform: process.platform,
  pickFilesOrFolder: () => ipcRenderer.invoke("pick-files-or-folder"),
  importPaths: (paths) => ipcRenderer.invoke("import-paths", paths),
  watchRoots: (roots) => ipcRenderer.invoke("watch-roots", roots),
  unwatchRoot: (root) => ipcRenderer.invoke("unwatch-root", root),
  loadLibrary: () => ipcRenderer.invoke("load-library"),
  saveLibrary: (items, settings) => ipcRenderer.invoke("save-library", items, settings),
  cacheEditPreview: (filePath, dataUrl) => ipcRenderer.invoke("cache-edit-preview", filePath, dataUrl),
  estimatePhoto: (item, opts) => ipcRenderer.invoke("estimate-photo", item, opts),
  exportPhotos: (items, opts) => ipcRenderer.invoke("export-photos", items, opts),
  pickDir: () => ipcRenderer.invoke("pick-dir"),
  showInFolder: (p) => ipcRenderer.invoke("show-in-folder", p),
  renderTile: (p, t) => ipcRenderer.invoke("render-tile", p, t),
  readExif: (p) => ipcRenderer.invoke("read-exif", p),
  logError: (message) => ipcRenderer.invoke("log-error", message),
  // local neural inpainting for the stamp tool's Remove mode (MI-GAN, runs
  // in the main process — electron/neuralFill.mjs); rgb/hole are Uint8Arrays
  neuralInpaint: (job) => ipcRenderer.invoke("neural-inpaint", job),
  neuralWarm: (engine) => ipcRenderer.invoke("neural-warm", engine),
  // disk cache for Remove fills (main.cjs) — key: string, bytes: Uint8Array
  fillCacheGet: (key, len) => ipcRenderer.invoke("fill-cache-get", key, len),
  fillCachePut: (key, bytes) => ipcRenderer.invoke("fill-cache-put", key, bytes),
  // permanent non-evicted store for user-approved finished strokes
  strokePatchGet: (key) => ipcRenderer.invoke("stroke-patch-get", key),
  strokePatchPut: (key, bytes) => ipcRenderer.invoke("stroke-patch-put", key, bytes),
  // AI for Remove: opt-in mode, hardware hints, LaMa's one-time download
  aiInfo: () => ipcRenderer.invoke("ai-info"),
  aiSetMode: (mode) => ipcRenderer.invoke("ai-set-mode", mode),
  downloadLama: () => ipcRenderer.invoke("lama-download"),
  onLamaDownloadProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("lama-download-progress", handler);
    return () => ipcRenderer.removeListener("lama-download-progress", handler);
  },
  onExportProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("export-progress", handler);
    return () => ipcRenderer.removeListener("export-progress", handler);
  },
  // Free OTA auto-updates via GitHub Releases
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  downloadUpdate: () => ipcRenderer.invoke("download-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  onUpdateStatus: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("update-status", handler);
    return () => ipcRenderer.removeListener("update-status", handler);
  },
  // resolves the absolute path of a dropped File object
  getPathForFile: (file) => webUtils.getPathForFile(file),
  // rescan every watched folder (after the library has loaded)
  rescanRoots: () => ipcRenderer.invoke("rescan-roots"),
  // fires whenever a watched folder changes on disk
  onFolderScan: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("folder-scan", handler);
    return () => ipcRenderer.removeListener("folder-scan", handler);
  },
});
