import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../assets/local-panel.js", import.meta.url), "utf8");

function harness({ trackRemovals = false } = {}) {
  const observers = new Map(), images = [], live = new Set();
  let requests = 0, scans = 0;
  class Observer {
    constructor(notify) { this.notify = notify; }
    observe(target) { observers.set(target, this); }
    unobserve(target) { observers.delete(target); }
  }
  let notifyRemoved;
  class Removals {
    constructor(notify) { notifyRemoved = notify; }
    observe() {}
  }
  function node() {
    const classes = new Set();
    return Object.assign(new EventTarget(), {
      isConnected: true, dataset: {}, classList: {
        add: value => classes.add(value), remove: value => classes.delete(value),
        contains: value => classes.has(value), toggle() {}
      },
      closest: () => null, append() {}, querySelector() {}, querySelectorAll: () => [],
      replaceChildren() {}, setAttribute(name, value) { this[name] = String(value); }, remove() { this.isConnected = false; },
      getAttribute(name) { return this[name] ?? null; },
      hasAttribute(name) { return this[name] !== undefined; },
      removeAttribute(name) { delete this[name]; this.complete = false; }
    });
  }
  const context = {
    AbortController, Headers, URLSearchParams, crypto, setTimeout, clearTimeout,
    IntersectionObserver: Observer,
    MutationObserver: trackRemovals ? Removals : undefined,
    URL: class extends URL {
      static createObjectURL() { const url = "blob:" + crypto.randomUUID(); live.add(url); return url; }
      static revokeObjectURL(url) { live.delete(url); }
    },
    fetch: async () => { requests++; return new Response("image"); },
    window: { location: { origin: "http://localhost" }, parent: { postMessage() {} }, addEventListener() {} },
    document: {
      ...node(), addEventListener() {}, documentElement: { dataset: { sidepanelParent: "chrome-extension://test" } },
      querySelector: node,
      createElement(tag) {
        const el = Object.assign(node(), { nodeType: 1, tagName: tag.toUpperCase() });
        if (tag === "img") images.push(el);
        return el;
      },
      querySelectorAll(selector) {
        if (!selector.includes("thumbnail-state")) return [];
        scans++;
        return images.filter(img => img.isConnected && img.dataset.thumbnailState === "pending");
      }
    }
  };
  runInNewContext(source + "\nglobalThis.panel = { thumbnailImage, pinOriginal, hydrateThumbnails };", context);
  const { thumbnailImage, pinOriginal, hydrateThumbnails } = context.panel;
  const intersect = (target, isIntersecting) => observers.get(target)?.notify([{ target, isIntersecting }]);
  const show = async (image, size = 300) => {
    intersect(image, true);
    await setImmediate();
    assert.ok(image.src);
    if (!image.classList.contains("is-loaded")) {
      Object.assign(image, { complete: true, naturalWidth: size, naturalHeight: size });
      image.dispatchEvent(new Event("load"));
      image.onload?.();
    }
    assert.ok(image.classList.contains("is-loaded"));
    assert.equal(image.onload, null);
    assert.equal(image.onerror, null);
  };
  return {
    show, enter: image => intersect(image, true), hide: image => intersect(image, false),
    hydrate: hydrateThumbnails, live, observers,
    removed(...removedNodes) { notifyRemoved([{ removedNodes }]); },
    get requests() { return requests; }, get scans() { return scans; },
    thumb(id, frame) {
      const image = thumbnailImage(id);
      image.rangeFrame = frame;
      hydrateThumbnails();
      return image;
    },
    original(url, frame) {
      const image = pinOriginal({ title: "Pin", original: { url } }, frame);
      image.rangeFrame = frame;
      return image;
    }
  };
}

test("scrolling far releases distant thumbnails, but a short reversal needs no new read", async () => {
  const h = harness(), pins = [];
  for (let i = 0; i < 120; i++) {
    const img = h.thumb(String(i));
    await h.show(img);
    pins.push(img);
    h.hide(img);
  }
  assert.ok(h.live.size < 60);
  assert.ok(!pins[0].src);
  const reads = h.requests;
  await h.show(pins.at(-6));
  assert.equal(h.requests, reads);
  await h.show(pins[0]);
  assert.equal(h.requests, reads + 1);
  assert.ok(h.live.has(pins[0].src));
  for (const img of pins) img.remove();
  h.hydrate();
  assert.equal(h.observers.size, 0);
  assert.equal(h.live.size, 0);
  assert.equal(h.scans, 0, "tray and pagination updates must not rescan the whole document");
});

