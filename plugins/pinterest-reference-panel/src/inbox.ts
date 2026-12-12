import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, watch, type FSWatcher } from "node:fs";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { appDirectory, moveToWindowsRecycleBin, renderWindowsThumbnail } from "./platform.js";

const execFileAsync = promisify(execFile);
const IMAGE_EXTENSIONS = new Set([".avif", ".gif", ".jpeg", ".jpg", ".png", ".webp"]);
const RECONCILE_INTERVAL_MS = 10_000;
const WATCH_DEBOUNCE_MS = 250;
const titleOrder = new Intl.Collator("zh-CN", { numeric: true });

export type WatcherStatus = "starting" | "watching" | "degraded" | "stopped";

export type TransferSummary = {
  moved: number;
  deduplicated: number;
  renamed: number;
  failed: number;
  pending: number;
  lastRunAt: string | null;
  lastError: string | null;
};

export type InboxAsset = {
  id: string;
  pinId: string;
  boardId: string;
  boardTitle: string;
  title: string;
  extension: string;
  size: number;
  updatedAt: string;
  width: number | null;
  height: number | null;
  sourcePath: string;
  sourceRelativePath: string;
  signature: string;
};

export type PublicInboxAsset = Omit<InboxAsset, "sourcePath" | "sourceRelativePath" | "signature">;

export type InboxBoard = {
  id: string;
  title: string;
  pinCount: number;
  coverAssetIds: string[];
};

export type InboxPage = {
  mode: "inbox";
  version: number;
  total: number;
  libraryTotal: number;
  cursor: string | null;
  nextCursor: string | null;
  assets: PublicInboxAsset[];
  boards: InboxBoard[];
  watcherStatus: WatcherStatus;
  transfer: TransferSummary;
  refreshedAt: string;
};

export type InboxPageWithThumbnails = {
  page: InboxPage;
  thumbnails: Record<string, string>;
  thumbnailErrors: Record<string, string>;
};

type TrashWriter = (filePath: string) => Promise<void>;

type InboxServiceOptions = {
  inboxRoot?: string;
  stagingRoot?: string;
  cacheRoot?: string;
  reconcileIntervalMs?: number;
  trashFile?: TrashWriter;
};

export type InboxListOptions = {
  cursor?: string;
  limit?: number;
  boardId?: string;
  forceRescan?: boolean;
  query?: string;
  sort?: "recent" | "oldest" | "title";
};

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeRelativePath(value: string) {
  return value.split(sep).join("/");
}

function isWithin(root: string, candidate: string) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== "..");
}

function humanizeSlug(value: string) {
  const decoded = (() => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  })();
  return decoded.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || "Unsorted";
}

export function parseInboxFilename(fileName: string) {
  const extension = extname(fileName).toLowerCase();
  const stem = basename(fileName, extension);
  const titleFirstMatch = stem.match(/^(.+)__pin-([a-zA-Z0-9-]+)$/);
  if (titleFirstMatch) {
    return {
      pinId: titleFirstMatch[2] ?? stem,
      title: humanizeSlug(titleFirstMatch[1] ?? stem),
      extension
    };
  }
  const legacyMatch = stem.match(/^([a-zA-Z0-9-]+)__(.+)$/);
  if (!legacyMatch) return { pinId: stem, title: humanizeSlug(stem), extension };
  return {
    pinId: legacyMatch[1] ?? stem,
    title: humanizeSlug(legacyMatch[2] ?? stem),
    extension
  };
}

function missingFile(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function walkImages(root: string, directory = root): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (directory !== root && missingFile(error)) return [];
    throw error;
  });
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const absolutePath = join(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...await walkImages(root, absolutePath));
      continue;
    }
    if (!entry.isFile()) continue;
    const lowerName = entry.name.toLowerCase();
    if (lowerName.endsWith(".crdownload") || lowerName.endsWith(".tmp")) continue;
    if (!IMAGE_EXTENSIONS.has(extname(lowerName))) continue;
    paths.push(absolutePath);
  }
  return paths;
}

