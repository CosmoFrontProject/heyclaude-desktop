// Adapted from clouddev-base src/tools/files.ts and src/tools/replace-file.ts (MIT license).
// Original MIT copyright and permission notice: ./shell.ts.
// Edits remain in place: atomic replacement is intentionally outside this change.
// Instead, writes check free space first and put the original bytes back if writing fails after truncation.
import { constants, promises as fs, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import { MAX_READ_FILE_BYTES, MAX_EDIT_FILE_BYTES, BINARY_PROBE_BYTES, FREE_SPACE_RESERVE } from "../limits.js";
export { MAX_READ_FILE_BYTES, MAX_EDIT_FILE_BYTES } from "../limits.js";
const NO_WAIT = (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const locks = new Map<string, Promise<unknown>>();

/** Shared across workspaces too, for concurrent calls referring to the same canonical path. */
export async function withFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const run = (locks.get(file) ?? Promise.resolve()).then(operation);
  const settled = run.catch(() => undefined);
  locks.set(file, settled);
  try { return await run; }
  finally { if (locks.get(file) === settled) locks.delete(file); }
}

export function fileKind(stats: Stats): string {
  if (stats.isFIFO()) return "a named pipe (FIFO)";
  if (stats.isSocket()) return "a socket";
  if (stats.isCharacterDevice()) return "a character device";
  if (stats.isBlockDevice()) return "a block device";
  if (stats.isSymbolicLink()) return "a symbolic link";
  if (stats.isDirectory()) return "a directory";
  return "a special file";
}

/** Open first and fstat the same handle that will be read. A raced-in FIFO never blocks. */
export async function openChecked(file: string): Promise<{ handle: FileHandle; stats: Stats }> {
  let handle: FileHandle;
  try { handle = await fs.open(file, constants.O_RDONLY | NO_WAIT); }
  catch (error) {
    const stats = await fs.lstat(file).catch(() => undefined);
    if (stats && !stats.isFile() && !stats.isDirectory()) throw new Error(`Cannot read ${fileKind(stats)}; only regular files and directories are supported.`);
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() && !stats.isDirectory()) throw new Error(`Cannot read ${fileKind(stats)}; only regular files and directories are supported.`);
    return { handle, stats };
  } catch (error) { await handle.close(); throw error; }
}

/** Read only the checked size; concurrent growth cannot bypass the memory limit. */
export async function readBytes(handle: FileHandle, size: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(data, offset, Math.min(size - offset, 1024 * 1024), offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return data.subarray(0, offset);
}

export const looksBinary = (data: Buffer): boolean => data.subarray(0, BINARY_PROBE_BYTES).includes(0);
export const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, "\n");
export function decodeUtf8(data: Buffer): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); }
  catch { return undefined; }
}

function unchanged(current: Stats, expected: Stats): boolean {
  return current.isFile() && current.dev === expected.dev && current.ino === expected.ino
    && current.size === expected.size && current.mtimeMs === expected.mtimeMs && current.ctimeMs === expected.ctimeMs;
}

/**
 * bytes: the exact original file, kept to put it back if a write fails after truncation. raw: the text after the BOM
 * as it is (content is raw with CRLF normalized to LF).
 */
export interface EditableFile { content: string; raw: string; bom: string; crlf: boolean; stats: Stats; bytes: Buffer }
export async function readEditableFile(file: string): Promise<EditableFile> {
  const { handle, stats } = await openChecked(file);
  let bytes: Buffer;
  try {
    if (!stats.isFile()) throw new Error(`Cannot edit ${fileKind(stats)}; only regular UTF-8 files are supported.`);
    if (stats.size > MAX_EDIT_FILE_BYTES) throw new Error(`File is ${stats.size} bytes, above the ${MAX_EDIT_FILE_BYTES / 1024 / 1024}MB edit limit. Use bash to change it.`);
    bytes = await readBytes(handle, stats.size);
    if (!unchanged(await handle.stat(), stats)) throw new Error("File changed while it was being edited; nothing was saved. Read it again and retry.");
  } finally { await handle.close(); }
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    const order = bytes[0] === 0xff ? "UTF-16LE" : "UTF-16BE";
    throw new Error(`UTF-16 files cannot be edited safely. Convert a copy with iconv -f ${order} -t UTF-8 input > output.utf8 first.`);
  }
  if (looksBinary(bytes)) throw new Error(`File looks binary (NUL in its first ${BINARY_PROBE_BYTES} bytes); edit_file/notebook_edit only change UTF-8 text.`);
  const raw = decodeUtf8(bytes);
  if (raw === undefined) throw new Error("File is not valid UTF-8; editing would corrupt its other characters, so it was not changed. Convert a copy first: iconv -f GBK -t UTF-8 input > output.utf8 (replace GBK with the actual encoding).");
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? raw.slice(1) : raw;
  const firstNewline = body.indexOf("\n");
  return { content: normalizeNewlines(body), raw: body, bom, crlf: firstNewline > 0 && body[firstNewline - 1] === "\r", stats, bytes };
}

