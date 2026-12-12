import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

const extensionRoot = new URL("../", import.meta.url);

function waitUntil(predicate, timeoutMs = 2000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) resolve();
      else if (Date.now() - started > timeoutMs) reject(new Error("Timed out waiting for extension queue"));
      else setTimeout(poll, 5);
    };
    poll();
  });
}

async function createHarness(fetchImpl, convertImpl = null, simulation = {}) {
  const sharedSource = await readFile(new URL("shared.js", extensionRoot), "utf8");
  const backgroundSource = await readFile(new URL("background.js", extensionRoot), "utf8");
  const downloadCalls = [];
  const filenameSuggestions = [];
  const progress = [];
  const cancelled = [];
  const states = new Map();
  const pendingCallbacks = [];
  let onChanged;
  let onDeterminingFilename;
  let onMessage;
  let nextId = 1;
  const runtime = {
    id: "pinterest-inbox-test",
    lastError: null,
    onInstalled: { addListener() {} },
    onMessage: { addListener(listener) { onMessage = listener; } },
    sendMessage(message, callback) {
      if (message.type === "pinterestInboxConvertImage") {
        Promise.resolve(convertImpl?.(message) ?? { ok: false, error: "missing converter" }).then(callback);
        return;
      }
      callback?.({ ok: true });
    }
  };
  const context = {
    URL,
    AbortController,
    console,
    crypto: { randomUUID: () => "generated-job" },
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    globalThis: null,
    importScripts() {},
    chrome: {
      runtime,
      storage: simulation.storage,
      sidePanel: { async setPanelBehavior() {} },
      contextMenus: { onClicked: { addListener() {} } },
      offscreen: {
        async hasDocument() { return true; },
        async createDocument() {}
      },
      tabs: { sendMessage(_tabId, payload, callback) { progress.push(payload); callback?.(); } },
      downloads: {
        onChanged: { addListener(listener) { onChanged = listener; } },
        onDeterminingFilename: { addListener(listener) { onDeterminingFilename = listener; } },
        download(options, callback) {
          const id = nextId++;
          downloadCalls.push(options);
          onDeterminingFilename({ id, url: options.url, filename: new URL(options.url).pathname.split("/").pop(), byExtensionId: runtime.id }, (suggestion = {}) => filenameSuggestions.push(suggestion));
          states.set(id, simulation.completeBeforeCallback ? "complete" : "in_progress");
          if (simulation.completeBeforeCallback) onChanged({ id, state: { current: "complete" } });
          if (simulation.holdDownloadCallback) pendingCallbacks.push(() => callback(id));
          else callback(id);
        },
        search(query, callback) { callback([{ id: query.id, state: states.get(query.id) }]); },
        cancel(id, callback) {
          cancelled.push(id); states.set(id, "interrupted");
          onChanged({ id, state: { current: "interrupted" } }); callback?.();
        }
      }
    }
  };
  context.globalThis = context;
  runInNewContext(sharedSource, context);
  runInNewContext(backgroundSource, context);
  return {
    downloadCalls,
    filenameSuggestions,
    progress,
    cancelled,
    pendingJobs() { return runInNewContext("jobs.size", context); },
    submit(message) {
      return new Promise(resolve => {
        if (!onMessage(message, { tab: { id: 7 } }, resolve)) resolve(null);
      });
    },
    releaseDownload() { pendingCallbacks.shift()?.(); },
    enqueue(message) {
      let response;
      onMessage(message, { tab: { id: 7 } }, (value) => { response = value; });
      return response;
    },
    complete(downloadId, state = "complete") {
      states.set(downloadId, state);
      onChanged({ id: downloadId, state: { current: state } });
    }
  };
}

function successfulOriginal(url) {
  const extension = new URL(url).pathname.split(".").pop();
  const contentType = extension === "png" ? "image/png" : extension === "webp" ? "image/webp" : "image/jpeg";
  return Promise.resolve({ ok: true, url, headers: { get: () => contentType } });
}

function queuedDownload(id) {
  return { type: "pinterestInboxEnqueue", jobId: id, quality: "original",
    assets: [{ pinId: id, boardSlug: "board", title: id, imageUrl: "https://i.pinimg.com/736x/" + id + ".jpg" }] };
}

