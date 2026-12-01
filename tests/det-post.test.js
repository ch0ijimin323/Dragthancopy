import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detPreprocess, dbPostprocess, scaleBoxes, computeDetDims, mergeLineBoxes,
} from '../src/offscreen/paddle/det-post.js';

const near = (a, b, eps = 1e-4, msg) =>
  assert.ok(Math.abs(a - b) <= eps, msg ?? `${a} !~ ${b}`);

function makeMap(w, h, rects, bg = 0) {
  const m = new Float32Array(w * h).fill(bg);
  for (const { x0, y0, x1, y1, v } of rects) {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * w + x] = v;
  }
  return m;
}

function solidRgba(w, h, r, g, b) {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { a[i * 4] = r; a[i * 4 + 1] = g; a[i * 4 + 2] = b; a[i * 4 + 3] = 255; }
  return a;
}

// ---------------- dbPostprocess ----------------

test('single box: bbox, score, unclip', () => {
  const w = 100, h = 50;
  const m = makeMap(w, h, [{ x0: 20, y0: 10, x1: 60, y1: 20, v: 0.9 }]);
  const boxes = dbPostprocess(m, w, h);
  assert.equal(boxes.length, 1);
  const b = boxes[0];
  // bw=40, bh=10, area=400, perim=100, d=400*1.5/100=6
  near(b.x0, 14); near(b.y0, 4); near(b.x1, 66); near(b.y1, 26);
  near(b.score, 0.9);
});

test('unclip disabled (ratio 0) returns raw edge bbox', () => {
  const w = 30, h = 30;
  const m = makeMap(w, h, [{ x0: 5, y0: 6, x1: 15, y1: 11, v: 0.8 }]);
  const [b] = dbPostprocess(m, w, h, { unclipRatio: 0 });
  assert.deepEqual([b.x0, b.y0, b.x1, b.y1], [5, 6, 15, 11]);
});

test('unclip math with custom ratio', () => {
  const w = 200, h = 200;
  const m = makeMap(w, h, [{ x0: 50, y0: 50, x1: 80, y1: 70, v: 1 }]);
  const [b] = dbPostprocess(m, w, h, { unclipRatio: 2 });
  const d = (30 * 20 * 2) / (2 * (30 + 20)); // 12
  near(b.x0, 50 - d); near(b.y0, 50 - d); near(b.x1, 80 + d); near(b.y1, 70 + d);
});

test('two boxes sorted top-to-bottom then left-to-right', () => {
  const w = 120, h = 80;
  const m = makeMap(w, h, [
    { x0: 70, y0: 40, x1: 110, y1: 50, v: 0.9 }, // lower
    { x0: 60, y0: 10, x1: 100, y1: 20, v: 0.9 }, // upper right
    { x0: 5, y0: 10, x1: 40, y1: 20, v: 0.9 },   // upper left
  ]);
  const boxes = dbPostprocess(m, w, h, { unclipRatio: 0 });
  assert.equal(boxes.length, 3);
  assert.deepEqual(boxes.map((b) => [b.x0, b.y0]), [[5, 10], [60, 10], [70, 40]]);
});

test('8-connectivity joins diagonal pixels', () => {
  const w = 20, h = 20;
  const m = new Float32Array(w * h);
  // diagonal staircase 3px thick blocks touching only at corners
  for (const [x, y] of [[2, 2], [5, 5], [8, 8]]) {
    for (let yy = y; yy < y + 3; yy++) for (let xx = x; xx < x + 3; xx++) m[yy * w + xx] = 0.9;
  }
  // blocks at (2..4),(5..7),(8..10): corners (4,4)-(5,5) diagonal-adjacent
  const boxes = dbPostprocess(m, w, h, { unclipRatio: 0 });
  assert.equal(boxes.length, 1);
  assert.deepEqual([boxes[0].x0, boxes[0].y0, boxes[0].x1, boxes[0].y1], [2, 2, 11, 11]);
});

test('binarize threshold: pixels at/below thresh are background', () => {
  const w = 40, h = 40;
  const m = makeMap(w, h, [
    { x0: 0, y0: 0, x1: 10, y1: 10, v: 0.3 },  // == thresh -> excluded
    { x0: 20, y0: 20, x1: 30, y1: 30, v: 0.31 },
  ]);
  const boxes = dbPostprocess(m, w, h, { boxThresh: 0 });
  assert.equal(boxes.length, 1);
  near(boxes[0].score, 0.31);
});

test('boxThresh filters low-mean components; score is mean over component pixels', () => {
  const w = 60, h = 30;
  const m = makeMap(w, h, [
    { x0: 2, y0: 2, x1: 20, y1: 10, v: 0.5 },   // mean 0.5 < 0.6 -> dropped
    { x0: 30, y0: 2, x1: 50, y1: 10, v: 0.95 }, // kept
  ]);
  // mixed component: half 0.4, half 1.0 -> mean 0.7 (kept)
  for (let y = 15; y < 25; y++) for (let x = 2; x < 22; x++) m[y * w + x] = x < 12 ? 0.4 : 1.0;
  const boxes = dbPostprocess(m, w, h);
  assert.equal(boxes.length, 2);
  near(boxes[0].score, 0.95);
  near(boxes[1].score, 0.7);
});

