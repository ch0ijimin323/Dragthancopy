// Offscreen document: OCR request -> crop -> OCR -> formatLines -> clipboard.
/* global chrome */
import { cropImage } from './crop.js';
import { recognize } from './ocr.js';
import { formatLines } from './postprocess.js';

function copyToClipboard(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  document.body.appendChild(ta);
  try {
    ta.select();
    return document.execCommand('copy');
  } finally {
    ta.remove();
  }
}

async function handleOcr({ dataUrl, rect, viewportWidth }) {
  let text;
  try {
    const { rgba, w, h } = await cropImage(dataUrl, rect, viewportWidth);
    const lines = await recognize(rgba, w, h);
    text = formatLines(lines);
  } catch (err) {
    console.error('[Dragthancopy] OCR failed', err);
    return { ok: false, error: 'OCR_FAILED', message: String(err?.message || err) };
  }
  if (!text) return { ok: false, error: 'NO_TEXT' };

  let copied = false;
  let message;
  try {
    copied = copyToClipboard(text);
  } catch (err) {
    message = String(err?.message || err);
  }
  if (!copied) return { ok: false, error: 'CLIPBOARD_FAILED', message: message || 'execCommand(copy) returned false' };
  return { ok: true, text };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen' || msg.type !== 'OCR') return false;
  handleOcr(msg).then(sendResponse, (err) =>
    sendResponse({ ok: false, error: 'OCR_FAILED', message: String(err?.message || err) }),
  );
  return true; // async sendResponse
});
