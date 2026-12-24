/* ============================================================
   Worker-thread runner for full-resolution color adjustments during
   export: keeps the Electron main process responsive and spreads pixel
   rows across CPU cores via SharedArrayBuffer (zero-copy).
   ============================================================ */
const { parentPort } = require("worker_threads");
const path = require("path");
const { pathToFileURL } = require("url");

let colorModP = null;
function getColorMod() {
  if (!colorModP) colorModP = import(pathToFileURL(path.join(__dirname, "colorAdjust.mjs")).href);
  return colorModP;
}
let maskModP = null;
function getMaskMod() {
  if (!maskModP) maskModP = import(pathToFileURL(path.join(__dirname, "maskTool.mjs")).href);
  return maskModP;
}

parentPort.on("message", async (msg) => {
  try {
    const mod = await getColorMod();
    const buf = new Uint8Array(msg.sab, msg.byteOffset || 0, msg.byteLength);
    if (msg.op === "guides") {
      const guides = mod.computeGuides(buf, msg.width, msg.height, msg.channels, msg.opts);
      const gSab = new SharedArrayBuffer(guides.data.byteLength);
      new Uint8Array(gSab).set(guides.data);
      parentPort.postMessage({
        id: msg.id,
        ok: true,
        guides: { width: guides.width, height: guides.height, sab: gSab, airlight: guides.airlight },
      });
      return;
    }
    if (msg.op === "rows") {
      const guides = msg.guides
        ? { width: msg.guides.width, height: msg.guides.height, data: new Uint8Array(msg.guides.sab), airlight: msg.guides.airlight }
        : null;
      mod.applyAdjustRows(buf, msg.width, msg.height, msg.channels, msg.compiled, guides, msg.yStart, msg.yEnd);
      parentPort.postMessage({ id: msg.id, ok: true });
      return;
    }
    if (msg.op === "maskRows") {
      const mMod = await getMaskMod();
      const guides = msg.guides
        ? { width: msg.guides.width, height: msg.guides.height, data: new Uint8Array(msg.guides.sab), airlight: msg.guides.airlight }
        : null;
      const prepared = msg.prepared.map((pm) => ({
        ...pm,
        alpha: pm.alphaSab ? new Float32Array(pm.alphaSab) : null,
      }));
      mMod.applyMasksRows(buf, msg.width, msg.height, msg.channels, prepared, msg.crop, msg.yStart, msg.yEnd, guides);
      parentPort.postMessage({ id: msg.id, ok: true });
      return;
    }
    throw new Error(`unknown colorWorker op: ${msg.op}`);
  } catch (err) {
    parentPort.postMessage({ id: msg.id, ok: false, error: err?.stack || String(err) });
  }
});
