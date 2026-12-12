// Run after npm run build. No live library, image converters, daemon or browser needed.
// Timings are for same-machine comparison. Only correctness checks can fail the run.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxService } from "../plugins/pinterest-reference-panel/dist/server.bundle.js";

const icon = size => readFile(new URL(`../extensions/pinterest-inbox-downloader/icons/icon-${size}.png`, import.meta.url));
const [small, large] = await Promise.all([icon(16), icon(32)]);
const boards = 100, perBoard = 100, total = boards * perBoard;
const board = n => "图版F" + String(n).padStart(3, "0");
const title = n => `构图_Study_${n}__pin-${1000000 + n}.png`;
const dir = await mkdtemp(join(tmpdir(), "boardflow-benchmark-"));
const inboxRoot = join(dir, "library");
const service = new InboxService({ inboxRoot, stagingRoot: join(dir, "stage"), cacheRoot: join(dir, "cache"),
  trashFile: async () => { throw new Error("Trash is disabled in this benchmark"); } });
const page = opts => service.getPublicPage(opts);
const report = { node: process.version, platform: process.platform, boards, total, medianMs: {} };
async function measure(name, repeat, fn) {
  const times = [];
  for (let i = 0; i < repeat; i++) {
    const start = performance.now();
    await fn(i);
    times.push(performance.now() - start);
  }
  report.medianMs[name] = Number(times.sort((a, b) => a - b)[Math.floor(repeat / 2)].toFixed(2));
}

const sorted = { query: "构图 ＳＴＵＤＹ", sort: "title" };
const latest = { sort: "recent" };
const readPage = async (options, index) => {
  const result = await page({ ...options, cursor: String(index * 30) });
  assert.equal(result.total, total);
  assert.equal(result.assets.length, 30);
  JSON.stringify(result);
};

try {
  for (let b = 0; b < boards; b++) {
    const folder = join(inboxRoot, board(b));
    await mkdir(folder, { recursive: true });
    for (let i = 0; i < perBoard; i += 10) {
      await Promise.all(Array.from({ length: 10 }, (_, j) => {
        const n = b * perBoard + i + j;
        return writeFile(join(folder, title(n)), n % 2 ? large : small, { flag: "wx" });
      }));
    }
  }
  await measure("firstIndex", 1, () => service.scan());
  const initial = service.getSummary();
  assert.equal(initial.total, total);
  await measure("unchangedRescan", 5, async () => {
    await service.scan();
    assert.equal(service.getSummary().version, initial.version);
  });
  await measure("newSearch", 7, async i => {
    const result = await page({ ...sorted, query: "Study " + board(i + 20) });
    assert.equal(result.total, perBoard);
    assert.ok(result.assets.every(a => a.boardId === board(i + 20)));
    assert.equal(result.boards.length, boards);
  });

  const ids = new Set();
  await measure("allPagesWithJSON", 1, async () => {
    let cursor = null;
    report.pages = 0;
    do {
      const result = await page({ ...sorted, cursor });
      assert.equal(result.version, initial.version);
      assert.equal(result.total, total);
      assert.equal(result.boards.length, boards);
      assert.ok(result.assets.length > 0 && result.assets.length <= 30);
      JSON.stringify(result);
      for (const asset of result.assets) {
        const n = ids.size;
        assert.ok(!ids.has(asset.id));
        assert.equal(asset.pinId, String(1000000 + n));
        assert.equal(asset.width, n % 2 ? 32 : 16);
        assert.equal(asset.boardId, board(Math.floor(n / perBoard)));
        ids.add(asset.id);
      }
      report.pages++;
      cursor = result.nextCursor;
      if (cursor) assert.equal(cursor, String(ids.size));
    } while (cursor);
  });
  assert.equal(report.pages, Math.ceil(total / 30));
  assert.equal(ids.size, total);
  // Simulate a side panel and a standalone panel paging through different views.
  await readPage(latest, 0);
  await measure("twoViewsInterleaved8", 7, async () => {
    for (let i = 0; i < 4; i++) {
      await readPage(sorted, i);
      await readPage(latest, i);
    }
  });

  // Exercise replacement and movement without changing the total asset count.
  await writeFile(join(inboxRoot, board(0), title(0)), large);
  await rename(join(inboxRoot, board(0), title(1)), join(inboxRoot, board(2), title(1)));
  await writeFile(join(inboxRoot, board(3), "新增__pin-9999999.png"), small);
  await unlink(join(inboxRoot, board(1), title(110)));
  await measure("rescanAfterEdits", 1, () => service.scan());
  assert.equal(service.getSummary().version, initial.version + 1);
  assert.equal(service.getSummary().total, total);
  assert.equal((await page(sorted)).assets[0].width, 32);
  assert.equal((await page(sorted)).total, total - 1);
  assert.equal((await page({ boardId: board(2), query: "1000001" })).total, 1);
  assert.equal((await page({ query: "新增" })).assets[0].pinId, "9999999");
} finally {
  try { await service.close(); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
console.log(JSON.stringify(report, null, 2));
