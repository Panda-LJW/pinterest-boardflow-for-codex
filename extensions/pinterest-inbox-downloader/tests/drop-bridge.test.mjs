import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const load = name => readFile(new URL("../" + name, import.meta.url), "utf8");
const [worker, bridge, manifest] = await Promise.all([load("drop-background.js"), load("drop-bridge.js"), load("manifest.json").then(JSON.parse)]);
const access = manifest.optional_host_permissions;
const marker = "application/x-boardflow-asset";
const id = "12345678-1234-4321-9876-1234567890ab";
const name = "参考 #1.PNG";
const path = "/originals/" + "a".repeat(24) + "/" + "B".repeat(43) + "/" + encodeURIComponent(name);
const asset = { name, type: "image/png", url: "http://127.0.0.1:4567" + path };
const sender = { tab: { id: 7 }, url: "https://example.org/" };
const panel = { url: "chrome-extension://test/sidepanel.html" };

function channel() {
  const listeners = new Set();
  return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    fire: (...args) => [...listeners].map(fn => fn(...args)) };
}

function background({ granted = true, describe = () => asset, fetchFile = () => new Blob(["image"]) } = {}) {
  const registrations = [], injections = [], detached = [], requests = [], descriptions = [];
  const permissions = {
    onAdded: channel(), onRemoved: channel(), contains: async ({ origins }) => {
      assert.deepEqual(origins, access);
      return granted;
    }
  };
  const runtime = {
    getURL: name => "chrome-extension://test/" + name, getManifest: () => manifest,
    onInstalled: channel(), onStartup: channel(), onMessage: channel(),
    sendMessage: async message => { descriptions.push(message.id); return describe(message.id); }
  };
  const scripting = {
    getRegisteredContentScripts: async () => [...registrations],
    registerContentScripts: async scripts => registrations.push(...scripts),
    unregisterContentScripts: async () => { registrations.length = 0; },
    executeScript: async options => { injections.push(options); if (options.target.tabId === 8) throw Error("restricted tab"); }
  };
  runInNewContext(worker, { URL, AbortSignal, btoa, Uint8Array, clearTimeout,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    chrome: { runtime, permissions, scripting, tabs: {
      query: async () => [{ id: 7 }, { id: 8 }], sendMessage: async (tab, msg) => detached.push([tab, msg.type])
    } },
    fetch: async (url, opts) => {
      requests.push([url, opts]);
      const blob = await fetchFile();
      return { ok: true, headers: new Headers({ "Content-Type": asset.type }), blob: async () => blob };
    }
  });
  return { requests, descriptions, registrations, injections, detached, runtime,
    async grant(value) {
      granted = value;
      await Promise.all((value ? permissions.onAdded : permissions.onRemoved).fire());
    },
    message: (msg, source = sender) => new Promise(resolve => {
      const [wait] = runtime.onMessage.fire(msg, source, resolve);
      if (!wait) resolve(undefined);
    })
  };
}

class Transfer {
  files = [];
  items = { add: file => this.files.push(file) };
  get types() { return this.files.length ? ["Files"] : []; }
}
class PageEvent {
  constructor(type, options) { this.type = type; Object.assign(this, options); }
  defaultPrevented = false;
  preventDefault() { this.defaultPrevented = true; }
}

