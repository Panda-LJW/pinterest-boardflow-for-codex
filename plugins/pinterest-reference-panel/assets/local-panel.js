let token = document.querySelector('meta[name="pinterest-panel-token"]')?.content ?? "";
const referenceSessionId = document.querySelector('meta[name="pinterest-reference-session"]')?.content ?? "";
const sidepanelParent = document.documentElement?.dataset.sidepanelParent;
function notifySidepanel(status) {
  if (sidepanelParent && window.parent !== window) window.parent.postMessage("boardflow:" + status, sidepanelParent);
}
const DEFAULT_API_TIMEOUT_MS = 8_000;
const THUMBNAIL_TIMEOUT_MS = 20_000;
const REFRESH_TIMEOUT_MS = 120_000;
const MAX_DELETE_PICKS = 100;
const elementIds = ["watcherSummary", "refreshButton", "pinsTab", "boardsTab", "statusBanner", "boardFilter", "content", "loadMoreButton", "toast", "searchInput", "clearSearch", "sortSelect", "browseTools", "resultSummary", "listEnd", "referenceTray", "selectionCount", "selectionStatus", "selectionList", "selectionHint", "clearSelection", "copySelection", "copySelectionPath", "copyOriginal", "previewDialog", "previewPosition", "closePreview", "previewStage", "previewMessage", "previewImage", "previousPreview", "nextPreview", "previewTitle", "previewMeta", "previewCopy", "previewCopyPath", "previewSelect", "previewDelete", "deleteModeButton", "exitDeleteMode", "deleteStack", "stackStrip", "stackList", "stackDelete", "stackCollapse", "stackPile"];
const elements = Object.fromEntries(elementIds.map(id => [id, document.querySelector(`#${id}`)]));
const state = {
  tab: "pins", boardId: null, boardTitle: null, query: "", sort: "recent",
  assets: [], boards: [], total: 0, libraryTotal: 0, nextCursor: null,
  version: null, watcherStatus: "starting", transfer: null, refreshedAt: null,
  initialLoading: true, pageLoading: false, pageGeneration: 0, dataView: null,
  pageError: null, refreshing: false, offline: false,
  copiedAssetId: null, pendingCopies: new Set(),
  thumbnailUrls: new Map(), thumbnailFailures: new Set(), thumbnailRequests: new Map(),
  thumbnailEpoch: 0, thumbnailActive: 0, thumbnailWaiters: [],
  selection: null, selectionError: null, selectionPending: 0, selectionSlow: false, selectionSlowTimer: null, selectionChain: Promise.resolve(), copyingSelection: false,
  previewAsset: null, previewUrl: null, previewGeneration: 0, previewController: null,
  previewClosing: false, previewCloseToken: 0, previewStale: false,
  trashArmedId: null, trashArmTimer: null, trashingId: null,
  deleteMode: false, deletePicks: [], stackOpen: false, bulkArmed: false, bulkArmTimer: null, bulkTrashing: false,
  polling: false, pollTimer: null, pollDelay: 2000, toastTimer: null, searchTimer: null
};

// Motion follows confirmed state; it never delays a request or changes a selection.
const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
const nodeMotions = new WeakMap();
const activeMotions = new Set();
function playMotion(node, frames, options = {}) {
  nodeMotions.get(node)?.cancel();
  if (!node?.isConnected || !node.animate || reducedMotion?.matches) return null;
  const animation = node.animate(frames, { duration: 200, easing: "cubic-bezier(.22,1,.36,1)", ...options });
  nodeMotions.set(node, animation); activeMotions.add(animation);
  const release = () => {
    activeMotions.delete(animation);
    if (nodeMotions.get(node) === animation) nodeMotions.delete(node);
  };
  animation.finished.then(release, release);
  return animation;
}
// Spring sampled into a CSS linear() curve, for frames that resize (the reference dock).
function springCurve(response, dampingRatio) {
  const omega = (2 * Math.PI) / response, zeta = dampingRatio;
  const at = t => {
    if (zeta >= 1) return 1 - Math.exp(-omega * t) * (1 + omega * t);
    const damped = omega * Math.sqrt(1 - zeta * zeta);
    return 1 - Math.exp(-zeta * omega * t) * (Math.cos(damped * t) + ((zeta * omega) / damped) * Math.sin(damped * t));
  };
  let settle = 0.1;
  while (settle < 2 && Math.abs(1 - at(settle)) > 0.002) settle += 0.01;
  const points = Array.from({ length: 41 }, (_, index) => (index === 40 ? 1 : Number(at((settle * index) / 40).toFixed(4))));
  const supported = Boolean(globalThis.CSS?.supports?.("animation-timing-function", "linear(0, 1)"));
  return { easing: supported ? `linear(${points.join(", ")})` : "cubic-bezier(.22,1,.36,1)", duration: Math.round(settle * 1000) };
}
const SPRING = springCurve(0.44, 0.86);
const IS_MAC = /Mac|iPhone|iPad/i.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || "");
const COPY_KEY = IS_MAC ? "⌘C" : "Ctrl+C";
const COPY_PATH_KEY = IS_MAC ? "⇧⌘C" : "Ctrl+Shift+C";
const PASTE_KEY = IS_MAC ? "⌘V" : "Ctrl+V";
const REORDER_KEYS = IS_MAC ? "⌥← / ⌥→" : "Alt+← / Alt+→";
const TRASH = IS_MAC ? { name: "废纸篓", restore: "可在访达中放回" } : { name: "回收站", restore: "可在回收站中还原" };
// The page ships macOS wording; on Windows/Linux swap shortcut keys and Trash/Finder names.
function localizeForPlatform() {
  if (IS_MAC || typeof document.querySelectorAll !== "function") return;
  const swap = text => text.replace(/⇧⌘/g, "Ctrl+Shift+").replace(/⌘/g, "Ctrl+").replace(/废纸篓/g, "回收站").replace(/可在访达中放回/g, "可在回收站中还原").replace(/访达/g, "文件资源管理器");
  for (const key of document.querySelectorAll("kbd")) key.textContent = swap(key.textContent);
  for (const node of document.querySelectorAll("[title]")) node.title = swap(node.title);
  const walker = document.createTreeWalker?.(document.body, 4);
  for (let text = walker?.nextNode(); text; text = walker.nextNode()) if (/废纸篓|访达/.test(text.nodeValue)) text.nodeValue = swap(text.nodeValue);
}
const copyOriginalKey = "boardflow.copyOriginal";
try { elements.copyOriginal.checked = localStorage.getItem(copyOriginalKey) === "true"; } catch {}
elements.copyOriginal.addEventListener("change", () => {
  try { localStorage.setItem(copyOriginalKey, String(elements.copyOriginal.checked)); } catch {}
});
function pulseControl(node) {
  playMotion(node, [{ transform: "scale(.86)" }, { transform: "scale(1.1)", offset: .55 }, { transform: "scale(1)" }], { duration: 220 });
}
reducedMotion?.addEventListener("change", () => {
  if (reducedMotion.matches) for (const animation of activeMotions) animation.cancel();
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(className, text, label, onClick) {
  const node = element("button", className, text);
  node.type = "button";
  if (label) { node.setAttribute("aria-label", label); node.title = label; }
  if (onClick) node.addEventListener("click", onClick);
  return node;
}
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
// Filenames without a real Pinterest title come through as "pin 7046…" — not worth showing.
function displayTitle(asset) {
  const title = String(asset?.title ?? "").trim();
  return /^pin[\s_-]*[0-9a-z-]{6,}$/i.test(title) && /\d{6,}/.test(title) ? "" : title;
}
function viewKey() { return JSON.stringify([state.tab, state.boardId, state.query, state.sort]); }
function selectedIndex(assetId) { return state.selection?.entries.findIndex(entry => entry.id === assetId) ?? -1; }

let sessionRefresh = null;
async function refreshSession(failedToken) {
  if (token !== failedToken) return;
  if (!sessionRefresh) sessionRefresh = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEFAULT_API_TIMEOUT_MS);
    try {
      const response = await fetch(`/?ref=${encodeURIComponent(referenceSessionId)}${sidepanelParent ? "&embed=sidepanel" : ""}`, {
        credentials: "same-origin", cache: "no-store", signal: controller.signal
      });
      if (!response.ok) throw new Error("本地面板暂时无法重新连接");
      const html = await response.text();
      const renewed = html.match(/name="pinterest-panel-token" content="([A-Za-z0-9_-]{32})"/)?.[1];
      if (!renewed) throw new Error("本地面板会话无效");
      token = renewed;
      // The index version can reset after a service restart, so discard old thumbnails too.
      state.version = null;
      clearThumbnailCache();
    } finally { clearTimeout(timeout); }
  })().finally(() => { sessionRefresh = null; });
  await sessionRefresh;
}

