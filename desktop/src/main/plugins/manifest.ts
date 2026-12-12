import { constants } from "node:fs";
import { lstat, open, realpath, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { isIP } from "node:net";
import { isObject } from "../state-files";

export const validId = (id: unknown): id is string => typeof id === "string" && /^[a-z0-9-]{1,40}$/.test(id);
const invalid = (): never => { throw new Error("插件清单或文件无效"); };
export function safePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\\:%?#\x00-\x1f]/.test(value)
    && value.split("/").every(part => !!part && part !== "." && part !== "..");
}

function permission(value: unknown): value is string {
  if (value === "session.observe" || value === "ui.statusBar" || value === "notify") return true;
  if (typeof value !== "string" || !value.startsWith("net:")) return false;
  const host = value.slice(4);
  return host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
    && !host.endsWith(".localhost") && !isIP(host) && URL.parse("https://" + host)?.hostname === host;
}
export interface Manifest {
  id: string; name: string; version: string; permissions: string[]; background: string; description?: string;
}
/** Shown in the plugins page: one line, no control or format characters, at most 200 characters. */
const summary = (text: string) => Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim()).slice(0, 200).join("");
export interface Plugin extends Manifest { hash: string; files: Map<string, Buffer> }
export function manifest(raw: unknown, id: string, files: Map<string, Buffer>): Manifest {
  if (!isObject(raw) || !validId(id) || raw.id !== id || raw.api !== 0
    || typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 100
    || typeof raw.version !== "string" || raw.version.length > 64 || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(raw.version)
    || (raw.description !== undefined && (typeof raw.description !== "string" || raw.description.length > 1000))
    || !Array.isArray(raw.permissions) || !raw.permissions.every(permission)
    || new Set(raw.permissions).size !== raw.permissions.length) return invalid();
  const entry = (v: unknown) => safePath(v) && files.has(v);
  if (!entry(raw.background)) return invalid();
  if (Object.hasOwn(raw, "ui")) return invalid();
  const description = typeof raw.description === "string" ? summary(raw.description) : "";
  return { id, name: raw.name.trim(), version: raw.version, permissions: [...raw.permissions].sort(),
    background: raw.background, ...(description ? { description } : {}) };
}

// Bound both traversal work and bytes retained in the approved snapshot. Frame names and lengths before hashing.
export async function scanPlugin(directory: string, id: string): Promise<Plugin> {
  if (!validId(id) || !(await lstat(directory)).isDirectory()) return invalid();
  const root = path.join(await realpath(directory), id);
  const files = new Map<string, Buffer>();
  let total = 0, entries = 0;
  async function walk(relative: string) {
    const file = path.join(root, relative);
    if (++entries > 1024 || await realpath(file) !== file) return invalid();
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      for (const name of await readdir(file)) {
        if (!safePath(name)) return invalid();
        await walk(relative ? relative + "/" + name : name);
      }
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1 || !relative || stat.size > 8 * 1024 ** 2 - total) return invalid();
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || await realpath(file) !== file) return invalid();
      const data = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) return invalid();
      total += offset;
      files.set(relative, data.subarray(0, offset));
    } finally { await handle.close(); }
  }
  await walk("");
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)!;
    hash.update(JSON.stringify([name, bytes.length])).update("\n").update(bytes);
  }
  let raw: unknown;
  try { raw = JSON.parse(files.get("manifest.json")!.toString()); } catch { return invalid(); }
  return { ...manifest(raw, id, files), files, hash: hash.digest("hex") };
}

export interface Approval { hash: string; permissions: string[]; enabledAt?: number; stopped?: string }
export function matches(plugin: Manifest & { hash: string }, saved?: Approval) {
  return !!saved && saved.hash === plugin.hash && Array.isArray(saved.permissions)
    && JSON.stringify(plugin.permissions) === JSON.stringify([...saved.permissions].sort());
}
