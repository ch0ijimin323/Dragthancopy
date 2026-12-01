// Browser wrapper: onnxruntime-web (WASM EP) + PaddleOCR engine with assets bundled in the extension.
/* global chrome */
import { createEngine } from './paddle/engine.js';

// ESM, WASM-only build of onnxruntime-web, copied verbatim from node_modules/onnxruntime-web/dist.
// It dynamically imports `ort-wasm-simd-threaded.mjs` and fetches `ort-wasm-simd-threaded.wasm`
// from wasmPaths; both are extension-internal ('self'), allowed by the extension-page CSP
// (`script-src 'self' 'wasm-unsafe-eval'`).
// Loaded lazily via dynamic import so a missing/broken vendor file becomes an OCR_FAILED
// response instead of preventing offscreen.js (and its message listener) from loading.
const ORT_MODULE = 'vendor/ort/ort.wasm.min.mjs';
const MODEL_DIR = 'vendor/paddle/models/';

let enginePromise = null;

async function fetchOk(path) {
  const res = await fetch(chrome.runtime.getURL(path));
  if (!res.ok) throw new Error(`Failed to load ${path}: HTTP ${res.status}`);
  return res;
}

async function createBrowserEngine() {
  const mod = await import(chrome.runtime.getURL(ORT_MODULE));
  const ort = mod.default?.InferenceSession ? mod.default : mod;
  ort.env.wasm.wasmPaths = chrome.runtime.getURL('vendor/ort/');
  ort.env.wasm.numThreads = 1; // offscreen doc is not crossOriginIsolated: no SharedArrayBuffer
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  return createEngine({
    ort,
    loadModel: async (name) => new Uint8Array(await (await fetchOk(MODEL_DIR + name)).arrayBuffer()),
    loadText: async (name) => (await fetchOk(MODEL_DIR + name)).text(),
    sessionOptions: { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 },
  });
}

function getEngine() {
  if (!enginePromise) {
    enginePromise = createBrowserEngine().catch((err) => {
      enginePromise = null; // allow retry on next request
      throw err;
    });
  }
  return enginePromise;
}

/**
 * Run OCR on RGBA pixels.
 * @returns {Promise<Array<{words: Array<{text:string,bbox:{x0:number,y0:number,x1:number,y1:number}}>}>>}
 */
export async function recognize(rgba, w, h) {
  const engine = await getEngine();
  return engine.recognize(rgba, w, h);
}