test('small boxes (short side < minSize, raw bbox) are dropped', () => {
  const w = 50, h = 50;
  const m = makeMap(w, h, [
    { x0: 5, y0: 5, x1: 40, y1: 7, v: 0.9 },    // 35x2 -> dropped
    { x0: 5, y0: 20, x1: 40, y1: 23, v: 0.9 },  // 35x3 -> kept
    { x0: 45, y0: 30, x1: 47, y1: 45, v: 0.9 }, // 2x15 -> dropped
  ]);
  const boxes = dbPostprocess(m, w, h);
  assert.equal(boxes.length, 1);
  assert.ok(boxes[0].y0 < 20 && boxes[0].y1 > 23);
  assert.equal(dbPostprocess(m, w, h, { minSize: 2 }).length, 3);
});

test('unclip is clamped to map bounds', () => {
  const w = 40, h = 20;
  const m = makeMap(w, h, [{ x0: 0, y0: 0, x1: 40, y1: 20, v: 0.9 }]);
  const [b] = dbPostprocess(m, w, h);
  assert.deepEqual([b.x0, b.y0, b.x1, b.y1], [0, 0, 40, 20]);
});

test('empty map yields no boxes', () => {
  assert.deepEqual(dbPostprocess(new Float32Array(64 * 64), 64, 64), []);
});

test('performance: 960x960 map with many components and one huge blob', () => {
  const w = 960, h = 960;
  const m = new Float32Array(w * h);
  // grid of text-like lines
  for (let row = 0; row < 40; row++) {
    for (let col = 0; col < 6; col++) {
      const y0 = row * 20 + 4, x0 = col * 150 + 5;
      for (let y = y0; y < y0 + 10; y++) for (let x = x0; x < x0 + 130; x++) m[y * w + x] = 0.9;
    }
  }
  // huge blob covering bottom part (stresses the explicit stack)
  for (let y = 820; y < 960; y++) for (let x = 0; x < 960; x++) m[y * w + x] = 0.8;
  dbPostprocess(m, w, h); // warm-up
  const t0 = performance.now();
  const boxes = dbPostprocess(m, w, h);
  const ms = performance.now() - t0;
  assert.equal(boxes.length, 241);
  assert.ok(ms < 100, `took ${ms.toFixed(1)} ms`);
});

test('performance: fully-foreground 960x960 map does not overflow', () => {
  const m = new Float32Array(960 * 960).fill(0.9);
  const boxes = dbPostprocess(m, 960, 960);
  assert.equal(boxes.length, 1);
  assert.deepEqual([boxes[0].x0, boxes[0].y0, boxes[0].x1, boxes[0].y1], [0, 0, 960, 960]);
});

// ---------------- scaleBoxes ----------------

test('scaleBoxes: maps back with floor start / ceil end, integer output', () => {
  const out = scaleBoxes([{ x0: 10.5, y0: 4.2, x1: 50.1, y1: 20.9, score: 0.8 }], 0.5, 0.25, 1000, 1000);
  assert.deepEqual(out, [{ x0: 21, y0: 16, x1: 101, y1: 84, score: 0.8 }]);
});

test('scaleBoxes: clamps to image bounds and drops degenerate boxes', () => {
  // ratio from preprocess: dw/w where dw rounded up beyond w*limit
  const out = scaleBoxes([
    { x0: 0, y0: 0, x1: 64, y1: 64, score: 1 },
    { x0: 70, y0: 70, x1: 80, y1: 80, score: 1 }, // entirely outside after scaling
  ], 64 / 50, 64 / 30, 50, 30);
  assert.deepEqual(out, [{ x0: 0, y0: 0, x1: 50, y1: 30, score: 1 }]);
});

test('end-to-end: preprocess ratios + postprocess + scale recovers source rect', () => {
  const W = 1920, H = 600;
  const { dw, dh, ratioW, ratioH } = detPreprocess(solidRgba(W, H, 0, 0, 0), W, H);
  // text at x 400..800, y 120..180 in source
  const px0 = Math.round(400 * ratioW), px1 = Math.round(800 * ratioW);
  const py0 = Math.round(120 * ratioH), py1 = Math.round(180 * ratioH);
  const m = makeMap(dw, dh, [{ x0: px0, y0: py0, x1: px1, y1: py1, v: 0.9 }]);
  const [b] = scaleBoxes(dbPostprocess(m, dw, dh, { unclipRatio: 0 }), ratioW, ratioH, W, H);
  assert.ok(Math.abs(b.x0 - 400) <= 2 && Math.abs(b.x1 - 800) <= 2, JSON.stringify(b));
  assert.ok(Math.abs(b.y0 - 120) <= 2 && Math.abs(b.y1 - 180) <= 2, JSON.stringify(b));
});

// ---------------- detPreprocess ----------------

