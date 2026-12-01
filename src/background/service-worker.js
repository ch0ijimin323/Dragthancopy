// Dragthancopy service worker (ES module).
// Flow: REGION_SELECTED from content -> captureVisibleTab -> STATUS 'working'
// to the tab -> OCR request to the offscreen document -> RESULT to the tab.

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const OCR_TIMEOUT_MS = 60000;

let creatingOffscreen = null; // shared Promise to avoid concurrent createDocument
let requestCounter = 0;

// ---------- Offscreen document ----------

async function hasOffscreenDocument() {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [url],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['CLIPBOARD', 'WORKERS'],
        justification: 'OCR and clipboard write',
      })
      .catch((err) => {
        // Lost a race with another creator; the document exists, which is fine.
        if (!/single offscreen/i.test(String(err && err.message))) throw err;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function requestOcr(payload) {
  await ensureOffscreenDocument();
  const message = { target: 'offscreen', type: 'OCR', ...payload };
  try {
    return await withTimeout(chrome.runtime.sendMessage(message), OCR_TIMEOUT_MS);
  } catch (err) {
    // The offscreen listener may not be registered yet right after creation.
    if (/Receiving end does not exist/i.test(String(err && err.message))) {
      await new Promise((r) => setTimeout(r, 200));
      return await withTimeout(chrome.runtime.sendMessage(message), OCR_TIMEOUT_MS);
    }
    throw err;
  }
}

// ---------- Tab messaging ----------

function sendToTab(tabId, frameId, message) {
  const options = typeof frameId === 'number' ? { frameId } : undefined;
  return chrome.tabs.sendMessage(tabId, message, options).catch(() => {
    // Tab closed or navigated away; nothing to do.
  });
}

function isValidRect(rect) {
  return (
    rect &&
    ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(rect[k])) &&
    rect.w > 0 &&
    rect.h > 0
  );
}

// ---------- Main flow ----------

async function handleRegionSelected(msg, sender) {
  const tabId = sender.tab.id;
  const frameId = sender.frameId;
  const reply = (result) =>
    sendToTab(tabId, frameId, { target: 'content', type: 'RESULT', ...result });

  try {
    if (!isValidRect(msg.rect) || !(msg.viewportWidth > 0)) {
      await reply({ ok: false, error: 'OCR_FAILED' });
      return;
    }

    // Capture first so the "working" toast cannot appear in the screenshot.
    let dataUrl;
    try {
      dataUrl = await chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' });
      if (!dataUrl) throw new Error('empty capture');
    } catch (err) {
      console.warn('[Dragthancopy] capture failed:', err);
      await reply({ ok: false, error: 'CAPTURE_FAILED' });
      return;
    }

    sendToTab(tabId, frameId, { target: 'content', type: 'STATUS', status: 'working' });

    const requestId = `${Date.now()}-${++requestCounter}`;
    const res = await requestOcr({
      dataUrl,
      rect: msg.rect,
      viewportWidth: msg.viewportWidth,
      requestId,
    });

    if (res && res.ok === true) {
      await reply({ ok: true, text: res.text });
    } else {
      await reply({ ok: false, error: (res && res.error) || 'OCR_FAILED' });
    }
  } catch (err) {
    console.error('[Dragthancopy] request failed:', err);
    await reply({ ok: false, error: 'OCR_FAILED' });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'sw') return false;

  if (msg.type === 'REGION_SELECTED') {
    if (!sender.tab || typeof sender.tab.id !== 'number') return false;
    // Acknowledge right away; the result is delivered via tabs.sendMessage.
    sendResponse({ accepted: true });
    handleRegionSelected(msg, sender);
  }
  return false;
});

// ---------- Install: inject content scripts into already-open tabs ----------

chrome.runtime.onInstalled.addListener(async () => {
  const files = chrome.runtime.getManifest().content_scripts?.[0]?.js ?? [];
  if (!files.length) return;
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  } catch (_) {
    return;
  }
  for (const tab of tabs) {
    if (typeof tab.id !== 'number' || tab.discarded) continue;
    chrome.scripting
      .executeScript({ target: { tabId: tab.id }, files })
      .catch(() => { /* restricted page (web store, etc.) */ });
  }
});