async function restartingWorker() {
  const message = queuedDownload("old");
  const saved = {
    jobs: [{ jobId: "old", tabId: 7, quality: "original", pending: 1, total: 1, cancelled: false,
      success: 0, failed: 0, skipped: 0, originalUnavailable: 0, processingFailed: 0 }],
    items: [{ jobId: "old", asset: message.assets[0] }]
  };
  const writes = [];
  let restore;
  const session = {
    get: () => new Promise(resolve => { restore = () => resolve({ queueState: saved }); }),
    set: async value => { writes.push(structuredClone(value.queueState)); }
  };
  const h = await createHarness(successfulOriginal, null, { storage: { session }, completeBeforeCallback: true });
  return { ...h, restore, writes };
}

test("cancelling a restored job during worker startup waits for the saved queue", async () => {
  const h = await restartingWorker();
  const reply = h.submit({ type: "pinterestInboxCancel", jobId: "old" });
  h.restore();
  const response = await reply;
  assert.equal(response?.status?.cancelled, true);
  await waitUntil(() => h.progress.at(-1)?.status.done);
  assert.equal(h.downloadCalls.length, 0);
  assert.equal(h.writes.at(-1).items.length, 0);
  assert.equal(h.pendingJobs(), 0);
});

test("startup never overwrites pending work or duplicates a job if a message arrives during restore", async () => {
  const h = await restartingWorker();
  const repeated = h.submit(queuedDownload("old"));
  const added = h.submit(queuedDownload("new"));
  const premature = h.writes.length;
  h.restore();
  await Promise.all([repeated, added]);
  await waitUntil(() => h.progress.some(p => p.status.jobId === "new" && p.status.done));
  assert.equal(premature, 0);
  assert.deepEqual(h.downloadCalls.map(call => call.filename),
    ["PinterestInbox/board/old__pin-old.jpg", "PinterestInbox/board/new__pin-new.jpg"]);
  assert.deepEqual(h.writes.at(-1), { jobs: [], items: [] });
  assert.equal(h.pendingJobs(), 0);
});

test("a second submission cannot replace a running job or keep a finished job in memory", async () => {
  const h = await createHarness(successfulOriginal);
  h.enqueue(queuedDownload("live"));
  await waitUntil(() => h.downloadCalls.length === 1);
  const reply = h.enqueue(queuedDownload("live"));
  assert.equal(reply.status.pending, 1);
  h.complete(1);
  await waitUntil(() => h.progress.some(p => p.status.done));
  assert.equal(h.pendingJobs(), 0);
  assert.equal(h.downloadCalls.length, 1);
  assert.equal(h.enqueue({ ...queuedDownload("empty"), assets: [] }).status.done, true);
  assert.equal(h.pendingJobs(), 0);
});

test("download queue resolves originals, stays sequential, and retries once", async () => {
  const harness = await createHarness(successfulOriginal);
  const response = harness.enqueue({
    type: "pinterestInboxEnqueue",
    jobId: "job-1",
    assets: [
      { pinId: "1", boardSlug: "board", title: "one", imageUrl: "https://i.pinimg.com/736x/a/one.jpg" },
      { pinId: "2", boardSlug: "board", title: "two", imageUrl: "https://i.pinimg.com/474x/a/two.png" }
    ],
    quality: "original"
  });
  assert.equal(response.status.pending, 2);
  await waitUntil(() => harness.downloadCalls.length === 1);
  harness.complete(1, "interrupted");
  await waitUntil(() => harness.downloadCalls.length === 2);
  harness.complete(2);
  await waitUntil(() => harness.downloadCalls.length === 3);
  harness.complete(3);
  await waitUntil(() => harness.progress.some((item) => item.status?.done));

  assert.deepEqual(harness.downloadCalls.map((item) => item.url), [
    "https://i.pinimg.com/originals/a/one.jpg",
    "https://i.pinimg.com/originals/a/one.jpg",
    "https://i.pinimg.com/originals/a/two.png"
  ]);
  assert.deepEqual(harness.downloadCalls.map((item) => item.filename), [
    "PinterestInbox/board/one__pin-1.jpg",
    "PinterestInbox/board/one__pin-1.jpg",
    "PinterestInbox/board/two__pin-2.png"
  ]);
  assert.deepEqual(harness.filenameSuggestions.map((item) => item.filename), [
    "PinterestInbox/board/one__pin-1.jpg",
    "PinterestInbox/board/one__pin-1.jpg",
    "PinterestInbox/board/two__pin-2.png"
  ]);
  assert.ok(harness.filenameSuggestions.every((item) => item.conflictAction === "overwrite"));
  const final = harness.progress.findLast((item) => item.status?.done).status;
  assert.equal(final.success, 2);
  assert.equal(final.failed, 0);
  assert.equal(final.skipped, 0);
  assert.equal(final.originalUnavailable, 0);
});

