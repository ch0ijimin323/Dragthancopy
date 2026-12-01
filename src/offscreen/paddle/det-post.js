// PaddleOCR DB text-detection pre/post-processing.
// Pure ES module: no browser or onnxruntime dependencies (runs in node).
//
// Box convention used throughout this module: {x0, y0, x1, y1} are pixel
// EDGES, i.e. x1/y1 are exclusive. A component covering pixel columns 4..9
// yields x0=4, x1=10 (width = x1 - x0 = 6). This keeps scaling exact.

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

function roundTo32(v) {
  return Math.max(32, Math.round(v / 32) * 32);
}

/**
 * Compute detector input dims.
 * - If the long side exceeds limitSide, downscale so it fits (never upscale for this).
 * - Round each side to the nearest multiple of 32 (min 32), capped at
 *   floor(limitSide/32)*32 (min 32) so the long side never exceeds limitSide.
 * - If the short side ends up < 64, raise it to 64 (scaling the long side
 *   proportionally), but the long side is still capped at the limit. With
 *   extreme aspect ratios the short side may therefore stay at 32 —
 *   the limit on the long side wins (keeps memory/latency bounded).
 */
// Small crops (e.g. one line of 1x screen text) are upscaled so the short side reaches
// MIN_SHORT_SIDE: measured on tests/fixtures/term-1x.png, 64 gave garbled text while
// 128+ read it almost perfectly. When upscaling, the long side may grow to UPSCALE_LONG_CAP.
export const MIN_SHORT_SIDE = 192;
export const UPSCALE_LONG_CAP = 2048;

export function computeDetDims(w, h, limitSide = 960) {
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  let ratio = long > limitSide ? limitSide / long : 1;
  let cap = Math.max(32, Math.floor(limitSide / 32) * 32);
  if (short * ratio < MIN_SHORT_SIDE) {
    cap = Math.max(cap, UPSCALE_LONG_CAP);
    ratio = Math.max(ratio, Math.min(MIN_SHORT_SIDE / short, cap / long));
  }
  const dw = Math.min(cap, roundTo32(w * ratio));
  const dh = Math.min(cap, roundTo32(h * ratio));
  return { dw, dh };
}

/**
 * Bilinear resize (half-pixel centers, like cv2.INTER_LINEAR) from RGBA
 * directly into a normalized CHW float tensor (RGB, ImageNet mean/std).
 * Alpha is ignored.
 *
 * @param {Uint8ClampedArray|Uint8Array} rgba  length w*h*4
 * @returns {{data: Float32Array, dw: number, dh: number, ratioW: number, ratioH: number}}
 */
export function detPreprocess(rgba, w, h, { limitSide = 960 } = {}) {
  if (!(w > 0 && h > 0)) throw new RangeError('detPreprocess: invalid size');
  if (rgba.length < w * h * 4) throw new RangeError('detPreprocess: buffer too small');
  const { dw, dh } = computeDetDims(w, h, limitSide);
  const plane = dw * dh;
  const data = new Float32Array(3 * plane);

  // Precompute per-channel affine: (v/255 - mean)/std = v*a + b
  const a0 = 1 / (255 * STD[0]), b0 = -MEAN[0] / STD[0];
  const a1 = 1 / (255 * STD[1]), b1 = -MEAN[1] / STD[1];
  const a2 = 1 / (255 * STD[2]), b2 = -MEAN[2] / STD[2];

  const sx = w / dw, sy = h / dh;
  // Precompute x taps.
  const xi0 = new Int32Array(dw), xi1 = new Int32Array(dw), xf = new Float32Array(dw);
  for (let x = 0; x < dw; x++) {
    let fx = (x + 0.5) * sx - 0.5;
    if (fx < 0) fx = 0;
    let i0 = Math.floor(fx);
    if (i0 > w - 1) i0 = w - 1;
    const i1 = i0 + 1 < w ? i0 + 1 : w - 1;
    xi0[x] = i0 * 4; xi1[x] = i1 * 4; xf[x] = fx - i0;
  }
  for (let y = 0; y < dh; y++) {
    let fy = (y + 0.5) * sy - 0.5;
    if (fy < 0) fy = 0;
    let j0 = Math.floor(fy);
    if (j0 > h - 1) j0 = h - 1;
    const j1 = j0 + 1 < h ? j0 + 1 : h - 1;
    const wy = fy - j0;
    const r0 = j0 * w * 4, r1 = j1 * w * 4;
    const rowOut = y * dw;
    for (let x = 0; x < dw; x++) {
      const wx = xf[x];
      const p00 = r0 + xi0[x], p01 = r0 + xi1[x], p10 = r1 + xi0[x], p11 = r1 + xi1[x];
      const w00 = (1 - wx) * (1 - wy), w01 = wx * (1 - wy), w10 = (1 - wx) * wy, w11 = wx * wy;
      const o = rowOut + x;
      const r = rgba[p00] * w00 + rgba[p01] * w01 + rgba[p10] * w10 + rgba[p11] * w11;
      const g = rgba[p00 + 1] * w00 + rgba[p01 + 1] * w01 + rgba[p10 + 1] * w10 + rgba[p11 + 1] * w11;
      const b = rgba[p00 + 2] * w00 + rgba[p01 + 2] * w01 + rgba[p10 + 2] * w10 + rgba[p11 + 2] * w11;
      data[o] = r * a0 + b0;
      data[plane + o] = g * a1 + b1;
      data[2 * plane + o] = b * a2 + b2;
    }
  }
  return { data, dw, dh, ratioW: dw / w, ratioH: dh / h };
}

