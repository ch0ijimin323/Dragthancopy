// Group PaddleOCR recognized boxes into text lines for postprocess.js formatLines().
// Pure functions, no browser dependencies.

// An item joins a line when, for some member, the vertical centers are closer than this
// fraction of the smaller height, or one box's vertical range contains the other's.
export const LINE_CENTER_RATIO = 0.5;

const height = (b) => Math.max(0, b.y1 - b.y0);

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Cluster recognized items into lines.
 * An item joins a line when, for some member m, |center - m.center| < 0.5 * min(heights)
 * or one vertical range contains the other; the closest qualifying member's line wins.
 * Items are assigned shortest-first, so normal-height text defines the lines before an
 * unusually tall box (e.g. one spanning two lines) is placed; that tall box joins the single
 * best-matching line instead of bridging two lines into one.
 * Lines are ordered by the median vertical center of their members; words by x0.
 * Each Paddle item (a whole phrase, possibly containing spaces) becomes one "word".
 * Items with empty/whitespace text or missing bbox are dropped.
 * @param {Array<{text:string,bbox:{x0:number,y0:number,x1:number,y1:number}}>} items
 * @returns {Array<{words: Array<{text:string,bbox:{x0:number,y0:number,x1:number,y1:number}}>}>}
 */
export function groupLines(items) {
  const valid = (items || []).filter(
    (it) => it && it.bbox && String(it.text ?? '').trim() !== '' && Number.isFinite(it.bbox.y0) && Number.isFinite(it.bbox.y1),
  );
  const order = valid
    .map((it, i) => ({ it, i }))
    .sort((a, b) => height(a.it.bbox) - height(b.it.bbox) || a.it.bbox.y0 - b.it.bbox.y0 || a.i - b.i);

  // Lines are matched by vertical CENTER distance, not box overlap: DB "unclip" inflates
  // boxes so adjacent lines overlap heavily, while their centers stay a full line apart.
  const lines = []; // { y0, y1, members: [] }
  for (const { it } of order) {
    const b = it.bbox;
    const hb = height(b);
    const cy = (b.y0 + b.y1) / 2;
    let best = null;
    let bestDist = Infinity;
    for (const line of lines) {
      for (const m of line.members) {
        const mb = m.bbox;
        const dist = Math.abs(cy - (mb.y0 + mb.y1) / 2);
        const contained = (b.y0 >= mb.y0 && b.y1 <= mb.y1) || (mb.y0 >= b.y0 && mb.y1 <= b.y1);
        const close = dist < LINE_CENTER_RATIO * Math.min(hb, height(mb));
        if ((close || contained) && dist < bestDist) {
          best = line;
          bestDist = dist;
        }
      }
    }
    if (best) {
      best.members.push(it);
      best.y0 = Math.min(best.y0, b.y0);
      best.y1 = Math.max(best.y1, b.y1);
    } else {
      lines.push({ y0: b.y0, y1: b.y1, members: [it] });
    }
  }

  return lines
    .map((line) => ({ cy: median(line.members.map((m) => (m.bbox.y0 + m.bbox.y1) / 2)), line }))
    .sort((a, b) => a.cy - b.cy || a.line.y0 - b.line.y0)
    .map(({ line }) => ({
      words: line.members
        .slice()
        .sort((a, b) => a.bbox.x0 - b.bbox.x0)
        .map((m) => ({ text: m.text, bbox: m.bbox })),
    }));
}
