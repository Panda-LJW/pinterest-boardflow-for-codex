importScripts("shared.js", "drop-background.js");

const {
  buildDownloadFilename,
  isPinterestImageUrl,
  normalizeDownloadQuality,
  originalExtensionForContentType,
  originalImageCandidates
} = globalThis.PinterestInboxShared;
const queue = [];
const jobs = new Map();
const waiters = new Map();
const desiredFilenames = new Map();
const resolutions = new Map();
let activeItem = null;
let currentItem = null;
let running = false;
let offscreenCreation = null;
let keepAliveTimer = null;
let savedPinsCache = null;
const SAVED_PIN_LIMIT = 5000;
const ITEM_GAP_MS = 200;

function sendToTab(tabId, payload) {
  if (!Number.isInteger(tabId)) return;
  chrome.tabs.sendMessage(tabId, payload, () => void chrome.runtime.lastError);
}

function publicJob(job) {
  return {
    jobId: job.jobId,
    total: job.total,
    success: job.success,
    skipped: job.skipped,
    originalUnavailable: job.originalUnavailable,
    processingFailed: job.processingFailed,
    lastError: job.lastError,
    quality: job.quality,
    failed: job.failed,
    pending: job.pending,
    cancelled: job.cancelled,
    done: job.pending === 0
  };
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) throw new Error("当前 Chrome 不支持 Offscreen 图片处理");
  if (offscreenCreation) return offscreenCreation;
  offscreenCreation = (async () => {
    const exists = typeof chrome.offscreen.hasDocument === "function"
      ? await chrome.offscreen.hasDocument()
      : (await chrome.runtime.getContexts?.({ contextTypes: ["OFFSCREEN_DOCUMENT"] }) ?? []).length > 0;
    if (!exists) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["BLOBS"],
        justification: "Resize and encode user-selected Pinterest images before saving them."
      });
    }
  })().finally(() => { offscreenCreation = null; });
  return offscreenCreation;
}

function sendRuntimeMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(response);
    });
  });
}

async function prepareDownloadAsset(original, quality) {
  if (quality === "original" || (quality === "light" && original.extension === ".webp")) {
    return { ...original, requestId: null, preservedOriginal: true };
  }
  await ensureOffscreenDocument();
  const requestId = crypto.randomUUID();
  const response = await sendRuntimeMessage({
    type: "pinterestInboxConvertImage",
    requestId,
    url: original.url,
    sourceExtension: original.extension,
    quality
  });
  if (!response?.ok || typeof response.url !== "string" || ![".jpg", ".png", ".webp"].includes(response.extension)) {
    throw new Error(response?.error || "图片处理失败");
  }
  return {
    url: response.url,
    extension: response.extension,
    requestId,
    sourceUrl: original.url,
    sourceBytes: response.sourceBytes,
    outputBytes: response.outputBytes,
    preservedOriginal: Boolean(response.preservedOriginal)
  };
}

function releasePreparedAsset(prepared) {
  if (!prepared?.requestId) return;
  chrome.runtime.sendMessage({ type: "pinterestInboxRevokeImage", requestId: prepared.requestId }, () => void chrome.runtime.lastError);
}

function report(job, item = null) {
  const payload = { type: "pinterestInboxDownloadProgress", status: publicJob(job) };
  if (item) payload.item = item;
  sendToTab(job.tabId, payload);
  if (payload.status.done) jobs.delete(job.jobId);
}

// MV3 service workers stop after ~30s without extension events. A long board
// queue waits on downloads silently, so ping an API while work is pending and
// mirror the queue into session storage to resume after an unexpected restart.
function startKeepAlive() {
  if (keepAliveTimer || typeof chrome.runtime.getPlatformInfo !== "function") return;
  keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError), 20_000);
}

function stopKeepAlive() {
  if (!keepAliveTimer) return;
  clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

function persistQueue() {
  const store = chrome.storage?.session;
  if (!store) return;
  const pendingJobs = [...jobs.values()].filter((job) => job.pending > 0 && !job.cancelled);
  const items = currentItem && !jobs.get(currentItem.jobId)?.cancelled ? [currentItem, ...queue] : queue;
  try {
    const write = store.set({ queueState: { jobs: pendingJobs, items: items.map(({ jobId, asset }) => ({ jobId, asset })) } });
    write?.catch?.(() => {});
  } catch { /* session storage unavailable */ }
}

let restoring = Boolean(chrome.storage?.session);
const restoreReady = (async () => {
  const store = chrome.storage?.session;
  if (!store) return;
  try {
    const { queueState } = await store.get("queueState") ?? {};
    if (!queueState?.items?.length) return;
    const restoredItems = [];
    for (const job of queueState.jobs ?? []) if (!jobs.has(job.jobId)) jobs.set(job.jobId, job);
    for (const item of queueState.items) if (jobs.get(item.jobId)?.pending > 0 && validAsset(item.asset)) restoredItems.push(item);
    queue.unshift(...restoredItems);
  } catch { /* nothing to restore */ }
  finally { restoring = false; }
})();

async function rememberSaved(asset) {
  const store = chrome.storage?.local;
  if (!store) return;
  try {
    if (!savedPinsCache) savedPinsCache = (await store.get("savedPins"))?.savedPins ?? {};
    savedPinsCache[asset.pinId] = Date.now();
    const keys = Object.keys(savedPinsCache);
    if (keys.length > SAVED_PIN_LIMIT) {
      keys.sort((left, right) => savedPinsCache[left] - savedPinsCache[right]);
      for (const key of keys.slice(0, keys.length - SAVED_PIN_LIMIT)) delete savedPinsCache[key];
    }
    await store.set({ savedPins: savedPinsCache });
  } catch { /* history is best-effort */ }
}

function startDownload(options) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(options, (downloadId) => {
      const error = chrome.runtime.lastError;
      if (error || !Number.isInteger(downloadId)) reject(new Error(error?.message ?? "Chrome 未返回下载 ID"));
      else resolve(downloadId);
    });
  });
}

