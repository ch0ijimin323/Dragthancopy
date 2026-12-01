// PaddleOCR pipeline on ONNX Runtime: det -> crop -> rec -> groupLines.
// Environment-agnostic: the caller injects the `ort` module (onnxruntime-web in the
// extension, onnxruntime-node in scripts/bench.mjs) and asset loaders, so the exact same
// pipeline code runs in both places.
import { detPreprocess, dbPostprocess, scaleBoxes, mergeLineBoxes } from './det-post.js';
import { cropRegion, recPreprocess, loadDict, ctcDecode } from './rec-pre.js';
import { groupLines } from './layout.js';

export const DET_MODEL = 'det.onnx';
export const REC_MODEL = 'rec.onnx';
export const DICT_FILE = 'dict.txt';
/** Recognized boxes whose mean CTC confidence is below this are dropped. */
export const MIN_REC_SCORE = 0.5;

/**
 * @param {object} opts
 * @param {any} opts.ort  onnxruntime module (web or node); needs InferenceSession and Tensor
 * @param {(name: string) => Promise<Uint8Array>} opts.loadModel  e.g. 'det.onnx' -> bytes
 * @param {(name: string) => Promise<string>} opts.loadText  e.g. 'dict.txt' -> text
 * @param {object} [opts.sessionOptions]  passed to InferenceSession.create
 * @param {number} [opts.minScore]
 */
export function createEngine({ ort, loadModel, loadText, sessionOptions = {}, minScore = MIN_REC_SCORE }) {
  if (!ort?.InferenceSession || !ort?.Tensor) throw new Error('createEngine: ort module with InferenceSession/Tensor required');

  let statePromise = null;
  let warnedClasses = false;
  // ORT sessions must not run concurrently; serialize whole recognize() calls.
  let queue = Promise.resolve();

  async function init() {
    const [detBytes, recBytes, dictText] = await Promise.all([
      loadModel(DET_MODEL),
      loadModel(REC_MODEL),
      loadText(DICT_FILE),
    ]);
    const det = await ort.InferenceSession.create(detBytes, sessionOptions);
    let rec;
    try {
      rec = await ort.InferenceSession.create(recBytes, sessionOptions);
    } catch (err) {
      await det.release?.().catch(() => {});
      throw err;
    }
    return { det, rec, dict: loadDict(dictText) };
  }

  function getState() {
    if (!statePromise) {
      statePromise = init().catch((err) => {
        statePromise = null; // allow retry on the next request
        throw err;
      });
    }
    return statePromise;
  }

  async function reset() {
    const p = statePromise;
    statePromise = null;
    if (!p) return;
    try {
      const s = await p;
      await Promise.allSettled([s.det.release?.(), s.rec.release?.()]);
    } catch {
      /* init had failed; nothing to release */
    }
  }

  async function runSingle(session, data, dims) {
    const input = new ort.Tensor('float32', data, dims);
    const out = await session.run({ [session.inputNames[0]]: input });
    return out[session.outputNames[0]];
  }

  async function run(rgba, w, h) {
    const { det, rec, dict } = await getState();

    const pre = detPreprocess(rgba, w, h);
    const probMap = await runSingle(det, pre.data, [1, 3, pre.dh, pre.dw]);
    // Output is [1,1,H,W]; take H/W from the tensor in case the model pads differently.
    const pdims = probMap.dims;
    const ph = pdims[pdims.length - 2];
    const pw = pdims[pdims.length - 1];
    const boxes = mergeLineBoxes(scaleBoxes(dbPostprocess(probMap.data, pw, ph), pre.ratioW, pre.ratioH, w, h));

    const items = [];
    for (const box of boxes) {
      const crop = cropRegion(rgba, w, h, box);
      if (!crop || !(crop.w > 0) || !(crop.h > 0)) continue;
      const rp = recPreprocess(crop.rgba, crop.w, crop.h);
      const probs = await runSingle(rec, rp.data, [1, 3, 48, rp.dw]);
      const [, T, C] = probs.dims;
      if (!warnedClasses && C !== dict.length + 2) {
        warnedClasses = true; // blank + dict + space expected
        console.warn(`[paddle] rec classes ${C} != dict ${dict.length} + 2; check model/dict pairing`);
      }
      const { text, score } = ctcDecode(probs.data, T, C, dict);
      if (!text || !text.trim() || !(score >= minScore)) continue;
      items.push({ text, score, bbox: { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 } });
    }
    return groupLines(items);
  }

  /**
   * @param {Uint8Array|Uint8ClampedArray} rgba  w*h*4 RGBA pixels
   * @returns {Promise<Array<{words: Array<{text:string,bbox:{x0:number,y0:number,x1:number,y1:number}}>}>>}
   */
  function recognize(rgba, w, h) {
    const job = queue.then(async () => {
      try {
        return await run(rgba, w, h);
      } catch (err) {
        await reset(); // recreate sessions on the next call
        throw err;
      }
    });
    queue = job.catch(() => {});
    return job;
  }

  return { recognize, warmup: () => getState().then(() => undefined), reset };
}