test("a download completed before Chrome returns its ID is recognized without retry or delay", async () => {
  const harness = await createHarness(successfulOriginal, null, { completeBeforeCallback: true });
  harness.enqueue({type:"pinterestInboxEnqueue",jobId:"fast",quality:"original",assets:[
    {pinId:"81",boardSlug:"board",title:"fast",imageUrl:"https://i.pinimg.com/736x/fast.jpg"}
  ]});
  await waitUntil(() => harness.progress.some(item => item.status?.done));
  assert.equal(harness.downloadCalls.length, 1);
  assert.equal(harness.progress.at(-1).status.success, 1);
});

test("cancelling while Chrome assigns a download ID cancels that download once its ID arrives", async () => {
  const harness = await createHarness(successfulOriginal, null, { holdDownloadCallback: true });
  harness.enqueue({type:"pinterestInboxEnqueue",jobId:"cancel-early",quality:"original",assets:[
    {pinId:"82",boardSlug:"board",title:"cancel",imageUrl:"https://i.pinimg.com/736x/cancel.jpg"},
    {pinId:"83",boardSlug:"board",title:"queued",imageUrl:"https://i.pinimg.com/736x/queued.jpg"}
  ]});
  await waitUntil(() => harness.downloadCalls.length === 1);
  const result=harness.enqueue({type:"pinterestInboxCancel",jobId:"cancel-early"});
  assert.equal(result.status.done, false);
  harness.releaseDownload();
  await waitUntil(() => harness.progress.some(item => item.status?.done));
  assert.deepEqual(harness.cancelled, [1]);
  assert.equal(harness.downloadCalls.length, 1);
  assert.equal(harness.progress.at(-1).status.pending, 0);
  assert.equal(harness.progress.at(-1).status.cancelled, true);
});

test("cancelling during originals probing skips conversion and download", async () => {
  const probes=[];
  let conversions=0;
  const harness=await createHarness(url=>new Promise(resolve=>probes.push(()=>resolve({ok:true,url,headers:{get:()=>"image/jpeg"}}))),()=>{conversions++;});
  harness.enqueue({type:"pinterestInboxEnqueue",jobId:"cancel-probe",quality:"high",assets:[
    {pinId:"84",boardSlug:"board",title:"probe",imageUrl:"https://i.pinimg.com/736x/probe.jpg"}
  ]});
  harness.enqueue({type:"pinterestInboxCancel",jobId:"cancel-probe"});
  probes.forEach(finish=>finish());
  await waitUntil(()=>harness.progress.some(item=>item.status?.done));
  assert.equal(conversions,0);
  assert.equal(harness.downloadCalls.length,0);
});

test("keeps WebP only when it is the sole available originals asset", async () => {
  const probes = [];
  const harness = await createHarness(async (url) => {
    probes.push(url);
    const isWebp = url.endsWith(".webp");
    return { ok: isWebp, url, headers: { get: () => isWebp ? "image/webp" : "text/html" } };
  });
  harness.enqueue({
    type: "pinterestInboxEnqueue",
    jobId: "job-webp",
    assets: [{ pinId: "3", boardSlug: "board", title: "native-webp", imageUrl: "https://i.pinimg.com/736x/b/native.webp" }],
    quality: "original"
  });
  await waitUntil(() => harness.downloadCalls.length === 1);
  assert.deepEqual(probes, [
    "https://i.pinimg.com/originals/b/native.jpg",
    "https://i.pinimg.com/originals/b/native.jpeg",
    "https://i.pinimg.com/originals/b/native.png",
    "https://i.pinimg.com/originals/b/native.webp"
  ]);
  assert.equal(harness.downloadCalls[0].url, "https://i.pinimg.com/originals/b/native.webp");
  assert.equal(harness.downloadCalls[0].filename, "PinterestInbox/board/native-webp__pin-3.webp");
  harness.complete(1);
  await waitUntil(() => harness.progress.some((item) => item.status?.done));
  assert.equal(harness.progress.findLast((item) => item.status?.done).status.success, 1);
});

