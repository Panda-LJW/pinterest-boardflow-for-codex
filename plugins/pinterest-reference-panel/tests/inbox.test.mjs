import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InboxService, parseImageDimensions, parseInboxFilename } from "../dist/server.bundle.js";

async function waitFor(assertion, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await assertion();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError ?? new Error("condition did not become true");
}

test("parses deterministic Pinterest Inbox filenames", () => {
  assert.deepEqual(parseInboxFilename("warm-light-study__pin-123456.jpg"), {
    pinId: "123456",
    title: "warm light study",
    extension: ".jpg"
  });
  assert.deepEqual(parseInboxFilename("123456__warm-light-study.jpg"), {
    pinId: "123456",
    title: "warm light study",
    extension: ".jpg"
  });
  assert.deepEqual(parseInboxFilename("loose-reference.webp"), {
    pinId: "loose-reference",
    title: "loose reference",
    extension: ".webp"
  });
});

test("reads displayed image dimensions from file headers", () => {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47, 0); png.write("IHDR", 12, "latin1"); png.writeUInt32BE(380, 16); png.writeUInt32BE(700, 20);
  assert.deepEqual(parseImageDimensions(png), { width: 380, height: 700 });

  const gif = Buffer.from("GIF89a\x40\x01\xf0\x00", "latin1");
  assert.deepEqual(parseImageDimensions(gif), { width: 320, height: 240 });

  const webp = (chunk, fill) => { const data = Buffer.alloc(30); data.write("RIFF", 0, "latin1"); data.write("WEBP", 8, "latin1"); data.write(chunk, 12, "latin1"); fill(data); return data; };
  assert.deepEqual(parseImageDimensions(webp("VP8 ", data => { data.writeUInt16LE(736, 26); data.writeUInt16LE(1104, 28); })), { width: 736, height: 1104 });
  assert.deepEqual(parseImageDimensions(webp("VP8L", data => data.writeUInt32LE((735) | (1103 << 14), 21))), { width: 736, height: 1104 });
  assert.deepEqual(parseImageDimensions(webp("VP8X", data => { data.writeUIntLE(735, 24, 3); data.writeUIntLE(1103, 27, 3); })), { width: 736, height: 1104 });

  const exif = Buffer.alloc(6 + 8 + 2 + 12);
  exif.write("Exif\0\0", 0, "latin1"); exif.write("MM", 6, "latin1"); exif.writeUInt16BE(42, 8); exif.writeUInt32BE(8, 10);
  exif.writeUInt16BE(1, 14); exif.writeUInt16BE(0x0112, 16); exif.writeUInt16BE(3, 18); exif.writeUInt32BE(1, 20); exif.writeUInt16BE(6, 24);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([0, exif.length + 2]), exif]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20]);
  assert.deepEqual(parseImageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8]), sof])), { width: 800, height: 600 });
  assert.deepEqual(parseImageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof])), { width: 600, height: 800 });

  const avif = Buffer.alloc(48);
  avif.write("ftypavif", 4, "latin1"); avif.write("ispe", 24, "latin1"); avif.writeUInt32BE(1200, 32); avif.writeUInt32BE(900, 36);
  assert.deepEqual(parseImageDimensions(avif), { width: 1200, height: 900 });

  assert.equal(parseImageDimensions(Buffer.from("image-a")), null);
  assert.equal(parseImageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), null);
});

test("initial scan groups board folders and ignores temporary files", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-inbox-test-"));
  const inboxRoot = join(root, "PinterestInbox");
  const cacheRoot = join(root, "cache");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(inboxRoot, "character-study"), { recursive: true });
  await writeFile(join(inboxRoot, "character-study", "123__red-dress.jpg"), "image-a");
  await writeFile(join(inboxRoot, "character-study", "unfinished.png.crdownload"), "partial");
  await writeFile(join(inboxRoot, "notes.txt"), "not an image");

  const service = new InboxService({ inboxRoot, cacheRoot, reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());
  const result = await service.getPage();

  assert.equal(result.page.total, 1);
  assert.equal(result.page.assets[0].pinId, "123");
  assert.equal(result.page.assets[0].boardId, "character-study");
  assert.equal(result.page.assets[0].width, null);
  assert.equal(result.page.boards[0].pinCount, 1);
  assert.equal(result.page.watcherStatus, "watching");
  assert.ok(result.thumbnailErrors[result.page.assets[0].id]);
});