async function api(path, options = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS);
  const headers = new Headers(options.headers ?? {});
  headers.set("X-Pinterest-Panel-Token", token);
  if (referenceSessionId) headers.set("X-Pinterest-Reference-Session", referenceSessionId);
  headers.set("Accept", options.expectBlob ? "image/*" : "application/json");
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  try {
    const response = await fetch(path, {
      method: options.method ?? "GET", credentials: "same-origin", headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body), signal: controller.signal
    });
    if (!response.ok) {
      if ((response.status === 401 || response.status === 403) && !options.authRetried) {
        await refreshSession(headers.get("X-Pinterest-Panel-Token"));
        // Reads are safe to retry. Clipboard, trash and selection writes need a fresh user action.
        if ((options.method ?? "GET") === "GET") return await api(path, { ...options, authRetried: true });
      }
      let message = `请求失败（${response.status}）`;
      try { message = (await response.json()).error || message; } catch (error) { if (error?.name === "AbortError") throw error; }
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return options.expectBlob ? await response.blob() : await response.json();
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("本地服务响应超时");
    throw error;
  } finally { clearTimeout(timeout); options.signal?.removeEventListener("abort", cancel); }
}
function showToast(message, isError = false) {
  clearTimeout(state.toastTimer);
  const feedback = document.querySelector("#previewFeedback");
  if (feedback && elements.previewDialog.open) {
    feedback.textContent = message;
    feedback.classList.toggle("is-error", isError);
  }
  elements.toast.textContent = message;
  elements.toast.classList.toggle("is-error", isError);
  elements.toast.classList.add("is-visible");
  state.toastTimer = setTimeout(() => elements.toast.classList.remove("is-visible"), isError ? 5000 : 3000);
}
// A card, tray tile and delete stack can share one object URL. Track each
// URL separately so a retired generation cannot release its replacement.
const thumbnailBuffers = new Map();
function discardThumbnail(id) {
  const url = state.thumbnailUrls.get(id);
  if (!url) return;
  URL.revokeObjectURL(url);
  thumbnailBuffers.delete(url);
  state.thumbnailUrls.delete(id);
}
function clearThumbnailCache() {
  state.thumbnailEpoch += 1;
  for (const id of state.thumbnailUrls.keys()) discardThumbnail(id);
  state.thumbnailRequests.clear();
  state.thumbnailFailures.clear();
}
function sameFile(a, b) {
  return a && b && a.id === b.id && a.updatedAt === b.updatedAt && a.size === b.size &&
    a.width === b.width && a.height === b.height;
}
// The signed URL changes even when a replacement has the same byte count
// and the file timestamp changed by less than one millisecond.
function samePinSource(a, b) {
  return sameFile(a, b) && a.original?.url === b.original?.url;
}
// A recents refresh should not invalidate every decoded pin. Keep only images
// still used by this view or its trays, and never keep a changed file's bytes.
function reconcileThumbnails(assets, boards, versionChanged) {
  const previous = new Map(state.assets.map(asset => [asset.id, asset]));
  const keep = new Set();
  for (const asset of assets) {
    if (!versionChanged || samePinSource(previous.get(asset.id), asset)) keep.add(asset.id);
  }
  if (!versionChanged) {
    if (state.tab === "boards") for (const board of boards) for (const id of board.coverAssetIds) keep.add(id);
    for (const asset of state.selection?.entries ?? []) keep.add(asset.id);
    for (const asset of state.deletePicks) keep.add(asset.id);
  }
  for (const id of state.thumbnailUrls.keys()) if (!keep.has(id) || state.thumbnailFailures.has(id)) discardThumbnail(id);
  for (const id of state.thumbnailRequests.keys()) if (!keep.has(id)) state.thumbnailRequests.delete(id);
  state.thumbnailFailures.clear();
}
async function withThumbnailSlot(task) {
  if (state.thumbnailActive >= 6) await new Promise(resolve => state.thumbnailWaiters.push(resolve));
  state.thumbnailActive += 1;
  try { return await task(); }
  finally { state.thumbnailActive -= 1; state.thumbnailWaiters.shift()?.(); }
}
function thumbnailUrl(assetId, image) {
  const cached = state.thumbnailUrls.get(assetId);
  if (cached) return Promise.resolve(cached);
  const pending = state.thumbnailRequests.get(assetId);
  if (pending) return pending.promise;
  const request = {};
  state.thumbnailRequests.set(assetId, request);
  const current = () => state.thumbnailRequests.get(assetId) === request;
  request.promise = withThumbnailSlot(async () => {
    if (!current()) throw new Error("thumbnail-generation-changed");
    // A fast scroll can move past several pages before a slot opens.
    if (image && (!image.isConnected || image.inThumbnailRange === false)) return null;
    try {
      const blob = await api(`/api/thumbnails/${assetId}`, { expectBlob: true, timeoutMs: THUMBNAIL_TIMEOUT_MS });
      if (!current()) throw new Error("thumbnail-generation-changed");
      const url = URL.createObjectURL(blob);
      thumbnailBuffers.set(url, { bytes: blob.size, readers: 0 });
      state.thumbnailUrls.set(assetId, url);
      return url;
    } catch (error) {
      if (!current()) throw new Error("thumbnail-generation-changed");
      throw error;
    }
  }).finally(() => {
    if (current()) state.thumbnailRequests.delete(assetId);
  });
  return request.promise;
}
const pendingThumbnails = [];
// Cards can move columns within a render. Only clean up subtrees that
// stayed detached, without walking the grid on every tray update.
const thumbnailCleanup = typeof MutationObserver === "undefined" ? null : new MutationObserver(records => {
  for (const { removedNodes } of records) for (const node of removedNodes) {
    if (node.nodeType !== 1 || node.isConnected) continue;
    if (node.tagName === "IMG") stopObserving(node);
    else if (node.childElementCount) node.querySelectorAll("img").forEach(stopObserving);
  }
});
const observedThumbnails = thumbnailCleanup ? new WeakSet() : new Set();
for (const list of [elements.content, elements.selectionList, elements.deleteStack]) {
  thumbnailCleanup?.observe(list, { childList: true, subtree: true });
}
// Keep nearby reversals instant. Only images outside the preload margins
// count towards the budget. Pixels are an estimate, not process memory.
const recentImages = new Map();
const MAX_RECENT_IMAGES = 32;
const MAX_RECENT_BYTES = 32 * 1024 * 1024;
let recentBytes = 0;
function forgetRecent(image) {
  recentBytes -= recentImages.get(image) || 0;
  recentImages.delete(image);
}
function releaseImage(image) {
  forgetRecent(image);
  const url = image.getAttribute("src");
  if (!url) return;
  image.onload = image.onerror = null;
  if (image.dataset.assetId) {
    const buffer = thumbnailBuffers.get(url);
    if (buffer && --buffer.readers === 0) discardThumbnail(image.dataset.assetId);
  }
  // Removing src after detachment can keep the old grid alive through
  // Chromium's image viewport listener. Only reset cards we can reuse.
  if (!image.isConnected) return;
  // Files with no dimensions in their header need the decoded aspect
  // ratio to keep the masonry column stable after removing the source.
  if (image.naturalWidth && image.naturalHeight) {
    const frame = image.closest(".thumb-frame:not(.has-ratio)");
    if (frame) {
      frame.style.setProperty("--thumb-ratio", `${image.naturalWidth} / ${image.naturalHeight}`);
      frame.classList.add("has-ratio");
    }
  }
  if (image.dataset.assetId) image.dataset.thumbnailState = "waiting";
  image.classList.remove("is-loaded");
  image.removeAttribute("src");
}
function trackImageRange(image, near) {
  image.inThumbnailRange = near;
  if (near) { forgetRecent(image); return; }
  // A fast jump may leave before an original has decoded. In that case
  // there are no pixels to preserve for a short reversal.
  if (image.dataset.original && !image.naturalWidth) { releaseImage(image); return; }
  if (!image.isConnected || !image.naturalWidth || !image.classList.contains("is-loaded") || recentImages.has(image)) return;
  const compressed = thumbnailBuffers.get(image.getAttribute("src"))?.bytes ?? image.originalBytes ?? 0;
  const bytes = image.naturalWidth * image.naturalHeight * 4 + compressed;
  if (bytes > MAX_RECENT_BYTES) { releaseImage(image); return; }
  recentImages.set(image, bytes);
  recentBytes += bytes;
  while (recentImages.size > MAX_RECENT_IMAGES || recentBytes > MAX_RECENT_BYTES) {
    releaseImage(recentImages.keys().next().value);
  }
}
// Native file drags need the actual source image. Limit look-ahead instead of
// letting Chromium fetch several screens of full-resolution images on open.
const originalObserver = !sidepanelParent || typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
  for (const { target: observed, isIntersecting } of entries) {
    const target = observed.matches?.(".thumb-frame") ? observed.querySelector("img") : observed;
    if (!target) continue;
    trackImageRange(target, isIntersecting);
    if (isIntersecting && target.isConnected && !target.hasAttribute("src")) loadOriginal(target);
  }
}, { rootMargin: "240px 0px" });
const thumbnailObserver = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
  for (const { target: observed, isIntersecting } of entries) {
    const target = observed.matches?.(".thumb-frame") ? observed.querySelector("img") : observed;
    if (!target) continue;
    trackImageRange(target, isIntersecting);
    if (isIntersecting && target.dataset.thumbnailState === "waiting") void loadThumbnail(target);
  }
}, { rootMargin: "900px 0px" });
function stopObserving(image) {
  if (!observedThumbnails.delete(image)) return;
  (image.dataset.original ? originalObserver : thumbnailObserver)?.unobserve(image.rangeFrame ?? image);
  releaseImage(image);
}
function thumbnailImage(assetId, alt = "") {
  const image = document.createElement("img");
  image.alt = alt;
  image.decoding = "async";
  image.dataset.assetId = assetId;
  image.dataset.thumbnailState = "pending";
  pendingThumbnails.push(image);
  return image;
}
function hydrateThumbnails() {
  for (const image of pendingThumbnails) {
    if (!image.isConnected) continue;
    image.dataset.thumbnailState = "waiting";
    observedThumbnails.add(image);
    thumbnailObserver?.observe(image.rangeFrame ?? image);
    if (!thumbnailObserver || state.thumbnailUrls.has(image.dataset.assetId)) void loadThumbnail(image);
  }
  pendingThumbnails.length = 0;
  if (!thumbnailCleanup) {
    for (const image of observedThumbnails) if (!image.isConnected) stopObserving(image);
  }
}
async function loadThumbnail(image) {
  if (!image.isConnected) return;
  const assetId = image.dataset.assetId;
  const frame = image.closest(".thumb-frame, .cover, .selection-thumb, .stack-thumb");
  const fail = () => {
    stopObserving(image);
    state.thumbnailFailures.add(assetId);
    frame?.classList.add("has-error");
    frame?.querySelector(".thumb-skeleton")?.remove();
    image.dataset.thumbnailState = "error";
    image.remove();
  };
  if (!assetId || state.thumbnailFailures.has(assetId)) { fail(); return; }
  image.dataset.thumbnailState = "loading";
  try {
    const url = state.thumbnailUrls.get(assetId) ?? await thumbnailUrl(assetId, image);
    if (!image.isConnected) {
      // Wait for other consumers awaiting this exact request to bind it.
      if (url) Promise.resolve().then(() => {
        if (thumbnailBuffers.get(url)?.readers === 0) discardThumbnail(assetId);
      });
      return;
    }
    if (!url) {
      image.dataset.thumbnailState = "waiting";
      // Another consumer of the same request (e.g. the tray) may still be visible.
      if (image.inThumbnailRange !== false) void loadThumbnail(image);
      return;
    }
    const buffer = thumbnailBuffers.get(url);
    if (buffer) buffer.readers++;
    image.onload = () => {
      image.onload = image.onerror = null;
      image.classList.add("is-loaded");
      image.dataset.thumbnailState = "loaded";
      frame?.querySelector(".thumb-skeleton")?.remove();
      if (image.inThumbnailRange === false) trackImageRange(image, false);
    };
    image.onerror = fail;
    image.src = url;
  } catch (error) {
    if (!image.isConnected) return;
    if (error?.message === "thumbnail-generation-changed") void loadThumbnail(image);
    else fail();
  }
}
function mergeSummary(summary, acceptVersion = true) {
  if (!summary) return;
  if (acceptVersion && Number.isInteger(summary.version)) state.version = summary.version;
  if (summary.watcherStatus) state.watcherStatus = summary.watcherStatus;
  if (summary.transfer) state.transfer = summary.transfer;
  if (summary.refreshedAt) state.refreshedAt = summary.refreshedAt;
}
const compactSearch = window.matchMedia?.("(max-width: 370px)");
function updateSearchHint() {
  setProperty(elements.searchInput, "placeholder", state.tab === "boards" ? "搜索图版名称"
    : compactSearch?.matches ? "搜索素材" : "搜索标题、图版或 Pin ID");
}
compactSearch?.addEventListener("change", updateSearchHint);
function updateChrome() {
  const status = state.offline ? ["正在重连", "offline"]
    : state.watcherStatus === "watching" ? [`${state.libraryTotal} 张 · 已同步`, "watching"]
      : state.watcherStatus === "degraded" ? ["周期扫描中", "degraded"]
        : state.watcherStatus === "stopped" ? ["监听已停止", "stopped"] : ["连接中", "starting"];
  setText(elements.watcherSummary, status[0]);
  setAttr(elements.watcherSummary, "data-state", status[1]);
  for (const [tab, node] of [["pins", elements.pinsTab], ["boards", elements.boardsTab]]) {
    node.classList.toggle("is-active", state.tab === tab);
    setAttr(node, "aria-pressed", String(state.tab === tab));
  }
  setProperty(elements.refreshButton, "disabled", state.refreshing);
  setProperty(elements.clearSearch, "hidden", !state.query);
  setProperty(elements.sortSelect, "disabled", state.tab === "boards");
  sortMenu.sync();
  updateSearchHint();
  const banner = state.offline ? "连接暂时中断，现有素材保留。正在自动重连，也可点击刷新重试。"
    : (state.transfer?.failed ?? 0) > 0 ? `有 ${state.transfer.failed} 个文件未能收取，原文件仍保留在下载临时区。`
      : state.watcherStatus === "degraded" ? "实时监听暂不可用，周期扫描仍在运行。" : "";
  setProperty(elements.statusBanner, "hidden", !banner);
  elements.statusBanner.classList.toggle("is-danger", state.offline || (state.transfer?.failed ?? 0) > 0);
  setText(elements.statusBanner, banner);
  setAttr(elements.content, "aria-busy", String(state.pageLoading || state.initialLoading));
  setProperty(elements.content, "inert", state.pageLoading && state.dataView !== viewKey());
  setProperty(elements.loadMoreButton, "disabled", state.pageLoading);
  setText(elements.loadMoreButton, state.pageLoading ? "正在加载…" : "继续加载");
  setText(elements.resultSummary, state.deleteMode && state.tab === "pins" ? `点选要删除的图片 · 已选 ${state.deletePicks.length} 张`
    : state.initialLoading ? "正在读取素材…"
    : state.pageLoading ? "正在查找…" : state.pageError ? "读取失败，请重试"
      : state.tab === "boards" ? `${visibleBoards().length} 个图版`
        : state.query ? `找到 ${state.total} 张图片` : `${state.boardTitle || "全部素材"} · ${state.total} 张`);
  const filterKey = state.tab === "pins" ? state.boardId ?? "" : "";
  setProperty(elements.boardFilter, "hidden", !filterKey);
  if (elements.boardFilter.dataset.key !== filterKey) {
    elements.boardFilter.dataset.key = filterKey;
    elements.boardFilter.replaceChildren();
    if (filterKey) elements.boardFilter.append(button("filter-clear", "返回全部 ×", "显示全部", () => {
      state.boardId = null; state.boardTitle = null; void loadPage({ reset: true });
    }));
  }
}
function emptyState(title, detail, actionLabel, action) {
  const wrapper = element("section", "empty-state");
  const inner = element("div", "empty-state-inner");
  inner.append(element("div", "empty-mark", "P"), element("h2", "", title), element("p", "", detail));
  if (action) inner.append(button("button secondary", actionLabel, null, action));
  wrapper.append(inner);
  return wrapper;
}
function applyCopyState(card, assetId) {
  const copying = state.pendingCopies.has(assetId);
  const copied = state.copiedAssetId === assetId;
  card.classList.toggle("is-copying", copying);
  card.classList.toggle("is-copied", copied);
}
function pinCardById(assetId) {
  return elements.content.firstElementChild?.cardsById?.get(assetId);
}
// The visible badge depends on the pick's position, including when an earlier
// item is removed or moved. Never walk unrelated pins to update a small list.
function syncPinNumbers(field, entries, update) {
  const grid = elements.content.firstElementChild;
  if (!grid?.cardsById) return;
  const previous = grid[field];
  const ids = grid[field] = entries.map(entry => entry.id);
  if (field === "selectionIds" && grid.canSelect !== canSelectReferences()) {
    // Attaching or losing a basket changes the action label on every card.
    grid.canSelect = canSelectReferences();
    for (const card of grid.cardsById.values()) update(card);
    return;
  }
  const changed = new Set();
  for (let i = 0; i < Math.max(previous.length, ids.length); i++) {
    if (previous[i] === ids[i]) continue;
    if (i < previous.length) changed.add(previous[i]);
    if (i < ids.length) changed.add(ids[i]);
  }
  for (const id of changed) {
    const card = grid.cardsById.get(id);
    if (card) update(card);
  }
}
function updateCopyState(assetId) {
  if (!assetId) return;
  const card = pinCardById(assetId);
  if (card) applyCopyState(card, assetId);
  if (state.previewAsset?.id === assetId) {
    elements.previewCopy.setAttribute("aria-busy", String(state.pendingCopies.has(assetId)));
    elements.previewCopyPath.setAttribute("aria-busy", String(state.pendingCopies.has(assetId)));
  }
}
// Writing an attribute, even with the same value, invalidates style for that card.
function setAttr(node, name, value) { if (node && node.getAttribute(name) !== value) node.setAttribute(name, value); }
function setText(node, value) { if (node && node.textContent !== value) node.textContent = value; }
function setProperty(node, key, value) { if (node[key] !== value) node[key] = value; }
function canSelectReferences() { return Boolean(state.selection) && !state.selectionError; }
function applySelectionState(card) {
  const id = card.dataset.assetId;
  const index = selectedIndex(id);
  const trigger = card.querySelector(".preview-trigger");
  const badge = card.querySelector(".pin-order");
  const changed = card.classList.contains("is-selected") !== (index >= 0);
  if (changed) card.classList.toggle("is-selected", index >= 0);
  setText(badge, index >= 0 ? String(index + 1) : "");
  const label = canSelectReferences() ? `${index >= 0 ? `移除参考 ${index + 1}` : "加入参考"}：${card.dataset.title}` : `预览：${card.dataset.title}`;
  setAttr(trigger, "aria-label", label);
  setAttr(trigger, "title", canSelectReferences() ? (index >= 0 ? `参考图 ${index + 1} · 点击移除` : "点击加入参考篮") : "点击预览");
  setAttr(trigger, "aria-pressed", String(index >= 0));
  if (changed && index >= 0) playMotion(badge, [{ transform: "scale(.4)", opacity: 0 }, { transform: "scale(1.12)", opacity: 1, offset: .6 }, { transform: "scale(1)", opacity: 1 }], { duration: 300 });
}
// Clicking a pin picks it; the corner button (or the preview fallback when no
// reference basket is attached) opens the large preview.
function activatePin(asset) {
  if (state.deleteMode) { togglePick(asset); return; }
  if (canSelectReferences()) toggleReference(asset); else void openPreview(asset);
}
// Chromium exposes format names, but protects their values until drop. The
// opaque drag ID lets the extension look up the matching original during hover.
let stagedDrag;
function stageOriginalDrag(original) {
  const asset = { url: new URL(original.url, window.location.origin).href, name: original.fileName, type: original.mime };
  stagedDrag = { kind: "boardflow:drag", id: crypto.randomUUID(), asset };
  window.parent.postMessage(stagedDrag, sidepanelParent);
}
function writeOriginalDrag(event, original) {
  const image = event.target;
  const url = original && new URL(original.url, window.location.origin).href;
  if (!url || !image.complete || !image.naturalWidth || image.currentSrc !== url) {
    event.preventDefault();
    return;
  }
  const transfer = event.dataTransfer;
  transfer.effectAllowed = "copy";
  transfer.setData("text/uri-list", url);
  transfer.setData("text/html", '<img src="' + url.replaceAll("&", "&amp;").replaceAll('"', "&quot;") + '">');
  transfer.setData("DownloadURL", original.mime + ":" + original.fileName.replaceAll(":", "_") + ":" + url);
  if (stagedDrag?.asset.url !== url) stageOriginalDrag(original);
  const { id, asset } = stagedDrag;
  stagedDrag = null;
  transfer.setData("application/x-boardflow-asset", JSON.stringify(asset));
  transfer.setData("application/x-boardflow-drag-" + id, id);
}