function findDownload(downloadId) {
  return new Promise((resolve) => {
    chrome.downloads.search({ id: downloadId }, (items) => {
      const error = chrome.runtime.lastError;
      resolve(error ? null : items?.[0] ?? null);
    });
  });
}

function waitForDownload(downloadId) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      waiters.delete(downloadId);
      clearTimeout(timeout);
      resolve(state);
    };
    const timeout = setTimeout(async () => {
      const item = await findDownload(downloadId);
      if (settled) return;
      if (item?.state !== "complete") chrome.downloads.cancel(downloadId, () => void chrome.runtime.lastError);
      finish(item?.state === "complete" ? "complete" : "interrupted");
    }, 5 * 60 * 1000);
    waiters.set(downloadId, finish);
    // A small download may finish before downloads.download returns its ID.
    // Register the listener first, then reconcile the current terminal state.
    void findDownload(downloadId).then((item) => {
      if (item?.state === "complete" || item?.state === "interrupted") finish(item.state);
    });
  });
}

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if (state !== "complete" && state !== "interrupted") return;
  const resolve = waiters.get(delta.id);
  if (!resolve) return;
  waiters.delete(delta.id);
  resolve(state);
});

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) {
    suggest();
    return;
  }
  const exactFilename = desiredFilenames.get(item.url);
  const sequentialFallback = desiredFilenames.size === 1 ? desiredFilenames.values().next().value : null;
  const filename = exactFilename ?? sequentialFallback;
  if (!filename) {
    suggest();
    return;
  }
  suggest({ filename, conflictAction: "overwrite" });
});

function resolveFor(item) {
  if (!resolutions.has(item)) resolutions.set(item, resolveOriginalAsset(item.asset));
  return resolutions.get(item);
}

async function runItem(item, job) {
  let original;
  try {
    original = await resolveFor(item);
  } finally {
    resolutions.delete(item);
  }
  if (job.cancelled) return "cancelled";
  if (!original) return "unsupported";
  let prepared;
  try {
    prepared = await prepareDownloadAsset(original, job.quality);
    if (job.cancelled) {
      releasePreparedAsset(prepared);
      return "cancelled";
    }
  } catch (error) {
    job.lastError = error instanceof Error ? error.message : String(error);
    return job.cancelled ? "cancelled" : "processing-failed";
  }
  const filename = buildDownloadFilename(item.asset, prepared.extension);
  desiredFilenames.set(prepared.url, filename);
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (job.cancelled) return "cancelled";
      try {
        const downloadId = await startDownload({
          url: prepared.url,
          filename,
          conflictAction: "overwrite",
          saveAs: false
        });
        activeItem = { ...item, downloadId };
        const completion = waitForDownload(downloadId);
        // Cancellation can arrive while Chrome is still assigning the ID.
        if (job.cancelled) chrome.downloads.cancel(downloadId, () => void chrome.runtime.lastError);
        const state = await completion;
        activeItem = null;
        if (state === "complete") return "complete";
      } catch {
        activeItem = null;
      }
    }
    return job.cancelled ? "cancelled" : "failed";
  } finally {
    desiredFilenames.delete(prepared.url);
    releasePreparedAsset(prepared);
  }
}

