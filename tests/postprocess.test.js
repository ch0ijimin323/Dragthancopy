import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatLines } from '../src/offscreen/postprocess.js';

// Build a line from [text, x0, x1] tuples; all words share height h (default 20).
function line(words, { y = 0, h = 20 } = {}) {
  return { words: words.map(([text, x0, x1]) => ({ text, bbox: { x0, y0: y, x1, y1: y + h } })) };
}

test('joins Hangul syllables split by tiny fake gaps', () => {
  // h = 20, threshold 7px; gaps of 2px -> join
  assert.equal(formatLines([line([['안', 0, 18], ['녕', 20, 38], ['하세요', 40, 90]])]), '안녕하세요');
});

test('keeps normal Korean word spacing (gap >= 0.35h)', () => {
  // gap 10px >= 7px -> space
  assert.equal(formatLines([line([['안녕하세요', 0, 90], ['여러분', 100, 150]])]), '안녕하세요 여러분');
});

test('threshold boundary: gap exactly 0.35h is a space', () => {
  assert.equal(formatLines([line([['가', 0, 10], ['나', 17, 27]])]), '가 나');
  assert.equal(formatLines([line([['가', 0, 10], ['나', 16.9, 27]])]), '가나');
});

test('English words keep spaces even with tight gaps', () => {
  assert.equal(formatLines([line([['Hello', 0, 50], ['world', 51, 100]])]), 'Hello world');
});

test('mixed Hangul/Latin boundary keeps a space', () => {
  assert.equal(formatLines([line([['한글', 0, 30], ['ABC', 31, 60], ['테스트', 61, 100]])]), '한글 ABC 테스트');
});

test('punctuation and symbols are preserved', () => {
  const out = formatLines([
    line([['가격:', 0, 40], ['₩1,000', 50, 110], ['(10%↑)', 120, 180], ['#tag', 190, 230], ['@me!', 240, 280]]),
  ]);
  assert.equal(out, '가격: ₩1,000 (10%↑) #tag @me!');
});

test('closing punctuation split off by OCR is re-attached', () => {
  assert.equal(formatLines([line([['안녕', 0, 30], ['!', 31, 35]])]), '안녕!');
});

test('line breaks are preserved and trailing spaces/blank edge lines removed', () => {
  const out = formatLines([
    { words: [] },
    line([['첫', 0, 18], ['줄', 20, 38]], { y: 0 }),
    line([['second', 0, 60], ['line', 70, 110]], { y: 30 }),
    { words: [{ text: '   ', bbox: { x0: 0, y0: 60, x1: 5, y1: 80 } }] },
  ]);
  assert.equal(out, '첫줄\nsecond line');
});

test('interior empty lines are kept', () => {
  const out = formatLines([line([['a', 0, 10]]), { words: [] }, line([['b', 0, 10]])]);
  assert.equal(out, 'a\n\nb');
});

test('applies NFC normalization (decomposed jamo -> composed)', () => {
  const decomposed = '한'.normalize('NFD');
  assert.notEqual(decomposed, '한');
  assert.equal(formatLines([line([[decomposed, 0, 20], ['글', 21, 40]])]), '한글');
});

test('whitespace-only / empty input yields empty string (NO_TEXT)', () => {
  assert.equal(formatLines([]), '');
  assert.equal(formatLines(undefined), '');
  assert.equal(formatLines([{ words: [{ text: ' ', bbox: { x0: 0, y0: 0, x1: 1, y1: 1 } }] }]), '');
});

test('uses median word height for the threshold', () => {
  // heights 10, 20, 100 -> median 20 -> threshold 7. gap 5 between Hangul -> join.
  const l = {
    words: [
      { text: '가', bbox: { x0: 0, y0: 0, x1: 10, y1: 10 } },
      { text: '나', bbox: { x0: 15, y0: 0, x1: 25, y1: 20 } },
      { text: '다', bbox: { x0: 30, y0: 0, x1: 40, y1: 100 } },
    ],
  };
  assert.equal(formatLines([l]), '가나다');
});


test('monospace split inside a token is joined (relative to typical gap)', () => {
  // "me@MacBook ~ % cat ~/.ssh/id_ed25519. pub" — real gaps 14px, fake gap 5px
  const out = formatLines([
    line([
      ['me@MacBook', 0, 140], ['~', 154, 164], ['%', 178, 190], ['cat', 204, 240],
      ['~/.ssh/id_ed25519.', 254, 480], ['pub', 485, 525],
    ]),
  ]);
  assert.equal(out, 'me@MacBook ~ % cat ~/.ssh/id_ed25519.pub');
});

test('leading punctuation of next word attaches (".pub", ",")', () => {
  assert.equal(formatLines([line([['id_ed25519', 0, 100], ['.pub', 104, 140]])]), 'id_ed25519.pub');
});

test('shell prompt symbols keep their spaces', () => {
  assert.equal(formatLines([line([['$', 0, 10], ['npm', 18, 50]])]), '$ npm');
});

test('relative rule needs enough gaps; two English words keep the space', () => {
  assert.equal(formatLines([line([['Hello', 0, 50], ['world', 53, 100]])]), 'Hello world');
});

test('restores the space after punctuation between Hangul, leaves other text alone', () => {
  assert.equal(formatLines([line([['한글 테스트:안녕하세요,반갑습니다!', 0, 300]])]), '한글 테스트: 안녕하세요, 반갑습니다!');
  assert.equal(formatLines([line([['a,b 1,000 x:y', 0, 300]])]), 'a,b 1,000 x:y');
});