// Keep pin handlers on the list, including clicks on the expand button's SVG.
// Storing drag suppression on the trigger keeps detached cards collectible.
elements.content.addEventListener("click", event => {
  const control = event.target.closest("button");
  const asset = control?.closest(".pin-card")?.asset;
  if (!asset) return;
  if (control.classList.contains("preview-trigger")) {
    if (control.dragged && event.detail !== 0) { event.stopImmediatePropagation(); return; }
    activatePin(asset);
  } else if (control.classList.contains("pin-expand")) void openPreview(asset);
  else if (control.classList.contains("pin-copy")) void copyAsset(asset, "image", control);
  else if (control.classList.contains("copy-path")) void copyAsset(asset, "path", control);
});
if (sidepanelParent) {
  elements.content.addEventListener("pointerdown", event => {
    const trigger = event.target.closest(".preview-trigger");
    if (!trigger) return;
    trigger.dragged = false;
    if (event.button !== 0 || event.target.tagName !== "IMG") return;
    const original = trigger.closest(".pin-card")?.asset.original;
    if (original) stageOriginalDrag(original);
  });
  elements.content.addEventListener("dragstart", event => {
    const trigger = event.target.closest(".preview-trigger");
    if (!trigger || event.target.tagName !== "IMG") return;
    trigger.dragged = true;
    writeOriginalDrag(event, trigger.closest(".pin-card")?.asset.original);
  });
}

function loadOriginal(image) {
  const finish = () => {
    image.onload = image.onerror = null;
    image.parentElement?.querySelector(".thumb-skeleton")?.remove();
  };
  image.onload = () => {
    finish();
    image.classList.add("is-loaded");
    if (image.inThumbnailRange === false) trackImageRange(image, false);
  };
  image.onerror = () => {
    finish();
    stopObserving(image);
    image.closest(".thumb-frame")?.classList.add("has-error");
  };
  image.src = image.dataset.original;
}
function pinOriginal(asset, frame) {
  const image = element("img", "");
  image.alt = asset.title;
  image.decoding = "async";
  // The observer already postpones assigning src. A second lazy-load
  // check would delay an image that just entered our preload margin.
  if (!originalObserver) image.loading = "lazy";
  image.dataset.original = asset.original.url;
  if (originalObserver) {
    image.originalBytes = asset.size;
    originalObserver.observe(frame ?? image);
    observedThumbnails.add(image);
  } else loadOriginal(image);
  return image;
}
function pinCard(asset) {
  const card = element("article", "pin-card");
  card.dataset.assetId = asset.id;
  card.dataset.title = asset.title;
  const frame = element("div", "thumb-frame");
  // Reserve the real height before the thumbnail loads so masonry picks the right column.
  if (asset.width > 0 && asset.height > 0) {
    frame.classList.add("has-ratio");
    frame.style.setProperty("--thumb-ratio", `${asset.width} / ${asset.height}`);
  }
  const preview = button("preview-trigger", null);
  const image = sidepanelParent && asset.original ? pinOriginal(asset, frame) : thumbnailImage(asset.id, asset.title);
  // Observe the frame itself: content-visibility may skip its descendants.
  image.rangeFrame = frame;
  if (sidepanelParent && !asset.original) image.draggable = false;
  preview.append(image, element("span", "thumb-skeleton"));
  const expand = button("pin-expand", null, `放大预览：${asset.title}`);
  expand.title = "放大预览";
  expand.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>';
  frame.append(preview, expand, element("span", "pin-order"), element("span", "pin-check"));
  const body = element("div", "pin-body");
  const copy = element("div", "pin-copy-text");
  const meta = element("div", "pin-meta");
  meta.append(element("span", "", asset.boardTitle), element("span", "", asset.extension.slice(1).toUpperCase()));
  const shownTitle = displayTitle(asset);
  if (shownTitle) {
    const title = element("p", "pin-title", shownTitle); title.title = shownTitle;
    copy.append(title);
  }
  copy.append(meta);
  const actions = element("div", "pin-copy-actions");
  actions.append(
    button("pin-copy", "复制", `复制图片：${asset.title}`),
    button("copy-path", "路径", `复制路径：${asset.title}`)
  );
  body.append(copy, actions);
  card.append(frame, body);
  applyCopyState(card, asset.id); applySelectionState(card); applyPickState(card);
  return card;
}
function visibleBoards() {
  const words = state.query.normalize("NFKC").toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return state.boards.filter(board => words.every(word => board.title.normalize("NFKC").toLocaleLowerCase().includes(word)));
}
function boardCard(board) {
  const card = button("board-card", null, `打开图版 ${board.title}`, () => {
    state.tab = "pins"; state.boardId = board.id; state.boardTitle = board.title;
    state.query = ""; elements.searchInput.value = ""; void loadPage({ reset: true });
  });
  const covers = element("div", "board-covers");
  for (let index = 0; index < 3; index += 1) {
    const cover = element("span", "cover");
    if (board.coverAssetIds[index]) cover.append(thumbnailImage(board.coverAssetIds[index]));
    covers.append(cover);
  }
  const body = element("div", "board-body");
  const meta = element("div", "board-meta");
  meta.append(element("span", "", `${board.pinCount} 张图片`), element("span", "", "查看 →"));
  body.append(element("strong", "", board.title), meta);
  card.append(covers, body);
  return card;
}
// Reuse cards and image nodes on pagination and state changes.
function needsCardUpdate(card, signature) {
  return !card || card.dataset.stamp !== signature || (state.refreshing && card.querySelector(".has-error"));
}
function reconcileGrid(className, records, key, stamp, create) {
  let grid = elements.content.firstElementChild;
  if (!grid?.classList.contains(className)) {
    grid = element("section", className);
    elements.content.replaceChildren(grid);
  }
  const existing = new Map([...grid.children].map(node => [node.dataset.key, node]));
  const keep = new Set();
  let cursor = grid.firstElementChild;
  for (const [index, record] of records.entries()) {
    const id = key(record), signature = stamp(record);
    let card = existing.get(id);
    if (needsCardUpdate(card, signature)) {
      card = create(record); card.dataset.key = id; card.dataset.stamp = signature;
      card.style.setProperty("--enter-delay", `${Math.min(index, 6) * 18}ms`);
    }
    if (card !== cursor) grid.insertBefore(card, cursor);
    cursor = card.nextElementSibling;
    keep.add(card);
  }
  for (const child of [...grid.children]) if (!keep.has(child)) child.remove();
}
// Explicit columns: appended cards go to the shortest column and placed cards never move.
function masonryColumnCount() {
  const value = Number.parseInt(getComputedStyle(elements.content).getPropertyValue("--masonry-columns"), 10);
  return Number.isFinite(value) && value > 0 ? value : 2;
}
// Anchor to a surviving card, not a pixel offset: new pins can have any height.
function readingPosition(cards, keep) {
  if (!window.scrollY || !cards.length) return null;
  const center = window.innerHeight / 2;
  let closest = null, distance = Infinity;
  for (const card of cards) {
    if (keep && !keep.has(card.dataset.key)) continue;
    const { top, bottom } = card.getBoundingClientRect();
    const delta = Math.abs((top + bottom) / 2 - center);
    if (delta < distance) {
      distance = delta;
      closest = { id: card.dataset.key, top };
    }
  }
  return closest;
}

// Card centers increase down each column. Check just the nearest surviving
// center on each side instead of forcing geometry reads on the entire grid.
function gridReadingPosition(keep) {
  const grid = elements.content.firstElementChild;
  if (!window.scrollY || !grid?.cardsById) return null;
  const candidates = [];
  for (const column of grid.children) {
    const cards = column.children;
    let low = 0, high = cards.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const { top, bottom } = cards[mid].getBoundingClientRect();
      if (top + bottom < window.innerHeight) low = mid + 1;
      else high = mid;
    }
    for (const step of [-1, 1]) {
      let i = step === -1 ? low - 1 : low;
      while (cards[i] && keep && !keep.has(cards[i].dataset.key)) i += step;
      if (cards[i]) candidates.push(cards[i]);
    }
  }
  return readingPosition(candidates);
}

function distributeCards(columns, cards, reorder = false) {
  if (!cards.length) return;
  if (columns.length === 1 && !reorder) { columns[0].append(...cards); return; }
  // During a refresh, measure existing cards in place. Only new pins need a
  // temporary spot at the final column width before the single layout pass.
  const heights = columns.map(column => reorder ? 0 : column.getBoundingClientRect().height);
  const added = reorder ? new Set(cards.filter(card => !card.isConnected)) : null;
  if (!added || added.size) columns[0].append(...(added ?? cards));
  const gap = parseFloat(getComputedStyle(cards[0]).marginBottom);
  const sizes = cards.map(card => card.getBoundingClientRect().height + gap);
  const last = columns.map(() => null);
  for (const [i, card] of cards.entries()) {
    const index = heights.indexOf(Math.min(...heights));
    const column = columns[index];
    if (reorder) {
      const target = last[index] ? last[index].nextElementSibling : column.firstElementChild;
      if (target !== card) {
        if (!added.has(card)) card.style.animation = "none";
        column.insertBefore(card, target);
      }
      last[index] = card;
    } else if (index) column.append(card);
    heights[index] += sizes[i];
  }
}
function reconcileMasonry(records) {
  const columnCount = masonryColumnCount();
  const keys = records.map(asset => asset.id);
  let grid = elements.content.firstElementChild;
  const existing = grid?.cardsById;
  const previousCount = existing?.size ?? 0;
  const sameColumns = existing && grid.children.length === columnCount && grid.dataView === state.dataView;
  let appendOnly = sameColumns && previousCount <= keys.length;
  if (appendOnly) {
    let index = 0;
    for (const id of existing.keys()) {
      if (keys[index++] !== id) { appendOnly = false; break; }
    }
  }
  const cardsById = appendOnly ? existing : new Map();
  const position = !appendOnly && grid?.dataView === state.dataView ? gridReadingPosition(new Set(keys)) : null;
  const focused = document.activeElement;
  const cardFor = (record, batchIndex) => {
    const id = record.id;
    let card = existing?.get(id);
    if (!samePinSource(card?.asset, record) || grid.thumbnailEpoch !== state.thumbnailEpoch ||
        (state.refreshing && card.querySelector(".has-error"))) {
      const fresh = pinCard(record); fresh.dataset.key = id;
      fresh.style.setProperty("--enter-delay", `${Math.min(batchIndex, 6) * 18}ms`);
      if (card) fresh.style.animation = "none";
      if (appendOnly) card?.replaceWith(fresh);
      card = fresh;
    } else if (!sameColumns) card.style.animation = "none";
    card.asset = record;
    cardsById.set(id, card);
    return card;
  };
  if (appendOnly) {
    const columns = [...grid.children];
    // A page from the same revision cannot change existing stamps. A manual
    // refresh still revisits failed thumbnails, and reconnects renew drag URLs.
    if (state.refreshing || grid.version !== state.version || grid.thumbnailEpoch !== state.thumbnailEpoch) {
      for (let i = 0; i < previousCount; i++) cardFor(records[i], i);
    }
    distributeCards(columns, records.slice(previousCount).map(cardFor));
  } else {
    const cards = records.map(cardFor);
    if (sameColumns) {
      for (const [id, card] of existing) if (cardsById.get(id) !== card) card.remove();
      distributeCards([...grid.children], cards, true);
    } else {
      const previous = grid;
      grid = element("section", "masonry");
      grid.selectionIds = previous?.selectionIds ?? (state.selection?.entries ?? []).map(entry => entry.id);
      grid.pickIds = previous?.pickIds ?? state.deletePicks.map(asset => asset.id);
      grid.canSelect = previous?.canSelect ?? canSelectReferences();
      const columns = Array.from({ length: columnCount }, () => element("div", "masonry-column"));
      grid.append(...columns);
      elements.content.replaceChildren(grid);
      distributeCards(columns, cards);
    }
    if (position) {
      const anchor = cardsById.get(position.id);
      window.scrollBy({ top: anchor.getBoundingClientRect().top - position.top, behavior: "instant" });
      lastScrollY = window.scrollY;
    }
    if (grid.contains(focused)) focused.focus({ preventScroll: true });
  }
  grid.cardsById = cardsById;
  grid.version = state.version;
  grid.thumbnailEpoch = state.thumbnailEpoch;
  grid.dataView = state.dataView;
  lastColumnCount = columnCount;
}
// Fetch the next page while the end of the list is still about 1.5 screens away.
const loadMoreSentinel = elements.loadMoreButton.parentElement;
function maybeAutoLoad(entries) {
  if (state.tab !== "pins" || !state.nextCursor || state.pageLoading || state.pageError || state.initialLoading || !loadMoreSentinel) return;
  // Touching the boundary counts as intersecting. A second strict geometry
  // test could drop that one notification and leave the list stuck forever.
  const near = entries ? entries.at(-1)?.isIntersecting : loadMoreSentinel.getBoundingClientRect().top <= window.innerHeight * 2.5;
  if (near) void loadPage();
}
const moreObserver = typeof IntersectionObserver !== "undefined" && loadMoreSentinel
  ? new IntersectionObserver(maybeAutoLoad, { rootMargin: "0px 0px 150% 0px" }) : null;
