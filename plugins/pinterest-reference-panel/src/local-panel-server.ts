import { createHmac, randomBytes } from "node:crypto";
import { writeWindowsClipboard } from "./platform.js";
import { constants, existsSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { copyClipboardImages, UnsupportedImageClipboard, type ClipboardWriter } from "./image-clipboard.js";
import { pipeline } from "node:stream/promises";
import { EXTENSION_ORIGIN } from "./extension.js";
import { InboxService, type InboxAsset } from "./inbox.js";
import { ReferenceError, ReferenceSessions, REFERENCE_SESSION_PATTERN } from "./references.js";

const LOOPBACK_HOST = "127.0.0.1";
const FRAME_ANCESTORS = `frame-ancestors 'self' ${EXTENSION_ORIGIN}`;
const IMAGE_TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".avif": "image/avif", ".gif": "image/gif" };
const MAX_JSON_BYTES = 2_048;
const MAX_TRASH_BATCH = 100;
const CLOSE_GRACE_MS = 500;
const ASSET_ID_PATTERN = /^[a-f0-9]{24}$/;

export type LocalPanelServerOptions = {
  inbox: InboxService;
  port?: number;
  assetRoot?: string;
  clipboardWriter?: ClipboardWriter;
  references?: ReferenceSessions;
};

export type LocalPanelServerHandle = {
  host: typeof LOOPBACK_HOST;
  port: number;
  url: string;
  close: () => Promise<void>;
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function commonHeaders() {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": FRAME_ANCESTORS,
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  };
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { ...commonHeaders(), "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function requestCookie(request: IncomingMessage, name: string) {
  const cookieHeader = request.headers.cookie ?? "";
  for (const entry of cookieHeader.split(";")) {
    const [key, ...parts] = entry.trim().split("=");
    if (key === name) return parts.join("=");
  }
  return null;
}

function assertLoopbackRequest(request: IncomingMessage, expectedHost: string) {
  const remoteAddress = request.socket.remoteAddress;
  if (remoteAddress !== LOOPBACK_HOST && remoteAddress !== `::ffff:${LOOPBACK_HOST}`) {
    throw new HttpError(403, "仅允许本机访问 Pinterest BoardFlow 面板");
  }
  if (request.headers.host !== expectedHost) {
    throw new HttpError(421, "请求主机与本地面板不匹配");
  }
}

function assertApiSession(request: IncomingMessage, sessionId: string, csrfToken: string, cookieName: string) {
  if (requestCookie(request, cookieName) !== sessionId) {
    throw new HttpError(401, "本地面板会话已失效，请刷新页面");
  }
  if (request.headers["x-pinterest-panel-token"] !== csrfToken) {
    throw new HttpError(403, "本地面板令牌无效，请刷新页面");
  }
}

function assertSameOriginMutation(request: IncomingMessage, origin: string) {
  if (request.headers.origin !== origin) {
    throw new HttpError(403, "拒绝来自其他页面的写操作");
  }
  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite && fetchSite !== "same-origin") {
    throw new HttpError(403, "拒绝跨站写操作");
  }
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "请求必须使用 JSON");
  }
}

async function readJson(request: IncomingMessage, maxBytes = MAX_JSON_BYTES) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) throw new HttpError(413, "请求内容过大");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "请求 JSON 无效");
  }
}

function parseAssetId(value: unknown) {
  if (typeof value !== "string" || !ASSET_ID_PATTERN.test(value)) {
    throw new HttpError(400, "素材 ID 无效");
  }
  return value;
}

function parseCopyRequest(body: unknown, key: "assetId" | "revision") {
  if (!body || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, key)
    || Object.keys(body).some(name => name !== key && name !== "format" && name !== "original")) {
    throw new HttpError(400, "复制请求无效");
  }
  const { format = "path", original = false } = body as { format?: unknown; original?: unknown };
  if ((format !== "path" && format !== "image") || typeof original !== "boolean") throw new HttpError(400, "复制选项无效");
  return { target: (body as Record<string, unknown>)[key], format, original };
}

function parsePort(value: number | undefined) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0 || value > 65_535) throw new Error("PINTEREST_PANEL_PORT 必须是 0 到 65535 的整数");
  return value;
}