/**
 * Issue #72 E: apply replacements planned on the LF-normalized text to the original text, so the bytes outside them
 * stay exactly as they were (a file mixing LF and CRLF keeps both). Each replacement takes the line ending of the
 * text it replaces, or, when that has no line break, of the line it is on.
 */
export function applyToRaw(raw: string, ranges: ReadonlyArray<{ start: number; end: number; text: string }>): string {
  // at[i] = index in raw of the i-th character of the normalized text (raw.length for the end).
  const at: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    at.push(i);
    if (raw[i] === "\r" && raw[i + 1] === "\n") i++; // one normalized "\n" for the pair
  }
  at.push(raw.length);
  const lineEnding = (from: number, to: number) => {
    const slice = raw.slice(from, to);
    if (slice.includes("\r\n")) return "\r\n";
    if (slice.includes("\n")) return "\n";
    const next = raw.indexOf("\n", to);
    if (next > 0) return raw[next - 1] === "\r" ? "\r\n" : "\n";
    const previous = raw.lastIndexOf("\n", from - 1);
    return previous > 0 && raw[previous - 1] === "\r" ? "\r\n" : "\n";
  };
  let out = "", cursor = 0;
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const from = at[range.start], to = at[range.end];
    const eol = lineEnding(from, to);
    out += raw.slice(cursor, from) + (eol === "\n" ? range.text : range.text.replace(/\n/g, "\r\n"));
    cursor = to;
  }
  return out + raw.slice(cursor);
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;

/** Space kept free on a volume: a fraction of its size, clamped (FREE_SPACE_RESERVE). */
export function freeSpaceReserve(volumeBytes: number): number {
  const { fraction, minBytes, maxBytes } = FREE_SPACE_RESERVE;
  return Math.min(maxBytes, Math.max(minBytes, Math.floor(volumeBytes * fraction)));
}

/**
 * Refuse before touching anything when the volume holding `file` lacks room for `bytes` plus the reserve.
 * Conservative on purpose: truncating may not free the old blocks (APFS snapshots, clones), so the
 * whole new size must fit. Volumes without statfs support are not checked.
 */
export async function ensureFreeSpace(file: string, bytes: number): Promise<void> {
  let folder = path.dirname(file);
  for (;;) {
    const stats = await fs.stat(folder).catch(() => undefined);
    if (stats?.isDirectory()) break;
    const parent = path.dirname(folder);
    if (parent === folder) return;
    folder = parent;
  }
  let volume: Awaited<ReturnType<typeof fs.statfs>>;
  try { volume = await fs.statfs(folder); } catch { return; }
  const blockSize = Number(volume.bsize) || 4096;
  const available = Number(volume.bavail) * blockSize;
  const reserve = freeSpaceReserve(Number(volume.blocks) * blockSize);
  const needed = Math.ceil(bytes / blockSize) * blockSize + reserve;
  if (available < needed) {
    throw new Error(`Not enough free disk space: writing ${bytes} bytes needs about ${mib(needed)} free (including ${mib(reserve)} kept in reserve), but only ${mib(available)} is available. Nothing was changed. Ask the user to free up disk space, then retry.`);
  }
}

/** Positional writes: a retry after a failed write must start at offset 0 again. */
async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
    if (!bytesWritten) throw Object.assign(new Error("write made no progress"), { code: "EIO" });
    offset += bytesWritten;
  }
}

/**
 * Truncate, then write. If writing fails, try to put the original bytes back so the file is not left
 * empty or half-written; the error always says which of the two states the file is in.
 * original undefined: unknown (too large to keep); null: the file was created by this call.
 */
