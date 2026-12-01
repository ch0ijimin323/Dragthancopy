import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCropRect } from '../src/offscreen/crop.js';

test('scale 1: maps CSS px 1:1', () => {
  const c = computeCropRect({ x: 10, y: 20, w: 300, h: 200 }, 1000, 1000, 800);
  assert.deepEqual(c, { sx: 10, sy: 20, sw: 300, sh: 200, scale: 1 });
});

test('scale 2 (dpr 2): doubles coordinates', () => {
  const c = computeCropRect({ x: 10, y: 20, w: 300, h: 200 }, 1000, 2000, 1600);
  assert.equal(c.scale, 2);
  assert.deepEqual([c.sx, c.sy, c.sw, c.sh], [20, 40, 600, 400]);
});

test('clamps to image bounds', () => {
  const c = computeCropRect({ x: -50, y: 700, w: 1200, h: 300 }, 1000, 1000, 800);
  assert.deepEqual([c.sx, c.sy, c.sw, c.sh], [0, 700, 1000, 100]);
});

test('fully outside the image -> null', () => {
  assert.equal(computeCropRect({ x: 1100, y: 10, w: 50, h: 50 }, 1000, 1000, 800), null);
  assert.equal(computeCropRect({ x: 10, y: 900, w: 50, h: 50 }, 1000, 1000, 800), null);
});

test('browser zoom: image width != viewport * dpr', () => {
  // e.g. dpr 2 at 125% zoom: innerWidth 1229 CSS px, captured 3072 px wide
  const c = computeCropRect({ x: 100, y: 50, w: 200, h: 80 }, 1229, 3072, 1600);
  const s = 3072 / 1229;
  assert.ok(Math.abs(c.scale - s) < 1e-12);
  assert.equal(c.sx, Math.floor(100 * s));
  assert.equal(c.sy, Math.floor(50 * s));
  assert.equal(c.sx + c.sw, Math.ceil(300 * s));
  assert.equal(c.sy + c.sh, Math.ceil(130 * s));
});

test('fractional scale rounds outward (never loses edge pixels)', () => {
  const c = computeCropRect({ x: 1, y: 1, w: 1, h: 1 }, 3, 4, 4); // scale 4/3
  assert.equal(c.sx, 1); // floor(1.333)
  assert.equal(c.sx + c.sw, 3); // ceil(2.667)
});

test('invalid inputs -> null', () => {
  assert.equal(computeCropRect({ x: 0, y: 0, w: 0, h: 10 }, 1000, 1000, 800), null);
  assert.equal(computeCropRect({ x: 0, y: 0, w: 10, h: 10 }, 0, 1000, 800), null);
  assert.equal(computeCropRect(null, 1000, 1000, 800), null);
  assert.equal(computeCropRect({ x: NaN, y: 0, w: 10, h: 10 }, 1000, 1000, 800), null);
});