export type ImageDimensions = { width: number; height: number };

function jpegOrientation(exif: Buffer) {
  if (exif.toString("latin1", 0, 6) !== "Exif\0\0") return 1;
  const tiff = exif.subarray(6);
  if (tiff.length < 8) return 1;
  const little = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (offset: number) => little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
  const u32 = (offset: number) => little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return 1;
  const count = u16(ifd);
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 10 > tiff.length) break;
    if (u16(entry) === 0x0112) return u16(entry + 8);
  }
  return 1;
}

// Reads only the header bytes. Dimensions are reported as displayed, so EXIF
// orientations 5-8 and AVIF quarter-turn rotations swap width and height.
export function parseImageDimensions(data: Buffer): ImageDimensions | null {
  const valid = (width: number, height: number) => width > 0 && height > 0 ? { width, height } : null;
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString("latin1", 12, 16) === "IHDR") {
    return valid(data.readUInt32BE(16), data.readUInt32BE(20));
  }
  if (data.length >= 10 && data.toString("latin1", 0, 3) === "GIF") return valid(data.readUInt16LE(6), data.readUInt16LE(8));
  if (data.length >= 30 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    const chunk = data.toString("latin1", 12, 16);
    if (chunk === "VP8 ") return valid(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff);
    if (chunk === "VP8L") {
      const bits = data.readUInt32LE(21);
      return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") return valid(data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1);
    return null;
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let orientation = 1;
    let offset = 2;
    while (offset + 4 <= data.length) {
      if (data[offset] !== 0xff) return null;
      const marker = data[offset + 1] ?? 0;
      if (marker === 0xff) { offset += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = data.readUInt16BE(offset + 2);
      if (marker === 0xe1 && offset + 4 + length - 2 <= data.length) orientation = jpegOrientation(data.subarray(offset + 4, offset + 2 + length));
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (offset + 9 > data.length) return null;
        const height = data.readUInt16BE(offset + 5), width = data.readUInt16BE(offset + 7);
        return orientation >= 5 && orientation <= 8 ? valid(height, width) : valid(width, height);
      }
      offset += 2 + length;
    }
    return null;
  }
  if (data.length >= 12 && data.toString("latin1", 4, 8) === "ftyp" && /^avi[fs]/.test(data.toString("latin1", 8, 12))) {
    const ispe = data.indexOf("ispe", 0, "latin1");
    if (ispe < 4 || ispe + 16 > data.length) return null;
    const width = data.readUInt32BE(ispe + 8), height = data.readUInt32BE(ispe + 12);
    const irot = data.indexOf("irot", 0, "latin1");
    const quarterTurn = irot >= 4 && irot + 4 < data.length && ((data[irot + 4] ?? 0) & 0x03) % 2 === 1;
    return quarterTurn ? valid(height, width) : valid(width, height);
  }
  return null;
}

function jpegOrPng(bytes: Buffer): "jpeg" | "png" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  return null;
}

export async function readImageHeader(filePath: string, size: number) {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const inspect = async (limit: number) => {
      const buffer = Buffer.alloc(Math.min(limit, size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const header = buffer.subarray(0, bytesRead);
      return { dimensions: parseImageDimensions(header), format: jpegOrPng(header) };
    };
    // Larger JPEG EXIF/ICC segments can push the frame header past the first read.
    const first = await inspect(64 * 1024);
    if (first.dimensions || size <= 64 * 1024) return first;
    return await inspect(1024 * 1024);
  } finally {
    await handle.close();
  }
}

async function hashFile(filePath: string) {
  return new Promise<string>((resolveHash, rejectHash) => {
    const digest = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.once("error", rejectHash);
    stream.once("end", () => resolveHash(digest.digest("hex")));
  });
}

async function isStableFile(filePath: string) {
  const initial = await stat(filePath);
  if (!initial.isFile()) return false;
  if (Date.now() - initial.mtimeMs > 1_000) return true;
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  const settled = await stat(filePath);
  return settled.isFile() && initial.size === settled.size && initial.mtimeMs === settled.mtimeMs;
}

// Finder's Trash keeps "Put Back" and the Windows Recycle Bin keeps "Restore",
// so a deleted reference can still be recovered.
export async function moveToMacTrash(filePath: string) {
  if (process.platform === "win32") { await moveToWindowsRecycleBin(filePath); return; }
  if (process.platform !== "darwin" || !existsSync("/usr/bin/trash")) throw new Error("当前系统没有可用的废纸篓或回收站");
  await execFileAsync("/usr/bin/trash", [filePath], { timeout: 15_000 });
}
export const moveToTrash = moveToMacTrash;

const IMAGE_TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".avif": "image/avif", ".gif": "image/gif" };
const MAX_ORIGINAL_THUMBNAIL_BYTES = 25 * 1024 * 1024;