test("scan version changes only when indexed files change", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-version-test-"));
  const inboxRoot = join(root, "PinterestInbox");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(inboxRoot, { recursive: true });
  const service = new InboxService({ inboxRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());
  const initial = (await service.getPage()).page.version;
  await service.scan();
  assert.equal((await service.getPage()).page.version, initial);
  await writeFile(join(inboxRoot, "99__new-pin.jpg"), "new-image");
  await service.scan();
  assert.equal((await service.getPage()).page.version, initial + 1);
});

test("startup can be retried after a library directory becomes available", async t => {
  const root = await mkdtemp(join(tmpdir(), "boardflow-start-"));
  const inboxRoot = join(root, "library");
  const service = new InboxService({ inboxRoot, cacheRoot: join(root, "cache") });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(inboxRoot, "not a folder");
  await assert.rejects(service.start());
  assert.equal(service.getSummary().watcherStatus, "stopped");
  await unlink(inboxRoot);
  await service.start();
  assert.equal(service.getSummary().watcherStatus, "watching");
});

test("a transient scan or watch failure recovers without adding watchers or reopening a stopped service", async t => {
  const root = await mkdtemp(join(tmpdir(), "boardflow-watch-"));
  const service = new InboxService({ inboxRoot: join(root, "library"), stagingRoot: join(root, "staging"),
    cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  await service.start();
  const failure = t.mock.method(service, "scan", async () => { throw new Error("temporary read failure"); });
  await assert.rejects(service.reconcile(), /temporary read failure/);
  assert.equal(service.getSummary().watcherStatus, "degraded");
  failure.mock.restore();
  await service.reconcile();
  assert.equal(service.getSummary().watcherStatus, "watching");
  const failed = service.watchers[0];
  failed.emit("error", new Error("lost watch"));
  assert.equal(service.getSummary().watcherStatus, "degraded");
  await service.reconcile();
  assert.equal(service.watchers.length, 2);
  assert.ok(!service.watchers.includes(failed));
  assert.equal(service.getSummary().watcherStatus, "watching");
  await service.close();
  await service.reconcile();
  assert.equal(service.getSummary().watcherStatus, "stopped");
  assert.equal(service.watchers.length, 0);
});

test("the scan ignores images and boards that disappear mid-walk, but reports other I/O errors", async t => {
  const root = await mkdtemp(join(tmpdir(), "boardflow-scan-"));
  const inbox = new InboxService({ inboxRoot: root, cacheRoot: join(root, ".cache") });
  const gone = join(root, "gone.png"), folder = join(root, "board");
  await mkdir(folder);
  await writeFile(gone, "vanishing");
  await writeFile(join(root, "keep.png"), "steady");
  const stat = fs.stat, readdir = fs.readdir;
  let code = "ENOENT";
  const fail = () => Promise.reject(Object.assign(new Error(code), { code }));
  t.mock.method(fs, "stat", (path, ...args) => path === gone ? fail() : stat(path, ...args));
  t.mock.method(fs, "readdir", (path, ...args) => path === folder ? fail() : readdir(path, ...args));
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  await inbox.scan();
  assert.equal(inbox.getSummary().total, 1);
  code = "EIO";
  await assert.rejects(inbox.scan(), { code: "EIO" });
  assert.equal(inbox.getSummary().total, 1);
});

test("repeated pages reuse the same search, expose independent copies, and invalidate on edits and trash", async t => {
  const root = await mkdtemp(join(tmpdir(), "boardflow-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inbox = new InboxService({ inboxRoot: root, cacheRoot: join(root, ".cache"), trashFile: path => unlink(path) });
  for (const n of [1, 10, 2]) await writeFile(join(root, "构图-" + n + ".png"), "test");
  await inbox.scan();
  const boards = t.mock.method(inbox, "buildBoards");
  const query = { sort: "title", query: "构图", limit: 1 };
  const first = await inbox.getPublicPage(query);
  const firstId = first.assets[0].id;
  first.boards[0].coverAssetIds.length = 0;
  first.assets[0].title = "changed";
  await inbox.scan();
  const next = await inbox.getPublicPage({ ...query, cursor: first.nextCursor });
  assert.equal(next.assets[0].title, "构图 2");
  assert.equal(next.boards[0].coverAssetIds.length, 3);
  assert.equal((await inbox.getPublicPage(query)).assets[0].title, "构图 1");
  assert.equal(boards.mock.callCount(), 1);
  await writeFile(join(root, "构图-1.png"), "new-content");
  await inbox.scan();
  assert.equal((await inbox.getPublicPage(query)).assets[0].size, 11);
  await inbox.trashAsset(firstId);
  const after = await inbox.getPublicPage(query);
  assert.equal(after.total, 2);
  assert.equal(after.boards[0].pinCount, 2);
  assert.ok(!after.boards[0].coverAssetIds.includes(firstId));
  assert.equal((await inbox.getPublicPage({ query: "other" })).total, 0);
});

test("a side panel and a standalone view can page independently without rebuilding all boards", async t => {
  const root = await mkdtemp(join(tmpdir(), "boardflow-two-views-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inbox = new InboxService({ inboxRoot: root, cacheRoot: join(root, ".cache"), trashFile: path => unlink(path) });
  const folder = join(root, "Series");
  await mkdir(folder);
  for (let i = 0; i < 37; i++) await writeFile(join(folder, "构图_" + i + "__pin-" + i + ".png"), "test");
  await writeFile(join(root, "Another.png"), "test");
  await inbox.scan();
  const boards = t.mock.method(inbox, "buildBoards");
  const listing = t.mock.method(inbox, "listing");
  const byTitle = { sort: "title", query: "构图 ＳＥＲＩＥＳ" };
  const first = await inbox.getPublicPage(byTitle);
  const recent = await inbox.getPublicPage();
  const second = await inbox.getPublicPage({ ...byTitle, cursor: first.nextCursor, query: " 构图   Series " });
  assert.deepEqual(second.assets.map(a => a.pinId), ["30", "31", "32", "33", "34", "35", "36"]);
  assert.equal(first.total, 37);
  assert.equal(recent.total, 38);
  assert.equal(first.boards.find(b => b.id === "Series").coverAssetIds.length, 3);
  assert.equal(boards.mock.callCount(), 1);
  const calls = listing.mock.calls;
  assert.equal(calls[0].result, calls[2].result);
  // The third view evicts the unused one, leaving the most recently paged view.
  await inbox.getPublicPage({ sort: "oldest" });
  await inbox.getPublicPage(byTitle);
  await inbox.getPublicPage();
  assert.equal(calls[0].result, listing.mock.calls[4].result);
  assert.notEqual(calls[1].result, listing.mock.calls[5].result);
  for (let i = 0; i < 25; i++) await inbox.getPublicPage({ query: String(i) });
  assert.equal(boards.mock.callCount(), 1);
  await inbox.trashAsset(first.assets[0].id);
  assert.equal((await inbox.getPublicPage()).total, 37);
  assert.equal((await inbox.getPublicPage(byTitle)).assets[0].pinId, "1");
  assert.equal(boards.mock.callCount(), 2);
});

test("forceRescan refreshes the long-term index without draining Downloads", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-readonly-rescan-test-"));
  const inboxRoot = join(root, "Pictures", "PinterestInbox");
  const stagingRoot = join(root, "Downloads", "PinterestInbox");
  const staged = join(stagingRoot, "pending__pin-77.jpg");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(inboxRoot, { recursive: true });
  await mkdir(stagingRoot, { recursive: true });
  await writeFile(staged, "pending-download");
  const service = new InboxService({ inboxRoot, stagingRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  context.after(() => service.close());

  const empty = await service.getPublicPage({ forceRescan: true });
  assert.equal(empty.total, 0);
  assert.equal(await readFile(staged, "utf8"), "pending-download");
  await writeFile(join(inboxRoot, "indexed__pin-88.jpg"), "indexed-image");
  const refreshed = await service.getPublicPage({ forceRescan: true });
  assert.equal(refreshed.total, 1);
  assert.equal(await readFile(staged, "utf8"), "pending-download");
});

test("startup moves stable downloads into the long-term library before indexing", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-transfer-test-"));
  const stagingRoot = join(root, "Downloads", "PinterestInbox");
  const inboxRoot = join(root, "Pictures", "PinterestInbox");
  const source = join(stagingRoot, "posters", "neon-study__pin-77.jpg");
  const destination = join(inboxRoot, "posters", "neon-study__pin-77.jpg");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(stagingRoot, "posters"), { recursive: true });
  await writeFile(source, "downloaded-image");

  const service = new InboxService({ inboxRoot, stagingRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());

  assert.equal(await readFile(destination, "utf8"), "downloaded-image");
  await assert.rejects(access(source), { code: "ENOENT" });
  const page = (await service.getPage()).page;
  assert.equal(page.total, 1);
  assert.equal(page.assets[0].boardId, "posters");
  assert.equal(page.transfer.moved, 1);
  assert.equal(page.transfer.failed, 0);
});

test("identical destination content is reused without creating duplicates", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-dedupe-test-"));
  const stagingRoot = join(root, "Downloads", "PinterestInbox");
  const inboxRoot = join(root, "Pictures", "PinterestInbox");
  const relativePath = join("editorial", "same__pin-88.webp");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(stagingRoot, "editorial"), { recursive: true });
  await mkdir(join(inboxRoot, "editorial"), { recursive: true });
  await writeFile(join(stagingRoot, relativePath), "same-content");
  await writeFile(join(inboxRoot, relativePath), "same-content");

  const service = new InboxService({ inboxRoot, stagingRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());

  await assert.rejects(access(join(stagingRoot, relativePath)), { code: "ENOENT" });
  assert.deepEqual(await readdir(join(inboxRoot, "editorial")), ["same__pin-88.webp"]);
  assert.equal((await service.getPage()).page.transfer.deduplicated, 1);
});

test("different content with the same filename receives a deterministic hash suffix", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-conflict-test-"));
  const stagingRoot = join(root, "Downloads", "PinterestInbox");
  const inboxRoot = join(root, "Pictures", "PinterestInbox");
  const relativePath = join("editorial", "poster__pin-99.jpg");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(stagingRoot, "editorial"), { recursive: true });
  await mkdir(join(inboxRoot, "editorial"), { recursive: true });
  await writeFile(join(stagingRoot, relativePath), "new-content");
  await writeFile(join(inboxRoot, relativePath), "old-content");

  const service = new InboxService({ inboxRoot, stagingRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());

  const names = (await readdir(join(inboxRoot, "editorial"))).sort();
  assert.equal(names.length, 2);
  assert.ok(names.includes("poster__pin-99.jpg"));
  assert.ok(names.some((name) => /^poster__pin-99--[a-f0-9]{8}\.jpg$/.test(name)));
  const page = (await service.getPage()).page;
  assert.equal(page.total, 2);
  assert.equal(page.transfer.renamed, 1);
});

test("staging watcher with periodic reconciliation imports a newly completed download", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-watch-transfer-test-"));
  const stagingRoot = join(root, "Downloads", "PinterestInbox");
  const inboxRoot = join(root, "Pictures", "PinterestInbox");
  context.after(() => rm(root, { recursive: true, force: true }));
  const service = new InboxService({ inboxRoot, stagingRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 500 });
  await service.start();
  context.after(() => service.close());
  await mkdir(join(stagingRoot, "live"), { recursive: true });
  await writeFile(join(stagingRoot, "live", "fresh__pin-101.png"), "fresh-image");

  await waitFor(async () => {
    const page = (await service.getPage()).page;
    assert.equal(page.total, 1);
    assert.equal(page.assets[0].pinId, "101");
  });
  assert.equal(await readFile(join(inboxRoot, "live", "fresh__pin-101.png"), "utf8"), "fresh-image");
});

test("an unsafe destination symlink leaves the staged source untouched", { skip: process.platform === "win32" && "creating symlinks needs elevated rights on Windows" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-transfer-boundary-test-"));
  const stagingRoot = join(root, "Downloads", "PinterestInbox");
  const inboxRoot = join(root, "Pictures", "PinterestInbox");
  const outside = join(root, "outside");
  const source = join(stagingRoot, "escaped", "unsafe__pin-102.jpg");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(stagingRoot, "escaped"), { recursive: true });
  await mkdir(inboxRoot, { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(outside, join(inboxRoot, "escaped"));
  await writeFile(source, "must-stay-staged");

  const service = new InboxService({ inboxRoot, stagingRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());

  assert.equal(await readFile(source, "utf8"), "must-stay-staged");
  const page = (await service.getPage()).page;
  assert.equal(page.total, 0);
  assert.equal(page.transfer.failed, 1);
  assert.match(page.transfer.lastError, /未能安全收取/);
  assert.equal(page.transfer.lastError.includes(root), false);
});

test("a destination file symlink cannot impersonate an identical library asset", { skip: process.platform === "win32" && "creating symlinks needs elevated rights on Windows" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-transfer-file-symlink-test-"));
  const stagingRoot = join(root, "Downloads", "PinterestInbox");
  const inboxRoot = join(root, "Pictures", "PinterestInbox");
  const outside = join(root, "outside.jpg");
  const relativePath = join("safe", "linked__pin-103.jpg");
  const source = join(stagingRoot, relativePath);
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(stagingRoot, "safe"), { recursive: true });
  await mkdir(join(inboxRoot, "safe"), { recursive: true });
  await writeFile(outside, "same-content");
  await writeFile(source, "same-content");
  await symlink(outside, join(inboxRoot, relativePath));

  const service = new InboxService({ inboxRoot, stagingRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());

  await assert.rejects(access(source), { code: "ENOENT" });
  const names = await readdir(join(inboxRoot, "safe"));
  assert.ok(names.includes("linked__pin-103.jpg"));
  assert.ok(names.some((name) => /^linked__pin-103--[a-f0-9]{8}\.jpg$/.test(name)));
  const page = (await service.getPage()).page;
  assert.equal(page.total, 1);
  assert.equal(page.transfer.renamed, 1);
  assert.equal(await readFile(outside, "utf8"), "same-content");
});

test("rejects an indexed file replaced by a symlink outside the Inbox", { skip: process.platform === "win32" && "creating symlinks needs elevated rights on Windows" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-source-boundary-test-"));
  const inboxRoot = join(root, "PinterestInbox");
  const source = join(inboxRoot, "42__inside.jpg");
  const outside = join(root, "outside.jpg");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(inboxRoot, { recursive: true });
  await writeFile(source, "inside");
  await writeFile(outside, "outside");
  const service = new InboxService({ inboxRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());
  const assetId = (await service.getPage()).page.assets[0].id;
  await unlink(source);
  await symlink(outside, source);
  assert.equal(await service.resolveAsset(assetId), null);
  assert.equal(await service.getThumbnail(assetId), null);
});

test("macOS thumbnail generation returns a small JPEG data URL", { skip: process.platform !== "darwin" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pinterest-thumb-test-"));
  const inboxRoot = join(root, "PinterestInbox");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(inboxRoot, "preview"), { recursive: true });
  const fixture = new URL("../../../docs/images/preview.png", import.meta.url);
  await writeFile(join(inboxRoot, "preview", "preview__panel.png"), await readFile(fixture));
  const service = new InboxService({ inboxRoot, cacheRoot: join(root, "cache"), reconcileIntervalMs: 60_000 });
  await service.start();
  context.after(() => service.close());
  const publicPage = await service.getPublicPage();
  const assetId = publicPage.assets[0].id;
  assert.deepEqual([publicPage.assets[0].width, publicPage.assets[0].height], [380, 700]);
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => service.getThumbnail(assetId)));
  assert.ok(concurrent.every((thumbnail) => thumbnail?.data.equals(concurrent[0].data)));
  const result = await service.getPage();
  assert.match(result.thumbnails[assetId], /^data:image\/jpeg;base64,/);
  assert.equal(result.thumbnailErrors[assetId], undefined);
  assert.equal((await readdir(join(root, "cache"))).filter((name) => name.endsWith(".jpg")).length, 1);
});