async function probeOriginal(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(url, {
      method: "HEAD",
      cache: "no-store",
      credentials: "omit",
      redirect: "follow",
      signal: controller.signal
    });
    if (!response.ok) return null;
    const resolvedUrl = response.url || url;
    const extension = originalExtensionForContentType(response.headers.get("content-type"));
    if (!extension || !isPinterestImageUrl(resolvedUrl)) return null;
    return { url: resolvedUrl, extension };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveOriginalAsset(asset) {
  const [preferred, ...others] = originalImageCandidates(asset.imageUrl);
  if (!preferred) return null;
  // Most originals exist in the preferred format: one HEAD instead of four.
  const first = await probeOriginal(preferred);
  if (first && first.extension !== ".webp") return first;
  const results = [first, ...await Promise.all(others.map((candidate) => probeOriginal(candidate)))];
  let webpFallback = null;
  for (const result of results) {
    if (!result) continue;
    if (result.extension === ".webp") {
      webpFallback ??= result;
      continue;
    }
    return result;
  }
  return webpFallback;
}

const ITEM_STATES = { complete: "saved", failed: "failed", "processing-failed": "failed" };

async function pumpQueue() {
  if (running) return;
  running = true;
  startKeepAlive();
  await restoreReady;
  while (queue.length > 0) {
    const item = queue.shift();
    const job = jobs.get(item.jobId);
    if (!job || job.cancelled) continue;
    currentItem = item;
    persistQueue();
    // Resolve the next original while this one downloads.
    if (queue[0] && !jobs.get(queue[0].jobId)?.cancelled) void resolveFor(queue[0]);
    report(job, { pinId: item.asset.pinId, state: "downloading" });
    const result = await runItem(item, job);
    currentItem = null;
    if (result === "complete") {
      job.success += 1;
      void rememberSaved(item.asset);
    }
    else if (result === "failed") job.failed += 1;
    else if (result === "processing-failed") {
      job.failed += 1;
      job.processingFailed += 1;
    }
    else {
      job.skipped += 1;
      if (result === "unsupported") job.originalUnavailable += 1;
    }
    job.pending = Math.max(0, job.pending - 1);
    report(job, { pinId: item.asset.pinId, state: ITEM_STATES[result] ?? "skipped" });
    persistQueue();
    if (!job.cancelled && queue.length > 0) await new Promise((resolve) => setTimeout(resolve, ITEM_GAP_MS));
  }
  running = false;
  stopKeepAlive();
  persistQueue();
}

function validAsset(asset) {
  return asset && typeof asset.pinId === "string" && typeof asset.boardSlug === "string" && typeof asset.title === "string" && isPinterestImageUrl(asset.imageUrl);
}

function enqueue(message, tabId) {
  const jobId = String(message.jobId || crypto.randomUUID());
  const existing = jobs.get(jobId);
  if (existing) return publicJob(existing);
  const uniqueAssets = new Map();
  let skipped = Number.isInteger(message.skipped) && message.skipped > 0 ? message.skipped : 0;
  for (const asset of Array.isArray(message.assets) ? message.assets : []) {
    if (!validAsset(asset)) {
      skipped += 1;
      continue;
    }
    const assetKey = `${asset.boardSlug}/${asset.pinId}`;
    if (uniqueAssets.has(assetKey)) skipped += 1;
    else uniqueAssets.set(assetKey, asset);
  }
  const job = {
    jobId,
    tabId,
    total: uniqueAssets.size + skipped,
    success: 0,
    skipped,
    originalUnavailable: 0,
    processingFailed: 0,
    lastError: null,
    quality: normalizeDownloadQuality(message.quality),
    failed: 0,
    pending: uniqueAssets.size,
    cancelled: false
  };
  jobs.set(jobId, job);
  for (const asset of uniqueAssets.values()) queue.push({ jobId, asset });
  report(job);
  persistQueue();
  void pumpQueue();
  return publicJob(job);
}

function cancelJob(jobId) {
  const job = jobs.get(String(jobId));
  if (!job) return null;
  job.cancelled = true;
  let removed = 0;
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (queue[index].jobId !== job.jobId) continue;
    resolutions.delete(queue[index]);
    queue.splice(index, 1);
    removed += 1;
  }
  job.pending = Math.max(0, job.pending - removed);
  job.skipped += removed;
  if (activeItem?.jobId === job.jobId && Number.isInteger(activeItem.downloadId)) {
    chrome.downloads.cancel(activeItem.downloadId, () => void chrome.runtime.lastError);
  }
  report(job);
  persistQueue();
  return publicJob(job);
}

// The toolbar and _execute_action shortcut both use Chrome's native side-panel action.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
const toggleMenu = "toggle-pinterest-download-panel";
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: toggleMenu, contexts: ["action"], title: "隐藏/显示 Pinterest 下载面板" });
});
chrome.contextMenus.onClicked.addListener(async info => {
  if (info.menuItemId !== toggleMenu) return;
  const { panelHidden } = await chrome.storage.local.get("panelHidden");
  await chrome.storage.local.set({ panelHidden: !panelHidden });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const adding = message?.type === "pinterestInboxEnqueue";
  if (!adding && message?.type !== "pinterestInboxCancel") return false;
  const respond = () => sendResponse({ ok: true, status: adding ? enqueue(message, sender.tab?.id) : cancelJob(message.jobId) });
  // A message can wake the worker. Don't overwrite its saved queue or reject
  // cancellation of a job whose record hasn't arrived from storage yet.
  if (restoring) {
    void restoreReady.then(respond);
    return true;
  }
  respond();
  return false;
});

void restoreReady.then(() => { if (queue.length) void pumpQueue(); });
