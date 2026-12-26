/* Utility-process entry for local neural inpainting (electron/neuralFill.mjs),
   forked by main.cjs — see neuralFill.mjs's header for why it isn't run in
   the main process. Messages: { id, op: "inpaint", rgb, hole, w, h, engine }
   → { id, ok, out }; { id, op: "warm", engine } → { id, ok }; and
   { id, op: "bakeStamp", data, width, height, channels, stamp, mode,
   lamaReady } → { id, ok, out } — an export's whole stamp composite
   (PatchMatch, networks, heal — seconds at full resolution), done here so
   the main process never blocks on it. */
const path = require("path");
const fs = require("fs");
const zlib = require("zlib");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const lazy = (file) => { let p = null; return () => (p = p || import(pathToFileURL(path.join(__dirname, file)).href)); };
const neuralFill = lazy("neuralFill.mjs"), stampTool = lazy("stampTool.mjs"), removeTool = lazy("removeTool.mjs");

/* Snapshot only a stroke's bounding box (+ padding) instead of cloning the
   entire 200-MP buffer on every Remove stroke during export. */
function strokeBox(stroke, width, height) {
  const pts = stroke.points || [];
  const rad = (stroke.radius || 0) * (1 + (Number.isFinite(stroke.feather) ? stroke.feather : 0.3)) + 4;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    if (p.x - rad < x0) x0 = p.x - rad;
    if (p.y - rad < y0) y0 = p.y - rad;
    if (p.x + rad > x1) x1 = p.x + rad;
    if (p.y + rad > y1) y1 = p.y + rad;
  }
  if (!Number.isFinite(x0)) return null;
  x0 = Math.max(0, Math.floor(x0));
  y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(width - 1, Math.ceil(x1));
  y1 = Math.min(height - 1, Math.ceil(y1));
  return x1 < x0 || y1 < y0 ? null : { x0, y0, x1, y1 };
}
function saveRegion(buf, width, channels, box) {
  const rw = box.x1 - box.x0 + 1, rh = box.y1 - box.y0 + 1;
  const rowBytes = rw * channels;
  const snap = new Uint8Array(rh * rowBytes);
  for (let y = 0; y < rh; y++) {
    const srcStart = ((box.y0 + y) * width + box.x0) * channels;
    snap.set(buf.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  return snap;
}
function restoreRegion(buf, width, channels, box, snap) {
  const rw = box.x1 - box.x0 + 1, rh = box.y1 - box.y0 + 1;
  const rowBytes = rw * channels;
  for (let y = 0; y < rh; y++) {
    const dstStart = ((box.y0 + y) * width + box.x0) * channels;
    buf.set(snap.subarray(y * rowBytes, (y + 1) * rowBytes), dstStart);
  }
}

/* Strokes one at a time, each Remove stroke with its network result before
   the next stroke reads its pixels — exactly what the on-screen composite
   settles on, with one network run per stroke. */
async function bakeStamp(nf, msg) {
  const [st, rt] = await Promise.all([stampTool(), removeTool()]);
  const { data: buf, width, height, channels, patchDir } = msg;
  if (patchDir) {
    await st.restoreStrokeCache(width, height, msg.stamp, (key) => {
      try {
        const f = path.join(patchDir, crypto.createHash("sha1").update(String(key)).digest("hex") + ".gz");
        const raw = zlib.inflateSync(fs.readFileSync(f));
        return new Uint8Array(raw.buffer, raw.byteOffset, raw.length);
      } catch {
        return null;
      }
    });
  }
  rt.setNeuralMode(msg.mode, msg.lamaReady);
  const list = st.normalizeStamp(msg.stamp);
  const keys = st.strokeCanonicalKeys(list, width, height);
  for (let i = 0; i < list.length; i++) {
    const stroke = list[i], key = keys[i];
    const box = stroke.mode === "remove" ? strokeBox(stroke, width, height) : null;
    const before = box ? saveRegion(buf, width, channels, box) : null;
    rt.setNeuralEnabled(true);
    st.applyStampSingle(buf, width, height, channels, stroke, key);
    rt.setNeuralEnabled(false);
    const jobs = rt.takeNeuralJobs();
    if (!jobs.length) continue;
    for (const j of jobs) {
      try { rt.putNeuralResult(j.key, await nf.neuralInpaint(j.rgb, j.hole, j.w, j.h, j.engine)); } catch { rt.putNeuralResult(j.key, null); }
    }
    if (before) restoreRegion(buf, width, channels, box, before);
    st.applyStampSingle(buf, width, height, channels, stroke, key);
  }
  return buf;
}

let bakeQueue = Promise.resolve();
process.parentPort.on("message", async ({ data }) => {
  const { id, op } = data;
  try {
    const nf = await neuralFill();
    if (op === "warm") {
      await nf.warm(data.engine);
      process.parentPort.postMessage({ id, ok: true });
    } else if (op === "bakeStamp") {
      const task = bakeQueue.then(() => bakeStamp(nf, data));
      bakeQueue = task.catch(() => {});
      process.parentPort.postMessage({ id, ok: true, out: await task });
    } else {
      const out = await nf.neuralInpaint(data.rgb, data.hole, data.w, data.h, data.engine);
      process.parentPort.postMessage({ id, ok: true, out });
    }
  } catch (err) {
    process.parentPort.postMessage({ id, ok: false, error: String(err?.stack || err) });
  }
});
