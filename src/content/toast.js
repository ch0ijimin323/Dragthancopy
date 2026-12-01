// Dragthancopy toast: Shadow DOM notification in the bottom-right corner.
// Exposes window.__dtcToast = { show(kind, text), hide() }.
//   kind 'working'  -> "인식 중…" (stays until replaced)
//   kind 'success'  -> text is the copied string
//   kind 'error'    -> text is an error code (NO_TEXT, CAPTURE_FAILED, ...)
(() => {
  'use strict';

  // Replace any previous instance (e.g. re-injection after an extension reload).
  if (window.__dtcToast && typeof window.__dtcToast.destroy === 'function') {
    try { window.__dtcToast.destroy(); } catch (_) { /* ignore */ }
  }

  const AUTO_HIDE_MS = 2500;
  const PREVIEW_CHARS = 40;
  const ERROR_MESSAGES = {
    NO_TEXT: '텍스트를 찾지 못했어요',
    CAPTURE_FAILED: '이 페이지는 캡처할 수 없어요',
  };
  const DEFAULT_ERROR = '인식에 실패했어요';

  const STYLE = `
    :host { all: initial; }
    .toast {
      position: fixed;
      right: 20px;
      bottom: 20px;
      z-index: 2147483647;
      max-width: 360px;
      padding: 10px 14px;
      border-radius: 8px;
      font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo",
            "Malgun Gothic", "Segoe UI", sans-serif;
      color: #fff;
      background: rgba(32, 33, 36, 0.94);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      pointer-events: none;
      opacity: 0;
      transform: translateY(6px);
      transition: opacity 0.15s ease, transform 0.15s ease;
    }
    .toast.visible { opacity: 1; transform: translateY(0); }
    .toast.success { background: rgba(24, 128, 56, 0.95); }
    .toast.error { background: rgba(197, 34, 31, 0.95); }
  `;

  let host = null;
  let box = null;
  let hideTimer = null;

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('dtc-toast-host');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = STYLE;
    box = document.createElement('div');
    box.className = 'toast';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    root.append(style, box);
    (document.body || document.documentElement).appendChild(host);
  }

  function formatSuccess(text) {
    const flat = String(text || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(flat); // avoid splitting surrogate pairs
    const preview = chars.length > PREVIEW_CHARS
      ? chars.slice(0, PREVIEW_CHARS).join('') + '…'
      : flat;
    return `복사됨: ${preview}`;
  }

  function messageFor(kind, text) {
    if (kind === 'working') return '인식 중…';
    if (kind === 'success') return formatSuccess(text);
    return ERROR_MESSAGES[text] || DEFAULT_ERROR;
  }

  function clearTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function show(kind, text) {
    ensureHost();
    clearTimer();
    box.className = `toast ${kind}`;
    box.textContent = messageFor(kind, text);
    // Force reflow so the fade-in transition runs even on repeated calls.
    void box.offsetWidth;
    box.classList.add('visible');
    if (kind === 'success' || kind === 'error') {
      hideTimer = setTimeout(hide, AUTO_HIDE_MS);
    }
  }

  // immediate=true skips the fade-out so the toast can't leak into a capture.
  function hide(immediate) {
    clearTimer();
    if (!box) return;
    if (immediate === true) {
      box.style.transition = 'none';
      box.classList.remove('visible');
      void box.offsetWidth;
      box.style.transition = '';
    } else {
      box.classList.remove('visible');
    }
  }

  function destroy() {
    clearTimer();
    if (host) host.remove();
    host = null;
    box = null;
  }

  window.__dtcToast = { show, hide, destroy };
})();
