import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cropRegion, recPreprocess, loadDict, ctcDecode } from '../src/offscreen/paddle/rec-pre.js';

function makeImg(w, h, fn) {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    const [r, g, b] = fn(x, y);
    const o = (y * w + x) * 4;
    a[o] = r; a[o + 1] = g; a[o + 2] = b; a[o + 3] = 255;
  }
  return a;
}
const close = (a, b, eps = 1e-5) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// Build a [T, C] prob matrix from argmax indices (prob p at index, rest shared).
function probsFrom(indices, C, p = 0.9) {
  const out = new Float32Array(indices.length * C);
  indices.forEach((idx, t) => {
    const rest = (1 - p) / (C - 1);
    for (let c = 0; c < C; c += 1) out[t * C + c] = c === idx ? p : rest;
  });
  return out;
}

// ---------- cropRegion ----------
test('cropRegion copies the exact pixels', () => {
  const img = makeImg(5, 4, (x, y) => [x, y, 7]);
  const { rgba, w, h } = cropRegion(img, 5, 4, { x0: 1, y0: 2, x1: 4, y1: 4 });
  assert.equal(w, 3); assert.equal(h, 2);
  assert.equal(rgba.length, 3 * 2 * 4);
  assert.deepEqual([...rgba.slice(0, 4)], [1, 2, 7, 255]);
  const last = (1 * 3 + 2) * 4;
  assert.deepEqual([...rgba.slice(last, last + 4)], [3, 3, 7, 255]);
  assert.ok(rgba instanceof Uint8ClampedArray);
});

test('cropRegion clamps out-of-bounds boxes', () => {
  const img = makeImg(5, 4, (x, y) => [x, y, 0]);
  const r = cropRegion(img, 5, 4, { x0: -3, y0: -2, x1: 10, y1: 99 });
  assert.equal(r.w, 5); assert.equal(r.h, 4);
  assert.deepEqual([...r.rgba], [...img]);
});

test('cropRegion floors start, ceils end for fractional boxes', () => {
  const img = makeImg(6, 6, () => [0, 0, 0]);
  const r = cropRegion(img, 6, 6, { x0: 1.7, y0: 0.2, x1: 3.1, y1: 2.9 });
  assert.equal(r.w, 3); assert.equal(r.h, 3);
});

test('cropRegion returns empty for boxes fully outside or degenerate', () => {
  const img = makeImg(4, 4, () => [0, 0, 0]);
  for (const box of [{ x0: 10, y0: 0, x1: 20, y1: 4 }, { x0: 2, y0: 2, x1: 2, y1: 3 }, { x0: 3, y0: 3, x1: 1, y1: 1 }]) {
    const r = cropRegion(img, 4, 4, box);
    assert.equal(r.w, 0); assert.equal(r.h, 0); assert.equal(r.rgba.length, 0);
  }
});

// ---------- recPreprocess ----------
test('recPreprocess output dims follow aspect ratio at height 48', () => {
  const img = makeImg(100, 24, () => [0, 0, 0]);
  const { data, dw } = recPreprocess(img, 100, 24);
  assert.equal(dw, 200);
  assert.equal(data.length, 3 * 48 * 200);
  assert.ok(data instanceof Float32Array);
});

test('recPreprocess rounds width up', () => {
  const img = makeImg(10, 7, () => [0, 0, 0]);
  assert.equal(recPreprocess(img, 10, 7).dw, Math.ceil(480 / 7));
});

test('recPreprocess clamps width to min and max', () => {
  const narrow = makeImg(2, 100, () => [0, 0, 0]);
  assert.equal(recPreprocess(narrow, 2, 100).dw, 16);
  const wide = makeImg(2000, 10, () => [0, 0, 0]);
  const r = recPreprocess(wide, 2000, 10);
  assert.equal(r.dw, 3200);
  assert.equal(r.data.length, 3 * 48 * 3200);
  assert.equal(recPreprocess(wide, 2000, 10, { maxWidth: 500 }).dw, 500);
  assert.equal(recPreprocess(narrow, 2, 100, { minWidth: 4 }).dw, 4);
});

test('recPreprocess honors custom height', () => {
  const img = makeImg(20, 10, () => [0, 0, 0]);
  const r = recPreprocess(img, 20, 10, { height: 32 });
  assert.equal(r.dw, 64);
  assert.equal(r.data.length, 3 * 32 * 64);
});

test('recPreprocess normalizes (px/255-0.5)/0.5 in CHW RGB order', () => {
  const img = makeImg(8, 4, () => [255, 0, 51]);
  const { data, dw } = recPreprocess(img, 8, 4);
  const plane = 48 * dw;
  for (const i of [0, 17, plane - 1]) {
    close(data[i], 1);
    close(data[plane + i], -1);
    close(data[2 * plane + i], (51 / 255 - 0.5) / 0.5);
  }
});

test('recPreprocess identity scale keeps exact pixel values', () => {
  // 96x48 -> 96x48: no interpolation, every pixel maps to itself.
  const img = makeImg(96, 48, (x, y) => [x, y, (x + y) % 256]);
  const { data, dw } = recPreprocess(img, 96, 48);
  assert.equal(dw, 96);
  const plane = 48 * 96;
  const at = (c, x, y) => data[c * plane + y * 96 + x];
  close(at(0, 10, 20), (10 / 255 - 0.5) / 0.5);
  close(at(1, 10, 20), (20 / 255 - 0.5) / 0.5);
  close(at(2, 95, 47), (142 / 255 - 0.5) / 0.5);
});

