// Adapted from clouddev-base src/config.ts (MIT); see repository LICENSE.clouddev-base.
// Copyright (c) 2026 Waishnav and clouddev-base contributors.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const blocked = new Set<string>();
const warned = new Set<string>();
const pendingWarnings: string[] = [];
let warningSink: ((message: string) => void) | undefined;

/** The renderer attaches only after its event listener is ready, so startup warnings cannot get lost. */
export function takeStateWarnings(sink?: (message: string) => void): string[] {
  warningSink = sink;
  return pendingWarnings.splice(0);
}

function warn(file: string, message: string) {
  // Never log parse/decryption exception messages: JSON errors can quote secret bytes.
  console.error(message);
  if (warned.has(file)) return;
  warned.add(file);
  if (warningSink) warningSink(message);
  else pendingWarnings.push(message);
}

/** A warning about a state file's content (shown once per key, like the read-failure warnings). */
export function reportStateWarning(key: string, message: string): void {
  warn(key, message);
}

function syncDirectory(directory: string): void {
  // Node cannot open directory handles for fsync on Windows. The file was flushed before rename.
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Same-directory, exclusive private creation; the original survives any failure before rename. */
export function writePrivateAtomic(file: string, data: string | Buffer): void {
  file = path.resolve(file);
  if (blocked.has(file)) throw new Error(`状态文件未能备份，为保留原文件暂停写入：${file}`);
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    syncDirectory(directory);
  } catch (error) {
    if (created) {
      try { fs.unlinkSync(temporary); }
      catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== "ENOENT") console.error(`未能清理状态临时文件：${temporary}`); }
    }
    throw error;
  }
}

function setAside(file: string, kind: "corrupt" | "unreadable"): undefined {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backup = `${file}.${kind}-${stamp}`;
  // Two failed reads in one millisecond must never overwrite the first backup.
  if (fs.existsSync(backup)) backup += `-${randomUUID()}`;
  try { fs.renameSync(file, backup); }
  catch {
    blocked.add(path.resolve(file));
    warn(file, `文件 ${file} 读不出来，也未能另存备份；已保留原文件并暂停写入，使用空状态继续。`);
    return undefined;
  }
  blocked.delete(path.resolve(file));
  try { syncDirectory(path.dirname(file)); }
  catch { console.error(`状态备份已改名，但未能同步所在目录：${backup}`); }
  warn(file, `文件 ${file} 读不出来，已另存为 ${backup}；使用空状态继续。`);
  return undefined;
}

// Issue #72 D: the last bytes that decoded, for files read again and again (settings), so a passing read failure
// (no file descriptors left, an I/O error) returns what was there instead of an empty state.
const lastGood = new Map<string, Buffer>();

/**
 * Read and decode a state file. Content that does not decode is set aside (`.corrupt-*`) and an empty state is used.
 * A permission error sets the file aside as `.unreadable-*` (renaming needs no read access, so the bytes are kept).
 * Issue #72 D: any other read error (EMFILE, EIO, ...) says nothing about the content, so the file is never moved:
 * with `remember`, the last bytes that decoded are used again; otherwise (or before any good read) an empty state is
 * used and writes to the file pause until a read succeeds, so the original is not replaced.
 */
export function readStateFile<T>(file: string, decode: (data: Buffer) => T, onMissing?: () => T, options: { remember?: boolean } = {}): T | undefined {
  const key = path.resolve(file);
  let data: Buffer;
  try { data = fs.readFileSync(file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") { lastGood.delete(key); return onMissing?.(); }
    if (code === "EACCES" || code === "EPERM") return setAside(file, "unreadable");
    const previous = options.remember ? lastGood.get(key) : undefined;
    if (previous) {
      try { return decode(previous); } catch { /* fall through: treat as never read */ }
    }
    blocked.add(key);
    warn(`${file}#read`, `文件 ${file} 暂时读不出来（${code ?? "未知错误"}），已保留原文件并暂停写入，这一次使用空状态。`);
    return undefined;
  }
  try {
    const value = decode(data);
    blocked.delete(key);
    if (options.remember) lastGood.set(key, data);
    return value;
  }
  catch { lastGood.delete(key); return setAside(file, "corrupt"); }
}

/** Files writePrivateAtomic creates next to their target before renaming them into place. */
const TEMPORARY = /\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/**
 * Issue #72 D: a crash between creating and renaming leaves a temporary file behind; in a sessions folder each one is
 * a whole conversation with its resume credentials. At startup (one app instance per data folder), remove those in
 * the given directories that are older than this launch. Regular files only; symbolic links are never followed.
 */
export function removeStaleTemporaries(directories: string[], before: number): number {
  let removed = 0;
  for (const directory of directories) {
    let names: string[];
    try { names = fs.readdirSync(directory); } catch { continue; }
    for (const name of names) {
      if (!TEMPORARY.test(name)) continue;
      const file = path.join(directory, name);
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.mtimeMs >= before) continue;
        fs.unlinkSync(file);
        removed++;
      } catch { /* gone already or not ours to remove */ }
    }
  }
  return removed;
}

export function isObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Startup repair, including backups; do not follow symbolic links while changing permissions. */
export function tightenStatePermissions(directory: string, files: string[] = []): void {
  const tighten = (file: string, mode: number, directory: boolean) => {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) return;
      if ((stat.mode & 0o777) !== mode) fs.chmodSync(file, mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`未能收紧状态文件权限：${file}`);
    }
  };
  tighten(directory, 0o700, true);
  for (const file of files) tighten(file, 0o600, false);
}

export function tightenAppStatePermissions(directory: string): void {
  tightenStatePermissions(directory);
  try {
    tightenStatePermissions(directory, fs.readdirSync(directory)
      .filter((name) => /^(?:settings\.json|secrets\.bin|schedules\.json|drafts\.json)(?:$|\.(?:corrupt|unreadable)-)/.test(name))
      .map((name) => path.join(directory, name)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`未能检查状态目录权限：${directory}`);
  }
  const sessions = path.join(directory, "sessions");
  tightenStatePermissions(sessions);
  try { tightenStatePermissions(sessions, fs.readdirSync(sessions).map((name) => path.join(sessions, name))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`未能检查会话目录权限：${sessions}`);
  }
}
