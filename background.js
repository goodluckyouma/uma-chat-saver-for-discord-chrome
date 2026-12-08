// Service worker (Manifest V3).
// Тяжёлая работа (скачивание вложений, сборка ZIP) идёт в offscreen-странице: в service worker
// нет URL.createObjectURL, и он засыпает. Здесь только маршрутизация и chrome.downloads.

const OFFSCREEN_URL = "offscreen.html";
const EARLY_MAX = 200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- offscreen-документ ----
let creating = null;
async function hasOffscreen() {
  const ctx = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return ctx.length > 0;
}
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["BLOBS"],
        justification: "Download chat attachments and build ZIP archives from Blob data.",
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}
async function closeOffscreen() {
  try {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  } catch {}
}

// ---- ожидание завершения загрузки ----
const waiters = new Map();
const early = new Map();
let saving = 0;
const waitDownload = (id) =>
  early.has(id)
    ? Promise.resolve(early.get(id))
    : new Promise((resolve) => waiters.set(id, resolve));

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state && delta.state.current;
  if (state !== "complete" && state !== "interrupted") return;
  const w = waiters.get(delta.id);
  if (w) {
    waiters.delete(delta.id);
    w(state);
  } else if (saving > 0) {
    if (early.size >= EARLY_MAX) early.delete(early.keys().next().value);
    early.set(delta.id, state);
  }
});

async function saveUrl(url, filename) {
  saving++;
  try {
    const id = await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
    const state = await waitDownload(id);
    early.delete(id);
    return { id, state };
  } finally {
    if (--saving === 0) early.clear();
  }
}

// Файл чата сохраняет сама страница (ссылка blob:), здесь только находим её загрузку, чтобы popup мог её открыть.
async function findChatDownload({ base, ext, since }) {
  const esc = String(base || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("(^|[\\\\/])" + esc + "( \\(\\d+\\))?\\." + ext + "$", "i");
  for (let i = 0; i < 12; i++) {
    const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 15 });
    const mine = items.filter(
      (d) =>
        !d.byExtensionId &&
        /^blob:https:\/\/discord\.com/.test(d.url || d.finalUrl || "") &&
        Date.parse(d.startTime) >= (since || 0) - 3000
    );
    const hit = mine.find((d) => re.test(d.filename || "")) || mine[0];
    if (hit) return hit.id;
    await sleep(300);
  }
  return null;
}

// ---- сообщения ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  // от offscreen-страницы
  if (msg.type === "dce-relay") {
    chrome.tabs
      .sendMessage(msg.tabId, msg.msg)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === "dce-save") {
    saveUrl(msg.url, msg.filename)
      .then(sendResponse)
      .catch(() => sendResponse({ state: "interrupted" }));
    return true;
  }
  if (msg.type === "dce-job-finished") {
    closeOffscreen();
    return;
  }

  // от content script и popup
  if (msg.type === "dce-find-download") {
    findChatDownload(msg)
      .then((id) => sendResponse({ id }))
      .catch(() => sendResponse({}));
    return true;
  }
  if (!/^dce-(zip|file)-/.test(msg.type)) return;

  const tabId = sender.tab && sender.tab.id;
  (async () => {
    try {
      if (msg.type === "dce-zip-attachments") await ensureOffscreen();
      else if (!(await hasOffscreen())) return sendResponse({ ok: true }); // задания нет, команда не нужна
      const res = await chrome.runtime.sendMessage({ target: "offscreen", tabId, msg });
      sendResponse(res || { ok: false });
    } catch {
      sendResponse({ ok: false });
    }
  })();
  return true;
});
