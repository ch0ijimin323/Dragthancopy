// Dragthancopy selection: Shift + left-drag draws a rectangle over the page,
// then sends the viewport-relative rect to the service worker.
// Without Shift held, nothing here touches page events.
(() => {
  'use strict';

  // Tear down a previous instance (re-injection after an extension reload
  // leaves an orphaned script whose chrome.runtime is dead).
  if (typeof window.__dtcSelectionTeardown === 'function') {
    try { window.__dtcSelectionTeardown(); } catch (_) { /* ignore */ }
  }

  const MIN_SIZE = 5;
  const OVERLAY_Z = '2147483647';
  // Safety net: unlock if the service worker never answers.
  const REQUEST_TIMEOUT_MS = 90000;

  let drag = null;        // { startX, startY, overlay, box } while dragging
  let busy = false;       // a request is in flight for this page
  let busyTimer = null;
  let suppressClickUntil = 0;

  const toast = (kind, text) => {
    try { window.__dtcToast && window.__dtcToast.show(kind, text); } catch (_) { /* ignore */ }
  };

  function clamp(v, min, max) {
    return Math.min(Math.max(v, min), max);
  }

  function pointFrom(e) {
    return {
      x: clamp(e.clientX, 0, window.innerWidth),
      y: clamp(e.clientY, 0, window.innerHeight),
    };
  }

  function createOverlay() {
    // Custom element names avoid matching page-level `div` selectors.
    const overlay = document.createElement('dtc-overlay');
    overlay.style.cssText = [
      'all: initial',
      'position: fixed',
      'inset: 0',
      'width: 100vw',
      'height: 100vh',
      `z-index: ${OVERLAY_Z}`,
      'cursor: crosshair',
      'user-select: none',
      '-webkit-user-select: none',
      'background: rgba(0, 0, 0, 0.04)',
      'display: block',
    ].map((d) => d + ' !important').join(';');

    const box = document.createElement('dtc-box');
    box.style.cssText = [
      'all: initial',
      'position: fixed',
      'display: block',
      'box-sizing: border-box',
      'border: 2px solid rgba(26, 115, 232, 0.95)',
      'background: rgba(26, 115, 232, 0.15)',
      'pointer-events: none',
      'left: 0',
      'top: 0',
      'width: 0',
      'height: 0',
    ].map((d) => d + ' !important').join(';');

    overlay.appendChild(box);
    document.documentElement.appendChild(overlay);
    return { overlay, box };
  }

  function rectFrom(start, end) {
    return {
      x: Math.min(start.x, end.x),
      y: Math.min(start.y, end.y),
      w: Math.abs(end.x - start.x),
      h: Math.abs(end.y - start.y),
    };
  }

  function updateBox(rect) {
    const s = drag.box.style;
    s.setProperty('left', rect.x + 'px', 'important');
    s.setProperty('top', rect.y + 'px', 'important');
    s.setProperty('width', rect.w + 'px', 'important');
    s.setProperty('height', rect.h + 'px', 'important');
  }

  function removeOverlay() {
    if (drag && drag.overlay) {
      try { drag.overlay.remove(); } catch (_) { /* ignore */ }
    }
    drag = null;
  }

  function swallow(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function setBusy(value) {
    busy = value;
    clearTimeout(busyTimer);
    busyTimer = null;
    if (value) {
      busyTimer = setTimeout(() => {
        busy = false;
        toast('error', 'TIMEOUT');
      }, REQUEST_TIMEOUT_MS);
    }
  }

  function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  async function submit(rect) {
    setBusy(true);
    try {
      // Make sure neither the rectangle nor an old toast ends up in the capture.
      try { window.__dtcToast && window.__dtcToast.hide(true); } catch (_) { /* ignore */ }
      await nextFrame();
      await nextFrame();
      await chrome.runtime.sendMessage({
        target: 'sw',
        type: 'REGION_SELECTED',
        rect,
        viewportWidth: window.innerWidth,
      });
    } catch (err) {
      // Typically "Extension context invalidated" after a reload.
      setBusy(false);
      toast('error', 'OCR_FAILED');
    }
  }

  // --- Event handlers (all registered on window, capture phase) ---

  function onMouseDown(e) {
    if (drag) {
      // Any button while dragging: keep the page from seeing it.
      swallow(e);
      return;
    }
    if (e.button !== 0 || !e.shiftKey || !e.isTrusted) return;
    if (busy) return; // let the page handle it normally
    swallow(e);
    try {
      const start = pointFrom(e);
      const { overlay, box } = createOverlay();
      drag = { startX: start.x, startY: start.y, overlay, box };
    } catch (err) {
      removeOverlay();
    }
  }

  function onMouseMove(e) {
    if (!drag) return;
    swallow(e);
    // Button released somewhere we didn't see (e.g. outside the window).
    if ((e.buttons & 1) === 0) {
      cancel();
      return;
    }
    try {
      updateBox(rectFrom({ x: drag.startX, y: drag.startY }, pointFrom(e)));
    } catch (err) {
      cancel();
    }
  }

  function onMouseUp(e) {
    if (!drag) return;
    swallow(e);
    if (e.button !== 0) return;
    suppressClickUntil = Date.now() + 400;
    let rect;
    try {
      rect = rectFrom({ x: drag.startX, y: drag.startY }, pointFrom(e));
    } finally {
      removeOverlay();
    }
    if (rect.w < MIN_SIZE || rect.h < MIN_SIZE) return;
    submit(rect);
  }

  function onClick(e) {
    // Suppress the click synthesized from the drag's mousedown/mouseup.
    if (drag || Date.now() < suppressClickUntil) {
      suppressClickUntil = 0;
      swallow(e);
    }
  }

  function onKeyDown(e) {
    if (drag && e.key === 'Escape') {
      swallow(e);
      cancel();
    }
  }

  function onBlockWhileDragging(e) {
    if (drag) swallow(e);
  }

  function cancel() {
    removeOverlay();
  }

  function onVisibilityChange() {
    if (document.hidden) cancel();
  }

  function onMessage(msg) {
    if (!msg || msg.target !== 'content') return;
    if (msg.type === 'STATUS' && msg.status === 'working') {
      toast('working');
    } else if (msg.type === 'RESULT') {
      setBusy(false);
      if (msg.ok) toast('success', msg.text);
      else toast('error', msg.error);
    }
  }

  const listeners = [
    ['mousedown', onMouseDown],
    ['mousemove', onMouseMove],
    ['mouseup', onMouseUp],
    ['click', onClick],
    ['auxclick', onClick],
    ['contextmenu', onBlockWhileDragging],
    ['dragstart', onBlockWhileDragging],
    ['selectstart', onBlockWhileDragging],
    ['keydown', onKeyDown],
    ['blur', cancel],
  ];

  for (const [type, fn] of listeners) {
    window.addEventListener(type, fn, true);
  }
  document.addEventListener('visibilitychange', onVisibilityChange, true);
  chrome.runtime.onMessage.addListener(onMessage);

  window.__dtcSelectionTeardown = () => {
    for (const [type, fn] of listeners) {
      window.removeEventListener(type, fn, true);
    }
    document.removeEventListener('visibilitychange', onVisibilityChange, true);
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (_) { /* dead context */ }
    clearTimeout(busyTimer);
    removeOverlay();
  };
})();
