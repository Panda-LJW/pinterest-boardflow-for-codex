import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { copyClipboardImages } from "../dist/server.bundle.js";

const fixture = new URL("../../../docs/images/preview.png", import.meta.url);

async function tempDirectory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "boardflow-copy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("image writer receives original files and an independent single-image bitmap plan", async t => {
  const root = await tempDirectory(t);
  const path = join(root, "参考 #1.png");
  const other = join(root, "同组 2.webp");
  const bytes = await readFile(fixture);
  const writes = [];
  const copy = (paths, original = false) => copyClipboardImages(paths, original, async value => { writes.push(value); });
  async function check({ edge, size, original = false, format, useSourceBytes, maxEdge }) {
    // The injected writer deliberately inspects only the input, not encoded pixels.
    const header = Buffer.from(bytes.subarray(0, 24));
    header.writeUInt32BE(edge, 16);
    await writeFile(path, header);
    await truncate(path, size);
    const result = await copy([path], original);
    assert.deepEqual(result, { status: "copied", format: "image", count: 1, downscaled: maxEdge !== null });
    assert.deepEqual(writes.pop(), { format: "image", files: [path], bitmap: { sourcePath: path, format, useSourceBytes, maxEdge } });
  }
  const limit = 8 * 1024 * 1024;
  await check({ edge: 2048, size: limit, format: "png", useSourceBytes: true, maxEdge: null });
  await check({ edge: 2049, size: 24, format: "jpeg", useSourceBytes: false, maxEdge: 2048 });
  await check({ edge: 2048, size: limit + 1, format: "jpeg", useSourceBytes: false, maxEdge: null });
  await check({ edge: 4000, size: limit + 1, original: true, format: "png", useSourceBytes: true, maxEdge: null });
  const webp = Buffer.alloc(30);
  webp.write("RIFF"); webp.write("WEBPVP8X", 8); webp.writeUIntLE(99, 24, 3);
  await writeFile(other, webp);
  for (const original of [false, true]) {
    await copy([other], original);
    assert.deepEqual(writes.pop().bitmap, { sourcePath: other, format: "png", useSourceBytes: false, maxEdge: null });
  }
  assert.deepEqual(await copy([other, path]), { status: "copied", format: "image", count: 2, downscaled: false });
  assert.deepEqual(writes.pop(), { format: "image", files: [other, path], bitmap: null });
});

const readMacBoard = `
ObjC.import("AppKit");
function run(argv) {
  const items = $.NSPasteboard.generalPasteboard.pasteboardItems;
  const result = [];
  for (let i = 0; i < items.count; i++) {
    const item = items.objectAtIndex(i);
    const path = ObjC.unwrap($.NSURL.URLWithString(item.stringForType("public.file-url")).path);
    const entry = { path };
    const type = ObjC.unwrap(item.availableTypeFromArray(["public.png", "public.jpeg"]));
    if (type) {
      const data = item.dataForType(type);
      const image = $.NSBitmapImageRep.imageRepWithData(data);
      entry.type = type;
      entry.edge = Math.max(image.pixelsWide, image.pixelsHigh);
      entry.originalBytes = !!data.isEqualToData($.NSData.dataWithContentsOfFile(path));
    }
    result.push(entry);
  }
  return JSON.stringify(result);
}`;
test("macOS general pasteboard retains original URLs, bitmap bytes, preview size and file order", {
  skip: process.platform !== "darwin" && "macOS only"
}, async t => {
  const root = await tempDirectory(t);
  const small = join(root, "小图 #1%.png"), large = join(root, "大图 2.png");
  await copyFile(fixture, small);
  execFileSync("/usr/bin/sips", ["-Z", "2100", small, "--out", large]);
  const read = () => JSON.parse(execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", readMacBoard], { encoding: "utf8" }));
  await copyClipboardImages([small], false);
  assert.deepEqual(read(), [{ path: small, type: "public.png", edge: 700, originalBytes: true }]);
  assert.equal((await copyClipboardImages([large], false)).downscaled, true);
  assert.deepEqual(read(), [{ path: large, type: "public.jpeg", edge: 2048, originalBytes: false }]);
  assert.equal((await copyClipboardImages([large], true)).downscaled, false);
  assert.deepEqual(read(), [{ path: large, type: "public.png", edge: 2100, originalBytes: true }]);
  await copyClipboardImages([large, small], false);
  assert.deepEqual(read(), [{ path: large }, { path: small }]);
});

test("Linux image copy reports an unavailable clipboard", { skip: process.platform !== "linux" }, async () => {
  await assert.rejects(copyClipboardImages([fileURLToPath(fixture)], false), /当前系统不支持复制图片，可复制路径/);
});
