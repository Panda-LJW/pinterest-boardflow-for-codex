import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../sidepanel.js", import.meta.url), "utf8");
const origin = "http://127.0.0.1:34567";
const id = "a".repeat(32);
function event() {
  const listeners = new Set();
  return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    fire: (...args) => { for (const fn of [...listeners]) fn(...args); } };
}
function panel(store = {}, respond = () => ({ url: origin + "/?ref=" + id, referenceSessionId: id, port: 34567 }), grant = true) {
  const elements = new Map(), events = new Map(), timers = new Map();
  const calls = [], ports = [];
  const origins = ["http://*/*", "https://*/*"];
  let granted = false, requests = 0;
  const permissions = {
    contains: async () => granted,
    request: async access => {
      assert.deepEqual(Array.from(access.origins), origins);
      requests++;
      granted = grant;
      if (grant) permissions.onAdded.fire();
      return grant;
    },
    onAdded: event(), onRemoved: event()
  };
  const runtime = {
    id: "extension-id", onMessage: event(), getManifest: () => ({ optional_host_permissions: origins }),
    sendMessage: async () => ({ enabled: granted }),
    connectNative(name) {
      assert.equal(name, "com.boardflow.connector");
      const port = { onMessage: event(), onDisconnect: event(), disconnect() {},
        postMessage(message) {
          calls.push(JSON.parse(JSON.stringify(message)));
          queueMicrotask(() => {
            const reply = respond(message);
            if (reply) port.onMessage.fire(reply);
            else {
              runtime.lastError = { message: "Specified native messaging host not found." };
              port.onDisconnect.fire();
              runtime.lastError = null;
            }
          });
        }
      };
      ports.push(port);
      return port;
    }
  };
  function get(selector) {
    if (!elements.has(selector)) {
      const classes = new Set();
      elements.set(selector, { hidden: false, contentWindow: {}, classList: { add: c => classes.add(c),
        remove: c => classes.delete(c), contains: c => classes.has(c) }, removeAttribute() {},
        addEventListener(type, fn) { this[type] = fn; } });
    }
    return elements.get(selector);
  }
  runInNewContext(source, {
    URL, chrome: { runtime, permissions, storage: { local: { get: async key => ({ [key]: store[key] }), set: async value => Object.assign(store, value) }, onChanged: event() } },
    navigator: { locks: { request: async (_name, fn) => fn() } },
    setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; }, clearTimeout: key => timers.delete(key),
    document: { querySelector: get }, window: { addEventListener: (type, fn) => events.set(type, fn) }
  });
  return { get, calls, store, timers, ports, events, runtime, requests: () => requests,
    revoke() { granted = false; permissions.onRemoved.fire(); }, notify(data, overrides = {}) {
    events.get("message")({ data, origin, source: get("#board").contentWindow, ...overrides });
  } };
}

test("the permission button requests access only on click and updates live on grant, denial and revocation", async () => {
  for (const grant of [false, true]) {
    const p = panel({}, undefined, grant);
    await setImmediate();
    const button = p.get("#allowDrop");
    assert.equal(button.hidden, false);
    assert.equal(p.requests(), 0);
    await button.click();
    await setImmediate();
    assert.equal(p.requests(), 1);
    assert.equal(button.hidden, grant);
    p.revoke();
    await setImmediate();
    assert.equal(button.hidden, false);
    assert.equal(p.ports.length, 1);
  }
});

test("only the connected board can describe its original, and only to the extension worker", async () => {
  const p = panel();
  await setImmediate();
  const asset = { url: origin + "/originals/image", name: "原图.png", type: "image/png" };
  const drag = { kind: "boardflow:drag", id: "drag-1", asset };
  const worker = { id: p.runtime.id };
  function describe(sender = worker, id = drag.id) {
    let received;
    p.runtime.onMessage.fire({ type: "boardflow:describe", id }, sender, value => { received = value; });
    return received;
  }
  p.notify(drag, { source: {} });
  p.notify(drag, { origin: "https://example.com" });
  p.notify({ ...drag, asset: { ...asset, url: origin + "/api/inbox" } });
  assert.equal(describe(), undefined);
  p.notify(drag);
  assert.equal(describe({ ...worker, tab: { id: 7 } }), undefined);
  assert.equal(describe(worker, "another-drag"), undefined);
  assert.equal(describe(), asset);
});

test("a missing native host shows the install command and Retry", async () => {
  const p = panel({}, () => null);
  await setImmediate();
  assert.equal(p.get("#recovery").hidden, false);
  assert.match(p.get("#reason").textContent, /找不到本机连接器/);
  assert.match(await readFile(new URL("../sidepanel.html", import.meta.url), "utf8"), /npm run install-connector/);
  p.get("#retry").click();
  await setImmediate();
  assert.equal(p.ports.length, 2);
});

test("each side panel restores the saved basket and waits for its own authenticated frame", async () => {
  const store = {};
  const first = panel(store);
  await setImmediate();
  assert.deepEqual(first.calls, [{ cmd: "open" }]);
  assert.equal(store.referenceSessionId, id);
  const next = panel(store);
  await setImmediate();
  assert.deepEqual(next.calls, [{ cmd: "open", referenceSessionId: id }]);
  assert.equal(next.get("#board").src, origin + "/?ref=" + id + "&embed=sidepanel");
  next.notify("boardflow:ready", { origin: "https://example.org" });
  next.notify("boardflow:ready", { source: {} });
  assert.equal(next.get("#board").classList.contains("ready"), false);
  next.notify("boardflow:ready");
  assert.equal(next.get("#board").classList.contains("ready"), true);
  assert.equal(next.timers.size, 0);
});

test("a broken board reconnects once with the same basket, then offers a manual retry", async () => {
  const p = panel();
  await setImmediate();
  p.notify("boardflow:ready");
  p.notify("boardflow:offline");
  const retry = [...p.timers].find(([, ms]) => ms === 450)[0];
  retry();
  await setImmediate();
  assert.deepEqual(p.calls, [{ cmd: "open" }, { cmd: "open", referenceSessionId: id }]);
  p.notify("boardflow:offline");
  assert.equal(p.get("#recovery").hidden, false);
  assert.equal(p.timers.size, 0);
});

test("an expired basket is replaced but a transient startup error preserves it", async () => {
  const store = { referenceSessionId: "b".repeat(32) };
  const failed = panel(store, () => ({ error: "后台服务启动失败" }));
  await setImmediate();
  assert.equal(failed.calls.length, 1);
  assert.equal(failed.get("#reason").textContent, "后台服务启动失败");
  assert.equal(store.referenceSessionId, "b".repeat(32));
  const recovered = panel(store, msg => msg.referenceSessionId ? { code: "session_expired", error: "失效" }
    : { url: origin + "/?ref=" + id, referenceSessionId: id, port: 34567 });
  await setImmediate();
  assert.equal(recovered.calls.length, 2);
  assert.equal(store.referenceSessionId, id);
});
