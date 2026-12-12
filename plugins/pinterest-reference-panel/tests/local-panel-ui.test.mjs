import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../assets/local-panel.js", import.meta.url), "utf8");

// Only the DOM surface used at startup; browser checks cover the rendered cards.
function node() {
  const listeners = new Map();
  const attrs = new Map();
  return {
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    fire(type, event = {}) { for (const fn of listeners.get(type) ?? []) fn({ currentTarget: this, ...event }); },
    setAttribute(key, value) { attrs.set(key, value); },
    getAttribute(key) { return attrs.get(key) ?? null; },
    append() {}, replaceChildren() {}, querySelectorAll() { return []; }
  };
}

function createHarness(fetch, localStorage, sidepanelParent = "", IntersectionObserver, sentinel) {
  const nodes = new Map();
  const timers = new Map();
  let timerId = 0;
  const context = {
    fetch, localStorage, IntersectionObserver, AbortController, Headers, URL, URLSearchParams, Error, crypto,
    setTimeout(callback, delay) {
      const id = ++timerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    document: {
      ...node(), documentElement: { dataset: { sidepanelParent } },
      querySelector(selector) {
        if (!nodes.has(selector)) nodes.set(selector, node());
        if (selector === "#loadMoreButton") nodes.get(selector).parentElement = sentinel;
        return nodes.get(selector);
      },
      createElement: node
    },
    window: { location: { origin: "http://127.0.0.1:4567" }, parent: { postMessage() {} }, addEventListener() {} }
  };
  // Keep request, paging, refresh, and toast behavior intact; isolate layout work.
  runInNewContext(`${source}\nrenderContent = () => {}; updateChrome = () => {}; renderSelection = () => {}; updateSelectionStatus = () => {}; renderDeleteStack = () => {};
    openPreview = asset => { state.previewAsset = asset; updatePreviewControls(); };
    globalThis.panel = { pinOriginal, writeOriginalDrag, api, loadPage, refreshNow, pollStatus, thumbnailUrl, readingPosition, navigatePreview,
      gridReadingPosition, syncPinNumbers, samePinSource, applySelection, mutateSelection, copyAsset, copySelection, state };`, context);
  return { ...context.panel, nodes, timers, document: context.document, window: context.window };
}

for (const expectBlob of [false, true]) {
  test(`request timeout remains active until the ${expectBlob ? "image" : "JSON"} body finishes`, async () => {
    let finishBody;
    const harness = createHarness(async (_path, { signal }) => {
      const body = new Promise((resolve, reject) => {
        finishBody = resolve;
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
      return { ok: true, json: () => body, blob: () => body };
    });
    const pending = harness.api("/api/test", { expectBlob, timeoutMs: 25 });
    // Observe rejection before manually advancing the request timer.
    const outcome = pending.then((value) => ({ value }), (error) => ({ error }));
    try {
      await setImmediate();
      const timeout = [...harness.timers.values()].find((timer) => timer.delay === 25);
      assert.ok(timeout, "receiving headers must not clear the body deadline");
      timeout.callback();
      assert.equal((await outcome).error?.message, "本地服务响应超时");
      assert.equal(harness.timers.size, 0);
    } finally {
      finishBody({});
      await outcome;
    }
  });
}

test("a completed response releases its request timeout", async () => {
  const harness = createHarness(async () => ({ ok: true, json: async () => ({ ready: true }) }));
  assert.deepEqual(await harness.api("/api/test"), { ready: true });
  assert.equal(harness.timers.size, 0);
});

const emptyPage = {
  version: 1, assets: [], boards: [], total: 0, libraryTotal: 0,
  nextCursor: null, watcherStatus: "watching"
};

function libraryHarness(embedded = false) {
  const library = {
    version: 1, ids: Array.from({ length: 130 }, (_, i) => String(i)), reads: [],
    fetch: async path => {
      const { version, ids } = library;
      const summary = { version, unchanged: false, watcherStatus: "watching" };
      if (!path.startsWith("/api/inbox?")) return Response.json(summary);
      const params = new URL(path, "http://localhost").searchParams;
      const offset = Number(params.get("cursor"));
      library.reads.push(params);
      const assets = ids.slice(offset, offset + 30).map(id => ({ id, updatedAt: "same", size: 3 }));
      await library.onPage?.(offset);
      return Response.json({ page: { ...emptyPage, version, assets, total: ids.length, libraryTotal: ids.length,
        nextCursor: offset + 30 < ids.length ? String(offset + 30) : null } });
    }
  };
  return Object.assign(createHarness(library.fetch, undefined, embedded ? "chrome-extension://test" : ""), { library });
}

for (const trigger of ["pollStatus", "refreshNow", "loadPage"]) {
  test(trigger + " keeps loaded pages together after insertion and resets on intentional searches", async () => {
    const h = libraryHarness(true);
    await h.loadPage({ reset: true });
    await h.loadPage();
    await h.loadPage();
    h.library.version++;
    h.library.ids.unshift("fresh");
    await h[trigger]();
    assert.deepEqual(Array.from(h.state.assets, a => a.id), h.library.ids.slice(0, 90));
    assert.equal(h.state.nextCursor, "90");
    assert.ok(h.library.reads.every(p => p.get("drag") === "1"));
    h.state.query = "other";
    await h.loadPage({ reset: true });
    assert.equal(h.state.assets.length, 30);
    assert.equal(h.library.reads.at(-1).get("q"), "other");
  });
}

test("an intersecting page boundary loads once without an extra layout read", async () => {
  let notify;
  class Observer {
    constructor(callback, options) {
      if (options.rootMargin.includes("150%")) notify = callback;
    }
  }
  const sentinel = { getBoundingClientRect: () => assert.fail("the observer already supplied the boundary") };
  const cursors = [];
  const h = createHarness(async path => {
    const cursor = new URL(path, "http://localhost").searchParams.get("cursor");
    cursors.push(cursor);
    return Response.json({ page: { ...emptyPage, nextCursor: cursor ? null : "30" } });
  }, undefined, "", Observer, sentinel);
  h.window.innerHeight = 800;
  await h.loadPage({ reset: true });
  const edge = { isIntersecting: true, boundingClientRect: { top: 2000 } };
  notify([edge, { isIntersecting: false }]);
  assert.deepEqual(cursors, [null]);
  notify([edge]);
  notify([edge]);
  await setImmediate();
  notify([edge]);
  assert.deepEqual(cursors, [null, "30"]);
});

test("a bottom notification during search debounce cannot use the previous cursor", async () => {
  const h = libraryHarness();
  await h.loadPage({ reset: true });
  const input = h.nodes.get("#searchInput");
  input.value = "new query";
  input.fire("input");
  await h.loadPage();
  assert.equal(h.library.reads.length, 1);
  assert.equal(h.state.assets.length, 30);
  h.library.ids = ["new"];
  h.timers.get(h.state.searchTimer).callback();
  await setImmediate();
  assert.equal(h.library.reads.length, 2);
  assert.equal(h.library.reads.at(-1).has("cursor"), false);
  await h.loadPage();
  assert.equal(h.library.reads.length, 2, "a late notification at the end must not append page one");
  assert.deepEqual(Array.from(h.state.assets, item => item.id), ["new"]);
});

test("preview stays navigable when a new batch shifts the last visible pin into the next page", async () => {
  for (const count of [1, 30, 42]) {
    const h = libraryHarness(true);
    await h.loadPage({ reset: true });
    h.nodes.get("#previewDialog").open = true;
    h.state.previewAsset = h.state.assets.at(-1);
    h.library.ids.unshift(...Array.from({ length: count }, (_, i) => "new-" + i));
    h.library.version++;
    await h.navigatePreview(1);
    assert.equal(h.state.previewAsset.id, "30");
    assert.equal(h.nodes.get("#previewPosition").textContent, (31 + count) + " / " + (130 + count));
  }
});

test("the preview and drag source reconnect to the same file even if the restarted index uses the same version", async () => {
  const renewed = "r".repeat(32);
  const asset = { id: "asset", updatedAt: "same", size: 1 };
  const h = createHarness(async (path, options) => {
    if (path.startsWith("/?ref=")) return new Response(`<meta name="pinterest-panel-token" content="${renewed}">`);
    if (options.headers.get("X-Pinterest-Panel-Token") !== renewed) return new Response(null, { status: 401 });
    if (path.startsWith("/api/status")) return Response.json({ unchanged: true, version: 1 });
    return Response.json({ page: { ...emptyPage, assets: [{ ...asset, original: { url: "/originals/new" } }] } });
  }, undefined, "chrome-extension://test");
  h.state.version = 1;
  h.state.previewAsset = { ...asset };
  h.nodes.get("#previewDialog").open = true;
  const image = h.nodes.get("#previewImage");
  image.src = "/originals/old";
  let staged;
  h.window.parent.postMessage = message => { if (message.kind === "boardflow:drag") staged = message.asset; };
  await h.pollStatus();
  assert.equal(image.src, "/originals/new");
  image.onpointerdown({ button: 0 });
  assert.equal(staged.url, h.window.location.origin + image.src);
  h.state.version = null;
  asset.size++;
  image.src = "/originals/previous";
  await h.loadPage({ reset: true });
  assert.equal(image.src, "/originals/previous", "do not silently replace the preview with a modified file");
  assert.equal(h.nodes.get("#previewDelete").disabled, true);
  assert.equal(h.nodes.get("#previewCopy").disabled, true);
  assert.equal(image.onpointerdown, null);
  let prevented = false;
  image.ondragstart({ preventDefault: () => { prevented = true; } });
  assert.ok(prevented, "an old preview must not drag a replaced original");
});

test("a new side-panel signature invalidates the card even with identical visible metadata", () => {
  const h = libraryHarness(true);
  const asset = { id: "same", size: 23, updatedAt: "same", width: 320, height: 240, original: { url: "/a" } };
  assert.ok(h.samePinSource(asset, { ...asset, original: { url: "/a" } }));
  assert.ok(!h.samePinSource(asset, { ...asset, original: { url: "/b" } }));
  assert.ok(!h.samePinSource(asset, { ...asset, height: 220 }));
});

test("an old first page arriving after a server restart cannot restore an expired drag link", async () => {
  const renewed = "n".repeat(32);
  const page = url => ({ ...emptyPage, assets: [{ id: "a", original: { url } }], total: 1 });
  let finishOld, inboxReads = 0;
  const h = createHarness(async (path, options) => {
    if (path.startsWith("/?ref=")) return new Response(`<meta name="pinterest-panel-token" content="${renewed}">`);
    if (path.startsWith("/api/inbox")) {
      inboxReads++;
      if (inboxReads === 1) return { ok: true, json: () => new Promise(resolve => {
        finishOld = () => resolve({ page: page("/old") });
      }) };
      return Response.json({ page: page("/new") });
    }
    if (options.headers.get("X-Pinterest-Panel-Token") !== renewed) return new Response(null, { status: 401 });
    return Response.json({ unchanged: true, version: 1 });
  }, undefined, "chrome-extension://test");
  h.state.version = 1;
  const pending = h.loadPage({ reset: true });
  await setImmediate();
  await h.pollStatus();
  assert.equal(h.state.version, null);
  finishOld();
  await pending;
  assert.equal(inboxReads, 2);
  assert.equal(h.state.assets[0].original.url, "/new");
  assert.equal(h.state.pageLoading, false);
});

test("a file that disappears from the loaded range disarms only the affected delete picks and stale preview", async () => {
  const h = libraryHarness();
  await h.loadPage({ reset: true });
  h.state.deletePicks = [h.state.assets[0], h.state.assets[2], h.state.assets[3]];
  h.state.previewAsset = h.state.assets[0];
  h.state.bulkArmed = true;
  h.state.trashArmedId = h.state.previewAsset.id;
  h.library.ids.push(h.library.ids.shift());
  h.library.version++;
  await h.pollStatus();
  assert.ok(h.state.previewStale);
  assert.equal(h.state.trashArmedId, null);
  assert.equal(h.state.bulkArmed, false);
  assert.deepEqual(Array.from(h.state.deletePicks, item => item.id), ["2", "3"]);
  assert.equal(h.nodes.get("#previewDelete").disabled, true);
});

test("a replacement at the same path cancels its pick before a pending deletion can be confirmed", async () => {
  let asset = { id: "a", size: 30, updatedAt: "then" };
  const h = createHarness(async () => Response.json({ page: {
    ...emptyPage, total: 1, assets: [asset], version: asset.size
  } }));
  await h.loadPage({ reset: true });
  h.state.deletePicks = [h.state.assets[0]];
  h.state.bulkArmed = true;
  await h.loadPage({ reset: true });
  assert.equal(h.state.bulkArmed, true, "unchanged pins keep their confirmation");
  asset = { ...asset, size: 39, updatedAt: "now" };
  await h.loadPage({ reset: true });
  assert.equal(h.state.deletePicks.length, 0);
  assert.equal(h.state.bulkArmed, false);
});

test("a filtered-out tray preview cannot act on a changed or reselected file", async () => {
  for (const replacement of [{ status: "changed" }, { status: "ready", size: 39 }]) {
    const requests = [];
    const h = createHarness(async path => { requests.push(path); return Response.json({}); });
    const entry = { id: "a", size: 30, updatedAt: "then", status: "ready" };
    h.state.previewAsset = entry;
    h.state.selection = { revision: 1, entries: [entry] };
    h.applySelection({ revision: 2, entries: [{ ...entry, ...replacement }] });
    assert.ok(h.state.previewStale);
    await h.copyAsset(entry);
    h.nodes.get("#previewDelete").fire("click");
    h.nodes.get("#previewDelete").fire("click");
    assert.deepEqual(requests, []);
  }
});

test("an index change partway through a refresh cannot mix pages or collapse the previous view", async () => {
  const h = libraryHarness();
  await h.loadPage({ reset: true });
  await h.loadPage();
  const original = h.state.assets;
  h.library.version++;
  h.library.onPage = offset => { if (offset === 0) h.library.version++; };
  await h.pollStatus();
  assert.equal(h.state.assets, original);
  assert.equal(h.state.version, 1);
  h.library.onPage = undefined;
  await h.pollStatus();
  assert.equal(h.state.assets.length, 60);
  assert.equal(h.state.version, 3);
});

test("a newer search supersedes pending restoration of deeper pages", async () => {
  const h = libraryHarness();
  await h.loadPage({ reset: true });
  await h.loadPage();
  let release;
  h.library.onPage = offset => offset === 30 && new Promise(resolve => { release = resolve; });
  h.library.version++;
  const pending = h.pollStatus();
  await setImmediate();
  assert.equal(typeof release, "function");
  h.state.query = "new";
  h.library.ids = ["new"];
  await h.loadPage({ reset: true });
  release();
  await pending;
  assert.deepEqual(Array.from(h.state.assets, a => a.id), ["new"]);
  assert.equal(h.state.pageLoading, false);
});

test("the anchor is the surviving card closest to the center, except at the very top", () => {
  const h = libraryHarness();
  h.window.innerHeight = 800;
  const cards = [100, 280, 320, 480].map((top, i) => ({
    dataset: { key: String(i) }, getBoundingClientRect: () => ({ top, bottom: top + 160 })
  }));
  assert.equal(h.readingPosition(cards), null);
  h.window.scrollY = 3500;
  assert.equal(h.readingPosition(cards).id, "2");
  assert.equal(h.readingPosition(cards, new Set(["1", "3"])).id, "1");
  assert.equal(h.readingPosition(cards, new Set()), null);
});

test("a deep reading anchor checks neighboring centers in each column, including after a deletion", () => {
  const h = libraryHarness();
  h.window.scrollY = 12458;
  h.window.innerHeight = 700;
  let reads = 0;
  const columns = [0, 39, 77].map((offset, j) => {
    let top = -h.window.scrollY + offset;
    return { children: Array.from({ length: 300 }, (_, i) => {
      const rect = { top, bottom: top + 80 + (i * (j + 5) % 170) };
      top = rect.bottom + 8;
      return { dataset: { key: j + "-" + i }, getBoundingClientRect() { reads++; return rect; } };
    }) };
  });
  const cards = columns.flatMap(column => column.children);
  const keep = new Set(cards.map(card => card.dataset.key));
  h.nodes.get("#content").firstElementChild = { children: columns, cardsById: new Map(cards.map(card => [card.dataset.key, card])) };
  for (let i = 0; i < 9; i++) {
    const expected = h.readingPosition(cards, keep);
    reads = 0;
    assert.deepEqual(h.gridReadingPosition(keep), expected);
    assert.ok(reads < 40, "reading position must not measure every pin");
    keep.delete(expected.id);
  }
  assert.equal(h.gridReadingPosition(new Set()), null);
  h.window.scrollY = 0;
  assert.equal(h.gridReadingPosition(), null);
});

test("only changed numbers repaint on reorder, removal and repeat, with independent delete picks", () => {
  const h = libraryHarness();
  const grid = {
    cardsById: new Map(["a", "b", "c", "d"].map(id => [id, { id }])),
    selectionIds: [], pickIds: [], canSelect: true
  };
  h.nodes.get("#content").firstElementChild = grid;
  h.state.selection = { entries: [] };
  const updated = (ids, field = "selectionIds") => {
    const seen = [];
    h.syncPinNumbers(field, ids.map(id => ({ id })), card => seen.push(card.id));
    return seen.sort();
  };
  assert.deepEqual(updated(["a", "b", "c"]), ["a", "b", "c"]);
  assert.deepEqual(updated(["b", "a", "c"]), ["a", "b"]);
  assert.deepEqual(updated(["b", "a", "c"]), []);
  assert.deepEqual(updated(["b", "c"]), ["a", "c"]);
  assert.deepEqual(updated(["a", "absent"], "pickIds"), ["a"]);
  assert.deepEqual(updated(["b", "c"]), []);
  h.state.selectionError = "unavailable";
  assert.deepEqual(updated(["b", "c"]), ["a", "b", "c", "d"]);
  assert.deepEqual(updated(["b", "c"]), []);
  h.state.selectionError = null;
  assert.deepEqual(updated(["b", "c"]), ["a", "b", "c", "d"]);
  assert.deepEqual(updated([], "pickIds"), ["a"]);
});

test("refresh preserves unchanged thumbnails and releases discarded images after a view change", async () => {
  const h = libraryHarness();
  await h.loadPage({ reset: true });
  h.state.thumbnailUrls.set("4", "blob:retained");
  h.state.thumbnailUrls.set("0", "blob:gone");
  h.library.ids.shift();
  h.library.version++;
  await h.pollStatus();
  await h.refreshNow();
  assert.equal(h.state.thumbnailUrls.get("4"), "blob:retained");
  assert.equal(h.state.thumbnailUrls.has("0"), false);
  h.state.query = "other";
  h.library.ids = ["other"];
  await h.loadPage({ reset: true });
  assert.equal(h.state.thumbnailUrls.size, 0);
});

test("queued thumbnails that scroll out of range wait until the pin returns", async t => {
  const reads = [], release = [];
  let observe;
  class Observer {
    constructor(callback) { observe = callback; }
    unobserve() {}
  }
  const h = createHarness(async path => {
    reads.push(path);
    if (reads.length <= 6) await new Promise(resolve => release.push(resolve));
    return new Response("thumbnail");
  }, undefined, "", Observer);
  t.after(() => { for (const url of h.state.thumbnailUrls.values()) URL.revokeObjectURL(url); });
  const pending = Promise.all(Array.from({ length: 6 }, (_, i) => h.thumbnailUrl(String(i))));
  const target = { ...node(), isConnected: true, closest: () => null, dataset: { assetId: "far", thumbnailState: "waiting" } };
  observe([{ target, isIntersecting: true }]);
  observe([{ target, isIntersecting: false }]);
  for (const done of release) done();
  await pending;
  await setImmediate();
  assert.equal(reads.length, 6);
  assert.equal(target.dataset.thumbnailState, "waiting");
  observe([{ target, isIntersecting: true }]);
  await setImmediate();
  assert.equal(reads.length, 7);
  assert.equal(target.src, h.state.thumbnailUrls.get("far"));
  assert.match(target.src, /^blob:/);
});

test("waiting thumbnails from a previous search never start unnecessary reads", async () => {
  const reads = [], release = [];
  const h = createHarness(async path => {
    if (!path.includes("thumbnails")) return Response.json({ page: emptyPage });
    reads.push(path);
    if (reads.length <= 6) await new Promise(resolve => release.push(resolve));
    return new Response("discarded");
  });
  const pending = Promise.allSettled(Array.from({ length: 12 }, (_, i) => h.thumbnailUrl(String(i))));
  assert.equal(reads.length, 6);
  await h.loadPage({ reset: true });
  for (const done of release) done();
  const result = await pending;
  assert.equal(reads.length, 6);
  assert.ok(result.every(item => item.reason?.message === "thumbnail-generation-changed"));
  assert.equal(h.state.thumbnailRequests.size, 0);
});

test("late thumbnail errors after session renewal cannot fail or evict the new request for the same image", async () => {
  const renewed = "t".repeat(32);
  const finish = [];
  const h = createHarness(async (path, options) => {
    if (path.startsWith("/?ref=")) return new Response('<meta name="pinterest-panel-token" content="' + renewed + '">');
    if (path === "/api/status") return options.headers.get("X-Pinterest-Panel-Token") === renewed
      ? Response.json({ version: 1 }) : new Response(null, { status: 401 });
    return new Promise(resolve => finish.push(message => resolve(Response.json({ error: message }, { status: 503 }))));
  });
  const old = h.thumbnailUrl("asset");
  await h.api("/api/status");
  const replacement = h.thumbnailUrl("asset");
  finish[0]("stale failure");
  await assert.rejects(old, /thumbnail-generation-changed/);
  assert.equal(h.thumbnailUrl("asset"), replacement);
  finish[1]("current failure");
  await assert.rejects(replacement, /current failure/);
  assert.equal(h.state.thumbnailRequests.size, 0);
});

test("an outdated thumbnail cannot populate the cache after replacement", async () => {
  let finish;
  let size = 1;
  const h = createHarness(async path => path.includes("thumbnails")
    ? new Promise(resolve => { finish = () => resolve(new Response("stale")); })
    : Response.json({ page: { ...emptyPage, version: size, assets: [{ id: "x", size }] } }));
  await h.loadPage({ reset: true });
  const pending = h.thumbnailUrl("x");
  size++;
  await h.loadPage({ reset: true });
  finish();
  await assert.rejects(pending, /thumbnail-generation-changed/);
  assert.equal(h.state.thumbnailUrls.size, 0);
});

test("failed repeat copy clears the previous success marker", async () => {
  let fail = false;
  const harness = createHarness(async () => ({ ok: !fail, status: fail ? 503 : 200,
    json: async () => fail ? { error: "未能确认路径已写入剪贴板，请重新复制" } : { status: "copied", assetId: "a" }
  }));
  await harness.copyAsset({ id: "a" }, "path");
  assert.equal(harness.state.copiedAssetId, "a");
  fail = true;
  await harness.copyAsset({ id: "a" }, "path");
  assert.equal(harness.state.copiedAssetId, null);
  assert.equal(harness.state.pendingCopies.size, 0);
  assert.match(harness.nodes.get("#toast").textContent, /未能确认/);
});

test("HTTP 200 without the matching copy confirmation cannot announce success", async () => {
  for (const result of [{}, { status: "copied", assetId: "b" }]) {
    const harness = createHarness(async () => ({ ok: true, json: async () => result }));
    await harness.copyAsset({ id: "a" }, "path");
    assert.equal(harness.state.copiedAssetId, null);
    assert.match(harness.nodes.get("#toast").textContent, /未收到复制确认/);
  }
});

for (const first of ["asset", "selection"]) {
  test(`pending ${first} copy prevents overlapping writes from other copy buttons`, async () => {
    const requests = [];
    let finish;
    const harness = createHarness(async path => {
      requests.push(path);
      return { ok: true, json: () => new Promise(resolve => { finish = resolve; }) };
    });
    harness.state.selection = { revision: 1, entries: [{ id: "a" }, { id: "b" }] };
    harness.state.copiedAssetId = "old";
    const pending = first === "asset" ? harness.copyAsset({ id: "a" }, "path") : harness.copySelection("path");
    await setImmediate();
    assert.equal(harness.state.copiedAssetId, null);
    await harness.copyAsset({ id: "b" }, "path");
    await harness.copySelection("path");
    assert.equal(requests.length, 1);
    finish(first === "asset" ? { status: "copied", assetId: "a" } : { status: "copied", count: 2 });
    await pending;
    assert.equal(harness.state.pendingCopies.size, 0);
    assert.equal(harness.state.copyingSelection, false);
    assert.match(harness.nodes.get("#toast").textContent, /已复制/);
  });
}

test("batch copy requires confirmation of the complete path count", async () => {
  const harness = createHarness(async () => ({ ok: true, json: async () => ({ status: "copied", count: 1 }) }));
  harness.state.selection = { revision: 1, entries: [{ id: "a" }, { id: "b" }] };
  await harness.copySelection("path");
  assert.match(harness.nodes.get("#toast").textContent, /未收到完整复制确认/);
  assert.equal(harness.state.copyingSelection, false);
});

test("refresh preserves the page-read error instead of announcing success", async () => {
  const harness = createHarness(async (path) => {
    if (path === "/api/refresh") return { ok: true, json: async () => ({ version: 1 }) };
    return { ok: false, status: 503, json: async () => ({ error: "素材暂时不可读" }) };
  });
  await harness.refreshNow();
  assert.equal(harness.nodes.get("#toast").textContent, "素材暂时不可读");
  assert.equal(harness.state.offline, true);
  assert.equal(harness.state.refreshing, false);
  assert.equal(harness.state.pageLoading, false);
});

test("refresh announces success after the new page is available", async () => {
  const harness = createHarness(async (path) => ({
    ok: true,
    json: async () => path === "/api/refresh" ? { version: 1 } : { page: emptyPage }
  }));
  await harness.refreshNow();
  assert.equal(harness.nodes.get("#toast").textContent, "Pinterest BoardFlow 已刷新");
  assert.equal(harness.state.offline, false);
  assert.equal(harness.state.refreshing, false);
});

test("a superseded refresh page cannot announce success over the current view", async () => {
  let finishPage;
  const harness = createHarness(async (path) => ({
    ok: true,
    json: () => path === "/api/refresh"
      ? Promise.resolve({ version: 1 })
      : new Promise((resolve) => { finishPage = resolve; })
  }));
  const refresh = harness.refreshNow();
  await setImmediate();
  harness.state.pageGeneration += 1;
  harness.state.tab = "boards";
  finishPage({ page: emptyPage });
  await refresh;
  assert.notEqual(harness.nodes.get("#toast").textContent, "Pinterest BoardFlow 已刷新");
  assert.equal(harness.state.version, null);
  assert.equal(harness.state.refreshing, false);
});

test("rapid selections serialize against the latest confirmed revision without losing clicks", async () => {
  const requests = [];
  const harness = createHarness(async (_path, options) => {
    const body = JSON.parse(options.body); requests.push(body);
    await setImmediate();
    return { ok: true, json: async () => ({ revision: body.revision + 1, entries: body.assetIds.map(id => ({ id })) }) };
  });
  harness.state.selection = { revision: 0, entries: [] };
  harness.mutateSelection(ids => [...ids, "a"]);
  harness.mutateSelection(ids => [...ids, "b"]);
  harness.mutateSelection(ids => ids.filter(id => id !== "a"));
  await harness.state.selectionChain;
  assert.deepEqual(requests, [{ assetIds: ["a"], revision: 0 }, { assetIds: ["a", "b"], revision: 1 }, { assetIds: ["b"], revision: 2 }]);
  assert.equal(harness.state.selectionPending, 0);
  assert.equal(harness.state.selection.revision, 3);
});

test("a reference conflict cancels queued edits instead of applying stale intent", async () => {
  let calls = 0;
  const harness = createHarness(async () => {
    calls++;
    return { ok: false, status: 409, json: async () => ({ error: "参考篮已在其他页面更新" }) };
  });
  harness.state.selection = { revision: 0, entries: [] };
  harness.mutateSelection(ids => [...ids, "a"]);
  harness.mutateSelection(ids => [...ids, "b"]);
  await harness.state.selectionChain;
  assert.equal(calls, 1);
  assert.equal(harness.state.selection.revision, 0);
  assert.equal(harness.state.selectionPending, 0);
});

test("slow search results cannot replace a newer query result", async () => {
  let finishSlow;
  const harness = createHarness(async path => ({ ok: true, json: () => path.includes("q=slow")
    ? new Promise(resolve => { finishSlow = resolve; })
    : Promise.resolve({ page: { ...emptyPage, assets: [{ id: "new" }], total: 1 } }) }));
  harness.state.query = "slow";
  const slow = harness.loadPage({ reset: true });
  await setImmediate();
  harness.state.query = "new";
  await harness.loadPage({ reset: true });
  finishSlow({ page: { ...emptyPage, assets: [{ id: "old" }], total: 1 } });
  await slow;
  assert.equal(harness.state.assets[0].id, "new");
  assert.equal(harness.state.pageLoading, false);
});

test("an expired browser token is renewed once and reads reconnect without reloading the page", async () => {
  const renewed = "r".repeat(32);
  const calls = [];
  const harness = createHarness(async (path, options) => {
    calls.push({ path, options });
    if (path.startsWith("/?ref=")) return { ok: true, text: async () => `<meta name="pinterest-panel-token" content="${renewed}">` };
    if (options.headers.get("X-Pinterest-Panel-Token") !== renewed) {
      return { ok: false, status: 401, json: async () => ({ error: "expired" }) };
    }
    return { ok: true, json: async () => ({ recovered: true }) };
  });
  harness.state.version = 42;
  const results = await Promise.all([harness.api("/api/status"), harness.api("/api/references")]);
  assert.equal(results.every(result => result.recovered), true);
  assert.equal(calls.filter(call => call.path.startsWith("/?ref=")).length, 1);
  assert.equal(harness.state.version, null, "service recovery invalidates the old index version");
  assert.equal(harness.timers.size, 0);
});

test("authentication recovery does not replay mutations and failed recovery can be retried later", async () => {
  let recoveryAttempts = 0;
  let writes = 0;
  const harness = createHarness(async (path) => {
    if (path.startsWith("/?ref=")) {
      recoveryAttempts++;
      if (recoveryAttempts === 1) throw new Error("offline");
      return { ok: true, text: async () => `<meta name="pinterest-panel-token" content="${"s".repeat(32)}">` };
    }
    writes++;
    return { ok: false, status: 403, json: async () => ({ error: "expired" }) };
  });
  await assert.rejects(harness.api("/api/clipboard", { method: "POST", body: { assetId: "a" } }), /offline/);
  await assert.rejects(harness.api("/api/clipboard", { method: "POST", body: { assetId: "a" } }), /expired/);
  assert.equal(writes, 2, "each explicit call writes at most once");
  assert.equal(recoveryAttempts, 2);
  assert.equal(harness.timers.size, 0);
});

test("copy shortcuts prioritize preview, basket and hovered pin, leaving native text copy alone", async () => {
  const requests = [];
  const harness = createHarness(async (path, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const receipt = body.format === "image" ? { format: "image", downscaled: false, count: 1 } : { ...body, count: 1 };
    return { ok: true, json: async () => ({ status: "copied", ...receipt }) };
  });
  const { nodes, state } = harness;
  state.assets = [{ id: "hover" }];
  nodes.get("#content").fire("pointerover", { target: { closest: () => ({ dataset: { assetId: "hover" } }) } });
  state.selection = { entries: [{ id: "basket" }], revision: 7 };
  state.previewAsset = { id: "preview" };
  nodes.get("#previewDialog").open = true;
  async function key(options) {
    let intercepted = false;
    harness.document.fire("keydown", { key: "c", metaKey: true, preventDefault() { intercepted = true; }, ...options });
    await setImmediate();
    return intercepted;
  }
  assert.equal(await key({}), true);
  await key({ shiftKey: true });
  nodes.get("#previewDialog").open = false;
  await key({ ctrlKey: true, metaKey: false });
  await key({ shiftKey: true, ctrlKey: true, metaKey: false });
  state.selection.entries = [];
  await key({});
  await key({ shiftKey: true });
  assert.equal(await key({ target: { closest: () => ({}) } }), false);
  assert.equal(await key({ target: { isContentEditable: true } }), false);
  harness.window.getSelection = () => " ";
  assert.equal(await key({ shiftKey: true }), false);
  assert.deepEqual(requests, [
    { assetId: "preview", format: "image" }, { assetId: "preview", format: "path" },
    { revision: 7, format: "image" }, { revision: 7, format: "path" },
    { assetId: "hover", format: "image" }, { assetId: "hover", format: "path" }
  ]);
});

test("clicking image and path controls preserves the original preference across reloads", async () => {
  const store = new Map();
  const storage = { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) };
  const requests = [];
  const fetch = async (_path, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return { ok: true, json: async () => ({ status: "copied", ...body, count: 1, downscaled: !body.original }) };
  };
  const first = createHarness(fetch, storage);
  first.state.previewAsset = { id: "a" };
  first.nodes.get("#previewCopy").fire("click");
  await setImmediate();
  assert.match(first.nodes.get("#toast").textContent, /预览图缩到 2048px/);
  const toggle = first.nodes.get("#copyOriginal");
  toggle.checked = true;
  toggle.fire("change");
  const second = createHarness(fetch, storage);
  assert.equal(second.nodes.get("#copyOriginal").checked, true);
  second.state.previewAsset = { id: "b" };
  second.state.selection = { entries: [{ id: "c" }], revision: 3 };
  for (const id of ["previewCopy", "previewCopyPath", "copySelection", "copySelectionPath"]) {
    second.nodes.get("#" + id).fire("click");
    await setImmediate();
  }
  assert.deepEqual(requests, [
    { assetId: "a", format: "image" }, { assetId: "b", format: "image", original: true },
    { assetId: "b", format: "path" }, { revision: 3, format: "image", original: true }, { revision: 3, format: "path" }
  ]);
});

test("delegated pin actions resolve nested icon clicks and copy only the target asset", async () => {
  const requests = [];
  const h = createHarness(async (path, { body }) => {
    const receipt = JSON.parse(body);
    requests.push({ path, ...receipt });
    return Response.json({ ...receipt, status: "copied", count: 1, downscaled: false });
  });
  const content = h.nodes.get("#content");
  const asset = { id: "pin-2" };
  const click = name => {
    const button = { closest: selector => selector === ".pin-card" ? { asset } : null,
      classList: { contains: key => name === key } };
    content.fire("click", { target: { closest: selector => selector === "button" ? button : null } });
  };
  click("pin-expand");
  assert.equal(h.state.previewAsset, asset);
  click("pin-copy");
  await setImmediate();
  click("copy-path");
  await setImmediate();
  assert.deepEqual(requests, [
    { path: "/api/clipboard", assetId: "pin-2", format: "image" },
    { path: "/api/clipboard", assetId: "pin-2", format: "path" }
  ]);
});

test("side-panel drags publish the original and a protected-mode lookup ID, then suppress the subsequent card click", () => {
  const harness = createHarness(async () => {}, undefined, "chrome-extension://oohnfleccdmfbggpnfdefgpbiabdhnke");
  const original = { url: "/originals/abc/key/sample.png", fileName: "sample.png", mime: "image/png" };
  const content = harness.nodes.get("#content");
  const assetRecord = { id: "sample", title: "Sample", original };
  const trigger = node();
  trigger.closest = selector => selector === ".pin-card" ? { asset: assetRecord } : null;
  trigger.classList.contains = name => name === "preview-trigger";
  const image = harness.pinOriginal(assetRecord, trigger);
  image.tagName = "IMG";
  image.closest = selector => [".preview-trigger", "button"].includes(selector) ? trigger : null;
  assert.equal(image.src, original.url);
  assert.equal(image.draggable, undefined, "leave the image's native file drag enabled");
  const url = harness.window.location.origin + original.url;
  Object.assign(image, { currentSrc: url, complete: true, naturalWidth: 1280 });
  const types = new Map();
  let relayed;
  harness.window.parent = { postMessage(message, target) {
    assert.equal(target, "chrome-extension://oohnfleccdmfbggpnfdefgpbiabdhnke");
    relayed = message;
  } };
  content.fire("pointerdown", { target: image, button: 0 });
  const stagedId = relayed.id;
  content.fire("dragstart", { target: image, dataTransfer: { setData: (key, value) => types.set(key, value) } });
  assert.equal(types.get("text/uri-list"), url);
  assert.equal(types.get("text/html"), '<img src="' + url + '">');
  assert.equal(types.get("DownloadURL"), "image/png:sample.png:" + url);
  const asset = { url, name: "sample.png", type: "image/png" };
  assert.deepEqual(JSON.parse(types.get("application/x-boardflow-asset")), asset);
  assert.deepEqual(JSON.parse(JSON.stringify(relayed.asset)), asset);
  assert.equal(types.get("application/x-boardflow-drag-" + stagedId), stagedId);
  let suppressed = 0;
  const click = { target: image, detail: 1, stopImmediatePropagation: () => suppressed++ };
  content.fire("click", click);
  assert.equal(suppressed, 1);
  assert.equal(harness.state.previewAsset, null);
  content.fire("pointerdown", { target: image, button: 0 });
  content.fire("click", click);
  assert.equal(harness.state.previewAsset, assetRecord);
  assert.equal(suppressed, 1);
  let cancelled = false;
  image.currentSrc = "blob:thumbnail";
  content.fire("dragstart", { target: image, preventDefault() { cancelled = true; } });
  assert.equal(cancelled, true);
});
