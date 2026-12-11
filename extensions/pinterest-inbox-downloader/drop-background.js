// Imported by the MV3 service worker. Only the side panel can describe a drag.
(() => {
  const access = { origins: chrome.runtime.getManifest().optional_host_permissions };
  const scriptId = "boardflow-drop";
  const files = ["drop-bridge.js"];
  const cached = new Map();
  let syncQueue = Promise.resolve();

  async function syncRegistration({ backfill, removed }) {
    const enabled = await chrome.permissions.contains(access);
    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [scriptId] });
    if (enabled && (!registered.length || backfill)) {
      if (!registered.length) {
        await chrome.scripting.registerContentScripts([{
          id: scriptId, matches: access.origins, js: files, allFrames: true, runAt: "document_start"
        }]);
      }
      const tabs = await chrome.tabs.query({ url: access.origins });
      // A tab can close or contain a Chrome-protected page (e.g. the Web Store).
      await Promise.allSettled(tabs.map(({ id }) => chrome.scripting.executeScript({
        target: { tabId: id, allFrames: true }, files, injectImmediately: true
      })));
    } else if (!enabled && (registered.length || removed)) {
      if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: [scriptId] });
      for (const entry of cached.values()) clearTimeout(entry.timer);
      cached.clear();
      const tabs = await chrome.tabs.query({});
      await Promise.allSettled(tabs.map(({ id }) => chrome.tabs.sendMessage(id, { type: "boardflow:disable" })));
    }
    return { enabled };
  }

  function sync(options = {}) {
    const pending = syncQueue.then(() => syncRegistration(options));
    syncQueue = pending.catch(() => {});
    return pending;
  }
  chrome.permissions.onAdded.addListener(() => sync());
  chrome.permissions.onRemoved.addListener(() => sync({ removed: true }));
  chrome.runtime.onInstalled.addListener(() => sync({ backfill: true }));
  chrome.runtime.onStartup.addListener(() => sync());

  function validOriginal(asset) {
    if (!asset || typeof asset.url !== "string" || !asset.name || typeof asset.type !== "string") return false;
    const url = new URL(asset.url);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && Boolean(url.port)
      && !url.username && !url.password && !url.search && !url.hash && asset.url === url.href
      && /^\/originals\/[a-f0-9]{24}\/[A-Za-z0-9_-]{43}\/[^/]+$/.test(url.pathname)
      && decodeURIComponent(url.pathname.split("/").pop()) === asset.name && asset.type.startsWith("image/");
  }

  async function fetchOriginal(asset) {
    const response = await fetch(asset.url, {
      credentials: "omit", redirect: "error", signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok || response.headers.get("Content-Type") !== asset.type) throw new Error("原图不可用");
    return response.blob();
  }

  async function prepare(id) {
    const asset = await chrome.runtime.sendMessage({ type: "boardflow:describe", id });
    if (!validOriginal(asset)) throw new Error("原图地址无效");
    const blob = fetchOriginal(asset);
    // Hover returns metadata immediately. Observe any early failure until drop awaits the body.
    blob.catch(() => {});
    return { asset, blob };
  }

  async function transfer(message) {
    if (!await chrome.permissions.contains(access) || !/^[a-f0-9-]{36}$/.test(message.id)) {
      throw new Error("拖放未授权");
    }
    const { id } = message;
    let entry = cached.get(id);
    if (!entry) {
      entry = { ready: prepare(id) };
      cached.set(id, entry);
    }
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => cached.delete(id), 60_000);
    try {
      const { asset, blob } = await entry.ready;
      if (message.type === "boardflow:hover") return { name: asset.name, type: asset.type };
      if (message.asset?.url !== asset.url || message.asset.name !== asset.name || message.asset.type !== asset.type) {
        throw new Error("拖放的文件已改变");
      }
      const original = await blob;
      const offset = message.offset;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= original.size) throw new Error("无效的原图分块");
      const bytes = new Uint8Array(await original.slice(offset, offset + 768 * 1024).arrayBuffer());
      // Small multiples of three avoid argument limits and intermediate base64 padding.
      const encoded = [];
      for (let i = 0; i < bytes.length; i += 24576) {
        encoded.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
      }
      const done = offset + bytes.length === original.size;
      if (done) { clearTimeout(entry.timer); cached.delete(id); }
      return { base64: encoded.join(""), done };
    } catch (error) {
      clearTimeout(entry.timer);
      cached.delete(id);
      throw error;
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    let pending;
    if (message?.type === "boardflow:enable" && sender.url === chrome.runtime.getURL("sidepanel.html")) {
      pending = sync();
    } else if (sender.tab && (message?.type === "boardflow:hover" || message?.type === "boardflow:read")) {
      pending = transfer(message);
    } else return false;
    pending.then(respond, () => respond({ error: true }));
    return true;
  });
})();