async function replaceContents(file: string, handle: FileHandle, output: Buffer, original: Buffer | null | undefined): Promise<void> {
  await handle.truncate(0);
  try { await writeAll(handle, output); }
  catch (error) {
    const reason = String((error as Error)?.message ?? error);
    const space = (error as NodeJS.ErrnoException)?.code === "ENOSPC" ? " Ask the user to free up disk space, then retry." : "";
    if (original === null) {
      const removed = await handle.truncate(0).then(() => fs.unlink(file)).then(() => true, () => false);
      throw new Error(`Write failed (${reason}); ${removed ? "the new file was removed again, so nothing was created." : "the new file may now be incomplete or empty."}${space}`);
    }
    if (original) {
      const restored = await handle.truncate(0).then(() => writeAll(handle, original)).then(() => true, () => false);
      if (restored) throw new Error(`Write failed (${reason}); the original content was written back, so the file is unchanged.${space}`);
    }
    throw new Error(`Write failed after the file was truncated (${reason}); the file may now be incomplete or empty${original ? ", and writing the original content back also failed" : ""}. Check it with read_file before continuing; restore it from version control or a backup (in the desktop app the user can undo this call).${space}`);
  }
}

/**
 * Check the opened target before truncating, so a changed file is never knowingly overwritten. `content` is LF text
 * written back in the file's line-ending style; `raw` (issue #72 E) is the exact text to write after the BOM.
 */
export async function saveEditedFile(file: string, original: EditableFile, content: string | { raw: string }): Promise<void> {
  const changed = () => new Error("File changed while it was being edited; nothing was saved. Read it again and retry.");
  const normalized = typeof content === "string" ? normalizeNewlines(content) : "";
  const output = Buffer.from(original.bom + (typeof content !== "string" ? content.raw : original.crlf ? normalized.replace(/\n/g, "\r\n") : normalized), "utf8");
  await ensureFreeSpace(file, output.length);
  let handle: FileHandle;
  try { handle = await fs.open(file, constants.O_WRONLY | NO_WAIT); }
  catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw changed();
    throw error;
  }
  try {
    if (!unchanged(await handle.stat(), original.stats)) throw changed();
    const currentPath = await fs.lstat(file).catch(() => undefined);
    if (!currentPath || !unchanged(currentPath, original.stats)) throw changed();
    await replaceContents(file, handle, output, original.bytes);
  } finally { await handle.close(); }
}

/**
 * Issue #72 E: write_file over an existing UTF-8 text file keeps that file's BOM and CRLF line endings (the same rule
 * edit_file uses: the first line break decides). `existing` is the old file's bytes; other encodings are left alone.
 */
export function keepFileStyle(existing: Buffer | undefined, content: string): { content: string; kept: string[] } {
  if (!existing?.length || looksBinary(existing)) return { content, kept: [] };
  const raw = decodeUtf8(existing);
  if (raw === undefined) return { content, kept: [] };
  const kept: string[] = [];
  const bom = raw.startsWith("\uFEFF");
  const body = bom ? raw.slice(1) : raw;
  const firstNewline = body.indexOf("\n");
  let out = content;
  if (firstNewline > 0 && body[firstNewline - 1] === "\r" && /(^|[^\r])\n/.test(out)) { out = out.replace(/\r?\n/g, "\r\n"); kept.push("CRLF line endings"); }
  if (bom && !out.startsWith("\uFEFF")) { out = "\uFEFF" + out; kept.push("UTF-8 BOM"); }
  return { content: out, kept };
}

/** Whole-file overwrite deliberately accepts every encoding, but never a pipe, device or raced-in symlink. */
export async function overwriteFile(file: string, content: string): Promise<void> {
  const output = Buffer.from(content, "utf8");
  await ensureFreeSpace(file, output.length);
  const existed = await fs.lstat(file).then(() => true, () => false);
  let handle: FileHandle, readable = true;
  const open = (access: number) => fs.open(file, access | constants.O_CREAT | NO_WAIT, 0o666);
  try {
    // Read access lets a failed write put the old bytes back; a write-only file is still overwritten.
    try { handle = await open(constants.O_RDWR); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
      handle = await open(constants.O_WRONLY);
      readable = false;
    }
  } catch (error) {
    const stats = await fs.lstat(file).catch(() => undefined);
    if (stats && !stats.isFile()) throw new Error(`Cannot overwrite ${fileKind(stats)}; only regular files are supported.`);
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error(`Cannot overwrite ${fileKind(stats)}; only regular files are supported.`);
    // Keep the old bytes (up to the edit limit) so a failed write can put them back.
    const original = !existed && stats.size === 0 ? null
      : readable && stats.size <= MAX_EDIT_FILE_BYTES ? await readBytes(handle, stats.size).catch(() => undefined) : undefined;
    await replaceContents(file, handle, output, original);
  } finally { await handle.close(); }
}