test('computeDetDims: multiples of 32 within limit', () => {
  const cases = [[1920, 1080], [961, 100], [100, 961], [800, 600], [33, 1000], [5000, 5000], [123, 457]];
  for (const [w, h] of cases) {
    const { dw, dh } = computeDetDims(w, h, 960);
    assert.equal(dw % 32, 0, `${w}x${h} -> ${dw}`);
    assert.equal(dh % 32, 0, `${w}x${h} -> ${dh}`);
    assert.ok(dw >= 32 && dh >= 32);
    // Only small crops (short side < MIN_SHORT_SIDE) may exceed limitSide, up to the upscale cap.
    const cap = Math.min(w, h) * Math.min(1, 960 / Math.max(w, h)) < 192 ? 2048 : 960;
    assert.ok(Math.max(dw, dh) <= cap, `${w}x${h} -> ${dw}x${dh}`);
  }
  assert.deepEqual(computeDetDims(1920, 1080), { dw: 960, dh: 544 });
  assert.deepEqual(computeDetDims(800, 600), { dw: 800, dh: 608 });
});

test('computeDetDims: small inputs upscaled so short side >= 192 (long side <= 2048)', () => {
  assert.deepEqual(computeDetDims(20, 10), { dw: 384, dh: 192 });
  assert.deepEqual(computeDetDims(300, 30), { dw: 1920, dh: 192 });
  assert.deepEqual(computeDetDims(1, 1), { dw: 192, dh: 192 });
  assert.deepEqual(computeDetDims(360, 22), { dw: 2048, dh: 128 }); // one 1x text line: cap wins
  // extreme aspect: upscale long-side cap wins, short stays at 32 minimum
  assert.deepEqual(computeDetDims(4000, 20), { dw: 2048, dh: 32 });
  // smaller limitSide respected
  const d = computeDetDims(2000, 1000, 640);
  assert.deepEqual(d, { dw: 640, dh: 320 });
});

test('detPreprocess: shape, ratios and normalization at a known pixel', () => {
  const w = 300, h = 240;
  const rgba = solidRgba(w, h, 255, 128, 0);
  const { data, dw, dh, ratioW, ratioH } = detPreprocess(rgba, w, h);
  assert.equal(dw, 288); assert.equal(dh, 256); // 240/32=7.5 rounds half up
  assert.equal(data.length, 3 * dw * dh);
  near(ratioW, 288 / 300); near(ratioH, 256 / 240);
  const plane = dw * dh, i = 10 * dw + 17;
  near(data[i], (1 - 0.485) / 0.229);
  near(data[plane + i], (128 / 255 - 0.456) / 0.224);
  near(data[2 * plane + i], (0 - 0.406) / 0.225);
});

test('detPreprocess: identity size keeps pixel values (no resampling blur)', () => {
  const w = 192, h = 192;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = i % 256; rgba[i * 4 + 1] = 7; rgba[i * 4 + 2] = 200; rgba[i * 4 + 3] = 0; }
  const { data, dw, dh } = detPreprocess(rgba, w, h);
  assert.equal(dw, 192); assert.equal(dh, 192);
  const p = 1234;
  near(data[p], ((p % 256) / 255 - 0.485) / 0.229);
  near(data[dw * dh + p], (7 / 255 - 0.456) / 0.224);
});

test('detPreprocess: bilinear downscale of a two-halves image', () => {
  // 1920x384, left half black / right half white -> 960x192; half centers stay pure.
  const w = 1920, h = 384;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4; const v = x < w / 2 ? 0 : 255;
    rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
  }
  const { data, dw, dh } = detPreprocess(rgba, w, h);
  assert.equal(dw, 960); assert.equal(dh, 192);
  const row = 16 * dw;
  near(data[row + 100], (0 - 0.485) / 0.229);
  near(data[row + 860], (1 - 0.485) / 0.229);
  // boundary pixel is a blend
  const mid = data[row + 480 - 1];
  assert.ok(mid >= (0 - 0.485) / 0.229 - 1e-4 && mid <= (1 - 0.485) / 0.229 + 1e-4);
});

test('detPreprocess: rejects bad input', () => {
  assert.throws(() => detPreprocess(new Uint8ClampedArray(4), 0, 1));
  assert.throws(() => detPreprocess(new Uint8ClampedArray(4), 2, 2));
});

test('mergeLineBoxes: overlapping/touching boxes on one line merge; other lines untouched', () => {
  const b = (x0, y0, x1, y1, score = 0.9) => ({ x0, y0, x1, y1, score });
  const out = mergeLineBoxes([b(0, 0, 100, 20), b(95, 1, 200, 21, 0.95), b(205, 0, 300, 20), b(0, 40, 100, 60), b(500, 0, 600, 20)]);
  assert.deepEqual(out, [b(0, 0, 300, 21, 0.95), b(500, 0, 600, 20), b(0, 40, 100, 60)]);
});

test('mergeLineBoxes: adjacent lines with inflated overlap do not merge', () => {
  const b = (x0, y0, x1, y1) => ({ x0, y0, x1, y1, score: 1 });
  assert.equal(mergeLineBoxes([b(0, 7, 400, 24), b(0, 18, 500, 46), b(0, 36, 300, 55)]).length, 3);
});
