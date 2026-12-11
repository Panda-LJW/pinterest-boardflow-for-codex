import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { encodeMessage, readMessages, handleMessage, installConnector, registryArgs } from "../dist/connector.bundle.js";
import { PanelDaemonClient } from "../dist/server.bundle.js";

const cli = fileURLToPath(new URL("../dist/connector.bundle.js", import.meta.url));
const exec = promisify(execFile);
const id = "b".repeat(32);
async function collect(input) {
  const results = [];
  for await (const value of input) results.push(value);
  return results;
}
const frame = chunks => readMessages(Readable.from(chunks));

test("native framing handles byte splits, multiple messages, malformed JSON and truncated lengths", async () => {
  const messages = [{ cmd: "open" }, { cmd: "status", extra: "中文" }];
  const input = Buffer.concat(messages.map(encodeMessage));
  assert.equal(input.readUInt32LE(), Buffer.byteLength(JSON.stringify(messages[0])));
  assert.deepEqual(await collect(frame([...input].map(n => Buffer.from([n])))), messages);
  assert.deepEqual(await collect(frame([input])), messages);
  assert.deepEqual(await collect(frame([Buffer.from([1, 0, 0, 0, 123]), input])), [null, ...messages]);
  for (const bytes of [input.subarray(0, 2), input.subarray(0, 6), Buffer.from([255, 255, 255, 255]), Buffer.alloc(4)]) {
    await assert.rejects(collect(frame([bytes])), /长度|不完整/);
  }
});

test("native commands never forward paths, URLs, extra fields or arbitrary daemon methods", async () => {
  const calls = [];
  const daemon = {
    async status() { calls.push("status"); return { status: "stopped", inbox: { secret: true } }; },
    async call(method, ref) { calls.push([method, ref]); return { url: "url", port: 123, referenceSessionId: id, pid: 1 }; }
  };
  assert.deepEqual(await handleMessage({ cmd: "open", referenceSessionId: id }, daemon), { url: "url", port: 123, referenceSessionId: id });
  assert.equal((await handleMessage({ cmd: "status" }, daemon)).status, "stopped");
  for (const message of [null, [], {}, { cmd: "shutdown" }, { cmd: "open", path: "/tmp" }, { cmd: "open", url: "file:///" },
    { cmd: "status", referenceSessionId: id }, { cmd: "open", referenceSessionId: null }, { cmd: "open", referenceSessionId: "x" }]) {
    assert.ok((await handleMessage(message, daemon)).error);
  }
  assert.deepEqual(calls, [["open", id], "status"]);
});

for (const platform of ["darwin", "win32"]) test("temporary " + platform + " install and uninstall are idempotent", async t => {
  const root = await mkdtemp(join(tmpdir(), "bf-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const previous = process.env.BOARDFLOW_CONNECTOR_INSTALL_ROOT;
  process.env.BOARDFLOW_CONNECTOR_INSTALL_ROOT = root;
  t.after(() => { if (previous === undefined) delete process.env.BOARDFLOW_CONNECTOR_INSTALL_ROOT; else process.env.BOARDFLOW_CONNECTOR_INSTALL_ROOT = previous; });
  const run = action => platform === process.platform
    ? exec(process.execPath, [cli, "--" + action], { env: process.env })
    : installConnector(action, platform);
  await run("install");
  const path = join(root, "com.boardflow.connector.json");
  const json = await readFile(path, "utf8");
  const manifest = JSON.parse(json);
  assert.equal(dirname(manifest.path), root);
  assert.equal(basename(manifest.path), "com.boardflow.connector." + (platform === "win32" ? "cmd" : "sh"));
  assert.equal(manifest.type, "stdio");
  assert.deepEqual(manifest.allowed_origins, ["chrome-extension://oohnfleccdmfbggpnfdefgpbiabdhnke/"]);
  const script = await readFile(manifest.path, "utf8");
  assert.ok(script.includes(process.execPath));
  assert.ok(script.includes(cli));
  if (platform === "darwin" && process.platform !== "win32") assert.ok((await stat(manifest.path)).mode & 0o100);
  if (platform === "win32") {
    const key = "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.boardflow.connector";
    assert.deepEqual(registryArgs("install", path), ["ADD", key, "/ve", "/t", "REG_SZ", "/d", path, "/f"]);
    assert.deepEqual(registryArgs("uninstall", path), ["DELETE", key, "/f"]);
  }
  await run("install");
  assert.equal(await readFile(path, "utf8"), json);
  assert.equal(await readFile(manifest.path, "utf8"), script);
  await run("uninstall");
  await run("uninstall");
  assert.deepEqual(await readdir(root), []);
});

test("stdio connector starts the shared daemon, preserves the MCP basket and survives host exit", async t => {
  const root = await mkdtemp(join(tmpdir(), "bf-native-"));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 20, retryDelay: 100 }));
  const old = {};
  for (const [key, path] of Object.entries({ PINTEREST_INBOX_DIR: join(root, "inbox"), PINTEREST_PANEL_STATE_DIR: join(root, "state") })) {
    old[key] = process.env[key];
    process.env[key] = path;
  }
  const daemon = new PanelDaemonClient();
  async function message(value) {
    const child = spawn(process.execPath, [cli], { stdio: ["pipe", "pipe", "pipe"] });
    const exit = new Promise((done, fail) => { child.once("error", fail); child.once("close", done); });
    child.stdin.end(encodeMessage(value));
    const replies = await collect(readMessages(child.stdout));
    assert.equal(await exit, 0);
    assert.equal(replies.length, 1);
    return replies[0];
  }
  try {
    assert.equal((await message({ cmd: "status" })).status, "stopped");
    const opened = await message({ cmd: "open" });
    assert.ifError(opened.error);
    assert.match(opened.referenceSessionId, /^[a-f0-9]{32}$/);
    assert.equal((await message({ cmd: "status" })).port, opened.port);
    assert.equal((await daemon.call("open", opened.referenceSessionId)).url, opened.url);
    assert.equal((await message({ cmd: "open", referenceSessionId: opened.referenceSessionId })).url, opened.url);
    assert.equal((await fetch(opened.url)).status, 200);
  } finally {
    try {
      const { pid } = await daemon.status();
      if (pid) {
        await daemon.call("shutdown");
        for (let n = 0; n < 150; n++) {
          try { process.kill(pid, 0); } catch { break; }
          await delay(20);
        }
      }
    } finally {
      for (const [key, value] of Object.entries(old)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }
});