function page(background, { acceptDrop = true, acceptPaste = false, edit = true } = {}) {
  const messages = [], deliveries = [], hints = [];
  const listeners = new Map(), onMessage = channel();
  const target = {
    closest: () => null,
    dispatchEvent(event) {
      deliveries.push([this, event]);
      if (event.type === "drop" && acceptDrop) event.preventDefault();
      return !event.defaultPrevented;
    }
  };
  const editor = {
    isConnected: true, closest() { return this; }, getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 20, bottom: 20 }),
    dispatchEvent(event) {
      deliveries.push([this, event]);
      if (acceptPaste) event.preventDefault();
      return !event.defaultPrevented;
    }
  };
  const document = {
    documentElement: { append: hint => hints.push(hint) },
    activeElement: edit ? editor : null,
    elementFromPoint: () => target, querySelectorAll: () => edit ? [editor] : [],
    createElement: () => ({ style: {}, setAttribute() {}, remove() {} })
  };
  const context = {
    document, location: { protocol: "https:" }, DataTransfer: Transfer,
    File, DragEvent: PageEvent, ClipboardEvent: PageEvent, AbortController, atob,
    chrome: { runtime: { id: "test", onMessage, sendMessage: msg => {
      messages.push(msg);
      return background.message(msg);
    } } },
    setTimeout() {}, window: { addEventListener(type, fn, options) {
      assert.equal(options.capture, true);
      assert.ok(!listeners.has(type), "backfill must not duplicate listeners");
      listeners.set(type, fn);
      options.signal.addEventListener("abort", () => listeners.delete(type));
    } }
  };
  runInNewContext(bridge, context);
  return { messages, deliveries, hints, listeners, editor, document, target,
    reinject: () => runInNewContext(bridge, context),
    disable: () => onMessage.fire({ type: "boardflow:disable" }),
    fire(type, { types = [marker, "application/x-boardflow-drag-" + id], isTrusted = true,
      raw = JSON.stringify(asset), relatedTarget = null } = {}) {
      const event = new PageEvent(type, {
        isTrusted, relatedTarget, clientX: 15, clientY: 32,
        stopImmediatePropagation() { this.stopped = true; },
        dataTransfer: { types, getData(format) {
          assert.equal(format, marker);
          assert.equal(type, "drop", "the protected drag store must never be read on hover");
          return raw;
        } }
      });
      listeners.get(type)?.(event);
      return event;
    }
  };
}

test("registers granted HTTP(S) access once, backfills all frames and detaches on revocation", async () => {
  const bg = background({ granted: false });
  await Promise.all(bg.runtime.onStartup.fire());
  assert.equal(bg.registrations.length, 0);
  assert.equal(bg.injections.length, 0);
  await Promise.all([bg.grant(true), bg.message({ type: "boardflow:enable" }, panel)]);
  assert.deepEqual(JSON.parse(JSON.stringify(bg.registrations)), [{
    id: "boardflow-drop", matches: access, js: ["drop-bridge.js"], allFrames: true, runAt: "document_start"
  }]);
  assert.deepEqual(bg.injections.map(o => [o.target.tabId, o.target.allFrames, o.injectImmediately]), [[7,true,true],[8,true,true]]);
  await bg.grant(false);
  assert.equal(bg.registrations.length, 0);
  assert.equal(bg.detached.length, 2);
  assert.ok((await bg.message({ type: "boardflow:hover", id })).error);
  assert.equal(bg.requests.length, 0);
  await bg.grant(true);
  assert.equal(bg.registrations.length, 1);
  assert.equal(bg.injections.length, 4);
});

test("worker fetches only the signed loopback original described by the side panel, without redirects or cookies", async () => {
  for (const url of [
    "https://127.0.0.1:4567" + path, "http://localhost:4567" + path, "http://127.0.0.1" + path,
    "http://127.0.0.1.example.org:4567" + path, "http://user@127.0.0.1:4567" + path,
    "http://127.0.0.1:4567@evil.test" + path, asset.url.replace("/originals/", "/api/"),
    asset.url.replace("/originals/", "/originals/../api/"), asset.url + "?x=1", asset.url + "#fragment"
  ]) {
    const bg = background({ describe: () => ({ ...asset, url }) });
    assert.ok((await bg.message({ type: "boardflow:hover", id })).error, url);
    assert.equal(bg.requests.length, 0);
  }
  const bg = background();
  assert.ok((await bg.message({ type: "boardflow:read", id, asset: { ...asset, url: "https://evil.test/" }, offset: 0 })).error);
  assert.ok(bg.requests.every(([url, opts]) => url === asset.url && opts.redirect === "error" && opts.credentials === "omit"));
});

test("ordinary file, link, selection, internal and untrusted drags pass untouched, including after duplicate injection", async () => {
  const bg = background(), p = page(bg);
  p.reinject();
  for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
    for (const data of [{ types: ["Files"] }, { types: ["text/plain"] }, { types: ["text/uri-list", "text/html"] }, { isTrusted: false }]) {
      const e = p.fire(type, data);
      assert.ok(!e.stopped && !e.defaultPrevented);
      assert.equal(e.dataTransfer.dropEffect, undefined);
    }
  }
  p.disable();
  assert.ok(!p.fire("drop").stopped);
  assert.equal(p.messages.length + p.deliveries.length + p.hints.length, 0);
  p.reinject();
  assert.equal(p.listeners.size, 5);
});