test("skips an item when no JPG, PNG, or WebP originals asset exists", async () => {
  const harness = await createHarness(async (url) => ({
    ok: false,
    url,
    headers: { get: () => "text/html" }
  }));
  harness.enqueue({
    type: "pinterestInboxEnqueue",
    jobId: "job-missing",
    assets: [{ pinId: "4", boardSlug: "board", title: "missing", imageUrl: "https://i.pinimg.com/736x/c/missing.jpg" }],
    quality: "original"
  });
  await waitUntil(() => harness.progress.some((item) => item.status?.done));
  assert.equal(harness.downloadCalls.length, 0);
  const final = harness.progress.findLast((item) => item.status?.done).status;
  assert.equal(final.success, 0);
  assert.equal(final.skipped, 1);
  assert.equal(final.originalUnavailable, 1);
});

test("high and light jobs download the processed blob with the verified output extension", async () => {
  const conversions = [];
  const harness = await createHarness(successfulOriginal, (message) => {
    conversions.push(message);
    return {
      ok: true,
      requestId: message.requestId,
      url: `blob:chrome-extension://test/${message.requestId}`,
      extension: message.quality === "light" ? ".jpg" : ".png",
      sourceBytes: 3_000_000,
      outputBytes: 300_000
    };
  });
  harness.enqueue({
    type: "pinterestInboxEnqueue",
    jobId: "job-light",
    quality: "light",
    assets: [{ pinId: "5", boardSlug: "board", title: "light", imageUrl: "https://i.pinimg.com/736x/d/light.png" }]
  });
  await waitUntil(() => harness.downloadCalls.length === 1);
  assert.equal(conversions[0].quality, "light");
  assert.equal(conversions[0].url, "https://i.pinimg.com/originals/d/light.png");
  assert.equal(conversions[0].sourceExtension, ".png");
  assert.match(harness.downloadCalls[0].url, /^blob:chrome-extension:\/\/test\//);
  assert.equal(harness.downloadCalls[0].filename, "PinterestInbox/board/light__pin-5.jpg");
  harness.complete(1);
  await waitUntil(() => harness.progress.some((item) => item.status?.done));
  const final = harness.progress.findLast((item) => item.status?.done).status;
  assert.equal(final.quality, "light");
  assert.equal(final.processingFailed, 0);
});

test("reports an explicit processing failure instead of downloading a thumbnail fallback", async () => {
  const harness = await createHarness(successfulOriginal, () => ({ ok: false, error: "JPEG 编码失败" }));
  harness.enqueue({
    type: "pinterestInboxEnqueue",
    jobId: "job-processing-failure",
    quality: "high",
    assets: [{ pinId: "6", boardSlug: "board", title: "failure", imageUrl: "https://i.pinimg.com/736x/e/failure.jpg" }]
  });
  await waitUntil(() => harness.progress.some((item) => item.status?.done));
  assert.equal(harness.downloadCalls.length, 0);
  const final = harness.progress.findLast((item) => item.status?.done).status;
  assert.equal(final.failed, 1);
  assert.equal(final.processingFailed, 1);
  assert.equal(final.lastError, "JPEG 编码失败");
});

test("smart-light preserves a WebP originals asset without invoking the converter", async () => {
  let conversionCount = 0;
  const harness = await createHarness(async (url) => {
    const isWebp = url.endsWith(".webp");
    return { ok: isWebp, url, headers: { get: () => isWebp ? "image/webp" : "text/html" } };
  }, () => {
    conversionCount += 1;
    return { ok: false, error: "converter should not run" };
  });
  harness.enqueue({
    type: "pinterestInboxEnqueue",
    jobId: "job-smart-webp",
    quality: "light",
    assets: [{ pinId: "7", boardSlug: "board", title: "smart-webp", imageUrl: "https://i.pinimg.com/736x/f/smart.webp" }]
  });
  await waitUntil(() => harness.downloadCalls.length === 1);
  assert.equal(conversionCount, 0);
  assert.equal(harness.downloadCalls[0].url, "https://i.pinimg.com/originals/f/smart.webp");
  assert.equal(harness.downloadCalls[0].filename, "PinterestInbox/board/smart-webp__pin-7.webp");
  harness.complete(1);
  await waitUntil(() => harness.progress.some((item) => item.status?.done));
  assert.equal(harness.progress.findLast((item) => item.status?.done).status.success, 1);
});

test("new single-image jobs join the existing queue in click order while the first downloads", async()=>{
 const h=await createHarness(successfulOriginal);
 const add=id=>h.enqueue({type:'pinterestInboxEnqueue',jobId:`click-${id}`,quality:'original',assets:[{pinId:String(id),boardSlug:'board',title:`image-${id}`,imageUrl:`https://i.pinimg.com/736x/image-${id}.jpg`}]});
 add(1);await waitUntil(()=>h.downloadCalls.length===1);add(2);add(3);
 assert.equal(h.downloadCalls.length,1,'later clicks must wait for the active download');
 h.complete(1);await waitUntil(()=>h.downloadCalls.length===2);h.complete(2);
 await waitUntil(()=>h.downloadCalls.length===3);h.complete(3);
 await waitUntil(()=>h.progress.filter(p=>p.status.done).length===3);
 assert.deepEqual(h.downloadCalls.map(d=>d.filename),[1,2,3].map(id=>`PinterestInbox/board/image-${id}__pin-${id}.jpg`));
});

test("cancelling the group of single-image jobs removes all waiting downloads",async()=>{
 const h=await createHarness(successfulOriginal);
 for(const id of [1,2,3])h.enqueue({type:'pinterestInboxEnqueue',jobId:`group-${id}`,quality:'original',assets:[{pinId:String(id),boardSlug:'board',title:String(id),imageUrl:`https://i.pinimg.com/736x/${id}.jpg`}]});
 await waitUntil(()=>h.downloadCalls.length===1);
 for(const id of [1,2,3])h.enqueue({type:'pinterestInboxCancel',jobId:`group-${id}`});
 await waitUntil(()=>h.progress.filter(p=>p.status.done).length===3);
 assert.equal(h.downloadCalls.length,1);assert.deepEqual(h.cancelled,[1]);
 assert.ok(h.progress.filter(p=>p.status.done).every(p=>p.status.cancelled));
});

test("probes only the preferred originals format when it exists", async () => {
  const probes = [];
  const h = await createHarness((url) => { probes.push(url); return successfulOriginal(url); });
  h.enqueue({type:"pinterestInboxEnqueue",jobId:"probe-once",quality:"original",assets:[
    {pinId:"90",boardSlug:"board",title:"one",imageUrl:"https://i.pinimg.com/736x/p/one.jpg"}
  ]});
  await waitUntil(() => h.downloadCalls.length === 1);
  assert.deepEqual(probes, ["https://i.pinimg.com/originals/p/one.jpg"]);
  h.complete(1);
  await waitUntil(() => h.progress.some((item) => item.status?.done));
});

test("progress reports carry per-pin downloading and saved states", async () => {
  const h = await createHarness(successfulOriginal);
  h.enqueue({type:"pinterestInboxEnqueue",jobId:"states",quality:"original",assets:[
    {pinId:"91",boardSlug:"board",title:"a",imageUrl:"https://i.pinimg.com/736x/s/a.jpg"},
    {pinId:"92",boardSlug:"board",title:"b",imageUrl:"https://i.pinimg.com/736x/s/b.jpg"}
  ]});
  await waitUntil(() => h.downloadCalls.length === 1);
  h.complete(1);
  await waitUntil(() => h.downloadCalls.length === 2);
  h.complete(2, "interrupted");
  await waitUntil(() => h.downloadCalls.length === 3);
  h.complete(3, "interrupted");
  await waitUntil(() => h.progress.some((item) => item.status?.done));
  const items = h.progress.filter((p) => p.item).map((p) => `${p.item.pinId}:${p.item.state}`);
  assert.deepEqual(items, ["91:downloading", "91:saved", "92:downloading", "92:failed"]);
  assert.equal(h.progress.at(-1).item.state, "failed");
});
