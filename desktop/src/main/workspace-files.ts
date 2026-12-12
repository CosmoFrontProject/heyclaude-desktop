import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { Workspace } from "../../../src/client/tools";
import type { WorkspaceFile } from "../shared/types";
import type { ImportTarget } from "./workspace-import";

const MAX_BYTES = 512 * 1024;
const MAX_FILES = 5000;
const MAX_ENTRIES = 20_000;
const SKIP = new Set(["node_modules", ".git", ".heyclaude"]);

/** Read-only UI access uses exactly the executor's workspace confinement. */
export class WorkspaceFiles {
  constructor(private workspace: Pick<Workspace, "resolve" | "rel" | "cwd"> & Partial<Pick<Workspace, "assertWritablePath">>) {}

  /** "复制到工作区": the folder dropped files are copied into, with the executor's write check. */
  importTarget(): ImportTarget {
    const workspace = this.workspace;
    if (!workspace.assertWritablePath) throw new Error("这个会话不能写入工作区");
    return { dir: workspace.cwd, assertWritablePath: (p) => workspace.assertWritablePath!(p), rel: (p) => workspace.rel(p) };
  }

  private resolve(input: string) {
    if (typeof input !== "string" || !input || input.length > 4096 || input.includes("\0")) throw new Error("文件路径无效");
    return this.workspace.resolve(input);
  }

  /** Issue #20: the confined absolute path, for the file-link menu (editor, Finder, copy). */
  absolute(input: string): string {
    return this.resolve(input);
  }

  async relative(input: string): Promise<string> {
    const absolute = this.resolve(input);
    if (!(await fs.stat(absolute)).isFile()) throw new Error("只能引用工作区内的文件");
    return this.workspace.rel(absolute);
  }

  /** File preview: the confined path and size of a regular file (checked like read, without reading it). */
  async describe(input: string): Promise<{ absolute: string; path: string; size: number }> {
    const absolute = this.resolve(input);
    const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("只能查看普通文件");
      return { absolute, path: this.workspace.rel(absolute), size: stat.size };
    } finally { await handle.close(); }
  }

  async read(input: string): Promise<WorkspaceFile> {
    const absolute = this.resolve(input);
    // The final component cannot be swapped to a symlink between resolution and opening.
    const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("只能查看普通文件");
      const buffer = Buffer.alloc(Math.min(stat.size, MAX_BYTES) + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const bytes = buffer.subarray(0, Math.min(bytesRead, MAX_BYTES));
      if (bytes.includes(0)) throw new Error("暂不支持预览二进制文件");
      return { path: this.workspace.rel(absolute), absolutePath: absolute, content: bytes.toString("utf8"), truncated: stat.size > MAX_BYTES || bytesRead > MAX_BYTES };
    } finally { await handle.close(); }
  }

  async list(): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    let entries = 0;
    const walk = async (input: string, depth: number): Promise<void> => {
      if (depth > 40 || out.length >= MAX_FILES || entries >= MAX_ENTRIES) return;
      const dir = this.resolve(input);
      if (seen.has(dir)) return;
      seen.add(dir);
      const stream = await fs.opendir(dir);
      for await (const entry of stream) {
        if (++entries > MAX_ENTRIES || out.length >= MAX_FILES) break;
        if (SKIP.has(entry.name)) continue;
        try {
          const absolute = this.resolve(path.join(dir, entry.name));
          const stat = await fs.stat(absolute);
          if (stat.isDirectory()) await walk(absolute, depth + 1);
          else if (stat.isFile()) out.push(this.workspace.rel(absolute));
        } catch { /* Unreadable files and links outside the workspace are omitted. */ }
      }
    };
    await walk(this.workspace.cwd, 0);
    return [...new Set(out)].sort((a, b) => a.localeCompare(b));
  }
}