test("protected hover, delayed overlay and multi-chunk drop preserve the original name, MIME and every byte", async () => {
  const bytes = Buffer.alloc(1024 * 1024 + 17);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  let resume;
  const blob = new Blob([bytes]);
  const bg = background({ fetchFile: () => new Promise(resolve => { resume = () => resolve(blob); }) });
  const p = page(bg);
  p.fire("dragenter");
  assert.equal(p.fire("dragover").defaultPrevented, true);
  await setImmediate();
  assert.equal(bg.requests.length, 1);
  assert.deepEqual(p.deliveries.map(([, e]) => e.type), ["dragenter", "dragover"]);
  const placeholder = p.deliveries[0][1].dataTransfer;
  assert.deepEqual(placeholder.types, ["Files"]);
  assert.deepEqual(placeholder.files.map(f => [f.name, f.type, f.size]), [[name, asset.type, 0]]);
  p.fire("dragenter");
  p.fire("dragleave", { relatedTarget: p.target });
  const drop = p.fire("drop");
  assert.ok(drop.defaultPrevented && drop.stopped);
  const overlay = { ...p.target };
  p.document.elementFromPoint = () => overlay;
  resume();
  await waitFor(() => p.deliveries.some(([, e]) => e.type === "drop"));
  const [el, event] = p.deliveries.at(-1);
  assert.equal(el, overlay);
  assert.equal(event.clientX, 15);
  const [file] = event.dataTransfer.files;
  assert.deepEqual([file.name, file.type, file.size], [name, asset.type, bytes.length]);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  assert.equal(p.messages.filter(m => m.type === "boardflow:read").length, 2);
  assert.equal(bg.requests.length, 1);
  assert.equal(p.hints.length, 0);
});

async function waitFor(check) {
  const end = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < end, "timed out waiting for a browser event");
    await setImmediate();
  }
}

test("leaving between children keeps the overlay, exiting the window dismisses it and never delivers bytes", async () => {
  const p = page(background());
  p.fire("dragenter");
  await setImmediate();
  p.fire("dragenter");
  p.fire("dragleave", { relatedTarget: p.target });
  p.fire("dragleave");
  assert.deepEqual(p.deliveries.map(([, e]) => e.type), ["dragenter", "dragleave"]);
  assert.equal(p.messages.length, 1);
  p.fire("dragenter");
  p.fire("dragleave");
  await setImmediate();
  assert.equal(p.deliveries.length, 2, "an async hover must not reopen the overlay after exit");
});

test("unhandled drop pastes once into the recent editor or shows the copy hint", async () => {
  for (const acceptPaste of [true, false]) {
    const p = page(background(), { acceptDrop: false, acceptPaste });
    p.listeners.get("focusin")({ target: p.editor });
    p.document.activeElement = null;
    p.document.querySelectorAll = () => [];
    p.fire("dragenter");
    p.fire("drop");
    await waitFor(() => p.deliveries.some(([, e]) => e.type === "paste"));
    const [el, paste] = p.deliveries.at(-1);
    assert.equal(el, p.editor);
    assert.equal(await paste.clipboardData.files[0].text(), "image");
    assert.equal(p.hints.length, acceptPaste ? 0 : 1);
  }
});

test("malformed drop or unavailable original dismisses the overlay and shows the copy hint", async () => {
  for (const raw of ["invalid JSON", JSON.stringify(asset)]) {
    const p = page(background({ fetchFile: async () => { throw Error("offline"); } }));
    p.fire("dragenter");
    await setImmediate();
    p.fire("drop", { raw });
    await waitFor(() => p.hints.length);
    assert.deepEqual(p.deliveries.map(([, e]) => e.type), ["dragenter", "dragleave"]);
    assert.match(p.hints[0].textContent, /复制.*粘贴/);
  }
});
