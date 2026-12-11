import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { EXTENSION_ORIGIN } from "./extension.js";
import { PanelDaemonClient } from "./panel-daemon.js";
import { writeState } from "./persistent-state.js";
import { ReferenceError, REFERENCE_SESSION_PATTERN } from "./references.js";

const HOST = "com.boardflow.connector";
const bundle = fileURLToPath(import.meta.url);
const MAX_REQUEST = 8192;

// Chrome uses a uint32 in native byte order (little-endian on our supported machines).
export function encodeMessage(message: unknown) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

export async function* readMessages(input: AsyncIterable<Buffer>) {
  let buffer = Buffer.alloc(4);
  let offset = 0;
  let readingHeader = true;
  for await (const chunk of input) {
    let pos = 0;
    while (pos < chunk.length) {
      const copied = chunk.copy(buffer, offset, pos, pos + buffer.length - offset);
      offset += copied;
      pos += copied;
      if (offset !== buffer.length) continue;
      if (readingHeader) {
        const length = buffer.readUInt32LE();
        if (!length || length > MAX_REQUEST) throw new Error("本机消息长度无效");
        buffer = Buffer.alloc(length);
      } else {
        let message: unknown;
        try { message = JSON.parse(buffer.toString("utf8")); } catch { message = null; }
        yield message;
        buffer = Buffer.alloc(4);
      }
      offset = 0;
      readingHeader = !readingHeader;
    }
  }
  if (offset || !readingHeader) throw new Error("本机消息不完整");
}

export async function handleMessage(message: unknown, daemon: PanelDaemonClient) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return { error: "无效的连接器请求" };
  const { cmd, referenceSessionId } = message as Record<string, unknown>;
  const keys = Object.keys(message);
  if (cmd === "status" && keys.length === 1) {
    const { status, port } = await daemon.status();
    return { status, port };
  }
  if (cmd !== "open" || keys.some(key => key !== "cmd" && key !== "referenceSessionId")
    || (referenceSessionId !== undefined && (typeof referenceSessionId !== "string" || !REFERENCE_SESSION_PATTERN.test(referenceSessionId)))) {
    return { error: "连接器只接受 open、status 和有效的参考篮编号" };
  }
  const { url, referenceSessionId: id, port } = await daemon.call("open", referenceSessionId);
  return { url, referenceSessionId: id, port };
}

async function serve(input: AsyncIterable<Buffer>, output: Writable) {
  const daemon = new PanelDaemonClient();
  for await (const message of readMessages(input)) {
    const reply = await handleMessage(message, daemon).catch(error => ({
      error: error instanceof Error ? error.message : "看板服务启动失败",
      ...(error instanceof ReferenceError && error.status === 410 ? { code: "session_expired" } : {})
    }));
    await new Promise<void>((done, fail) => output.write(encodeMessage(reply), error => error ? fail(error) : done()));
  }
}

const registryKey = "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\" + HOST;
export function registryArgs(action: "install" | "uninstall", manifest: string) {
  return action === "install" ? ["ADD", registryKey, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"] : ["DELETE", registryKey, "/f"];
}

function launcher(windows: boolean) {
  // Chrome need not inherit the terminal's environment. Preserve explicit library settings.
  const settings: [string, string][] = [];
  for (const key of ["PINTEREST_INBOX_DIR", "PINTEREST_INBOX_STAGING_DIR", "PINTEREST_PANEL_STATE_DIR", "PINTEREST_PANEL_PORT"]) {
    const value = process.env[key];
    if (value) settings.push([key, key.endsWith("_DIR") ? resolve(value) : value]);
  }
  if (windows) {
    const escape = (value: string) => {
      if (/["\r\n\0]/.test(value)) throw new Error("启动路径或配置含无效字符");
      return value.replaceAll("%", "%%");
    };
    return ["@echo off", "@chcp 65001 >nul", "setlocal DisableDelayedExpansion",
      ...settings.map(([key, value]) => 'set "' + key + '=' + escape(value) + '"'),
      '"' + escape(process.execPath) + '" "' + escape(bundle) + '"', ""].join("\r\n");
  }
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  return ["#!/bin/sh", ...settings.map(([key, value]) => `export ${key}=${quote(value)}`),
    `exec ${quote(process.execPath)} ${quote(bundle)}`, ""].join("\n");
}

export async function installConnector(action: "install" | "uninstall", platform = process.platform) {
  const override = process.env.BOARDFLOW_CONNECTOR_INSTALL_ROOT;
  if (platform !== "win32" && platform !== "darwin") throw new Error("本机连接器支持 macOS 和 Windows");
  const windows = platform === "win32";
  const root = override ? resolve(override) : windows
    ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "BoardFlow", "NativeMessagingHosts")
    : join(homedir(), "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts");
  const script = join(root, HOST + (windows ? ".cmd" : ".sh"));
  const manifest = join(root, HOST + ".json");
  if (action === "install") {
    await mkdir(root, { recursive: true });
    const temporary = script + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, launcher(windows), { mode: 0o700, flag: "wx" });
      if (!windows) await chmod(temporary, 0o700);
      await rename(temporary, script);
    } finally { await rm(temporary, { force: true }); }
    writeState(manifest, { name: HOST, description: "Pinterest BoardFlow 参考栏", path: script,
      type: "stdio", allowed_origins: [EXTENSION_ORIGIN + "/"] });
  }
  if (windows && !override) {
    const present = action === "install" || spawnSync("reg.exe", ["QUERY", registryKey], { windowsHide: true }).status === 0;
    if (present) {
      const result = spawnSync("reg.exe", registryArgs(action, manifest), { windowsHide: true });
      if (result.status !== 0) throw result.error ?? new Error("未能更新 Chrome 本机连接器注册表");
    }
  }
  if (action === "uninstall") {
    await Promise.all([rm(manifest, { force: true }), rm(script, { force: true })]);
  }
  console.log(action === "install" ? "已安装连接器" : "已卸载连接器", manifest, script);
  if (windows) console.log(override ? "测试目录，已跳过注册表" : registryKey);
}

if (process.argv[1] && resolve(process.argv[1]) === bundle) {
  const flag = process.argv[2];
  const run = flag === "--install" || flag === "--uninstall"
    ? installConnector(flag === "--install" ? "install" : "uninstall")
    : serve(process.stdin, process.stdout);
  run.catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
