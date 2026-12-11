const board = document.querySelector("#board");
const statusPage = document.querySelector("#status");
const reason = document.querySelector("#reason");
const recovery = document.querySelector("#recovery");
const toggle = document.querySelector("#showDownloader");
const copy = document.querySelector("#copy");
const allowDrop = document.querySelector("#allowDrop");
const dropAccess = { origins: chrome.runtime.getManifest().optional_host_permissions };
let currentDrag;
const host = "com.boardflow.connector";
const sessionKey = "referenceSessionId";
let connection;
let frameOrigin;
let frameTimer;
let retryTimer;
let generation = 0;
let retried = false;

function dispose() {
  ++generation;
  clearTimeout(frameTimer);
  clearTimeout(retryTimer);
  connection?.disconnect();
  connection = null;
  frameOrigin = null;
  currentDrag = null;
}

function failed(message, reconnect) {
  dispose();
  if (reconnect && !retried) {
    retried = true;
    retryTimer = setTimeout(connect, 450);
    return;
  }
  board.classList.remove("ready");
  board.removeAttribute("src");
  reason.textContent = message;
  recovery.hidden = false;
  statusPage.hidden = false;
}

function nativeError(detail) {
  if (/not found|not registered|not installed/i.test(detail)) return "Chrome 找不到本机连接器，请安装后重试。";
  if (/forbidden/i.test(detail)) return "连接器未授权此扩展，请核对扩展 ID 并重新安装连接器。";
  if (/failed to start/i.test(detail)) return "连接器启动失败，请核对 Node 和仓库的安装路径。";
  return "本机连接器已断开，请检查安装位置后重试。";
}

// connectNative is long-lived. Serialize request/reply pairs on this port.
function openBasket(port, id) {
  return new Promise((resolve, reject) => {
    const finish = (error, reply) => {
      clearTimeout(timer);
      port.onMessage.removeListener(receive);
      port.onDisconnect.removeListener(disconnected);
      if (error) reject(error); else resolve(reply);
    };
    const receive = reply => finish(null, reply);
    const disconnected = () => finish(new Error(nativeError(chrome.runtime.lastError?.message || "")));
    const timer = setTimeout(() => finish(new Error("后台服务启动超时，请检查服务日志后重试。")), 40000);
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(disconnected);
    try { port.postMessage(id ? { cmd: "open", referenceSessionId: id } : { cmd: "open" }); }
    catch (error) { finish(error); }
  });
}

async function connect() {
  dispose();
  const current = generation;
  statusPage.hidden = board.classList.contains("ready");
  if (!statusPage.hidden) {
    reason.textContent = "正在连接本机素材库…";
    recovery.hidden = true;
  }
  try {
    const port = chrome.runtime.connectNative(host);
    connection = port;
    port.onDisconnect.addListener(() => {
      const message = nativeError(chrome.runtime.lastError?.message || "");
      if (generation === current) failed(message, Boolean(frameOrigin));
    });
    // Two Chrome windows opening for the first time must get the same basket.
    await navigator.locks.request("boardflow-reference-basket", async () => {
      if (generation !== current) return;
      const stored = (await chrome.storage.local.get(sessionKey))[sessionKey];
      let reply = await openBasket(port, stored);
      if (stored && reply.code === "session_expired") reply = await openBasket(port);
      if (reply.error) throw new Error(reply.error);
      const url = new URL(reply.url);
      if (url.origin !== `http://127.0.0.1:${reply.port}` || url.pathname !== "/" || url.username || url.password
        || !/^[a-f0-9]{32}$/.test(reply.referenceSessionId) || url.searchParams.get("ref") !== reply.referenceSessionId) {
        throw new Error("连接器返回的看板地址无效。");
      }
      if (generation !== current) return;
      if (stored !== reply.referenceSessionId) await chrome.storage.local.set({ [sessionKey]: reply.referenceSessionId });
      if (generation !== current) return;
      frameOrigin = url.origin;
      url.searchParams.set("embed", "sidepanel");
      // A blocked iframe fires load too. Wait for an authenticated API read inside the board.
      frameTimer = setTimeout(() => failed("看板未响应。若刚从旧版升级，请重启旧后台服务后重试。", true), 20000);
      // On native-port recovery the old iframe can reauthenticate at the same URL.
      // Its next successful poll confirms recovery without replacing the visible board.
      if (!board.classList.contains("ready") || board.src !== url.href) board.src = url.href;
    });
  } catch (error) {
    if (generation === current) failed(error.message || "后台服务启动失败。", false);
  }
}
window.addEventListener("message", event => {
  if (!frameOrigin || event.origin !== frameOrigin || event.source !== board.contentWindow) return;
  if (event.data?.kind === "boardflow:drag") {
    const { id, asset } = event.data;
    if (typeof asset?.url === "string" && asset.url.startsWith(frameOrigin + "/originals/")) {
      currentDrag = { id, asset };
    }
    return;
  }
  if (event.data === "boardflow:ready") {
    clearTimeout(frameTimer);
    retried = false;
    board.classList.add("ready");
    statusPage.hidden = true;
  } else if (event.data === "boardflow:offline") {
    failed("与看板服务的连接已中断。", true);
  }
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "boardflow:describe" && sender.id === chrome.runtime.id &&
      !sender.tab && currentDrag && message.id === currentDrag.id) respond(currentDrag.asset);
});

let accessRevision = 0;
async function refreshDropAccess() {
  const revision = ++accessRevision;
  let enabled = false;
  try {
    if (await chrome.permissions.contains(dropAccess)) {
      enabled = (await chrome.runtime.sendMessage({ type: "boardflow:enable" }))?.enabled;
    }
  } finally {
    if (revision === accessRevision) allowDrop.hidden = Boolean(enabled);
  }
}
function updateDropButton() {
  refreshDropAccess().catch(() => { allowDrop.title = "点此重试"; });
}
allowDrop.addEventListener("click", async () => {
  try {
    if (await chrome.permissions.request(dropAccess)) updateDropButton();
  } catch { allowDrop.title = "点此重试"; }
});
chrome.permissions.onAdded.addListener(updateDropButton);
chrome.permissions.onRemoved.addListener(updateDropButton);
updateDropButton();
document.querySelector("#retry").addEventListener("click", () => { retried = false; void connect(); });
copy.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText("npm run install-connector"); copy.textContent = "已复制"; }
  catch { reason.textContent = "请选择并复制安装命令。"; }
});
toggle.addEventListener("change", () => chrome.storage.local.set({ panelHidden: !toggle.checked }));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.panelHidden) toggle.checked = !changes.panelHidden.newValue;
});
chrome.storage.local.get("panelHidden").then(({ panelHidden }) => { toggle.checked = !panelHidden; });
window.addEventListener("pagehide", dispose);
void connect();
