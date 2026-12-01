import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupLines } from '../src/offscreen/paddle/layout.js';
import { formatLines } from '../src/offscreen/postprocess.js';

const it = (text, x0, y0, x1, y1) => ({ text, bbox: { x0, y0, x1, y1 } });
const texts = (lines) => lines.map((l) => l.words.map((w) => w.text));

test('empty / invalid input', () => {
  assert.deepEqual(groupLines([]), []);
  assert.deepEqual(groupLines(undefined), []);
  assert.deepEqual(groupLines([it('', 0, 0, 10, 10), it('   ', 20, 0, 30, 10), { text: 'x' }]), []);
});

test('drops empty-text items but keeps the rest', () => {
  const lines = groupLines([it('hello', 0, 0, 50, 20), it('', 60, 0, 80, 20)]);
  assert.deepEqual(texts(lines), [['hello']]);
});

test('two separate lines, sorted by y', () => {
  const lines = groupLines([
    it('second line', 0, 40, 100, 60),
    it('first line', 0, 0, 100, 20),
  ]);
  assert.deepEqual(texts(lines), [['first line'], ['second line']]);
});

test('words in a line are sorted by x0', () => {
  const lines = groupLines([
    it('C', 200, 2, 240, 22),
    it('A', 0, 0, 40, 20),
    it('B', 100, 1, 140, 21),
  ]);
  assert.deepEqual(texts(lines), [['A', 'B', 'C']]);
});

test('preserves bbox and text objects', () => {
  const lines = groupLines([it('$ npm run build', 5, 5, 150, 25)]);
  assert.deepEqual(lines[0].words[0], { text: '$ npm run build', bbox: { x0: 5, y0: 5, x1: 150, y1: 25 } });
});

test('slightly overlapping but different lines stay separate', () => {
  // overlap 5px of 20px height = 25% < 50%
  const lines = groupLines([it('top', 0, 0, 100, 20), it('bottom', 0, 15, 100, 35)]);
  assert.deepEqual(texts(lines), [['top'], ['bottom']]);
});

test('center distance just under half the height joins; exactly half does not', () => {
  assert.deepEqual(texts(groupLines([it('a', 0, 0, 40, 20), it('b', 50, 9, 90, 29)])), [['a', 'b']]);
  assert.deepEqual(texts(groupLines([it('a', 0, 0, 40, 20), it('b', 50, 10, 90, 30)])), [['a'], ['b']]);
});

test('unclip-inflated adjacent lines stay separate (term-1x regression)', () => {
  // Real det boxes from tests/fixtures/term-1x.png: heavy overlap, centers a line apart.
  const lines = groupLines([it('L1', 0, 7, 400, 24), it('L2', 0, 18, 500, 46), it('L3', 0, 36, 300, 55)]);
  assert.deepEqual(texts(lines), [['L1'], ['L2'], ['L3']]);
});

test('uses smaller box height: small item inside a taller one joins', () => {
  // big 0..40, small 30..40: overlap 10 = 100% of small
  const lines = groupLines([it('BIG', 0, 0, 100, 40), it('sub', 110, 30, 130, 40)]);
  assert.deepEqual(texts(lines), [['BIG', 'sub']]);
});

test('running extent: drifting baseline (skewed text) stays one line', () => {
  const lines = groupLines([
    it('a', 0, 0, 30, 20),
    it('b', 40, 6, 70, 26),
    it('c', 80, 12, 110, 32),
    it('d', 120, 18, 150, 38),
  ]);
  assert.deepEqual(texts(lines), [['a', 'b', 'c', 'd']]);
});

test('a tall box spanning two lines does not merge them', () => {
  const lines = groupLines([
    it('tall', 0, 0, 30, 50), // spans both lines
    it('line one', 50, 0, 200, 20),
    it('line two', 50, 30, 200, 50),
  ]);
  assert.equal(lines.length, 2);
  const all = texts(lines);
  assert.ok(all[0].includes('line one') && !all[0].includes('line two'));
  assert.ok(all[1].includes('line two') && !all[1].includes('line one'));
  assert.equal(all.flat().filter((t) => t === 'tall').length, 1);
});

test('tall box joins the line it overlaps most', () => {
  const lines = groupLines([
    it('line one', 50, 0, 200, 20),
    it('line two', 50, 30, 200, 50),
    it('tall', 0, 22, 30, 52), // mostly line two
  ]);
  assert.deepEqual(texts(lines), [['line one'], ['tall', 'line two']]);
});

test('many lines of terminal-like output', () => {
  const items = [];
  for (let i = 0; i < 5; i += 1) {
    items.push(it(`r${i}c1`, 200, i * 18, 300, i * 18 + 14));
    items.push(it(`r${i}c0`, 0, i * 18 + 1, 150, i * 18 + 15));
  }
  const lines = groupLines(items.reverse());
  assert.deepEqual(texts(lines), [0, 1, 2, 3, 4].map((i) => [`r${i}c0`, `r${i}c1`]));
});

test('output feeds formatLines', () => {
  const lines = groupLines([
    it('world', 120, 0, 200, 20),
    it('hello', 0, 0, 100, 20),
    it('안녕하세요 반갑습니다', 0, 30, 200, 50),
  ]);
  assert.equal(formatLines(lines), 'hello world\n안녕하세요 반갑습니다');
});