/**
 * DB post-processing on a probability map (length w*h, row-major).
 * Returns axis-aligned boxes in probability-map coordinates (float edges,
 * x1/y1 exclusive), sorted top-to-bottom then left-to-right.
 */
export function dbPostprocess(prob, w, h, {
  thresh = 0.3, boxThresh = 0.6, unclipRatio = 1.5, minSize = 3,
} = {}) {
  const n = w * h;
  if (prob.length < n) throw new RangeError('dbPostprocess: prob too small');
  // 0 = background, 1 = foreground unvisited, 2 = visited
  const mask = new Uint8Array(n);
  // Compare in float32 precision (as numpy does for float32 maps) so a pixel
  // whose value equals `thresh` is background.
  const t = Math.fround(thresh);
  for (let i = 0; i < n; i++) if (prob[i] > t) mask[i] = 1;

  const stack = new Int32Array(n); // each pixel pushed at most once
  const boxes = [];
  for (let start = 0; start < n; start++) {
    if (mask[start] !== 1) continue;
    let sp = 0;
    stack[sp++] = start;
    mask[start] = 2;
    let minX = w, minY = h, maxX = -1, maxY = -1, sum = 0, count = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const y = (p / w) | 0;
      const x = p - y * w;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      sum += prob[p];
      count++;
      const yLo = y > 0 ? y - 1 : 0, yHi = y < h - 1 ? y + 1 : h - 1;
      const xLo = x > 0 ? x - 1 : 0, xHi = x < w - 1 ? x + 1 : w - 1;
      for (let yy = yLo; yy <= yHi; yy++) {
        const row = yy * w;
        for (let xx = xLo; xx <= xHi; xx++) {
          const q = row + xx;
          if (mask[q] === 1) { mask[q] = 2; stack[sp++] = q; }
        }
      }
    }
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    if (Math.min(bw, bh) < minSize) continue;
    const score = sum / count;
    if (score < boxThresh) continue;
    const d = (bw * bh * unclipRatio) / (2 * (bw + bh));
    boxes.push({
      x0: Math.max(0, minX - d),
      y0: Math.max(0, minY - d),
      x1: Math.min(w, maxX + 1 + d),
      y1: Math.min(h, maxY + 1 + d),
      score,
    });
  }
  boxes.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
  return boxes;
}

/**
 * Map boxes from detector-input (probability-map) coords to original image px.
 * Integers: floor on start edges, ceil on end edges; clamped to [0,imgW]x[0,imgH]
 * (x1/y1 exclusive). Boxes that collapse to zero area after clamping are dropped.
 */
export function scaleBoxes(boxes, ratioW, ratioH, imgW, imgH) {
  const out = [];
  for (const b of boxes) {
    const x0 = Math.min(imgW, Math.max(0, Math.floor(b.x0 / ratioW)));
    const y0 = Math.min(imgH, Math.max(0, Math.floor(b.y0 / ratioH)));
    const x1 = Math.min(imgW, Math.max(0, Math.ceil(b.x1 / ratioW)));
    const y1 = Math.min(imgH, Math.max(0, Math.ceil(b.y1 / ratioH)));
    if (x1 <= x0 || y1 <= y0) continue;
    out.push({ x0, y0, x1, y1, score: b.score });
  }
  return out;
}

/**
 * Merge boxes that sit on the same text line and overlap or nearly touch horizontally.
 * Upscaled small crops make word gaps wide enough that DB splits one line into several
 * components; after unclip each crop then bleeds into its neighbour and rec duplicates
 * characters ("id_e_ed25519"). Line-level crops avoid that — rec emits spaces itself.
 * @param {Array<{x0,y0,x1,y1,score}>} boxes  integer image coords
 * @returns {Array<{x0,y0,x1,y1,score}>} sorted by y0 then x0
 */
export function mergeLineBoxes(boxes) {
  const out = boxes.map((b) => ({ ...b }));
  const cy = (b) => (b.y0 + b.y1) / 2;
  const hh = (b) => b.y1 - b.y0;
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < out.length; i += 1) {
      for (let j = i + 1; j < out.length; j += 1) {
        const a = out[i];
        const b = out[j];
        const minH = Math.min(hh(a), hh(b));
        const sameLine = Math.abs(cy(a) - cy(b)) < 0.5 * minH;
        const gap = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1); // < 0 means overlap
        if (sameLine && gap < 0.5 * minH) {
          out[i] = {
            x0: Math.min(a.x0, b.x0),
            y0: Math.min(a.y0, b.y0),
            x1: Math.max(a.x1, b.x1),
            y1: Math.max(a.y1, b.y1),
            score: Math.max(a.score ?? 0, b.score ?? 0),
          };
          out.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  return out.sort((p, q) => p.y0 - q.y0 || p.x0 - q.x0);
}