function runClipboardCommand(command: "pbcopy" | "pbpaste", input: string, deadline: number) {
  return new Promise<Buffer>((resolveCommand, rejectCommand) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) { rejectCommand(new Error("clipboard timeout")); return; }
    const child = spawn(`/usr/bin/${command}`, command === "pbpaste" ? ["-Prefer", "txt"] : [], {
      stdio: ["pipe", "pipe", "ignore"],
      // GUI/MCP hosts may use C or no locale. pbcopy can exit 0 yet discard
      // non-ASCII input in that environment; stdin's UTF-8 flag alone is insufficient.
      env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8" }
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectCommand(error); else resolveCommand(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("clipboard timeout"));
    }, remaining);
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.byteLength;
      if (size > 16_384) {
        child.kill("SIGKILL");
        finish(new Error("clipboard content changed"));
      } else chunks.push(Buffer.from(chunk));
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (code === 0) finish();
      else finish(new Error("clipboard command failed"));
    });
    child.stdin.once("error", (error) => finish(error));
    child.stdin.end(input, "utf8");
  });
}

export async function writeTextToMacClipboard(text: string) {
  if (process.platform === "win32") return writeTextToWindowsClipboard(text);
  if (process.platform !== "darwin" || !existsSync("/usr/bin/pbcopy") || !existsSync("/usr/bin/pbpaste")) {
    throw new HttpError(503, "当前系统没有可用的剪贴板服务");
  }
  if (!text || text.includes("\0") || Buffer.byteLength(text, "utf8") > 16_384) {
    throw new HttpError(400, "待复制路径无效或过长");
  }
  try {
    const deadline = Date.now() + 5_000;
    await runClipboardCommand("pbcopy", text, deadline);
    const copied = await runClipboardCommand("pbpaste", "", deadline);
    if (!copied.equals(Buffer.from(text, "utf8"))) throw new Error("clipboard verification failed");
  } catch {
    // Never return clipboard contents or paths in an HTTP error, and never
    // retry automatically: another application may have just copied something.
    throw new HttpError(503, "未能确认路径已写入剪贴板，请重新复制");
  }
}

// Windows: Set-Clipboard via PowerShell, then read back and compare, like pbcopy/pbpaste.
async function writeTextToWindowsClipboard(text: string) {
  if (!text || text.includes("\0") || Buffer.byteLength(text, "utf8") > 16_384) {
    throw new HttpError(400, "待复制路径无效或过长");
  }
  try {
    const copied = await writeWindowsClipboard(text, 8_000);
    // The clipboard may normalise line endings and append a trailing newline.
    const normalise = (value: string) => value.replace(/\r\n/g, "\n").replace(/\n+$/, "");
    if (normalise(copied) !== normalise(text)) throw new Error("clipboard verification failed");
  } catch {
    throw new HttpError(503, "未能确认路径已写入剪贴板，请重新复制");
  }
}

/** Platform-neutral name; the old export stays for compatibility. */
export const writeTextToClipboard = writeTextToMacClipboard;

