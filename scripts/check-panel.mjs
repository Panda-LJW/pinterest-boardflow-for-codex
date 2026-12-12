// Optional browser regression check. Uses an isolated library, browser context
// and loopback server. No installed extension, live account or clipboard access.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxService, ReferenceSessions, startLocalPanelServer } from "../plugins/pinterest-reference-panel/dist/server.bundle.js";

const { chromium } = createRequire(import.meta.url)("playwright");
const count = 240;
const fixture = new URL("../docs/images/preview.png", import.meta.url);
const temp = await mkdtemp(join(tmpdir(), "boardflow-panel-test-"));
const inboxRoot = join(temp, "inbox"), cacheRoot = join(temp, "cache");
const forbidWrite = async () => { throw new Error("Clipboard and trash are disabled in this check"); };
const inbox = new InboxService({ inboxRoot, cacheRoot, stagingRoot: join(temp, "stage"), trashFile: forbidWrite });
const references = new ReferenceSessions(inbox);
let browser, server;

async function prepare() {
  await mkdir(inboxRoot);
  const start = Date.now() - 3600_000;
  for (let i = 0; i < count; i++) {
    const path = join(inboxRoot, "素材_" + String(i).padStart(3, "0") + "__pin-" + (10000 + i) + ".png");
    const time = new Date(start - i * 1000);
    await copyFile(fixture, path);
    await utimes(path, time, time);
  }
  await inbox.scan();
  const ids = [];
  let cursor;
  do {
    const page = await inbox.getPublicPage({ cursor });
    ids.push(...page.assets.map(asset => asset.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(new Set(ids).size, count);
  // All fixtures are identical. Warm up the thumbnail cache once so launching
  // a native image converter does not dominate the browser measurements.
  const thumbnail = await inbox.getThumbnail(ids[0]);
  if (!thumbnail.original) {
    const file = asset => join(cacheRoot, asset.id + "-" + asset.signature + ".jpg");
    const first = file(await inbox.resolveAsset(ids[0]));
    for (const id of ids.slice(1)) await copyFile(first, file(await inbox.resolveAsset(id)));
  }
  return ids;
}

async function checkView(ids, side) {
  const page = await browser.newPage({ viewport: { width: 400, height: 820 } });
  page.setDefaultTimeout(12_000);
  const errors = [];
  const reads = { pages: 0, images: 0 };
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname === "/api/inbox") reads.pages++;
    if (pathname.startsWith("/api/thumbnails/") || pathname.startsWith("/originals/")) reads.images++;
  });
  const card = i => page.locator('.pin-card[data-asset-id="' + ids[i] + '"]');
  const visibleReady = async () => {
    await page.waitForFunction(() => {
      const visible = [...document.querySelectorAll(".thumb-frame")].filter(frame => {
        const box = frame.getBoundingClientRect();
        return box.top < innerHeight - 130 && box.bottom > 180;
      });
      return visible.length && visible.every(frame => frame.querySelector("img.is-loaded")?.naturalWidth);
    });
  };
  const jump = async i => {
    await card(i).evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await visibleReady();
  };
  try {
    const session = references.create();
    await page.goto(server.url + "?ref=" + session + (side ? "&embed=sidepanel" : ""));
    await visibleReady();
    // Keep the sentinel visible across consecutive appends. A missed
    // intersection used to prevent the next page from ever being requested.
    await page.evaluate(total => {
      const content = document.getElementById("content");
      const follow = () => {
        if (content.getElementsByClassName("pin-card").length >= total) observer.disconnect();
        scrollTo(0, document.documentElement.scrollHeight);
      };
      const observer = new MutationObserver(follow);
      observer.observe(content, { childList: true, subtree: true });
      follow();
    }, count);
    await card(count - 1).waitFor({ state: "attached" });
    await visibleReady();
    const rendered = await page.locator(".pin-card").evaluateAll(nodes => nodes.map(node => node.dataset.assetId));
    assert.deepEqual(rendered.sort(), [...ids].sort());
    assert.equal(reads.pages, count / 30);
    for (const i of [1, 232, 239, 31, 88]) await jump(i);
    const retained = await page.locator(".pin-card img[src]").count();
    assert.ok(retained < count / 2, "distant pins should have released their image sources");
    await card(88).locator(".preview-trigger").click();
    await page.waitForFunction(() => document.getElementById("selectionCount").textContent === "1 / 10");
    await card(88).locator(".pin-expand").click();
    await page.waitForFunction(() => document.getElementById("previewImage").naturalWidth > 0);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog").open);
    await page.locator("#searchInput").fill("10031");
    await page.waitForFunction(() => document.querySelectorAll(".pin-card").length === 1);
    await card(31).waitFor({ state: "visible" });
    await visibleReady();
    assert.equal((await references.describe(session)).entries[0].id, ids[88]);
    assert.deepEqual(errors, []);
    return { count, retained, reads };
  } finally { await page.close(); }
}

try {
  const ids = await prepare();
  server = await startLocalPanelServer({ inbox, references, clipboardWriter: forbidWrite });
  browser = await chromium.launch({ channel: "chrome" });
  const panel = await checkView(ids, false);
  const sidePanel = await checkView(ids, true);
  console.log(JSON.stringify({ chrome: browser.version(), panel, sidePanel }, null, 2));
} finally {
  await Promise.allSettled([browser?.close(), server?.close()]);
  try { await inbox.close(); }
  finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
}