test("an offscreen pin releasing its source cannot revoke a shared tray URL", async () => {
  const h = harness();
  const pin = h.thumb("same");
  await h.show(pin);
  const tray = h.thumb("same");
  await h.show(tray);
  assert.equal(tray.src, pin.src);
  h.hide(pin);
  for (let i = 0; i < 50; i++) {
    const other = h.thumb(String(i));
    await h.show(other);
    h.hide(other);
  }
  assert.ok(!pin.src);
  assert.ok(h.live.has(tray.src));
  const reads = h.requests;
  await h.show(pin);
  assert.equal(pin.src, tray.src);
  assert.equal(h.requests, reads);
});

test("large offscreen originals expire by pixel cost and restore the signed source on return", async () => {
  const h = harness(), originals = [];
  for (let i = 0; i < 12; i++) {
    const img = h.original("/originals/" + i + "/key/source.png");
    await h.show(img, 2048);
    originals.push(img);
    h.hide(img);
  }
  assert.ok(originals.filter(image => image.src).length <= 4);
  assert.ok(!originals[0].src);
  await h.show(originals[0], 2048);
  assert.equal(originals[0].src, "/originals/0/key/source.png");
  assert.equal(h.requests, 0, "the original must never be substituted by a thumbnail");
});

test("a detached request releases its URL only when no remaining consumer binds it", async () => {
  const h = harness();
  const old = h.thumb("pending"), tray = h.thumb("pending");
  h.enter(old);
  h.enter(tray);
  old.remove();
  h.hydrate();
  await setImmediate();
  assert.equal(h.requests, 1);
  assert.equal(h.live.size, 1);
  assert.ok(h.live.has(tray.src));
  tray.remove();
  const orphan = h.thumb("orphan");
  h.enter(orphan);
  orphan.remove();
  h.hydrate();
  await setImmediate();
  assert.equal(h.requests, 2);
  assert.equal(h.live.size, 0);
  assert.equal(h.observers.size, 0);
});

test("moving a card keeps its image, dropping its subtree also releases unvisited pins", async () => {
  const h = harness({ trackRemovals: true });
  const pin = h.thumb("pin"), waiting = h.thumb("not-yet-visible");
  await h.show(pin);
  const src = pin.src;
  const grid = { nodeType: 1, childElementCount: 2, isConnected: true, querySelectorAll: () => [pin, waiting] };
  h.removed(grid);
  assert.ok(h.live.has(src));
  assert.equal(h.observers.size, 2);
  grid.isConnected = false;
  pin.remove(); waiting.remove();
  h.removed(grid);
  assert.equal(h.observers.size, 0);
  assert.equal(h.live.size, 0);
  assert.equal(pin.src, src, "rewriting a detached src can keep the grid alive in Chromium");
});

test("deferred pin contents wake up through their outer frame and detach cleanly", async () => {
  for (const kind of ["thumb", "original"]) {
    const h = harness({ trackRemovals: true });
    const frame = { matches: selector => selector === ".thumb-frame", querySelector: () => image };
    const image = h[kind]("/originals/pin", frame);
    assert.ok(h.observers.has(frame));
    assert.ok(!image.src);
    h.enter(frame);
    await setImmediate();
    assert.ok(image.src);
    assert.notEqual(image.loading, "lazy", "the range observer has already scheduled this read");
    image.remove();
    h.removed(image);
    assert.equal(h.observers.size, 0);
    assert.equal(h.live.size, 0);
  }
});

test("fast jumps discard deferred originals, and revisiting binds the original again", async () => {
  const h = harness({ trackRemovals: true });
  const image = h.original("/originals/id/key/source.png");
  h.enter(image);
  assert.ok(image.src);
  h.hide(image);
  assert.ok(!image.src);
  assert.equal(image.onerror, null);
  image.dispatchEvent(new Event("error"));
  await h.show(image);
  assert.equal(image.src, "/originals/id/key/source.png");
  image.remove();
  h.removed(image);
  assert.equal(h.observers.size, 0);
});

test("one oversized original does not evict every smaller recent image", async () => {
  const h = harness();
  const recent = h.thumb("recent");
  await h.show(recent);
  h.hide(recent);
  const original = h.original("/originals/id/key/large.png");
  await h.show(original, 4096);
  h.hide(original);
  assert.ok(!original.src);
  assert.ok(h.live.has(recent.src));
  await h.show(recent);
  assert.equal(h.requests, 1);
});