// Only hand real image bytes to the page when no resized thumbnail could be made.
function looksLikeImage(bytes: Buffer) {
  const ascii = (start: number, end: number) => bytes.toString("latin1", start, end);
  return jpegOrPng(bytes) !== null
    || (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP")
    || ascii(0, 4) === "GIF8"
    || ascii(4, 8) === "ftyp";
}

async function mapWithConcurrency<T, R>(values: T[], concurrency: number, mapper: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      const value = values[index];
      if (value !== undefined) results[index] = await mapper(value);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return results;
}

export class InboxService {
  readonly inboxRoot: string;
  readonly stagingRoot: string;
  readonly cacheRoot: string;
  private readonly reconcileIntervalMs: number;
  private readonly trashFile: TrashWriter;
  private assets = new Map<string, InboxAsset>();
  private boards: InboxBoard[] | null = null;
  private readonly listings = new Map<string, InboxAsset[]>();
  private version = 0;
  private watchers: FSWatcher[] = [];
  private reconcileTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private scanPromise: Promise<void> | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private thumbnailPromises = new Map<string, Promise<{ data: Buffer; contentType: string; original?: boolean } | null>>();
  private thumbnailActive = 0;
  private thumbnailWaiters: Array<() => void> = [];
  private reconcileQueued = false;
  private watcherStatus: WatcherStatus = "stopped";
  private transfer: TransferSummary = {
    moved: 0,
    deduplicated: 0,
    renamed: 0,
    failed: 0,
    pending: 0,
    lastRunAt: null,
    lastError: null
  };
  private refreshedAt = new Date(0).toISOString();

  constructor(options: InboxServiceOptions = {}) {
    const configuredInbox = options.inboxRoot ?? process.env.PINTEREST_INBOX_DIR;
    this.inboxRoot = resolve(configuredInbox ?? join(homedir(), "Pictures", "PinterestInbox"));
    this.stagingRoot = resolve(options.stagingRoot ?? process.env.PINTEREST_INBOX_STAGING_DIR ?? (configuredInbox ? this.inboxRoot : join(homedir(), "Downloads", "PinterestInbox")));
    this.cacheRoot = resolve(options.cacheRoot ?? join(appDirectory("cache"), "thumbnails"));
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS;
    this.trashFile = options.trashFile ?? moveToMacTrash;
  }

  async start() {
    if (this.watcherStatus !== "stopped") return;
    this.watcherStatus = "starting";
    try {
      await mkdir(this.inboxRoot, { recursive: true });
      await mkdir(this.stagingRoot, { recursive: true });
      await mkdir(this.cacheRoot, { recursive: true });
      await this.reconcile();
    } catch (error) {
      this.watcherStatus = "stopped";
      throw error;
    }
    if (this.watcherStatus !== "starting") return;
    this.startWatchers();
    this.reconcileTimer = setInterval(() => {
      void this.reconcile().catch(() => {});
    }, this.reconcileIntervalMs);
    this.reconcileTimer.unref();
  }

  private startWatchers() {
    for (const watcher of this.watchers.splice(0)) watcher.close();
    let degraded = false;
    for (const root of new Set([this.inboxRoot, this.stagingRoot])) {
      try {
        const watcher = watch(root, { recursive: true }, () => this.scheduleReconcile());
        const lost = () => {
          if (this.watchers.includes(watcher)) this.watcherStatus = "degraded";
        };
        watcher.on("error", lost);
        watcher.on("close", lost);
        this.watchers.push(watcher);
      } catch {
        degraded = true;
      }
    }
    this.watcherStatus = degraded || this.watchers.length === 0 ? "degraded" : "watching";
  }

  private scheduleReconcile() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.reconcile().catch(() => {});
    }, WATCH_DEBOUNCE_MS);
    this.debounceTimer.unref();
  }

  async reconcile() {
    if (this.reconcilePromise) {
      this.reconcileQueued = true;
      return this.reconcilePromise;
    }
    this.reconcilePromise = (async () => {
      do {
        this.reconcileQueued = false;
        await this.drainStaging();
        await this.scan();
      } while (this.reconcileQueued);
      // Use the existing periodic/manual reconciliation for recovery. A late
      // completion after close() must never install another set of watchers.
      if (this.watcherStatus === "degraded") this.startWatchers();
    })().catch(error => {
      if (this.watcherStatus === "watching") this.watcherStatus = "degraded";
      throw error;
    }).finally(() => { this.reconcilePromise = null; });
    return this.reconcilePromise;
  }

  private async drainStaging() {
    await mkdir(this.inboxRoot, { recursive: true });
    await mkdir(this.stagingRoot, { recursive: true });
    const canonicalInbox = await realpath(this.inboxRoot);
    const canonicalStaging = await realpath(this.stagingRoot);
    if (canonicalInbox === canonicalStaging) {
      this.transfer = { ...this.transfer, pending: 0, lastRunAt: new Date().toISOString(), lastError: null };
      return;
    }
    if (isWithin(canonicalInbox, canonicalStaging) || isWithin(canonicalStaging, canonicalInbox)) {
      throw new Error("Pinterest BoardFlow 长期库与临时目录不能相互嵌套");
    }

    const sourceFiles = await walkImages(canonicalStaging);
    const next: TransferSummary = {
      moved: this.transfer.moved,
      deduplicated: this.transfer.deduplicated,
      renamed: this.transfer.renamed,
      failed: 0,
      pending: 0,
      lastRunAt: new Date().toISOString(),
      lastError: null
    };
    const errors: string[] = [];

    for (const sourcePath of sourceFiles) {
      try {
        if (!await isStableFile(sourcePath)) {
          next.pending += 1;
          continue;
        }
        const sourceRelativePath = normalizeRelativePath(relative(canonicalStaging, sourcePath));
        if (sourceRelativePath.startsWith("../") || sourceRelativePath === "..") throw new Error("暂存文件越过目录边界");
        const sourceDigest = await hashFile(sourcePath);
        const extension = extname(sourceRelativePath);
        const stem = basename(sourceRelativePath, extension);
        const relativeDirectory = relative(canonicalStaging, dirname(sourcePath));
        const destinationDirectory = resolve(canonicalInbox, relativeDirectory);
        await mkdir(destinationDirectory, { recursive: true });
        const canonicalDestinationDirectory = await realpath(destinationDirectory);
        if (!isWithin(canonicalInbox, canonicalDestinationDirectory)) throw new Error("目标图片目录越过长期库边界");

        let destinationPath = join(canonicalDestinationDirectory, basename(sourceRelativePath));
        let renamedForConflict = false;
        for (let suffixLength = 8; ; suffixLength += 4) {
          try {
            const destinationStat = await lstat(destinationPath);
            if (destinationStat.isFile() && await hashFile(destinationPath) === sourceDigest) {
              await rm(sourcePath);
              next.deduplicated += 1;
              destinationPath = "";
              break;
            }
          } catch (error) {
            if (!missingFile(error)) throw error;
            break;
          }
          renamedForConflict = true;
          destinationPath = join(canonicalDestinationDirectory, `${stem}--${sourceDigest.slice(0, Math.min(suffixLength, sourceDigest.length))}${extension}`);
        }
        if (!destinationPath) continue;

        const temporaryPath = join(canonicalDestinationDirectory, `.${basename(destinationPath)}.${process.pid}.${Date.now()}.tmp`);
        try {
          await copyFile(sourcePath, temporaryPath, constants.COPYFILE_EXCL);
          if (await hashFile(temporaryPath) !== sourceDigest) throw new Error("搬运后文件校验失败");
          await link(temporaryPath, destinationPath);
          await rm(temporaryPath);
          await rm(sourcePath);
        } catch (error) {
          await rm(temporaryPath, { force: true });
          throw error;
        }
        next.moved += 1;
        if (renamedForConflict) next.renamed += 1;
      } catch (error) {
        next.failed += 1;
        next.pending += 1;
        errors.push(`${basename(sourcePath)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    next.lastError = errors.length ? errors.slice(0, 3).join("; ") : null;
    this.transfer = next;
  }

  async scan() {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.performScan().finally(() => { this.scanPromise = null; });
    return this.scanPromise;
  }

  private async performScan() {
    await mkdir(this.inboxRoot, { recursive: true });
    const files = await walkImages(this.inboxRoot);
    const scanned = await mapWithConcurrency(files, 12, async (sourcePath): Promise<InboxAsset | null> => {
      const fileStat = await stat(sourcePath).catch((error: unknown) => {
        if (missingFile(error)) return null;
        throw error;
      });
      if (!fileStat?.isFile()) return null;
      const sourceRelativePath = normalizeRelativePath(relative(this.inboxRoot, sourcePath));
      const id = hash(sourceRelativePath).slice(0, 24);
      const signature = hash(`${sourceRelativePath}:${fileStat.size}:${fileStat.mtimeMs}`).slice(0, 16);
      const previous = this.assets.get(id);
      if (previous?.signature === signature) return previous;
      const segments = sourceRelativePath.split("/");
      const boardSlug = segments.length > 1 ? segments[0] ?? "unsorted" : "unsorted";
      const parsed = parseInboxFilename(basename(sourcePath));
      const dimensions = await readImageHeader(sourcePath, fileStat.size).then(header => header.dimensions).catch(() => null);
      return {
        id,
        pinId: parsed.pinId,
        boardId: boardSlug,
        boardTitle: humanizeSlug(boardSlug),
        title: parsed.title,
        extension: parsed.extension,
        size: fileStat.size,
        updatedAt: fileStat.mtime.toISOString(),
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null,
        sourcePath,
        sourceRelativePath,
        signature
      };
    });
    const records = scanned.filter((item): item is InboxAsset => item !== null);
    if (records.length !== this.assets.size || records.some(item => this.assets.get(item.id) !== item)) {
      records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      this.assets = new Map(records.map(record => [record.id, record]));
      this.invalidateListings();
    }
    this.refreshedAt = new Date().toISOString();
  }

  getAsset(assetId: string) {
    return this.assets.get(assetId) ?? null;
  }

  async resolveAsset(assetId: string) {
    const asset = this.getAsset(assetId);
    if (!asset) return null;
    try {
      const canonicalRoot = await realpath(this.inboxRoot);
      const canonicalSource = await realpath(asset.sourcePath);
      if (!isWithin(canonicalRoot, canonicalSource) || !(await stat(canonicalSource)).isFile()) return null;
      return { ...asset, sourcePath: canonicalSource };
    } catch {
      return null;
    }
  }

  // Moves the original to the Trash instead of unlinking it; returns null when
  // the asset is no longer indexed inside the library.
  async trashAsset(assetId: string) {
    const asset = await this.resolveAsset(assetId);
    if (!asset) return null;
    await this.trashFile(asset.sourcePath);
    if (existsSync(asset.sourcePath)) throw new Error("原图仍在素材库中，未能移到废纸篓");
    if (this.assets.delete(asset.id)) this.invalidateListings();
    await rm(join(this.cacheRoot, `${asset.id}-${asset.signature}.jpg`), { force: true });
    return asset;
  }

  private publicTransferSummary(): TransferSummary {
    return {
      moved: this.transfer.moved,
      deduplicated: this.transfer.deduplicated,
      renamed: this.transfer.renamed,
      failed: this.transfer.failed,
      pending: this.transfer.pending,
      lastRunAt: this.transfer.lastRunAt,
      lastError: this.transfer.failed > 0
        ? "有文件未能安全收取；原文件仍保留在 Downloads 临时区，请重试。"
        : null
    };
  }

  getSummary() {
    return {
      version: this.version,
      total: this.assets.size,
      watcherStatus: this.watcherStatus,
      transfer: this.publicTransferSummary(),
      refreshedAt: this.refreshedAt
    };
  }

  private invalidateListings() {
    this.version += 1;
    this.boards = null;
    this.listings.clear();
  }

  private buildBoards() {
    const byId = new Map<string, InboxBoard>();
    for (const { boardId, boardTitle, id } of this.assets.values()) {
      let board = byId.get(boardId);
      if (!board) {
        board = { id: boardId, title: boardTitle, pinCount: 0, coverAssetIds: [] };
        byId.set(boardId, board);
      }
      board.pinCount++;
      if (board.coverAssetIds.length < 3) board.coverAssetIds.push(id);
    }
    return [...byId.values()].sort((left, right) => left.title.localeCompare(right.title));
  }

  // Side panel and standalone board often page through different results.
  // Retain only two lists of references, sharing a single board summary.
  private listing(options: InboxListOptions) {
    const words = (options.query ?? "").normalize("NFKC").toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    const key = JSON.stringify([options.boardId, words, options.sort ?? "recent"]);
    const cached = this.listings.get(key);
    if (cached) {
      this.listings.delete(key);
      this.listings.set(key, cached);
      return cached;
    }
    const records: InboxAsset[] = [];
    for (const record of this.assets.values()) {
      if (options.boardId && record.boardId !== options.boardId) continue;
      if (words.length) {
        const text = `${record.title} ${record.boardTitle} ${record.pinId}`.normalize("NFKC").toLocaleLowerCase();
        if (!words.every(word => text.includes(word))) continue;
      }
      records.push(record);
    }
    records.sort((left, right) => {
      const order = options.sort === "title" ? titleOrder.compare(left.title, right.title)
        : options.sort === "oldest" ? left.updatedAt.localeCompare(right.updatedAt)
          : right.updatedAt.localeCompare(left.updatedAt);
      return order || left.id.localeCompare(right.id);
    });
    if (this.listings.size >= 2) this.listings.delete(this.listings.keys().next().value!);
    this.listings.set(key, records);
    return records;
  }

  async getPublicPage(options: InboxListOptions = {}): Promise<InboxPage> {
    if (options.forceRescan) await this.scan();
    const filteredRecords = this.listing(options);
    const boards = this.boards ??= this.buildBoards();
    const offset = Math.max(0, Number.parseInt(options.cursor ?? "0", 10) || 0);
    const limit = Math.max(1, Math.min(options.limit ?? 30, 30));
    const visible = filteredRecords.slice(offset, offset + limit);
    return {
      mode: "inbox",
      version: this.version,
      total: filteredRecords.length,
      libraryTotal: this.assets.size,
      cursor: offset === 0 ? null : String(offset),
      nextCursor: offset + visible.length < filteredRecords.length ? String(offset + visible.length) : null,
      assets: visible.map(({ sourcePath: _sourcePath, sourceRelativePath: _relativePath, signature: _signature, ...asset }) => asset),
      boards: boards.map(board => ({ ...board, coverAssetIds: [...board.coverAssetIds] })),
      watcherStatus: this.watcherStatus,
      transfer: this.publicTransferSummary(),
      refreshedAt: this.refreshedAt
    };
  }

  async getPage(options: InboxListOptions = {}): Promise<InboxPageWithThumbnails> {
    const page = await this.getPublicPage(options);
    const thumbnailEntries = await mapWithConcurrency(page.assets, 4, async (asset) => {
      try {
        const thumbnail = await this.getThumbnail(asset.id);
        if (!thumbnail) throw new Error("图片已离开 Pinterest BoardFlow 素材库或不再可读");
        if (thumbnail.original && thumbnail.data.length > 1_500_000) throw new Error("缩略图暂不可用");
        return [asset.id, `data:${thumbnail.contentType};base64,${thumbnail.data.toString("base64")}`, null] as const;
      } catch (error) {
        return [asset.id, null, error instanceof Error ? error.message : String(error)] as const;
      }
    });
    const thumbnails: Record<string, string> = {};
    const thumbnailErrors: Record<string, string> = {};
    for (const [assetId, dataUrl, error] of thumbnailEntries) {
      if (dataUrl) thumbnails[assetId] = dataUrl;
      if (error) thumbnailErrors[assetId] = error;
    }
    return {
      page,
      thumbnails,
      thumbnailErrors
    };
  }

  private async withThumbnailSlot<T>(task: () => Promise<T>) {
    if (this.thumbnailActive >= 4) await new Promise<void>((resolveWait) => this.thumbnailWaiters.push(resolveWait));
    this.thumbnailActive += 1;
    try {
      return await task();
    } finally {
      this.thumbnailActive -= 1;
      this.thumbnailWaiters.shift()?.();
    }
  }

  async getThumbnail(assetId: string): Promise<{ data: Buffer; contentType: string; original?: boolean } | null> {
    const asset = await this.resolveAsset(assetId);
    if (!asset) return null;
    const requestKey = `${asset.id}:${asset.signature}`;
    const existing = this.thumbnailPromises.get(requestKey);
    if (existing) return existing;
    const pending = (async () => {
      const mac = process.platform === "darwin" && existsSync("/usr/bin/sips");
      const windows = process.platform === "win32";
      const cachePath = join(this.cacheRoot, `${asset.id}-${asset.signature}.jpg`);
      if (!existsSync(cachePath)) {
        const generated = (mac || windows) && await this.withThumbnailSlot(async () => {
          if (existsSync(cachePath)) return true;
          await mkdir(this.cacheRoot, { recursive: true });
          const temporaryPath = `${cachePath}.${process.pid}.${Date.now()}.tmp.jpg`;
          try {
            if (mac) await execFileAsync("/usr/bin/sips", ["-Z", "480", "-s", "format", "jpeg", asset.sourcePath, "--out", temporaryPath], { timeout: 15_000 });
            else await renderWindowsThumbnail(asset.sourcePath, temporaryPath, 480);
            await rename(temporaryPath, cachePath);
            return true;
          } catch (error) {
            await rm(temporaryPath, { force: true });
            if (mac) throw error;
            return false; // e.g. GDI+ cannot decode WebP/AVIF: fall back to the original below
          }
        });
        if (!generated) {
          const info = await stat(asset.sourcePath);
          if (info.size > MAX_ORIGINAL_THUMBNAIL_BYTES) throw new Error("没有可用的缩略图工具，且原图过大");
          const bytes = await readFile(asset.sourcePath);
          const contentType = IMAGE_TYPES[asset.extension];
          if (!contentType || !looksLikeImage(bytes)) throw new Error("没有可用的缩略图工具，且文件不是可显示的图片");
          return { data: bytes, contentType, original: true };
        }
      }
      return { data: await readFile(cachePath), contentType: "image/jpeg" };
    })().finally(() => this.thumbnailPromises.delete(requestKey));
    this.thumbnailPromises.set(requestKey, pending);
    return pending;
  }

  async close() {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.watcherStatus = "stopped";
  }
}