export async function startLocalPanelServer(options: LocalPanelServerOptions): Promise<LocalPanelServerHandle> {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const assetRoot = options.assetRoot ?? join(moduleDirectory, "../assets");
  const [htmlTemplate, css, javascript] = await Promise.all([
    readFile(join(assetRoot, "local-panel.html"), "utf8"),
    readFile(join(assetRoot, "local-panel.css"), "utf8"),
    readFile(join(assetRoot, "local-panel.js"), "utf8")
  ]);
  const writePath = options.clipboardWriter ?? writeTextToClipboard;
  async function copyImages(files: string[], original: boolean) {
    try {
      return await copyClipboardImages(files, original, options.clipboardWriter);
    } catch (error) {
      const nativeError = error as NodeJS.ErrnoException | null;
      const missingTool = nativeError?.code === "ENOENT" && nativeError.syscall?.startsWith("spawn");
      if (error instanceof UnsupportedImageClipboard || missingTool) {
        throw new HttpError(503, "当前系统不支持复制图片，可复制路径");
      }
      throw new HttpError(503, "未能确认图片已写入剪贴板");
    }
  }
  const references = options.references ?? new ReferenceSessions(options.inbox);
  const sessionId = randomBytes(24).toString("base64url");
  const csrfToken = randomBytes(24).toString("base64url");
  let origin = "";
  let expectedHost = "";
  let cookieName = "";

  // One read-only URL authorizes exactly one indexed file version. The panel cookie
  // and API token never leave the iframe. Restarting the service invalidates all links.
  const dragSecret = randomBytes(32);
  function originalLink(asset: InboxAsset) {
    const fileName = basename(asset.sourcePath);
    const key = createHmac("sha256", dragSecret).update(asset.id + ":" + asset.signature).digest("base64url");
    return { url: `/originals/${asset.id}/${key}/${encodeURIComponent(fileName)}`, fileName, mime: IMAGE_TYPES[asset.extension] };
  }

  async function sendOriginal(response: ServerResponse, id: string, signedPath?: string) {
    const asset = await options.inbox.resolveAsset(id);
    if (!asset || (signedPath && originalLink(asset).url !== signedPath)) throw new HttpError(404, "原图已不可用");
    const file = await open(asset.sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new HttpError(404, "原图不可用");
      if (!signedPath && info.size > 64 * 1024 * 1024) throw new HttpError(413, "原图超过 64 MB，请复制路径后查看");
      const current = await options.inbox.resolveAsset(id);
      if (!current || current.sourcePath !== asset.sourcePath || (signedPath &&
        (current.signature !== asset.signature || info.size !== asset.size || info.mtime.toISOString() !== asset.updatedAt))) {
        throw new HttpError(409, "原图已变化，请刷新后重试");
      }
      const mime = IMAGE_TYPES[asset.extension];
      if (!mime) throw new HttpError(415, "暂不支持此格式");
      response.writeHead(200, { ...commonHeaders(), "Content-Type": mime, "Content-Length": info.size,
        ...(signedPath ? { "Cross-Origin-Resource-Policy": "cross-origin" } : {}) });
      await pipeline(file.createReadStream(), response);
    } finally { await file.close(); }
  }

  const httpServer = createServer((request, response) => {
    void (async () => {
      assertLoopbackRequest(request, expectedHost);
      const method = request.method ?? "GET";
      const requestUrl = new URL(request.url ?? "/", origin);

      if (method === "GET" && requestUrl.pathname === "/") {
        const referenceSessionId = requestUrl.searchParams.get("ref") ?? "";
        if (referenceSessionId && !REFERENCE_SESSION_PATTERN.test(referenceSessionId)) throw new HttpError(400, "参考会话地址无效");
        const embedded = requestUrl.searchParams.get("embed") === "sidepanel";
        const html = htmlTemplate.replace("__SIDEPANEL_ATTRIBUTE__", embedded ? ` data-sidepanel-parent="${EXTENSION_ORIGIN}"` : "")
          .replace("__PINTEREST_PANEL_TOKEN__", csrfToken)
          .replace("__PINTEREST_REFERENCE_SESSION__", referenceSessionId);
        response.writeHead(200, {
          ...commonHeaders(),
          "Content-Security-Policy": `default-src 'self'; img-src 'self' blob: data:; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; ${FRAME_ANCESTORS}; form-action 'none'`,
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": `${cookieName}=${sessionId}; HttpOnly; ${embedded ? "SameSite=None; Secure; Partitioned" : "SameSite=Strict"}; Path=/`
        });
        response.end(html);
        return;
      }
      if (method === "GET" && requestUrl.pathname === "/local-panel.css") {
        response.writeHead(200, { ...commonHeaders(), "Content-Type": "text/css; charset=utf-8" });
        response.end(css);
        return;
      }
      if (method === "GET" && requestUrl.pathname === "/local-panel.js") {
        response.writeHead(200, { ...commonHeaders(), "Content-Type": "text/javascript; charset=utf-8" });
        response.end(javascript);
        return;
      }
      if (method === "GET" && requestUrl.pathname === "/favicon.ico") {
        response.writeHead(204, commonHeaders());
        response.end();
        return;
      }

      const original = method === "GET" && requestUrl.pathname.match(/^\/originals\/([a-f0-9]{24})\/[A-Za-z0-9_-]{43}\/[^/]+$/);
      if (original) return sendOriginal(response, original[1]!, requestUrl.pathname);
      if (!requestUrl.pathname.startsWith("/api/")) throw new HttpError(404, "页面不存在");
      assertApiSession(request, sessionId, csrfToken, cookieName);

      const referenceSessionId = () => {
        const id = request.headers["x-pinterest-reference-session"];
        if (typeof id !== "string") throw new HttpError(400, "请从当前 AI 助手任务打开参考篮");
        references.require(id);
        return id;
      };

      if (method === "GET" && requestUrl.pathname === "/api/references") {
        sendJson(response, 200, await references.describe(referenceSessionId()));
        return;
      }

      if (method === "GET" && requestUrl.pathname === "/api/status") {
        const knownVersionRaw = requestUrl.searchParams.get("knownVersion");
        const knownVersion = knownVersionRaw && /^\d+$/.test(knownVersionRaw) ? Number.parseInt(knownVersionRaw, 10) : null;
        const summary = options.inbox.getSummary();
        sendJson(response, 200, { unchanged: knownVersion !== null && knownVersion === summary.version, ...summary });
        return;
      }
      if (method === "GET" && requestUrl.pathname === "/api/inbox") {
        const cursorRaw = requestUrl.searchParams.get("cursor");
        const limitRaw = requestUrl.searchParams.get("limit");
        const boardIdRaw = requestUrl.searchParams.get("boardId");
        const query = requestUrl.searchParams.get("q") ?? "";
        const sort = requestUrl.searchParams.get("sort") ?? "recent";
        if (query.length > 200) throw new HttpError(400, "搜索内容过长，请缩短关键词");
        if (sort !== "recent" && sort !== "oldest" && sort !== "title") throw new HttpError(400, "排序方式无效");
        if (cursorRaw && !/^\d{1,9}$/.test(cursorRaw)) throw new HttpError(400, "分页游标无效");
        if (limitRaw && !/^\d{1,2}$/.test(limitRaw)) throw new HttpError(400, "分页数量无效");
        if (boardIdRaw && (boardIdRaw.length > 255 || /[\u0000-\u001f]/.test(boardIdRaw))) throw new HttpError(400, "图版 ID 无效");
        const page = await options.inbox.getPublicPage({
          ...(cursorRaw ? { cursor: cursorRaw } : {}),
          ...(limitRaw ? { limit: Number.parseInt(limitRaw, 10) } : {}),
          ...(boardIdRaw ? { boardId: boardIdRaw } : {}),
          query, sort
        });
        if (requestUrl.searchParams.get("drag") === "1") {
          const assets = page.assets.map(asset => {
            const indexed = options.inbox.getAsset(asset.id);
            return indexed ? { ...asset, original: originalLink(indexed) } : asset;
          });
          sendJson(response, 200, { page: { ...page, assets } });
        } else sendJson(response, 200, { page });
        return;
      }
      const thumbnailMatch = method === "GET" ? requestUrl.pathname.match(/^\/api\/thumbnails\/([a-f0-9]{24})$/) : null;
      if (thumbnailMatch) {
        const thumbnail = await options.inbox.getThumbnail(thumbnailMatch[1] ?? "");
        if (!thumbnail) throw new HttpError(404, "素材已不在 Inbox 中");
        response.writeHead(200, { ...commonHeaders(), "Content-Type": thumbnail.contentType });
        response.end(thumbnail.data);
        return;
      }

      const previewMatch = method === "GET" ? requestUrl.pathname.match(/^\/api\/previews\/([a-f0-9]{24})$/) : null;
      if (previewMatch) return sendOriginal(response, previewMatch[1]!);
      // Tray entries can outlive the currently loaded page of pins.
      const linkMatch = method === "GET" && requestUrl.pathname.match(/^\/api\/original-links\/([a-f0-9]{24})$/);
      if (linkMatch) {
        const asset = options.inbox.getAsset(linkMatch[1]!);
        if (!asset) throw new HttpError(404, "原图已不在素材库中");
        sendJson(response, 200, originalLink(asset));
        return;
      }

      if (method === "POST") assertSameOriginMutation(request, origin);
      if (method === "POST" && requestUrl.pathname === "/api/references") {
        const body = await readJson(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "参考篮请求无效");
        const value = body as { assetIds?: unknown; revision?: unknown };
        if (Object.keys(body).sort().join() !== "assetIds,revision" || !Array.isArray(value.assetIds)
          || !value.assetIds.every(id => typeof id === "string") || !Number.isInteger(value.revision) || Number(value.revision) < 0) {
          throw new HttpError(400, "参考篮只能提交素材 ID 列表与版本号");
        }
        sendJson(response, 200, await references.replace(referenceSessionId(), value.assetIds, Number(value.revision)));
        return;
      }
      if (method === "POST" && requestUrl.pathname === "/api/references/clipboard") {
        const { target, format, original } = parseCopyRequest(await readJson(request), "revision");
        if (typeof target !== "number" || !Number.isInteger(target)) throw new HttpError(400, "复制请求需要参考篮版本号");
        const selected = await references.resolve(referenceSessionId(), target);
        const files = selected.files.map(file => file.path);
        if (format === "image") {
          sendJson(response, 200, await copyImages(files, original));
        } else {
          await writePath(files.join(process.platform === "win32" ? "\r\n" : "\n"));
          sendJson(response, 200, { status: "copied", count: files.length });
        }
        return;
      }
      if (method === "POST" && requestUrl.pathname === "/api/refresh") {
        const body = await readJson(request);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 0) {
          throw new HttpError(400, "刷新请求不接受额外参数");
        }
        await options.inbox.reconcile();
        sendJson(response, 200, { status: "refreshed", ...options.inbox.getSummary() });
        return;
      }
      if (method === "POST" && requestUrl.pathname === "/api/clipboard") {
        const { target, format, original } = parseCopyRequest(await readJson(request), "assetId");
        const assetId = parseAssetId(target);
        const asset = await options.inbox.resolveAsset(assetId);
        if (!asset) throw new HttpError(404, "素材已不在 Inbox 中，请刷新后重试");
        if (format === "image") {
          sendJson(response, 200, await copyImages([asset.sourcePath], original));
          return;
        }
        await writePath(asset.sourcePath);
        sendJson(response, 200, {
          status: "copied",
          assetId,
          title: asset.title,
          fileName: asset.sourceRelativePath.split("/").at(-1) ?? asset.title
        });
        return;
      }
      if (method === "POST" && requestUrl.pathname === "/api/trash") {
        const body = await readJson(request, 4_096);
        const assetIds = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).join() === "assetIds"
          ? (body as { assetIds?: unknown }).assetIds : null;
        if (!Array.isArray(assetIds) || !assetIds.length || assetIds.length > MAX_TRASH_BATCH) {
          throw new HttpError(400, `删除请求只能提交 1 到 ${MAX_TRASH_BATCH} 个素材 ID`);
        }
        const ids = assetIds.map(parseAssetId);
        if (new Set(ids).size !== ids.length) throw new HttpError(400, "删除列表包含重复素材");
        const trashed: Array<{ assetId: string; title: string }> = [];
        const failed: string[] = [];
        let missing = 0;
        // One at a time so a single failure leaves the rest of the batch accounted for.
        for (const assetId of ids) {
          // Never echo library paths or command output to the page.
          const asset = await options.inbox.trashAsset(assetId).catch(() => undefined);
          if (asset === undefined) failed.push(assetId);
          else if (asset === null) missing += 1;
          else {
            references.forget(assetId);
            trashed.push({ assetId, title: asset.title });
          }
        }
        if (!trashed.length && failed.length) throw new HttpError(503, `未能移到${process.platform === "win32" ? "回收站" : "废纸篓"}，原图保持不变，请重试`);
        if (!trashed.length) throw new HttpError(404, "素材已不在素材库中，请刷新后重试");
        sendJson(response, 200, { status: "trashed", trashed, failed, missing, ...options.inbox.getSummary() });
        return;
      }

      throw new HttpError(404, "接口不存在");
    })().catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof HttpError || error instanceof ReferenceError ? error.status : 500;
      const message = error instanceof HttpError || error instanceof ReferenceError
        ? error.message
        : "本地面板暂时无法完成请求，请重试";
      sendJson(response, status, { error: message });
    });
  });

  const requestedPort = parsePort(options.port);
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => rejectListen(error);
    httpServer.once("error", onError);
    httpServer.listen(requestedPort, LOOPBACK_HOST, () => {
      httpServer.off("error", onError);
      resolveListen();
    });
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    httpServer.close();
    throw new Error("无法确定 Pinterest BoardFlow 本地面板端口");
  }
  origin = `http://${LOOPBACK_HOST}:${address.port}`;
  expectedHost = `${LOOPBACK_HOST}:${address.port}`;
  cookieName = `pinterest_panel_session_${address.port}`;
  let closePromise: Promise<void> | null = null;

  return {
    host: LOOPBACK_HOST,
    port: address.port,
    url: `${origin}/`,
    close: () => {
      if (!closePromise) {
        closePromise = new Promise<void>((resolveClose, rejectClose) => {
          const forceClose = setTimeout(() => httpServer.closeAllConnections(), CLOSE_GRACE_MS);
          forceClose.unref();
          httpServer.close((error) => {
            clearTimeout(forceClose);
            if (error) rejectClose(error); else resolveClose();
          });
          httpServer.closeIdleConnections();
        }).catch((error: unknown) => {
          closePromise = null;
          throw error;
        });
      }
      return closePromise;
    }
  };
}
