import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../assets/local-panel.js", import.meta.url), "utf8");

// Advance paint and cancellation explicitly. No wall-clock or browser dependency.
function panel() {
  const nodes = new Map(), frames = new Set();
  const media = new EventTarget();
  function node() {
    const classes = new Set(), attrs = new Map();
    return Object.assign(new EventTarget(), {
      isConnected: true, children: [], dataset: {}, style: { setProperty() {} },
      classList: {
        add: key => classes.add(key), remove: key => classes.delete(key), contains: key => classes.has(key),
        toggle: (key, on) => on ? classes.add(key) : classes.delete(key)
      },
      getAttribute: key => attrs.get(key) ?? null, setAttribute: (key, value) => attrs.set(key, value),
      removeAttribute: key => attrs.delete(key),
      replaceChildren(...items) { this.children = items; },
      focus() {}, append() {}, querySelector() {}, querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, right: 200, width: 200, height: 200 }),
      getAnimations() { return this.motion ? [this.motion] : []; },
      animate(keys, timing) {
        let cancel;
        const finished = new Promise((_, reject) => { cancel = reject; });
        this.motion = { effect: { target: this }, keys, timing, finished, cancel };
        return this.motion;
      },
      fire(type, fields = {}) { this.dispatchEvent(Object.assign(new Event(type), fields)); }
    });
  }
  const find = selector => {
    if (!nodes.has(selector)) nodes.set(selector, node());
    return nodes.get(selector);
  };
  const context = {
    window: { addEventListener() {}, matchMedia: () => media },
    document: Object.assign(node(), { querySelector: find, createElement: node, documentElement: node() }),
    getComputedStyle: target => target.computed ?? { transform: "none", opacity: "1" }, clearTimeout,
    requestAnimationFrame(callback) { frames.add(callback); return callback; },
    cancelAnimationFrame: callback => frames.delete(callback)
  };
  runInNewContext(source + `
    renderDeleteStack = () => {};
    globalThis.panel = { elements, state, zoom, resetZoom, animateTray, showPreviewPlaceholder,
      releasePreviewImage, setStackOpen };`, context);
  return { ...context.panel, frames, media, find, node };
}

test("a burst of pan events uses the final pointer position once and closing cancels pending work", () => {
  const { elements, frames, zoom, resetZoom } = panel();
  const image = elements.previewImage, stage = elements.previewStage;
  Object.assign(image, { offsetWidth: 280, offsetHeight: 220 });
  Object.assign(zoom, { active: true, scale: 2 });
  image.fire("pointerdown", { clientX: 0, clientY: 0, button: 0 });
  for (let i = 1; i <= 120; i++) image.fire("pointermove", { clientX: i, clientY: -2 * i });
  assert.equal(frames.size, 1);
  const [paint] = frames;
  frames.delete(paint);
  paint();
  assert.equal(image.style.transform, "translate(120px, -120px) scale(2)");
  image.fire("pointermove", { clientX: 20, clientY: 0 });
  image.fire("lostpointercapture");
  assert.equal(stage.classList.contains("is-panning"), false);
  resetZoom();
  assert.equal(frames.size, 0);
  assert.equal(image.style.transform, "");
  assert.equal(zoom.drag, null);
});

test("the basket reveal animates the glass and clip without recomputing width and height per frame", () => {
  const { animateTray, find } = panel();
  animateTray({ width: 180, height: 30 }, { width: 360, height: 120 });
  const glass = find("#trayGlass").motion, content = find("#trayContent").motion;
  assert.equal(glass.keys[0].transform, "scale(0.5,0.25)");
  assert.match(content.keys[0].clipPath, /90px 90px/);
  for (const { keys } of [glass, content]) for (const key of keys) {
    assert.ok(!("width" in key || "height" in key));
  }
});

test("only visible delete picks animate and long stacks have a bounded entrance delay", () => {
  const { state, elements, node, setStackOpen } = panel();
  const picks = Array.from({ length: 100 }, (_, id) => ({ id }));
  state.deletePicks = picks;
  const list = elements.stackList;
  list.children = picks.map(({ id }) => ({
    ...node(), getBoundingClientRect: () => ({ left: id * 20, right: id * 20 + 16 })
  }));
  setStackOpen(true);
  const animated = list.children.filter(item => item.motion);
  assert.equal(animated.length, 10);
  assert.ok(animated.every(({ motion: { timing } }) => timing.delay + timing.duration <= 330));
});

test("reversing a stack transition starts at the current pose and invalidates the previous close", async () => {
  const { state, elements, node, setStackOpen } = panel();
  const { stackStrip, stackList } = elements;
  const tile = node();
  stackList.children = [tile];
  stackStrip.getAnimations = () => [stackStrip.motion, tile.motion].filter(Boolean);
  state.deletePicks = [{ id: 1 }];
  setStackOpen(true);
  tile.computed = { opacity: "0.4", transform: "translateX(73px)" };
  setStackOpen(false);
  assert.deepEqual({ ...tile.motion.keys[0] }, tile.computed);
  tile.computed = { opacity: "0.2", transform: "translateX(115px)" };
  stackStrip.computed = { opacity: "0.6", transform: "none" };
  setStackOpen(true);
  await setImmediate();
  assert.deepEqual({ ...tile.motion.keys[0] }, tile.computed);
  assert.equal(stackStrip.motion.keys[0].opacity, "0.6");
  assert.equal(stackStrip.hidden, false);
  assert.equal(stackList.children[0], tile);
});

test("a cancelled sort exit cannot hide a reopened list or strand it when reducing motion", async () => {
  const { find, media } = panel();
  const button = find("#sortButton"), options = find("#sortOptions");
  button.fire("click"); button.fire("click"); button.fire("click");
  await setImmediate();
  assert.equal(options.hidden, false);
  button.fire("click");
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  await setImmediate();
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(options.hidden, true);
});

test("the preview placeholder only paints the requested pin and releases pixels and drag handlers", () => {
  const { elements, find, releasePreviewImage, showPreviewPlaceholder } = panel();
  const canvas = find("#previewPlaceholder");
  const image = { complete: true, naturalWidth: 4000, naturalHeight: 2000 };
  const cardsById = new Map([["pin", { querySelector: () => image }]]);
  elements.content.firstElementChild = { cardsById };
  let painted;
  canvas.getContext = () => ({ drawImage: source => { painted = source; } });
  assert.equal(showPreviewPlaceholder({ id: "other" }), false);
  assert.equal(showPreviewPlaceholder({ id: "pin", status: "changed" }), false);
  assert.equal(showPreviewPlaceholder({ id: "pin" }), true);
  assert.equal(painted, image);
  assert.deepEqual([canvas.width, canvas.height], [384, 192]);
  elements.previewImage.ondragstart = () => {};
  releasePreviewImage();
  assert.equal(elements.previewImage.ondragstart, null);
  assert.deepEqual([canvas.hidden, canvas.width, canvas.height], [true, 1, 1]);
  canvas.getContext = () => ({ drawImage() { throw new Error("image evicted"); } });
  assert.equal(showPreviewPlaceholder({ id: "pin" }), false);
  assert.deepEqual([canvas.hidden, canvas.width, canvas.height], [true, 1, 1]);
});