let lastColumnCount = null;
window.addEventListener("resize", () => {
  if (state.tab !== "pins" || !state.assets.length) return;
  const columnCount = masonryColumnCount();
  if (lastColumnCount !== null && columnCount !== lastColumnCount) renderContent();
  lastColumnCount = columnCount;
});
function renderContent() {
  updateChrome();
  if (state.initialLoading) return;
  if ((state.pageError && state.dataView !== viewKey()) || (state.offline && !state.assets.length && !state.boards.length)) {
    elements.content.replaceChildren(emptyState("暂时无法读取素材", state.pageError || "请确认插件仍在运行，或稍后重试。", "重新加载", () => void loadPage({ reset: true })));
    elements.loadMoreButton.hidden = true; elements.listEnd.hidden = true; return;
  }
  if (state.tab === "boards") {
    const boards = visibleBoards();
    if (boards.length) reconcileGrid("boards-grid", boards, board => board.id, board => JSON.stringify([board, state.version, state.thumbnailEpoch]), boardCard);
    else elements.content.replaceChildren(emptyState(state.query ? "没有匹配的图版" : "还没有图版", state.query ? "试试更短的关键词，或清除搜索。" : "从 Pinterest 下载图片后，素材文件夹会显示在这里。"));
    elements.loadMoreButton.hidden = true; elements.listEnd.hidden = true;
  } else {
    if (state.assets.length) reconcileMasonry(state.assets);
    else elements.content.replaceChildren(emptyState(state.query ? "没有找到相关图片" : state.boardId ? "这个图版还没有图片" : "留下一点灵感", state.query ? "搜索会覆盖整个素材库。试试其他标题、图版名称或 Pin ID。" : "在 Pinterest 扩展中下载图片，它们会自动出现在这里。", state.query ? "清除搜索" : null, state.query ? clearSearch : null));
    elements.loadMoreButton.hidden = !state.nextCursor;
    elements.listEnd.hidden = !state.assets.length || Boolean(state.nextCursor);
  }
  hydrateThumbnails();
  // While scrolling straight to the bottom, the sentinel can stay visible
  // through the entire append. Re-arm for fresh geometry after this paint.
  if (moreObserver) {
    moreObserver.disconnect();
    moreObserver.takeRecords();
    if (state.tab === "pins" && state.nextCursor) moreObserver.observe(loadMoreSentinel);
  } else maybeAutoLoad();
}
async function requestCopy({ path, body }, format, count) {
  const original = format === "image" && elements.copyOriginal.checked;
  const result = await api(path, { method: "POST", timeoutMs: format === "image" ? 70_000 : DEFAULT_API_TIMEOUT_MS,
    body: { ...body, format, ...(original ? { original: true } : {}) } });
  const confirmed = format === "image"
    ? result.format === "image" && result.count === count && typeof result.downscaled === "boolean"
    : body.assetId ? result.assetId === body.assetId : result.count === count;
  if (result.status !== "copied" || !confirmed) {
    throw new Error(body.assetId ? "未收到复制确认，请重试" : "未收到完整复制确认，请重试");
  }
  if (format === "image") return result.downscaled
    ? "已复制图片 · 原图文件已在剪贴板，预览图缩到 2048px" : "已复制图片 · 粘贴到对话框即可";
  return body.assetId ? `绝对路径已复制 · 回到对话按 ${PASTE_KEY}` : `已复制 ${count} 张图片的路径 · 回到对话按 ${PASTE_KEY}`;
}
async function copyAsset(asset, format = "image", control) {
  if (state.previewStale && asset === state.previewAsset) { showToast(STALE_PREVIEW_MESSAGE, true); return; }
  if (state.pendingCopies.size || state.copyingSelection) { showToast("正在复制，请稍候"); return; }
  clearCopyFeedback();
  state.pendingCopies.add(asset.id); updateCopyState(asset.id);
  try {
    const message = await requestCopy({ path: "/api/clipboard", body: { assetId: asset.id } }, format, 1);
    state.copiedAssetId = asset.id;
    if (control) pulseControl(control);
    showToast(message);
  } catch (error) { showToast(error.message || "复制失败，请重试", true); }
  finally { state.pendingCopies.delete(asset.id); updateCopyState(asset.id); }
}
function clearCopyFeedback() {
  const previousAssetId = state.copiedAssetId;
  state.copiedAssetId = null;
  updateCopyState(previousAssetId);
}
// IDs represent paths. A confirmation and an open preview belong to the
// particular files the user saw, even if the same paths are filled again.
function reconcilePendingActions(assets, previousPreview, versionChanged) {
  if (!state.previewAsset && !state.deletePicks.length) return;
  const current = new Map(assets.map(asset => [asset.id, asset]));
  const reconnecting = state.version === null;
  const changed = (asset, previous) => {
    const fresh = current.get(asset.id);
    if (!fresh) return versionChanged && previous && state.dataView === viewKey();
    return !sameFile(asset, fresh) || (!reconnecting && previous && !samePinSource(previous, fresh));
  };
  if (state.previewAsset && !state.previewStale && changed(state.previewAsset, previousPreview)) markPreviewStale();
  if (state.bulkTrashing || !state.deletePicks.length) return;
  const remaining = state.deletePicks.filter(asset => !changed(asset, asset));
  const removed = state.deletePicks.length - remaining.length;
  state.deletePicks = remaining.map(asset => current.get(asset.id) ?? asset);
  if (removed) {
    disarmBulkTrash(false);
    renderDeleteStack();
    showToast(`素材库已变化，已取消勾选 ${removed} 张，请重新核对`);
  }
}
async function loadPage({ reset = false, retried = false } = {}) {
  if (!reset && (state.pageLoading || !state.nextCursor || state.tab !== "pins" || state.dataView !== viewKey())) return;
  if (reset) state.pageGeneration += 1;
  const generation = state.pageGeneration;
  const requestedTab = state.tab, requestedBoardId = state.boardId;
  const requestedQuery = state.query, requestedSort = state.sort;
  const requestedCursor = reset ? null : state.nextCursor;
  const depth = reset && requestedTab === "pins" && state.dataView === viewKey() ? state.assets.length : 0;
  const isCurrentRequest = () => generation === state.pageGeneration && requestedTab === state.tab && requestedBoardId === state.boardId && requestedQuery === state.query && requestedSort === state.sort;
  state.pageLoading = true; state.pageError = null; updateChrome();
  try {
    const params = new URLSearchParams({ limit: "30", sort: requestedSort });
    if (sidepanelParent) params.set("drag", "1");
    if (requestedCursor) params.set("cursor", requestedCursor);
    if (requestedBoardId) params.set("boardId", requestedBoardId);
    if (requestedQuery && requestedTab === "pins") params.set("q", requestedQuery);
    const pageEpoch = state.thumbnailEpoch;
    const result = await api(`/api/inbox?${params}`);
    if (!isCurrentRequest()) return;
    // A parallel status request can renew the session while a successful
    // response from the old server is still being read. Versions may coincide.
    if (pageEpoch !== state.thumbnailEpoch) {
      if (retried) return;
      return await loadPage({ reset: true, retried: true });
    }
    const page = result.page;
    if (!reset && page.version !== state.version) {
      // Offset cursors from different library versions must never be combined.
      return await loadPage({ reset: true });
    }
    // Publish a consistent view only once. If the library changes again in
    // flight, leave the previous pages intact for the next status poll.
    let nextCursor = page.nextCursor;
    const assets = reset ? page.assets : [...state.assets, ...page.assets];
    // Keep the open preview and its next pin reachable even if an insertion
    // moves them across a page boundary. A tray-only preview is independent.
    const preview = state.previewAsset && state.assets.find(asset => asset.id === state.previewAsset.id);
    const anchor = depth && page.total > state.total && (preview || gridReadingPosition());
    const maxDepth = depth + (page.total - state.total) + (preview ? 1 : 0);
    const missingAnchor = () => anchor && assets.length < maxDepth &&
      !assets.some((asset, i) => asset.id === anchor.id && (!preview || i < assets.length - 1));
    while (nextCursor && (assets.length < depth || missingAnchor())) {
      params.set("cursor", nextCursor);
      const more = await api(`/api/inbox?${params}`);
      if (!isCurrentRequest() || more.page.version !== page.version || pageEpoch !== state.thumbnailEpoch) return;
      assets.push(...more.page.assets);
      nextCursor = more.page.nextCursor;
    }
    if (reset) {
      const versionChanged = page.version !== state.version;
      reconcilePendingActions(assets, preview, versionChanged);
      reconcileThumbnails(assets, page.boards, versionChanged);
    }
    state.assets = assets;
    state.boards = page.boards; state.total = page.total; state.libraryTotal = page.libraryTotal;
    state.nextCursor = nextCursor; state.dataView = viewKey();
    const reconnecting = state.version === null && sidepanelParent && elements.previewDialog.open;
    mergeSummary(page); state.offline = false; state.pollDelay = 2000;
    if (reconnecting && !state.previewStale) void reconnectPreview();
    updatePreviewControls();
    return true;
  } catch (error) {
    if (!isCurrentRequest()) return;
    state.offline = true; state.pageError = error.message || "读取素材失败";
    showToast(state.pageError, true);
  } finally {
    if (isCurrentRequest()) { state.pageLoading = false; state.initialLoading = false; renderContent(); }
  }
}
async function refreshNow() {
  if (state.refreshing) return;
  state.refreshing = true; updateChrome();
  try {
    const result = await api("/api/refresh", { method: "POST", body: {}, timeoutMs: REFRESH_TIMEOUT_MS });
    mergeSummary(result, false);
    const loaded = await loadPage({ reset: true });
    if (referenceSessionId) await loadSelection();
    if (loaded) showToast("Pinterest BoardFlow 已刷新");
  } catch (error) { state.offline = true; showToast(error.message || "刷新失败", true); }
  finally { state.refreshing = false; updateChrome(); }
}
function applySelection(result) {
  if (state.selection && result.revision < state.selection.revision) return;
  if (state.previewAsset?.status && !state.previewStale) {
    const entry = result.entries.find(item => item.id === state.previewAsset.id);
    if (entry && (entry.status !== "ready" || !sameFile(entry, state.previewAsset))) markPreviewStale();
  }
  const changed = Boolean(state.selectionError) || JSON.stringify(result) !== JSON.stringify(state.selection);
  const countChanged = state.selection && result.entries.length !== state.selection.entries.length;
  state.selection = result; state.selectionError = null;
  if (changed) renderSelection(); else updateSelectionStatus();
  if (countChanged) pulseControl(elements.selectionCount);
}
async function loadSelection() {
  if (!referenceSessionId || state.selectionPending) return;
  try { applySelection(await api("/api/references")); }
  catch (error) { state.selectionError = error.message || "参考篮暂时不可用"; renderSelection(); }
}
function updateSelectionStatus() {
  const entries = state.selection?.entries ?? [];
  const unavailable = entries.some(entry => entry.status !== "ready");
  setText(elements.selectionCount, `${entries.length} / 10`);
  const status = state.selectionError ? "未同步" : state.selectionPending && state.selectionSlow ? "保存中…" : unavailable ? "需要检查" : entries.length ? "已就绪" : "";
  setText(elements.selectionStatus, status);
  elements.selectionStatus.classList.toggle("is-error", Boolean(state.selectionError) || unavailable);
  // A pending save still blocks copying, but must not dim the controls: every pick
  // saves for a few milliseconds, which made them flash.
  setProperty(elements.clearSelection, "disabled", !entries.length || !state.selection);
  const unusable = !entries.length || unavailable || Boolean(state.selectionError);
  setAttr(elements.copySelection, "data-blocked", String(unusable || Boolean(state.selectionPending) || state.copyingSelection));
  setProperty(elements.copySelection, "disabled", unusable);
  setProperty(elements.copySelectionPath, "disabled", unusable);
  setText(elements.selectionHint, !referenceSessionId ? "此页可浏览素材；请让 AI 助手为当前任务打开参考篮。"
    : state.selectionError || (unavailable ? "有参考图已变化或不可用，请移除后重新选择。"
      : !entries.length ? "点击图片加入参考篮"
        : sidepanelParent ? "把图片拖到网页或复制后粘贴" : "回到对话说“使用选中的参考图”"));
  elements.selectionHint.classList.toggle("is-error", Boolean(state.selectionError) || unavailable);
  const empty = !entries.length && !state.selectionError;
  elements.referenceTray.classList.toggle("is-empty", empty);
  setAttr(elements.referenceTray, "aria-busy", String(state.selectionPending > 0));
}
const trayGlass = document.querySelector("#trayGlass");
const trayContent = document.querySelector("#trayContent");
// Only the glass changes size. The controls lay out once at their final size,
// then a matching clip reveals them without squeezing text or wrapping twice.
function animateTray(before, after) {
  if (!before.width || !after.width || !before.height || !after.height) return;
  const side = Math.max(0, (after.width - before.width) / 2);
  const top = Math.max(0, after.height - before.height);
  if (Math.abs(before.width - after.width) < 1 && Math.abs(before.height - after.height) < 1) return;
  const expanding = top > 0 || side > 0;
  const timing = expanding ? SPRING : { ...SPRING, duration: 210 };
  playMotion(trayGlass, [
    { transform: `scale(${before.width / after.width},${before.height / after.height})` },
    { transform: "scale(1,1)" }
  ], timing);
  if (expanding) playMotion(trayContent, [
    { clipPath: `inset(${top}px ${side}px 0 round 24px)` },
    { clipPath: "inset(0 0 0 round 24px)" }
  ], timing);
}
function renderSelection() {
  const trayBefore = trayGlass.getBoundingClientRect();
  const wasEmpty = elements.referenceTray.classList.contains("is-empty");
  const scrollLeft = elements.selectionList.scrollLeft;
  const positions = new Map([...elements.selectionList.children].map(node => [node.dataset.assetId, node.getBoundingClientRect()]));
  nodeMotions.get(trayGlass)?.cancel();
  nodeMotions.get(trayContent)?.cancel();
  for (const node of elements.selectionList.children) nodeMotions.get(node)?.cancel();
  updateSelectionStatus();
  const focused = document.activeElement;
  const focusedItem = focused?.closest?.(".selection-item");
  const focusedId = focusedItem?.dataset.assetId;
  const focusedAction = focused?.dataset.selectionAction;
  const entries = state.selection?.entries ?? [];
  elements.selectionList.hidden = !entries.length;
  // Another window can remove, replace and reselect a file between polls.
  // The ID is derived from its path and stays the same in that case.
  const existingTiles = new Map([...elements.selectionList.children].map(node => [node.dataset.assetId, node]));
  const tiles = entries.map((entry, index) => {
    const ready = entry.status === "ready";
    let item = existingTiles.get(entry.id);
    if (!item || item.dataset.status !== entry.status || !sameFile(item.asset, entry)) {
      if (item && !sameFile(item.asset, entry) && !sameFile(pinCardById(entry.id)?.asset, entry)) {
        discardThumbnail(entry.id);
        state.thumbnailRequests.delete(entry.id);
        state.thumbnailFailures.delete(entry.id);
      }
      item = element("li", "selection-item");
      item.asset = entry;
      item.dataset.assetId = entry.id;
      item.dataset.status = entry.status;
      item.classList.toggle("is-unavailable", !ready);
      const thumb = button("selection-thumb", null, "", () => void openPreview(entry));
      thumb.append(thumbnailImage(entry.id), element("span", "selection-number"));
      if (!ready) thumb.append(element("span", "selection-invalid", "失效"));
      const remove = button("selection-remove", "×", "", () => mutateSelection(ids => ids.filter(id => id !== entry.id)));
      for (const [action, node] of [["preview", thumb], ["remove", remove]]) node.dataset.selectionAction = action;
      item.append(thumb, remove);
    }
    const thumb = item.querySelector(".selection-thumb"), remove = item.querySelector(".selection-remove");
    setText(item.querySelector(".selection-number"), String(index + 1));
    setAttr(thumb, "aria-label", `预览参考 ${index + 1}：${entry.title}`);
    setAttr(thumb, "title", `参考 ${index + 1}：拖动调整顺序，点击放大（${REORDER_KEYS} 也可移动）`);
    setAttr(remove, "aria-label", `移除参考 ${index + 1}`);
    setAttr(remove, "title", `移除参考 ${index + 1}`);
    item.draggable = entries.length > 1;
    return item;
  });
  for (const [id, node] of existingTiles) if (!tiles.includes(node)) node.remove();
  tiles.forEach((item, index) => { if (elements.selectionList.children[index] !== item) elements.selectionList.insertBefore(item, elements.selectionList.children[index] ?? null); });
  elements.selectionList.scrollLeft = scrollLeft;
  updateDockOverflow();
  if (focusedId) {
    const item = [...elements.selectionList.children].find(node => node.dataset.assetId === focusedId);
    const action = item?.querySelector(`[data-selection-action="${focusedAction}"]`);
    const fallback = item?.querySelector(".selection-thumb") || elements.selectionList.querySelector(".selection-thumb") || elements.searchInput;
    (action && !action.disabled ? action : fallback).focus({ preventScroll: true });
  }
  syncPinNumbers("selectionIds", entries, applySelectionState);
  updatePreviewControls(); hydrateThumbnails();
  const trayAfter = elements.referenceTray.getBoundingClientRect();
  const items = [...elements.selectionList.children].map(node => ({ node, after: node.getBoundingClientRect(), before: positions.get(node.dataset.assetId) }));
  animateTray(trayBefore, trayAfter);
  if (wasEmpty !== elements.referenceTray.classList.contains("is-empty")) {
    for (const part of elements.referenceTray.querySelectorAll(".tray-info, .tray-actions")) playMotion(part, [{ opacity: 0 }, { opacity: 1 }], { duration: 240, delay: 60, fill: "backwards" });
  }
  for (const [index, { node, before, after }] of items.entries()) {
    if (!before) {
      playMotion(node, [{ opacity: 0, transform: "scale(.6)" }, { opacity: 1, transform: "scale(1)" }], { ...SPRING, delay: 40 + Math.min(index, 4) * 20, fill: "backwards" });
    } else {
      const x = before.left - after.left, y = before.top - after.top;
      if (Math.abs(x) > 1 || Math.abs(y) > 1) playMotion(node, [{ transform: `translate(${x}px,${y}px)` }, { transform: "translate(0,0)" }], SPRING);
    }
  }
}
// Fade the dock's right edge only while more tiles are scrolled out of view.
function updateDockOverflow() {
  const list = elements.selectionList;
  const overflowing = list.scrollWidth - list.clientWidth - list.scrollLeft > 2;
  list.classList.toggle("is-overflowing", overflowing);
}
elements.selectionList.addEventListener("scroll", updateDockOverflow, { passive: true });
function mutateSelection(transform) {
  if (!state.selection || state.selectionError) { showToast(state.selectionError || "参考篮尚未就绪", true); return; }
  state.selectionPending += 1;
  if (state.selectionPending === 1) {
    clearTimeout(state.selectionSlowTimer);
    state.selectionSlowTimer = setTimeout(() => { state.selectionSlow = true; updateSelectionStatus(); }, 300);
  }
  updateSelectionStatus();
  state.selectionChain = state.selectionChain.then(async () => {
    if (state.selectionError) return;
    const assetIds = transform(state.selection.entries.map(entry => entry.id));
    try {
      const result = await api("/api/references", { method: "POST", body: { assetIds, revision: state.selection.revision } });
      applySelection(result);
    } catch (error) {
      showToast(error.message || "无法保存选择，请重试", true);
      // Stop queued edits after a conflict instead of applying stale user intent.
      state.selectionError = error.message;
      throw error;
    }
  }).catch(() => {}).finally(async () => {
    state.selectionPending -= 1;
    if (!state.selectionPending) { clearTimeout(state.selectionSlowTimer); state.selectionSlow = false; }
    if (!state.selectionPending && state.selectionError) await loadSelection();
    updateSelectionStatus();
  });
}
// Drag to reorder: the dragged tile moves live (siblings glide via FLIP) and the
// final order is saved once on drop. ⌥←/⌥→ on a focused tile does the same by keyboard.
let traySortId = null;
function flipSiblings(mutate) {
  const before = new Map([...elements.selectionList.children].map(node => [node, node.getBoundingClientRect().left]));
  mutate();
  for (const [node, left] of before) {
    const dx = left - node.getBoundingClientRect().left;
    if (Math.abs(dx) > 1 && node.dataset.assetId !== traySortId) playMotion(node, [{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: 260 });
  }
}
elements.selectionList.addEventListener("dragstart", event => {
  const item = event.target.closest?.(".selection-item");
  if (!item || state.selectionPending || !state.selection) { event.preventDefault(); return; }
  traySortId = item.dataset.assetId;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", traySortId);
  requestAnimationFrame(() => item.classList.add("is-dragging"));
});
elements.selectionList.addEventListener("dragover", event => {
  if (!traySortId) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  const dragged = [...elements.selectionList.children].find(node => node.dataset.assetId === traySortId);
  const others = [...elements.selectionList.children].filter(node => node !== dragged);
  const before = others.find(node => { const box = node.getBoundingClientRect(); return event.clientX < box.left + box.width / 2; }) ?? null;
  if (dragged && dragged.nextElementSibling !== before && before !== dragged) flipSiblings(() => elements.selectionList.insertBefore(dragged, before));
});
elements.selectionList.addEventListener("drop", event => { if (traySortId) event.preventDefault(); });
elements.selectionList.addEventListener("dragend", () => {
  const id = traySortId;
  traySortId = null;
  for (const node of elements.selectionList.children) node.classList.remove("is-dragging");
  if (!id || !state.selection) return;
  const order = [...elements.selectionList.children].map(node => node.dataset.assetId);
  const current = state.selection.entries.map(entry => entry.id);
  if (order.join() === current.join()) return;
  // Apply the dropped order against the latest confirmed list, keeping any ids it no longer has out.
  mutateSelection(ids => [...order.filter(item => ids.includes(item)), ...ids.filter(item => !order.includes(item))]);
});
elements.selectionList.addEventListener("keydown", event => {
  if (!event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
  const id = event.target.closest?.(".selection-item")?.dataset.assetId;
  if (!id) return;
  event.preventDefault();
  moveReference(id, event.key === "ArrowLeft" ? -1 : 1);
});
function toggleReference(asset) {
  mutateSelection(ids => ids.includes(asset.id) ? ids.filter(id => id !== asset.id) : [...ids, asset.id]);
}
function moveReference(id, offset) {
  mutateSelection(ids => {
    const index = ids.indexOf(id), target = index + offset;
    if (index >= 0 && target >= 0 && target < ids.length) [ids[index], ids[target]] = [ids[target], ids[index]];
    return ids;
  });
}
async function copySelection(format = "image") {
  if (state.pendingCopies.size || state.copyingSelection) { showToast("正在复制，请稍候"); return; }
  if (elements.copySelection.dataset.blocked === "true") {
    showToast(state.selectionPending ? "正在保存参考篮，请稍候" : elements.selectionHint.textContent || "参考篮暂时不能复制", !state.selectionPending);
    return;
  }
  clearCopyFeedback();
  state.copyingSelection = true; updateSelectionStatus();
  const expectedCount = state.selection.entries.length;
  try {
    const message = await requestCopy({ path: "/api/references/clipboard", body: { revision: state.selection.revision } }, format, expectedCount);
    pulseControl(format === "image" ? elements.copySelection : elements.copySelectionPath);
    showToast(message);
  } catch (error) { showToast(error.message || "复制失败", true); await loadSelection(); }
  finally { state.copyingSelection = false; updateSelectionStatus(); }
}
const STALE_PREVIEW_MESSAGE = "原图已更新，请重新打开";
function markPreviewStale() {
  // Keep the viewed image, but never copy, drag or trash a replacement by ID.
  state.previewStale = true;
  clearTimeout(state.trashArmTimer);
  state.trashArmedId = null;
  elements.previewImage.onpointerdown = null;
  elements.previewImage.ondragstart = event => event.preventDefault();
  elements.previewMeta.textContent = STALE_PREVIEW_MESSAGE;
}
function updatePreviewControls() {
  if (!state.previewAsset) return;
  const armed = state.trashArmedId === state.previewAsset.id, trashing = state.trashingId === state.previewAsset.id;
  elements.previewDelete.textContent = trashing ? "删除中…" : armed ? "确认删除？" : "删除";
  elements.previewDelete.classList.toggle("is-armed", armed);
  elements.previewDelete.disabled = state.previewStale || Boolean(state.trashingId) || state.bulkTrashing;
  elements.previewCopy.disabled = elements.previewCopyPath.disabled = state.previewStale;
  elements.previewDelete.setAttribute("aria-busy", String(trashing));
  const index = selectedIndex(state.previewAsset.id);
  elements.previewSelect.textContent = index >= 0 ? `已选为参考 ${index + 1} · 移除` : "加入参考";
  elements.previewSelect.setAttribute("aria-pressed", String(index >= 0));
  elements.previewSelect.disabled = state.previewStale || !state.selection || Boolean(state.selectionError);
  const position = state.assets.findIndex(asset => asset.id === state.previewAsset.id);
  elements.previousPreview.disabled = position <= 0;
  elements.previewPosition.textContent = position >= 0 ? `${position + 1} / ${Math.max(state.total, state.assets.length)}` : "参考图预览";
  elements.nextPreview.disabled = position < 0 || (position >= state.assets.length - 1 && !state.nextCursor);
}
function disarmTrash() {
  clearTimeout(state.trashArmTimer);
  state.trashArmedId = null;
  updatePreviewControls();
}
// Two presses on the same image: the first arms, the second moves it to the Trash.
async function trashPreviewAsset() {
  const asset = state.previewAsset;
  if (!asset || state.previewStale || state.trashingId || state.bulkTrashing) return;
  if (state.trashArmedId !== asset.id) {
    clearTimeout(state.trashArmTimer);
    state.trashArmedId = asset.id;
    state.trashArmTimer = setTimeout(disarmTrash, 4000);
    updatePreviewControls(); pulseControl(elements.previewDelete);
    return;
  }
  clearTimeout(state.trashArmTimer);
  state.trashArmedId = null; state.trashingId = asset.id; updatePreviewControls();
  // Pick the follow-up image now: a status poll may reload the list before the response.
  const position = state.assets.findIndex(item => item.id === asset.id);
  const neighbors = position < 0 ? [] : [...state.assets.slice(position + 1), ...state.assets.slice(0, position).reverse()].map(item => item.id);
  try {
    const result = await api("/api/trash", { method: "POST", body: { assetIds: [asset.id] } });
    if (result.status !== "trashed" || result.trashed?.[0]?.assetId !== asset.id) throw new Error("未收到删除确认，请刷新后查看");
    state.trashingId = null;
    forgetTrashed(new Set([asset.id]), result.total);
    showToast(`已移到${TRASH.name}：${result.trashed[0].title}`);
    if (state.previewAsset?.id === asset.id) {
      const remaining = new Map(state.assets.map(item => [item.id, item]));
      const next = remaining.get(neighbors.find(id => remaining.has(id)));
      if (next) void openPreview(next, 1); else void dismissPreview();
    }
  } catch (error) { showToast(error.message || "删除失败，请重试", true); }
  finally { state.trashingId = null; updatePreviewControls(); }
}
function forgetTrashed(removed, total) {
  const before = state.assets.length;
  state.assets = state.assets.filter(item => !removed.has(item.id));
  state.total = Math.max(0, state.total - (before - state.assets.length));
  state.libraryTotal = Number.isInteger(total) ? total : Math.max(0, state.libraryTotal - removed.size);
  state.deletePicks = state.deletePicks.filter(item => !removed.has(item.id));
  renderContent(); renderDeleteStack();
  if (referenceSessionId) void loadSelection();
}
// Select-to-delete mode: picks keep their click order, which is also the
// left-to-right order of the expanded stack.
function pickIndex(assetId) { return state.deletePicks.findIndex(asset => asset.id === assetId); }
function applyPickState(card) {
  const index = pickIndex(card.dataset.assetId);
  card.classList.toggle("is-picked", index >= 0);
  setText(card.querySelector(".pin-check"), index >= 0 ? String(index + 1) : "");
}
function setDeleteMode(enabled) {
  if (state.bulkTrashing) return;
  state.deleteMode = enabled; state.deletePicks = []; state.stackOpen = false;
  disarmBulkTrash(false);
  document.body.classList.toggle("is-delete-mode", enabled);
  elements.deleteModeButton.hidden = enabled; elements.exitDeleteMode.hidden = !enabled;
  elements.referenceTray.hidden = enabled;
  renderDeleteStack(); updateChrome();
  (enabled ? elements.exitDeleteMode : elements.deleteModeButton).focus({ preventScroll: true });
}
function togglePick(asset) {
  if (state.bulkTrashing) return;
  const index = pickIndex(asset.id);
  if (index >= 0) state.deletePicks.splice(index, 1);
  else if (state.deletePicks.length >= MAX_DELETE_PICKS) { showToast(`一次最多删除 ${MAX_DELETE_PICKS} 张`, true); return; }
  else state.deletePicks.push(asset);
  disarmBulkTrash(false);
  renderDeleteStack(); updateChrome();
  const card = pinCardById(asset.id);
  if (card) pulseControl(card.querySelector(".pin-check"));
  pulseControl(elements.stackPile.querySelector(".stack-count"));
}
function stackThumb(asset, className) {
  const frame = element("span", className);
  frame.append(thumbnailImage(asset.id, asset.title));
  return frame;
}
function updateStackPile(picks) {
  const pile = elements.stackPile;
  const front = picks.slice(0, 3);
  const key = front.map(asset => asset.id).join(" ");
  const changed = pile.dataset.key !== key;
  if (changed) {
    pile.dataset.key = key;
    pile.replaceChildren(...front.map((asset, index) => {
      const layer = stackThumb(asset, "stack-thumb");
      layer.style.setProperty("--layer", String(index));
      return layer;
    }), element("span", "stack-count"));
  }
  setText(pile.querySelector(".stack-count"), String(picks.length));
  setAttr(pile, "aria-label", `已选 ${picks.length} 张待删除，点击展开`);
  setAttr(pile, "title", "展开待删除图片");
  return changed;
}
// A pick can be removed and added again while the strip is closing.
// Preserve the surviving buttons, focus and decoded images by asset id.
function updateStackList(picks) {
  const list = elements.stackList;
  const selected = new Set(picks.map(asset => asset.id));
  const existing = new Map();
  for (const item of [...list.children]) {
    if (!selected.has(item.dataset.assetId)) item.remove();
    else existing.set(item.dataset.assetId, item);
  }
  for (const [index, asset] of picks.entries()) {
    let item = existing.get(asset.id);
    if (!item) {
      item = element("li", "stack-item");
      item.dataset.assetId = asset.id;
      const thumb = stackThumb(asset, "stack-thumb is-flat");
      thumb.append(element("span", "selection-number"));
      item.append(thumb, button("selection-remove", "×", `不删除：${asset.title}`, () => togglePick(asset)));
    }
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
    setText(item.querySelector(".selection-number"), String(index + 1));
  }
}
function renderDeleteStack() {
  syncPinNumbers("pickIds", state.deletePicks, applyPickState);
  const picks = state.deletePicks;
  if (!picks.length) state.stackOpen = false;
  elements.deleteStack.hidden = !state.deleteMode || !picks.length;
  elements.deleteStack.classList.toggle("is-open", state.stackOpen);
  elements.stackPile.hidden = state.stackOpen;
  elements.stackStrip.hidden = !state.stackOpen && !elements.deleteStack.classList.contains("is-closing");
  let thumbsChanged = state.stackOpen;
  if (state.stackOpen) updateStackList(picks);
  else {
    thumbsChanged = updateStackPile(picks);
    if (elements.stackStrip.hidden && elements.stackList.children.length) {
      elements.stackList.replaceChildren();
      thumbsChanged = true;
    }
  }
  elements.stackDelete.textContent = state.bulkTrashing ? "删除中…" : state.bulkArmed ? `确认删除 ${picks.length} 张？` : `删除 ${picks.length} 张`;
  elements.stackDelete.classList.toggle("is-armed", state.bulkArmed);
  elements.stackDelete.disabled = state.bulkTrashing;
  elements.stackDelete.setAttribute("aria-busy", String(state.bulkTrashing));
  elements.deleteStack.inert = state.bulkTrashing;
  if (thumbsChanged) hydrateThumbnails();
}
// Collapsing lifts the strip out of flow so the pile can fade in beneath it
// while the cards slide back into the front of the pile.
let stackCloseToken = 0;
// Capture the actual in-flight poses before cancelling any effect. This keeps
// a quick reversal continuous and lets us measure the tiles at rest afterwards.
function interruptStack() {
  const previous = new Map();
  const motions = elements.stackStrip.getAnimations({ subtree: true });
  for (const { effect: { target } } of motions) {
    const { opacity, transform } = getComputedStyle(target);
    previous.set(target, { opacity, transform });
  }
  for (const animation of motions) animation.cancel();
  return previous;
}
function visibleStackItems() {
  const list = elements.stackList, bounds = list.getBoundingClientRect();
  const visible = [];
  for (const node of list.children) {
    const box = node.getBoundingClientRect();
    if (box.left >= bounds.right) break;
    if (box.right > bounds.left) visible.push({ node, box });
  }
  return visible;
}
function finishStackClose(token) {
  if (token !== stackCloseToken) return;
  // Remove forwards-filled effects before the same buttons can be shown again.
  for (const animation of elements.stackStrip.getAnimations({ subtree: true })) animation.cancel();
  elements.deleteStack.classList.remove("is-closing");
  elements.stackStrip.style.width = "";
  elements.stackStrip.hidden = !state.stackOpen;
  if (!state.stackOpen && elements.stackList.children.length) {
    elements.stackList.replaceChildren();
    hydrateThumbnails();
  }
}
function collapseStack(previous) {
  const token = ++stackCloseToken;
  const strip = elements.stackStrip;
  const width = strip.hidden ? 0 : strip.getBoundingClientRect().width;
  const animate = width && state.deletePicks.length && !reducedMotion?.matches;
  if (animate) {
    strip.style.width = `${width}px`;
    elements.deleteStack.classList.add("is-closing");
  }
  renderDeleteStack();
  elements.stackPile.focus({ preventScroll: true });
  if (!animate) { finishStackClose(token); return; }
  // Land each card on the front pile card (82×112 at 0,6 inside the pile).
  const pile = elements.stackPile.getBoundingClientRect();
  const items = visibleStackItems();
  items.forEach(({ node, box }, index) => {
    const dx = pile.left + 41 - (box.left + box.width / 2), dy = pile.top + 62 - (box.top + box.height / 2);
    const start = previous.get(node) ?? { opacity: 1, transform: "none" };
    playMotion(node, [start, { opacity: start.opacity, offset: .55 }, { opacity: 0, transform: `translate(${dx}px, ${dy}px) scale(1.25)` }], { duration: 190, delay: Math.min(index, 4) * 10, easing: "cubic-bezier(.4,0,.2,1)", fill: "both" });
  });
  const actions = strip.querySelector(".stack-actions");
  playMotion(actions, [{ opacity: previous.get(actions)?.opacity ?? 1 }, { opacity: 0 }], { duration: 120, fill: "forwards" });
  [...elements.stackPile.children].forEach((node, index) => {
    playMotion(node, [{ opacity: 0, translate: "-12px 4px" }, { opacity: 1, translate: "0 0" }], { duration: 160, delay: (previous.has(strip) ? 0 : 75) + index * 12, fill: "backwards" });
  });
  const opacity = previous.get(strip)?.opacity ?? 1;
  const fade = playMotion(strip, [{ opacity }, { opacity, offset: .4 }, { opacity: 0 }], { duration: 230, easing: "ease-out", fill: "forwards" });
  if (!fade) { finishStackClose(token); return; }
  fade.finished.then(() => finishStackClose(token), () => finishStackClose(token));
}
function setStackOpen(open) {
  const previous = interruptStack();
  state.stackOpen = open && state.deletePicks.length > 0;
  disarmBulkTrash(false);
  if (!state.stackOpen) { collapseStack(previous); return; }
  finishStackClose(++stackCloseToken);
  const anchor = elements.deleteStack.getBoundingClientRect().right;
  renderDeleteStack();
  if (!previous.size) elements.stackList.scrollLeft = 0;
  // Stagger only visible tiles. A hundred picks must open as fast as three.
  const items = visibleStackItems();
  items.forEach(({ node, box }, index) => {
    const offset = anchor - box.right;
    const start = previous.get(node) ?? { opacity: 0, transform: `translateX(${offset}px) scale(.85)` };
    playMotion(node, [start, { opacity: 1, transform: "translateX(0) scale(1)" }], { duration: 270, delay: previous.has(node) ? 0 : Math.min(items.length - 1 - index, 4) * 15, easing: SPRING.easing, fill: "backwards" });
  });
  const strip = elements.stackStrip, actions = strip.querySelector(".stack-actions");
  playMotion(strip, [{ opacity: previous.get(strip)?.opacity ?? 0 }, { opacity: 1 }], { duration: 160 });
  if (previous.has(actions)) playMotion(actions, [{ opacity: previous.get(actions).opacity }, { opacity: 1 }], { duration: 120 });
  elements.stackDelete.focus({ preventScroll: true });
}
function disarmBulkTrash(render = true) {
  clearTimeout(state.bulkArmTimer);
  state.bulkArmed = false;
  if (render) renderDeleteStack();
}
// Same two-press confirmation as the preview button.
async function trashPicks() {
  if (!state.deletePicks.length || state.bulkTrashing) return;
  if (!state.bulkArmed) {
    state.bulkArmed = true; state.bulkArmTimer = setTimeout(disarmBulkTrash, 4000);
    renderDeleteStack(); pulseControl(elements.stackDelete);
    return;
  }
  disarmBulkTrash(false);
  state.bulkTrashing = true; renderDeleteStack();
  try {
    const result = await api("/api/trash", { method: "POST", body: { assetIds: state.deletePicks.map(asset => asset.id) }, timeoutMs: REFRESH_TIMEOUT_MS });
    if (result.status !== "trashed" || !Array.isArray(result.trashed)) throw new Error("未收到删除确认，请刷新后查看");
    const removed = new Set([...result.trashed.map(item => item.assetId)]);
    state.bulkTrashing = false;
    forgetTrashed(removed, result.total);
    if (result.failed?.length) showToast(`已移到${TRASH.name} ${removed.size} 张，${result.failed.length} 张未能删除，请重试`, true);
    else showToast(`已移到${TRASH.name} ${removed.size} 张 · ${TRASH.restore}`);
  } catch (error) { showToast(error.message || "删除失败，请重试", true); }
  finally {
    state.bulkTrashing = false;
    if (state.deleteMode && !state.deletePicks.length) setDeleteMode(false); else renderDeleteStack();
  }
}
function bindPreviewOriginal(original) {
  if (state.previewStale) return;
  const image = elements.previewImage;
  image.onpointerdown = event => { if (!zoom.active && event.button === 0) stageOriginalDrag(original); };
  image.ondragstart = event => {
    if (zoom.active) event.preventDefault();
    else writeOriginalDrag(event, original);
  };
}
// The previous server's signed URLs expire even when the same image remains
// visible. Renew both the image and its drag handlers without resetting zoom.
async function reconnectPreview() {
  const asset = state.previewAsset, generation = state.previewGeneration;
  if (!asset || state.previewClosing) return;
  try {
    const pin = state.assets.find(item => item.id === asset.id);
    let original = pin?.original;
    if (pin) {
      if (!sameFile(pin, asset)) return;
    } else if (referenceSessionId) {
      const { entries } = await api("/api/references");
      if (!entries.some(entry => entry.status === "ready" && sameFile(entry, asset))) return;
      original = await api(`/api/original-links/${asset.id}`);
    }
    if (!original || state.previewStale || generation !== state.previewGeneration || !elements.previewDialog.open) return;
    bindPreviewOriginal(original);
    elements.previewImage.src = original.url;
  } catch { /* The decoded image remains usable while offline. */ }
}
// Bridge the decode gap with a bounded copy of this pin's already loaded
// thumbnail. Never keep the previous image on screen under a new title.
const previewPlaceholder = document.querySelector("#previewPlaceholder");
function clearPreviewPlaceholder() {
  if (previewPlaceholder.hidden && previewPlaceholder.width === 1 && previewPlaceholder.height === 1) return;
  previewPlaceholder.hidden = true;
  previewPlaceholder.width = previewPlaceholder.height = 1;
}
function releasePreviewImage() {
  const image = elements.previewImage;
  image.hidden = true;
  image.onpointerdown = image.ondragstart = image.onload = image.onerror = null;
  image.removeAttribute("src");
  clearPreviewPlaceholder();
}
function showPreviewPlaceholder(asset) {
  if (asset.status && asset.status !== "ready") return false;
  const source = pinCardById(asset.id)?.querySelector(".preview-trigger img.is-loaded");
  if (!source?.complete || !source.naturalWidth || !source.naturalHeight) return false;
  try {
    const context = previewPlaceholder.getContext("2d");
    if (!context) return false;
    const scale = Math.min(1, 384 / Math.max(source.naturalWidth, source.naturalHeight));
    previewPlaceholder.width = Math.max(1, Math.round(source.naturalWidth * scale));
    previewPlaceholder.height = Math.max(1, Math.round(source.naturalHeight * scale));
    previewPlaceholder.style.setProperty("--preview-ratio", String(source.naturalWidth / source.naturalHeight));
    context.drawImage(source, 0, 0, previewPlaceholder.width, previewPlaceholder.height);
    previewPlaceholder.hidden = false;
    return true;
  } catch {
    // A discarded thumbnail must never block loading the full original.
    clearPreviewPlaceholder();
    return false;
  }
}
function animatePreview(wasOpen, direction) {
  const stage = elements.previewStage;
  if (wasOpen) playMotion(stage, [{ opacity: 0, translate: `${direction * 12}px 0` }, { opacity: 1, translate: "0 0" }], { duration: 165 });
  else playMotion(stage, [{ opacity: 0, scale: .96 }, { opacity: 1, scale: 1 }], SPRING);
}
async function openPreview(asset, direction = 0) {
  const wasOpen = elements.previewDialog.open;
  if (state.previewClosing) nodeMotions.get(elements.previewDialog)?.cancel();
  state.previewCloseToken += 1; state.previewClosing = false;
  nodeMotions.get(elements.previewStage)?.cancel();
  if (state.trashArmedId !== asset.id) { clearTimeout(state.trashArmTimer); state.trashArmedId = null; }
  state.previewAsset = asset; state.previewStale = false;
  const generation = ++state.previewGeneration;
  state.previewController?.abort();
  state.previewController = new AbortController();
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = null;
  releasePreviewImage();
  resetZoom();
  elements.previewImage.alt = displayTitle(asset) || asset.boardTitle;
  document.querySelector("#previewFeedback").textContent = "";
  elements.previewTitle.textContent = displayTitle(asset) || `${asset.boardTitle} · 未命名 Pin`;
  elements.previewMeta.textContent = `${asset.boardTitle} · ${asset.extension.slice(1).toUpperCase()} · ${formatBytes(asset.size)}`;
  if (asset.status && asset.status !== "ready") markPreviewStale();
  elements.previewStage.setAttribute("aria-busy", "true");
  elements.previewMessage.textContent = "正在读取原图…"; elements.previewMessage.hidden = false;
  updatePreviewControls(); updateCopyState(asset.id);
  if (!wasOpen) {
    elements.previewDialog.showModal();
    playMotion(elements.previewDialog, [{ opacity: 0 }, { opacity: 1 }], { duration: 180 });
  }
  if (state.previewStale) {
    elements.previewStage.removeAttribute("aria-busy");
    elements.previewMessage.textContent = "这张参考图已变化或不可用，请重新选择。";
    return;
  }
  try {
    const shown = showPreviewPlaceholder(asset);
    if (shown) animatePreview(wasOpen, direction);
    let url;
    if (sidepanelParent) {
      const original = asset.original ?? await api(`/api/original-links/${asset.id}`, { signal: state.previewController.signal });
      if (generation !== state.previewGeneration || !elements.previewDialog.open) return;
      bindPreviewOriginal(original);
      url = original.url;
    } else {
      const blob = await api(`/api/previews/${asset.id}`, { expectBlob: true, timeoutMs: 30_000, signal: state.previewController.signal });
      if (generation !== state.previewGeneration || !elements.previewDialog.open) return;
      url = URL.createObjectURL(blob); state.previewUrl = url;
    }
    elements.previewImage.onload = () => {
      if (generation !== state.previewGeneration) return;
      const image = elements.previewImage;
      const entering = image.hidden;
      image.style.setProperty("--preview-ratio", String(image.naturalWidth / image.naturalHeight));
      elements.previewStage.removeAttribute("aria-busy");
      clearPreviewPlaceholder();
      image.hidden = false; elements.previewMessage.hidden = true;
      if (!shown && entering) animatePreview(wasOpen, direction);
    };
    elements.previewImage.onerror = () => {
      if (generation !== state.previewGeneration) return;
      elements.previewStage.removeAttribute("aria-busy");
      clearPreviewPlaceholder(); elements.previewMessage.hidden = false;
      elements.previewImage.hidden = true; elements.previewMessage.textContent = "浏览器无法显示这张原图，你仍可加入参考或复制路径。";
    };
    elements.previewImage.src = url;
  } catch (error) {
    if (generation !== state.previewGeneration) return;
    elements.previewStage.removeAttribute("aria-busy");
    clearPreviewPlaceholder();
    elements.previewMessage.textContent = error.message || "原图暂时不可读";
  }
}
async function navigatePreview(offset) {
  const generation = state.previewGeneration;
  const index = state.assets.findIndex(asset => asset.id === state.previewAsset?.id);
  if (index < 0 || state.previewClosing) return;
  // Reaching the end of what is loaded fetches the next page instead of stopping.
  if (!state.assets[index + offset] && offset > 0 && state.nextCursor && !state.pageLoading) await loadPage();
  // An insertion during pagination can change the index of the current preview.
  const position = state.assets.findIndex(asset => asset.id === state.previewAsset?.id);
  const next = position >= 0 && state.assets[position + offset];
  if (next && generation === state.previewGeneration && elements.previewDialog.open) void openPreview(next, offset);
}
// Double-click (or the Z key) zooms the original to its natural size around the
// pointer; drag to pan while zoomed. Navigating or closing resets the view.
const zoom = { active: false, x: 0, y: 0, scale: 1, drag: null, frame: null };
function applyZoom(animate = true) {
  const image = elements.previewImage, stage = elements.previewStage;
  const from = animate && !reducedMotion?.matches ? getComputedStyle(image).transform : null;
  nodeMotions.get(image)?.cancel();
  stage.classList.toggle("is-zoomed", zoom.active);
  stage.classList.remove("is-unzooming");
  image.style.transform = zoom.active ? `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})` : "";
  if (!from) return;
  const motion = playMotion(image, [{ transform: from }, { transform: image.style.transform || "none" }], { ...SPRING, duration: 280 });
  if (motion && !zoom.active) {
    stage.classList.add("is-unzooming");
    const clear = () => { if (!nodeMotions.has(image)) stage.classList.remove("is-unzooming"); };
    motion.finished.then(clear, clear);
  }
}
function resetZoom(animate = false) {
  if (zoom.frame !== null) cancelAnimationFrame(zoom.frame);
  zoom.frame = null; zoom.active = false; zoom.x = zoom.y = 0; zoom.scale = 1; zoom.drag = null;
  elements.previewStage.classList.remove("is-panning");
  applyZoom(animate);
}
function clampZoom() {
  const stage = elements.previewStage.getBoundingClientRect(), image = elements.previewImage;
  const width = image.offsetWidth * zoom.scale, height = image.offsetHeight * zoom.scale;
  const maxX = Math.max(0, (width - stage.width) / 2), maxY = Math.max(0, (height - stage.height) / 2);
  zoom.x = Math.min(maxX, Math.max(-maxX, zoom.x)); zoom.y = Math.min(maxY, Math.max(-maxY, zoom.y));
}
function toggleZoom(clientX, clientY) {
  const image = elements.previewImage;
  if (image.hidden || !image.naturalWidth) return;
  nodeMotions.get(elements.previewStage)?.cancel();
  if (zoom.active) { resetZoom(true); return; }
  if (document.activeElement?.matches(".preview-nav")) elements.previewDialog.focus({ preventScroll: true });
  const fitScale = image.offsetWidth / image.naturalWidth;
  zoom.scale = Math.max(2, 1 / fitScale);
  const box = image.getBoundingClientRect();
  const px = (clientX ?? box.left + box.width / 2) - (box.left + box.width / 2);
  const py = (clientY ?? box.top + box.height / 2) - (box.top + box.height / 2);
  zoom.x = -px * (zoom.scale - 1); zoom.y = -py * (zoom.scale - 1);
  zoom.active = true; clampZoom(); applyZoom(true);
}
elements.previewImage.addEventListener("dblclick", event => toggleZoom(event.clientX, event.clientY));
elements.previewImage.addEventListener("pointerdown", event => {
  if (!zoom.active || event.button !== 0) return;
  event.preventDefault();
  zoom.drag = { x: event.clientX - zoom.x, y: event.clientY - zoom.y };
  elements.previewImage.setPointerCapture?.(event.pointerId);
  elements.previewStage.classList.add("is-panning");
});
function schedulePan() {
  if (zoom.frame !== null) return;
  zoom.frame = requestAnimationFrame(() => {
    zoom.frame = null;
    if (!zoom.active) return;
    clampZoom(); applyZoom(false);
  });
}
elements.previewImage.addEventListener("pointermove", event => {
  if (!zoom.drag) return;
  zoom.x = event.clientX - zoom.drag.x; zoom.y = event.clientY - zoom.drag.y;
  schedulePan();
});
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) elements.previewImage.addEventListener(type, () => {
  zoom.drag = null; elements.previewStage.classList.remove("is-panning");
});
window.addEventListener("resize", () => { if (zoom.active) schedulePan(); });
async function dismissPreview() {
  if (!elements.previewDialog.open || state.previewClosing) return;
  state.previewClosing = true;
  const closeToken = ++state.previewCloseToken;
  state.previewGeneration += 1; state.previewController?.abort();
  const opacity = getComputedStyle(elements.previewDialog).opacity;
  const animation = playMotion(elements.previewDialog, [{ opacity }, { opacity: 0 }], { duration: 120, easing: "ease-in", fill: "forwards" });
  if (animation) await animation.finished.catch(() => {});
  if (closeToken !== state.previewCloseToken) return;
  elements.previewDialog.close();
  animation?.cancel();
}
function clearSearch() {
  clearTimeout(state.searchTimer); state.query = ""; elements.searchInput.value = "";
  void loadPage({ reset: true }); elements.searchInput.focus();
}
function schedulePoll(delay = state.pollDelay) {
  clearTimeout(state.pollTimer); state.pollTimer = setTimeout(() => void pollStatus(), delay);
}
async function pollStatus() {
  if (state.polling) return;
  if (document.hidden) { schedulePoll(3000); return; }
  state.polling = true;
  const knownVersion = state.version;
  try {
    const suffix = Number.isInteger(knownVersion) ? `?knownVersion=${knownVersion}` : "";
    const result = await api(`/api/status${suffix}`);
    mergeSummary(result, false); state.offline = false; state.pollDelay = 2000; updateChrome();
    if ((!result.unchanged || state.pageError || knownVersion === null || state.version !== knownVersion) && !state.pageLoading) await loadPage({ reset: true });
    if (referenceSessionId) await loadSelection();
    if (!state.pageError && !state.selectionError) notifySidepanel("ready");
  } catch { notifySidepanel("offline"); state.offline = true; state.pollDelay = Math.min(10_000, Math.max(2000, state.pollDelay * 2)); updateChrome(); }
  finally { state.polling = false; schedulePoll(); }
}
elements.refreshButton.addEventListener("click", () => void refreshNow());
elements.loadMoreButton.addEventListener("click", () => void loadPage());
for (const [tab, node] of [["pins", elements.pinsTab], ["boards", elements.boardsTab]]) node.addEventListener("click", () => {
  clearTimeout(state.searchTimer); state.tab = tab; state.boardId = null; state.boardTitle = null;
  state.query = ""; elements.searchInput.value = ""; void loadPage({ reset: true });
});
elements.searchInput.addEventListener("input", () => {
  clearTimeout(state.searchTimer); state.query = elements.searchInput.value;
  state.pageGeneration += 1; state.searchTimer = setTimeout(() => void loadPage({ reset: true }), 250); updateChrome();
});
elements.searchInput.addEventListener("keydown", event => { if (event.key === "Escape") clearSearch(); });
elements.clearSearch.addEventListener("click", clearSearch);
elements.sortSelect.addEventListener("change", () => { state.sort = elements.sortSelect.value; void loadPage({ reset: true }); });
// Custom sort menu (a native <select> popup cannot be animated). The hidden
// select stays the source of truth; the menu opens on a spring from its button.
const sortMenu = (() => {
  const root = document.querySelector("#sortMenu"), trigger = document.querySelector("#sortButton");
  const list = document.querySelector("#sortOptions"), label = document.querySelector("#sortLabel");
  let open = false, closing = null;
  const options = () => [...(elements.sortSelect?.options ?? [])];
  function sync() {
    const current = options().find(option => option.value === elements.sortSelect.value);
    if (current) setText(label, current.textContent);
    if (trigger) {
      setProperty(trigger, "disabled", Boolean(elements.sortSelect.disabled));
      setAttr(trigger, "aria-label", `素材排序：${current?.textContent ?? ""}`);
    }
    if (trigger?.disabled && open) close(false);
  }
  function render() {
    list.replaceChildren(...options().map(option => {
      const item = element("li", "sort-option", option.textContent);
      item.setAttribute("role", "option");
      item.dataset.value = option.value;
      item.tabIndex = -1;
      item.setAttribute("aria-selected", String(option.value === elements.sortSelect.value));
      item.addEventListener("click", () => choose(option.value));
      return item;
    }));
  }
  function show() {
    if (!list || trigger.disabled) return;
    const start = closing ? currentStyle() : { opacity: 0, transform: "translateY(-6px) scale(.92)" };
    closing?.cancel(); closing = null;
    render();
    list.hidden = false; open = true;
    root.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    playMotion(list, [start, { opacity: 1, transform: "none" }], SPRING);
    [...list.children].forEach((item, index) => playMotion(item, [{ opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "none" }], { duration: 240, delay: 40 + index * 30, fill: "backwards" }));
    (list.querySelector('[aria-selected="true"]') ?? list.firstElementChild)?.focus({ preventScroll: true });
  }
  function currentStyle() {
    const { opacity, transform } = getComputedStyle(list);
    return { opacity, transform };
  }
  function close(returnFocus = true) {
    if (!open) return;
    open = false;
    root.classList.remove("is-open");
    trigger.setAttribute("aria-expanded", "false");
    if (returnFocus) trigger.focus({ preventScroll: true });
    const animation = playMotion(list, [currentStyle(), { opacity: 0, transform: "translateY(-4px) scale(.96)" }], { duration: 140, easing: "cubic-bezier(.4,0,1,1)", fill: "forwards" });
    if (!animation) { list.hidden = true; return; }
    closing = animation;
    const hide = () => {
      if (open || closing !== animation) return;
      closing = null; list.hidden = true; animation.cancel();
    };
    // Enabling reduced motion can cancel an in-flight exit.
    animation.finished.then(hide, hide);
  }
  function choose(value) {
    const changed = value !== elements.sortSelect.value;
    elements.sortSelect.value = value;
    sync(); close();
    if (changed) { pulseControl(trigger); elements.sortSelect.dispatchEvent(new Event("change")); }
  }
  trigger?.addEventListener("click", () => (open ? close() : show()));
  trigger?.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); show(); }
  });
  list?.addEventListener("keydown", event => {
    const items = [...list.children], index = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (items[index]) choose(items[index].dataset.value);
    } else if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
      close(event.key === "Escape");
    }
  });
  // A click outside only dismisses the menu; it must not also pick a pin.
  let swallowClick = false;
  document.addEventListener("pointerdown", event => {
    if (!open || root.contains(event.target)) return;
    close(false); swallowClick = true;
  }, true);
  document.addEventListener("click", event => {
    if (!swallowClick) return;
    swallowClick = false;
    event.preventDefault(); event.stopPropagation();
  }, true);
  document.addEventListener("pointerup", () => setTimeout(() => { swallowClick = false; }, 0), true);
  return { sync, close, get open() { return open; } };
})();
// Clearing (button or Esc) can be undone with ⌘Z / Ctrl+Z for a few seconds.
let clearedSelection = null;
function clearReferences() {
  const ids = state.selection?.entries.map(entry => entry.id) ?? [];
  if (!ids.length || !canSelectReferences()) return;
  clearTimeout(clearedSelection?.timer);
  clearedSelection = { ids, timer: setTimeout(() => { clearedSelection = null; }, 8000) };
  mutateSelection(() => []);
  showToast(`已清空参考篮 · ${COPY_KEY.replace("C", "Z")} 撤销`);
}
function undoClearReferences() {
  if (!clearedSelection || state.selection?.entries.length) return false;
  const { ids, timer } = clearedSelection;
  clearTimeout(timer); clearedSelection = null;
  mutateSelection(() => ids);
  showToast(`已恢复 ${ids.length} 张参考图`);
  return true;
}
elements.clearSelection.addEventListener("click", clearReferences);
document.addEventListener("keydown", event => {
  if (event.target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
  if (event.key === "Escape" && !event.repeat && !state.deleteMode && !elements.previewDialog.open && !sortMenu.open && !helpMenu?.open) {
    if (state.selection?.entries.length) { event.preventDefault(); clearReferences(); }
    return;
  }
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && String(event.key).toLowerCase() === "z" && undoClearReferences()) event.preventDefault();
});
elements.closePreview.addEventListener("click", () => void dismissPreview());
elements.previewDialog.addEventListener("cancel", event => { event.preventDefault(); void dismissPreview(); });
elements.previousPreview.addEventListener("click", () => void navigatePreview(-1));
elements.nextPreview.addEventListener("click", () => void navigatePreview(1));
// ⌘C copies what you are looking at: the open preview, else the reference basket,
// else the pin under the pointer. Text selections and form fields keep native copy.
let hoveredAssetId = null;
elements.content.addEventListener("pointerover", event => { hoveredAssetId = event.target?.closest?.(".pin-card")?.dataset.assetId ?? null; });
elements.content.addEventListener("pointerleave", () => { hoveredAssetId = null; });
document.addEventListener("keydown", event => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || String(event.key).toLowerCase() !== "c" || event.repeat) return;
  if (event.target?.isContentEditable || event.target?.closest?.("input, textarea, select")) return;
  if (String(window.getSelection?.() ?? "")) return;
  event.preventDefault();
  const format = event.shiftKey ? "path" : "image";
  if (elements.previewDialog.open && state.previewAsset) { void copyAsset(state.previewAsset, format); return; }
  if (state.selection?.entries.length) { void copySelection(format); return; }
  const hovered = state.assets.find(asset => asset.id === hoveredAssetId);
  if (hovered) { void copyAsset(hovered, format); return; }
  const shortcut = event.shiftKey ? COPY_PATH_KEY : COPY_KEY;
  showToast(`点击图片加入参考篮，或把鼠标移到图片上，再按 ${shortcut} 复制`);
});
for (const [control, format] of [[elements.previewCopy, "image"], [elements.previewCopyPath, "path"]]) {
  control.addEventListener("click", () => { if (state.previewAsset) void copyAsset(state.previewAsset, format, control); });
}
elements.copySelection.addEventListener("click", () => void copySelection());
elements.copySelectionPath.addEventListener("click", () => void copySelection("path"));
elements.previewSelect.addEventListener("click", () => { if (state.previewAsset) toggleReference(state.previewAsset); });
elements.previewDelete.addEventListener("click", () => void trashPreviewAsset());
elements.deleteModeButton.addEventListener("click", () => setDeleteMode(true));
elements.exitDeleteMode.addEventListener("click", () => setDeleteMode(false));
elements.stackPile.addEventListener("click", () => setStackOpen(true));
elements.stackCollapse.addEventListener("click", () => setStackOpen(false));
elements.stackDelete.addEventListener("click", () => void trashPicks());
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || !state.deleteMode || elements.previewDialog.open || event.target === elements.searchInput) return;
  if (state.stackOpen) setStackOpen(false); else setDeleteMode(false);
});
elements.previewDialog.addEventListener("keydown", event => {
  if (event.key === "ArrowLeft") { event.preventDefault(); void navigatePreview(-1); }
  if (event.key === "ArrowRight") { event.preventDefault(); void navigatePreview(1); }
  // Space adds/removes the previewed image as a reference; Z toggles zoom.
  if (event.key === " " && !event.repeat && event.target !== elements.previewCopy && event.target !== elements.previewCopyPath) { event.preventDefault(); if (state.previewAsset && !elements.previewSelect.disabled) toggleReference(state.previewAsset); }
  if ((event.key === "z" || event.key === "Z") && !event.metaKey && !event.ctrlKey && !event.repeat) { event.preventDefault(); toggleZoom(); }
  if ((event.key === "Delete" || event.key === "Backspace") && !event.repeat) { event.preventDefault(); void trashPreviewAsset(); }
});
elements.previewDialog.addEventListener("close", () => {
  if (elements.previewDialog.open) return;
  state.previewClosing = false;
  state.previewGeneration += 1; state.previewAsset = null; state.previewStale = false;
  clearTimeout(state.trashArmTimer); state.trashArmedId = null;
  state.previewController?.abort(); state.previewController = null;
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = null; releasePreviewImage();
  elements.previewStage.removeAttribute("aria-busy");
  nodeMotions.get(elements.previewStage)?.cancel();
  resetZoom();
});
// Scrolling down tucks the title and tabs away and keeps the search field pinned;
// any upward scroll brings them back. Never hides near the top or while typing.
const chrome = document.querySelector(".panel-chrome");
const helpMenu = document.querySelector(".help-menu");
let lastScrollY = 0;
function measureChrome() {
  if (!chrome?.getBoundingClientRect) return;
  const collapse = Math.max(0, (elements.browseTools?.offsetTop ?? 0) - 10);
  chrome.style.setProperty("--chrome-collapse", `${collapse}px`);
}
function updateChromeVisibility() {
  const y = window.scrollY ?? 0, delta = y - lastScrollY;
  const busy = document.activeElement === elements.searchInput || helpMenu?.open;
  if (y < 120 || busy || delta < -6) document.body.classList.toggle("chrome-tucked", false);
  else if (delta > 6) document.body.classList.toggle("chrome-tucked", true);
  document.body.classList.toggle("is-scrolled", y > 4);
  if (Math.abs(delta) > 6 || y < 120) lastScrollY = y;
}
window.addEventListener("scroll", updateChromeVisibility, { passive: true });
elements.searchInput.addEventListener("focus", () => document.body.classList.remove("chrome-tucked"));
if (typeof ResizeObserver !== "undefined" && chrome) new ResizeObserver(measureChrome).observe(chrome);
// The dock's layout height is stable during the reveal. Update only the two
// affected offsets and let delete mode use its own spacing while the dock hides.
const appShell = document.querySelector(".app-shell");
let appliedTrayHeight = null;
function applyTrayHeight() {
  const tray = elements.referenceTray;
  const height = tray.hidden ? null : Math.round(tray.getBoundingClientRect().height);
  if (height === appliedTrayHeight) return;
  appliedTrayHeight = height;
  if (appShell?.style) appShell.style.paddingBottom = height === null ? "" : `${height + 22}px`;
  if (elements.toast?.style) elements.toast.style.bottom = height === null ? "" : `${height + 30}px`;
}
if (typeof ResizeObserver !== "undefined") new ResizeObserver(applyTrayHeight).observe(elements.referenceTray);
document.addEventListener("visibilitychange", () => { if (!document.hidden) schedulePoll(0); });
window.addEventListener("beforeunload", () => {
  thumbnailCleanup?.disconnect();
  thumbnailObserver?.disconnect();
  originalObserver?.disconnect();
  for (const url of state.thumbnailUrls.values()) URL.revokeObjectURL(url);
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
});
localizeForPlatform();
if (!token) {
  state.initialLoading = false; state.offline = true;
  elements.content.replaceChildren(emptyState("本地面板会话无效", "请从 Pinterest BoardFlow 插件重新打开。"));
  updateChrome();
} else {
  renderSelection();
  void Promise.all([loadPage({ reset: true }), loadSelection()]).then(([loaded]) => {
    notifySidepanel(loaded && !state.selectionError ? "ready" : "offline");
  }).finally(() => schedulePoll());
}
