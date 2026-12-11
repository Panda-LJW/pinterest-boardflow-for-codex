import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { readImageHeader } from "./inbox.js";
import { appDirectory, readWindowsImageDimensions, writeWindowsImageClipboard } from "./platform.js";
import { parseSipsProperties } from "./workspace.js";

const exec = promisify(execFile);
const MAX_EDGE = 2048;
const MAX_BYTES = 8 * 1024 * 1024;
const commandOptions = { timeout: 20_000, killSignal: "SIGKILL" as const, maxBuffer: 16_384 };

export type ClipboardBitmap = {
  sourcePath: string;
  format: "jpeg" | "png";
  useSourceBytes: boolean;
  maxEdge: number | null;
};
export type ClipboardImage = { format: "image"; files: string[]; bitmap: ClipboardBitmap | null };
export type ClipboardWriter = (value: string | ClipboardImage) => Promise<void>;

export class UnsupportedImageClipboard extends Error {
  constructor() { super("当前系统不支持复制图片，可复制路径"); }
}

async function imageDimensions(path: string) {
  if (process.platform === "win32") return readWindowsImageDimensions(path);
  if (process.platform !== "darwin") throw new UnsupportedImageClipboard();
  const { stdout } = await exec("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", path], commandOptions);
  return parseSipsProperties(stdout);
}

// Both entry points supply paths freshly resolved by the inbox. Inspect the current
// file header since an old index entry or filename can describe different bytes.
export async function copyClipboardImages(files: string[], original: boolean, writer: (image: ClipboardImage) => Promise<void> = writeImageToClipboard) {
  let bitmap: ClipboardBitmap | null = null;
  const sourcePath = files[0];
  if (files.length === 1 && sourcePath) {
    const { size } = await stat(sourcePath);
    const header = await readImageHeader(sourcePath, size);
    let downscale = false;
    if (!original) {
      const dimensions = header.dimensions ?? await imageDimensions(sourcePath);
      downscale = Math.max(dimensions.width, dimensions.height) > MAX_EDGE;
    }
    const preview = downscale || (!original && size > MAX_BYTES);
    bitmap = {
      sourcePath, format: preview ? "jpeg" : header.format ?? "png",
      useSourceBytes: !preview && Boolean(header.format), maxEdge: downscale ? MAX_EDGE : null
    };
  }
  await writer({ format: "image", files, bitmap });
  return { status: "copied", format: "image", count: files.length, downscaled: bitmap?.maxEdge != null };
}

// Keep all representations of one file in the same pasteboard item. Only clear
// the board once every file URL and all bitmap data are ready to be published.
const macPasteboard = `
ObjC.import("AppKit");
function run(argv) {
  const { files, type, bitmapPath } = JSON.parse(argv[0]);
  const items = $.NSMutableArray.alloc.init;
  const urls = [];
  for (const file of files) {
    const url = $.NSURL.fileURLWithPath(file).absoluteString;
    const item = $.NSPasteboardItem.alloc.init;
    if (!item.setStringForType(url, "public.file-url")) throw Error("file URL");
    urls.push(ObjC.unwrap(url));
    if (bitmapPath) {
      const bytes = $.NSData.dataWithContentsOfFile(bitmapPath);
      if (!bytes.length || !item.setDataForType(bytes, type)) throw Error("bitmap");
    }
    items.addObject(item);
  }
  const board = $.NSPasteboard.generalPasteboard;
  if (board.isNil()) throw Error("System pasteboard unavailable");
  board.clearContents;
  if (!board.writeObjects(items)) throw Error("write");
  const check = board.pasteboardItems;
  if (Number(check.count) !== files.length) throw Error("count");
  for (let i = 0; i < files.length; i++) {
    const item = check.objectAtIndex(i);
    if (ObjC.unwrap(item.stringForType("public.file-url")) !== urls[i]) throw Error("file URL changed");
    if (type && !item.dataForType(type).length) throw Error("missing bitmap");
  }
}`;

async function writeMacImageClipboard({ files, bitmap }: ClipboardImage) {
  let directory: string | undefined;
  let bitmapPath = bitmap?.sourcePath;
  try {
    if (bitmap && !bitmap.useSourceBytes) {
      const cache = appDirectory("cache");
      await mkdir(cache, { recursive: true });
      directory = await mkdtemp(join(cache, "clipboard-"));
      bitmapPath = join(directory, "bitmap." + bitmap.format);
      const args = ["-s", "format", bitmap.format];
      if (bitmap.format === "jpeg") args.push("-s", "formatOptions", "88");
      if (bitmap.maxEdge) args.push("-Z", String(bitmap.maxEdge));
      await exec("/usr/bin/sips", [...args, bitmap.sourcePath, "--out", bitmapPath], commandOptions);
    }
    const payload = JSON.stringify({ files, type: bitmap && "public." + bitmap.format, bitmapPath });
    await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", macPasteboard, "--", payload], commandOptions);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

async function writeImageToClipboard(value: ClipboardImage) {
  if (process.platform === "darwin") return writeMacImageClipboard(value);
  if (process.platform === "win32") {
    if (!await writeWindowsImageClipboard(value)) throw new UnsupportedImageClipboard();
    return;
  }
  throw new UnsupportedImageClipboard();
}
