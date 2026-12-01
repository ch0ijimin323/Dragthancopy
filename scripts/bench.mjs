#!/usr/bin/env node
// Accuracy bench: runs the exact extension OCR pipeline (src/offscreen/paddle/engine.js +
// postprocess.formatLines) in node with onnxruntime-node and the bundled models.
//
//   node scripts/bench.mjs [image.png ...]      (default: tests/fixtures/*.png)
//
// PNG decoding uses a small built-in decoder (node:zlib), so no extra dependencies.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { formatLines } from '../src/offscreen/postprocess.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_DIR = path.join(root, 'vendor', 'paddle', 'models');

// ---------- minimal PNG decoder (8/16-bit gray, gray+alpha, RGB, RGBA; 1-8 bit palette/gray; no interlace) ----------
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG');
  let off = 8;
  let ihdr = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      ihdr = {
        w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12],
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!ihdr) throw new Error('PNG: missing IHDR');
  const { w, h, depth, color, interlace } = ihdr;
  if (interlace) throw new Error('PNG: interlaced images not supported');
  const ch = CHANNELS[color];
  if (!ch) throw new Error(`PNG: unsupported color type ${color}`);
  if (color === 3 && !palette) throw new Error('PNG: missing PLTE');

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = Math.max(1, (ch * depth) >> 3); // bytes per pixel for filtering
  const stride = Math.ceil((w * ch * depth) / 8);
  const px = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y += 1) {
    const ft = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = px.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (ft !== 0) throw new Error(`PNG: bad filter ${ft}`);
      cur[i] = v & 0xff;
    }
    prev = cur;
  }

  // Read sample n (0-based within row) at the row's bit depth, scaled to 8 bits.
  const sample = (row, n) => {
    if (depth === 8) return px[row + n];
    if (depth === 16) return px[row + n * 2]; // high byte
    const bitPos = n * depth;
    const v = (px[row + (bitPos >> 3)] >> (8 - depth - (bitPos & 7))) & ((1 << depth) - 1);
    return color === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
  };
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const row = y * stride;
    for (let x = 0; x < w; x += 1) {
      const o = (y * w + x) * 4;
      if (color === 3) {
        const i = sample(row, x);
        rgba[o] = palette[i * 3]; rgba[o + 1] = palette[i * 3 + 1]; rgba[o + 2] = palette[i * 3 + 2];
        rgba[o + 3] = trns && i < trns.length ? trns[i] : 255;
      } else if (ch <= 2) {
        const g = sample(row, x * ch);
        rgba[o] = rgba[o + 1] = rgba[o + 2] = g;
        rgba[o + 3] = ch === 2 ? sample(row, x * 2 + 1) : 255;
      } else {
        rgba[o] = sample(row, x * ch); rgba[o + 1] = sample(row, x * ch + 1); rgba[o + 2] = sample(row, x * ch + 2);
        rgba[o + 3] = ch === 4 ? sample(row, x * 4 + 3) : 255;
      }
    }
  }
  return { rgba, w, h };
}

// ---------- main ----------
async function loadOrt() {
  try {
    const m = await import('onnxruntime-node');
    return m.default?.InferenceSession ? m.default : m;
  } catch (err) {
    throw new Error(`onnxruntime-node not available (npm install): ${err.message}`);
  }
}

async function defaultImages() {
  const dir = path.join(root, 'tests', 'fixtures');
  return (await fs.readdir(dir)).filter((f) => f.toLowerCase().endsWith('.png')).sort().map((f) => path.join(dir, f));
}

async function main() {
  // Imported lazily so decodePng can be imported without the paddle modules present.
  const { createEngine } = await import('../src/offscreen/paddle/engine.js');
  const images = process.argv.length > 2 ? process.argv.slice(2) : await defaultImages();
  const ort = await loadOrt();
  const engine = createEngine({
    ort,
    loadModel: async (name) => new Uint8Array(await fs.readFile(path.join(MODEL_DIR, name))),
    loadText: (name) => fs.readFile(path.join(MODEL_DIR, name), 'utf8'),
    sessionOptions: { logSeverityLevel: 3 }, // errors only (hides converter "unused initializer" warnings)
  });
  const t0 = performance.now();
  await engine.warmup();
  console.log(`# models loaded in ${(performance.now() - t0).toFixed(0)} ms`);

  for (const file of images) {
    const { rgba, w, h } = decodePng(await fs.readFile(file));
    const t = performance.now();
    const lines = await engine.recognize(rgba, w, h);
    const ms = performance.now() - t;
    console.log(`\n=== ${path.relative(process.cwd(), file)} (${w}x${h}, ${lines.length} lines, ${ms.toFixed(0)} ms)`);
    console.log(formatLines(lines) || '<NO_TEXT>');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
