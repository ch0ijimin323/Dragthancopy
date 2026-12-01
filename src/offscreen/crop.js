// Crop the captured screenshot to the selected region.
// computeCropRect is pure (testable in node); cropImage uses browser APIs only inside its body.

/**
 * Map a viewport CSS-px rect onto the captured image.
 * @param {{x:number,y:number,w:number,h:number}} rect  viewport CSS px
 * @param {number} viewportWidth  window.innerWidth (CSS px)
 * @param {number} imageW  captured image width (device px)
 * @param {number} imageH  captured image height (device px)
 * @returns {{sx:number,sy:number,sw:number,sh:number,scale:number}|null}
 *   null when the clamped source area is empty or inputs are invalid.
 */
export function computeCropRect(rect, viewportWidth, imageW, imageH) {
  if (!rect || !(viewportWidth > 0) || !(imageW > 0) || !(imageH > 0)) return null;
  const { x, y, w, h } = rect;
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;

  // Covers devicePixelRatio and browser zoom: image px per CSS px.
  const scale = imageW / viewportWidth;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const x0 = clamp(Math.floor(x * scale), 0, imageW);
  const y0 = clamp(Math.floor(y * scale), 0, imageH);
  const x1 = clamp(Math.ceil((x + w) * scale), 0, imageW);
  const y1 = clamp(Math.ceil((y + h) * scale), 0, imageH);
  const sw = x1 - x0;
  const sh = y1 - y0;
  if (sw <= 0 || sh <= 0) return null;
  return { sx: x0, sy: y0, sw, sh, scale };
}

/**
 * Crop the screenshot to the region at native resolution and return its RGBA pixels.
 * No grayscale/upscaling: Paddle det resizes (to multiples of 32) and expects RGB input.
 * @returns {Promise<{rgba: Uint8ClampedArray, w: number, h: number}>}
 * @throws Error with .code = 'OCR_FAILED' when the area is empty / image undecodable.
 */
export async function cropImage(dataUrl, rect, viewportWidth) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const c = computeCropRect(rect, viewportWidth, bitmap.width, bitmap.height);
    if (!c) {
      const err = new Error('Selected region is outside the captured image');
      err.code = 'OCR_FAILED';
      throw err;
    }
    const canvas = new OffscreenCanvas(c.sw, c.sh);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, c.sx, c.sy, c.sw, c.sh, 0, 0, c.sw, c.sh);
    const img = ctx.getImageData(0, 0, c.sw, c.sh);
    return { rgba: img.data, w: c.sw, h: c.sh };
  } finally {
    bitmap.close?.();
  }
}
