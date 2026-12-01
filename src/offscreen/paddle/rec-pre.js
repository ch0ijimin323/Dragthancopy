// PaddleOCR recognition pre/post-processing. Pure functions, no browser/ORT dependencies.
// Tensor contract: docs/paddle-design.md ("rec").

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Copy an axis-aligned region out of an RGBA image.
 * Box coordinates may be fractional or out of bounds: x0/y0 are floored, x1/y1 are ceiled
 * (exclusive), then everything is clamped to the image. A box with no area inside the
 * image yields { rgba: empty, w: 0, h: 0 }.
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} imgW
 * @param {number} imgH
 * @param {{x0:number,y0:number,x1:number,y1:number}} box
 * @returns {{ rgba: Uint8ClampedArray, w: number, h: number }}
 */
export function cropRegion(rgba, imgW, imgH, box) {
  const x0 = clamp(Math.floor(box.x0), 0, imgW);
  const y0 = clamp(Math.floor(box.y0), 0, imgH);
  const x1 = clamp(Math.ceil(box.x1), 0, imgW);
  const y1 = clamp(Math.ceil(box.y1), 0, imgH);
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  if (w === 0 || h === 0) return { rgba: new Uint8ClampedArray(0), w: 0, h: 0 };
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const src = ((y0 + y) * imgW + x0) * 4;
    out.set(rgba.subarray(src, src + w * 4), y * w * 4);
  }
  return { rgba: out, w, h };
}

/**
 * Aspect-preserving bilinear resize to `height`, then CHW RGB float32 normalized as
 * (px/255 - 0.5) / 0.5  (range -1..1). Alpha is ignored.
 * dw = clamp(ceil(height * w / h), minWidth, maxWidth). Sampling uses half-pixel centers
 * (like cv2.resize INTER_LINEAR), edges clamped.
 * Empty input (w or h <= 0) returns { data: Float32Array(0), dw: 0 } — callers should skip it.
 * The tensor shape for ORT is [1, 3, height, dw].
 * @returns {{ data: Float32Array, dw: number }}
 */
export function recPreprocess(rgba, w, h, { height = 48, minWidth = 16, maxWidth = 3200 } = {}) {
  if (!(w > 0) || !(h > 0)) return { data: new Float32Array(0), dw: 0 };
  const dh = height;
  const dw = clamp(Math.ceil((dh * w) / h), minWidth, maxWidth);
  const plane = dh * dw;
  const data = new Float32Array(3 * plane);
  const sx = w / dw;
  const sy = h / dh;

  // Precompute horizontal sample positions.
  const xa = new Int32Array(dw);
  const xb = new Int32Array(dw);
  const xf = new Float32Array(dw);
  for (let x = 0; x < dw; x += 1) {
    let fx = (x + 0.5) * sx - 0.5;
    if (fx < 0) fx = 0;
    let ix = Math.floor(fx);
    if (ix > w - 1) ix = w - 1;
    xa[x] = ix;
    xb[x] = Math.min(ix + 1, w - 1);
    xf[x] = Math.min(fx - ix, 1);
  }

  for (let y = 0; y < dh; y += 1) {
    let fy = (y + 0.5) * sy - 0.5;
    if (fy < 0) fy = 0;
    let iy = Math.floor(fy);
    if (iy > h - 1) iy = h - 1;
    const iy1 = Math.min(iy + 1, h - 1);
    const wy = Math.min(fy - iy, 1);
    const r0 = iy * w;
    const r1 = iy1 * w;
    for (let x = 0; x < dw; x += 1) {
      const wx = xf[x];
      const p00 = (r0 + xa[x]) * 4;
      const p01 = (r0 + xb[x]) * 4;
      const p10 = (r1 + xa[x]) * 4;
      const p11 = (r1 + xb[x]) * 4;
      const o = y * dw + x;
      for (let c = 0; c < 3; c += 1) {
        const top = rgba[p00 + c] + (rgba[p01 + c] - rgba[p00 + c]) * wx;
        const bot = rgba[p10 + c] + (rgba[p11 + c] - rgba[p10 + c]) * wx;
        const v = top + (bot - top) * wy;
        data[c * plane + o] = (v / 255 - 0.5) / 0.5;
      }
    }
  }
  return { data, dw };
}

/**
 * Parse a PaddleOCR character dictionary (one character per line).
 * Rules (mirroring PaddleOCR's own loader, which only strips line terminators):
 *  - a leading UTF-8 BOM is removed;
 *  - lines are split on \n, and a trailing \r on each line is removed (CRLF files);
 *  - exactly one trailing empty element caused by a final newline is dropped;
 *  - lines are NOT trimmed and empty lines in the middle are kept, so that line i always
 *    maps to model index i+1. A line consisting of a single space is a valid entry.
 *  - the extra space character (use_space_char, model index N+1) is NOT appended here;
 *    ctcDecode maps index dict.length+1 to ' ' itself.
 * @param {string} text
 * @returns {string[]}
 */
export function loadDict(text) {
  let s = String(text ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (s === '') return [];
  const lines = s.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Greedy CTC decode of a [T, C] softmax matrix (row-major, batch dimension already removed).
 * Index 0 = blank, 1..N = dict[i-1], N+1 = ' ' (N = dict.length).
 * Repeats are collapsed on the raw argmax sequence (so "a blank a" yields "aa").
 * If C != N+2 (model/dict mismatch), indices that map to nothing (> N+1) are skipped;
 * they still break a run of repeats. score = mean max-probability of the emitted
 * characters (spaces included, before trimming); 0 if nothing was emitted.
 * The returned text is trimmed.
 * @param {Float32Array} probs
 * @param {number} T
 * @param {number} C
 * @param {string[]} dict
 * @returns {{ text: string, score: number }}
 */
export function ctcDecode(probs, T, C, dict) {
  const N = dict.length;
  let text = '';
  let sum = 0;
  let count = 0;
  let prev = -1;
  for (let t = 0; t < T; t += 1) {
    const base = t * C;
    let best = 0;
    let bestP = probs[base];
    for (let c = 1; c < C; c += 1) {
      const p = probs[base + c];
      if (p > bestP) {
        bestP = p;
        best = c;
      }
    }
    if (best !== prev && best !== 0) {
      let ch = null;
      if (best <= N) ch = dict[best - 1];
      else if (best === N + 1) ch = ' ';
      if (ch !== null && ch !== undefined) {
        text += ch;
        sum += bestP;
        count += 1;
      }
    }
    prev = best;
  }
  return { text: text.trim(), score: count ? sum / count : 0 };
}
