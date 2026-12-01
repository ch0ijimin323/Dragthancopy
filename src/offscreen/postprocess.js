// Turn OCR line/word boxes into text that preserves the on-screen line structure.
// Pure functions, no browser dependencies.

const HANGUL = /[가-힣]/;
export const HANGUL_JOIN_RATIO = 0.35;

function median(nums) {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function lastChar(str) {
  const chars = Array.from(str);
  return chars[chars.length - 1] ?? '';
}

function firstChar(str) {
  return Array.from(str)[0] ?? '';
}

// Characters that normally hug the previous / next token without a space.
// Deliberately excludes $ # % ~ and quotes: shell prompts ("$ npm", "~ %") and opening quotes take real spaces.
const ATTACH_TO_PREV = /^[.,;:!?)\]}/_\\]/u;
const ATTACH_TO_NEXT = /[(\[{/_\\@]$/u;
export const PUNCT_JOIN_RATIO = 0.5;
// A gap this much smaller than the line's typical word gap is a split inside one word
// (common in monospace fonts, e.g. "id_ed25519. pub").
export const RELATIVE_JOIN_RATIO = 0.55;
export const MIN_GAPS_FOR_RELATIVE = 3;

/**
 * Decide whether two adjacent OCR words were really one token.
 * @param {number} gap  horizontal pixel gap between the word boxes
 * @param {number} h  median word height in the line
 * @param {number} typicalGap  median gap in the line
 * @param {number} gapCount  number of gaps in the line
 */
export function shouldJoin(prevText, nextText, gap, h, typicalGap, gapCount) {
  if (HANGUL.test(lastChar(prevText)) && HANGUL.test(firstChar(nextText))) {
    return gap < HANGUL_JOIN_RATIO * h;
  }
  if ((ATTACH_TO_PREV.test(nextText) || ATTACH_TO_NEXT.test(prevText)) && gap < PUNCT_JOIN_RATIO * h) {
    return true;
  }
  return gapCount >= MIN_GAPS_FOR_RELATIVE && typicalGap > 0 && gap < RELATIVE_JOIN_RATIO * typicalGap;
}

function formatLine(words) {
  const ws = (words || [])
    .map((w) => ({ text: String(w?.text ?? '').normalize('NFC').trim(), bbox: w?.bbox }))
    .filter((w) => w.text.length > 0);
  if (ws.length === 0) return '';

  const heights = ws
    .filter((w) => w.bbox)
    .map((w) => w.bbox.y1 - w.bbox.y0)
    .filter((v) => Number.isFinite(v) && v > 0);
  const h = median(heights);

  const gaps = [];
  for (let i = 1; i < ws.length; i += 1) {
    const a = ws[i - 1].bbox;
    const b = ws[i].bbox;
    gaps.push(a && b ? b.x0 - a.x1 : null);
  }
  const typicalGap = median(gaps.filter((g) => g !== null));

  let out = ws[0].text;
  for (let i = 1; i < ws.length; i += 1) {
    const join = h > 0 && gaps[i - 1] !== null && shouldJoin(ws[i - 1].text, ws[i].text, gaps[i - 1], h, typicalGap, gaps.length);
    out += join ? ws[i].text : ` ${ws[i].text}`;
  }
  return out;
}

/**
 * @param {Array<{words: Array<{text:string,bbox:{x0:number,y0:number,x1:number,y1:number}}>}>} lines
 * @returns {string} '' when there is no text (caller maps to NO_TEXT)
 */
export function formatLines(lines) {
  const out = (lines || []).map((line) => formatLine(line?.words).replace(/\s+$/u, ''));
  while (out.length && out[0].trim() === '') out.shift();
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  // Korean rec models often drop the space after punctuation between Hangul ("테스트:안녕").
  const text = out
    .map((l) => l.replace(/([가-힣][,:;!?])(?=[가-힣])/gu, '$1 '))
    .join('\n')
    .normalize('NFC');
  return text.trim() === '' ? '' : text;
}
