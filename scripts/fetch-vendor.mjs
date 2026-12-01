#!/usr/bin/env node
// Populates vendor/ with every OCR asset the extension needs, so OCR runs fully
// offline with no remote code/data (see docs/paddle-design.md).
//
//   vendor/ort/            <- node_modules/onnxruntime-web/dist (plain WASM EP only:
//                             no JSEP/WebGPU/WebNN, no asyncify; numThreads=1)
//     ort.wasm.min.mjs              ES module entry (recommended: `import * as ort from ...`)
//     ort.wasm.min.js               classic-script entry (global `ort`), alternative
//     ort-wasm-simd-threaded.mjs    emscripten loader, dynamically imported from env.wasm.wasmPaths
//     ort-wasm-simd-threaded.wasm   the runtime binary
//   vendor/paddle/models/  <- pinned public downloads, sha256-verified
//     det.onnx   PP-OCRv5_mobile_det (official PaddlePaddle ONNX export, HuggingFace)
//     rec.onnx   korean_PP-OCRv5_mobile_rec (official PaddlePaddle ONNX export, HuggingFace)
//     dict.txt   ppocrv5_korean_dict.txt (PaddleOCR GitHub, tag v3.1.0)
//
// Idempotent: files already present with the expected content are skipped.
// Downloads go to <dest>.part and are renamed only after verification.
import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(root, 'node_modules');
const ortOut = path.join(root, 'vendor', 'ort');
const modelOut = path.join(root, 'vendor', 'paddle', 'models');

const ORT_VERSION = '1.23.2'; // must match package.json
const ORT_FILES = [
  'ort.wasm.min.mjs',
  'ort.wasm.min.js',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
];

const HF = 'https://huggingface.co';
const MODELS = [
  {
    name: 'det.onnx',
    // PaddlePaddle/PP-OCRv5_mobile_det_onnx @ e6f4fa85
    url: `${HF}/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/e6f4fa85f00e168c862bc462aebca69eef9b3d3d/inference.onnx`,
    size: 4826518,
    sha256: 'a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d',
  },
  {
    name: 'rec.onnx',
    // PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx @ 5c6f574b
    url: `${HF}/PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx/resolve/5c6f574b8e2230adf4287b33e736d71b9fabd28e/inference.onnx`,
    size: 13418787,
    sha256: '92f0b7785e64fc9090106a241cf4c1eb97472824558272751b88a2a4476d3a08',
  },
  {
    name: 'dict.txt',
    // PaddleOCR tag v3.1.0 (commit 31dd1984). 11945 lines; identical to the
    // character_dict embedded in the rec model's inference.yml.
    url: 'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/31dd1984000a3823eb2b71a399feda63b22bf0e0/ppocr/utils/dict/ppocrv5_korean_dict.txt',
    size: 47451,
    sha256: 'a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7',
  },
];

const rel = (p) => path.relative(root, p);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function size(p) {
  try {
    return (await stat(p)).size;
  } catch {
    return -1;
  }
}

async function copyIfChanged(src, dest) {
  const [a, b] = await Promise.all([size(src), size(dest)]);
  if (b > 0 && a === b && (await readFile(src)).equals(await readFile(dest))) {
    console.log(`skip    ${rel(dest)}`);
    return;
  }
  const tmp = `${dest}.part`;
  await copyFile(src, tmp);
  await rename(tmp, dest);
  console.log(`copied  ${rel(dest)} (${a} bytes)`);
}

async function fetchWithRetry(url, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      const why = err.cause?.message ?? err.message;
      if (i >= attempts) throw new Error(`GET ${url} failed: ${why}`);
      console.warn(`retry   ${url} (${why})`);
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

async function downloadVerified({ name, url, size: want, sha256: hash }) {
  const dest = path.join(modelOut, name);
  if ((await size(dest)) === want && sha256(await readFile(dest)) === hash) {
    console.log(`skip    ${rel(dest)}`);
    return;
  }
  const buf = await fetchWithRetry(url);
  if (buf.length !== want) throw new Error(`${name}: expected ${want} bytes, got ${buf.length}`);
  const got = sha256(buf);
  if (got !== hash) throw new Error(`${name}: sha256 mismatch (${got})`);
  const tmp = `${dest}.part`;
  await writeFile(tmp, buf);
  await rename(tmp, dest);
  console.log(`fetched ${rel(dest)} (${buf.length} bytes)`);
}

async function main() {
  const distDir = path.join(nm, 'onnxruntime-web', 'dist');
  if (!existsSync(distDir)) {
    throw new Error('onnxruntime-web not installed. Run `npm install` first.');
  }
  const { version } = JSON.parse(await readFile(path.join(nm, 'onnxruntime-web', 'package.json'), 'utf8'));
  if (version !== ORT_VERSION) {
    throw new Error(`onnxruntime-web ${version} installed, expected ${ORT_VERSION}. Run \`npm install\`.`);
  }
  await mkdir(ortOut, { recursive: true });
  await mkdir(modelOut, { recursive: true });

  for (const f of ORT_FILES) {
    await copyIfChanged(path.join(distDir, f), path.join(ortOut, f));
  }
  for (const m of MODELS) {
    await downloadVerified(m);
  }
  console.log('vendor/ort and vendor/paddle ready.');
}

main().catch((err) => {
  console.error(`fetch-vendor failed: ${err.message}`);
  process.exit(1);
});