test('recPreprocess bilinear upscale interpolates between pixels', () => {
  // 2x1 image black|white scaled to 96x48: left edge black, right edge white, monotonic.
  const img = makeImg(2, 1, (x) => (x === 0 ? [0, 0, 0] : [255, 255, 255]));
  const { data, dw } = recPreprocess(img, 2, 1);
  assert.equal(dw, 96);
  close(data[0], -1);
  close(data[dw - 1], 1);
  for (let x = 1; x < dw; x += 1) assert.ok(data[x] >= data[x - 1]);
  // middle crosses 0
  assert.ok(data[47] < 0.1 && data[48] > -0.1);
});

test('recPreprocess ignores alpha', () => {
  const img = makeImg(4, 4, () => [255, 255, 255]);
  for (let i = 3; i < img.length; i += 4) img[i] = 0;
  const { data } = recPreprocess(img, 4, 4);
  close(data[0], 1);
});

test('recPreprocess on empty input returns dw 0', () => {
  const r = recPreprocess(new Uint8ClampedArray(0), 0, 0);
  assert.equal(r.dw, 0); assert.equal(r.data.length, 0);
});

// ---------- loadDict ----------
test('loadDict splits lines and drops one trailing newline', () => {
  assert.deepEqual(loadDict('a\nb\nc\n'), ['a', 'b', 'c']);
  assert.deepEqual(loadDict('a\nb\nc'), ['a', 'b', 'c']);
});

test('loadDict handles CRLF and BOM', () => {
  assert.deepEqual(loadDict('﻿가\r\n나\r\n다\r\n'), ['가', '나', '다']);
});

test('loadDict keeps space entries and interior empty lines (indices stay aligned)', () => {
  assert.deepEqual(loadDict('a\n \nb\n'), ['a', ' ', 'b']);
  assert.deepEqual(loadDict('a\n\nb\n'), ['a', '', 'b']);
  assert.deepEqual(loadDict(' x \n'), [' x ']);
});

test('loadDict empty input', () => {
  assert.deepEqual(loadDict(''), []);
  assert.deepEqual(loadDict(undefined), []);
  assert.deepEqual(loadDict('\n'), ['']);
});

test('loadDict does not append the space char', () => {
  const d = loadDict('a\nb\n');
  assert.equal(d.length, 2);
});

// ---------- ctcDecode ----------
const DICT = ['a', 'b', 'c']; // indices 1..3, space = 4, C = 5

test('ctcDecode maps indices to dict chars', () => {
  const r = ctcDecode(probsFrom([1, 2, 3], 5), 3, 5, DICT);
  assert.equal(r.text, 'abc');
  close(r.score, 0.9);
});

test('ctcDecode collapses repeats and drops blanks', () => {
  const r = ctcDecode(probsFrom([0, 1, 1, 1, 0, 2, 2, 0, 0], 5), 9, 5, DICT);
  assert.equal(r.text, 'ab');
});

test('ctcDecode keeps doubled letters separated by blank', () => {
  const r = ctcDecode(probsFrom([1, 1, 0, 1, 2], 5), 5, 5, DICT);
  assert.equal(r.text, 'aab');
});

test('ctcDecode maps index N+1 to space and trims', () => {
  const r = ctcDecode(probsFrom([4, 1, 4, 4, 0, 2, 0, 4], 5), 8, 5, DICT);
  assert.equal(r.text, 'a b');
  const r2 = ctcDecode(probsFrom([1, 4, 0, 4, 2], 5), 5, 5, DICT);
  assert.equal(r2.text, 'a  b');
});

test('ctcDecode all blank yields empty text and score 0', () => {
  const r = ctcDecode(probsFrom([0, 0, 0], 5), 3, 5, DICT);
  assert.equal(r.text, '');
  assert.equal(r.score, 0);
  assert.deepEqual(ctcDecode(new Float32Array(0), 0, 5, DICT), { text: '', score: 0 });
});

test('ctcDecode score is mean max prob of emitted chars only', () => {
  const C = 5;
  const p = new Float32Array(4 * C);
  const set = (t, idx, v) => { for (let c = 0; c < C; c += 1) p[t * C + c] = (1 - v) / (C - 1); p[t * C + idx] = v; };
  set(0, 1, 0.8); // a
  set(1, 1, 0.4); // repeat of a: collapsed, not counted
  set(2, 0, 0.99); // blank: not counted
  set(3, 2, 0.6); // b
  const r = ctcDecode(p, 4, C, DICT);
  assert.equal(r.text, 'ab');
  close(r.score, 0.7);
});

test('ctcDecode ignores out-of-range indices when C > N+2', () => {
  const C = 8; // indices 5..7 have no mapping
  const r = ctcDecode(probsFrom([1, 6, 2, 7, 7, 4, 3], C), 7, C, DICT);
  assert.equal(r.text, 'ab c');
  close(r.score, 0.9);
});

test('ctcDecode out-of-range index breaks a repeat run', () => {
  const C = 8;
  const r = ctcDecode(probsFrom([1, 6, 1], C), 3, C, DICT);
  assert.equal(r.text, 'aa');
});

test('ctcDecode works when C < N+2 (no space class)', () => {
  const C = 4; // blank + a,b,c
  const r = ctcDecode(probsFrom([3, 0, 2, 1], C), 4, C, DICT);
  assert.equal(r.text, 'cba');
});

test('ctcDecode with a space entry in the dict and multi-byte chars', () => {
  const dict = ['한', ' ', '글'];
  const r = ctcDecode(probsFrom([1, 2, 3], 5), 3, 5, dict);
  assert.equal(r.text, '한 글');
});
