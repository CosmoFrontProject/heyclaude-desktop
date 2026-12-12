// "复制到工作区": files and folders the user dragged in from outside the workspace are copied into it (the session's
// current folder: its worktree when it is in one), so they can be referenced like any workspace file. Only the user's
// drop and click start this; nothing the model or the server sends can.
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { assertAllowedPath, isPathWithin } from "../../../src/client/workspace-safety";

/** At most this many files, and bytes, per drop. */
export const MAX_IMPORT_FILES = 5000;
export const MAX_IMPORT_BYTES = 1024 * 1024 * 1024;
const MAX_SOURCES = 100;

export interface ImportTarget {
  /** The folder copies go into. */
  dir: string;
  /** The executor's write check (inside the workspace, not .git, no symlinked parent). Returns the real path. */
  assertWritablePath(p: string): string;
  rel(absolute: string): string;
}

interface Plan { source: string; directory: boolean; files: Array<{ from: string; rel: string }>; folders: string[] }

/** Copies `sources` (absolute paths from the drop) into the workspace; returns the copies' workspace paths. */
export async function importIntoWorkspace(sources: unknown, target: ImportTarget, safety: { userData?: string; home?: string } = {}): Promise<string[]> {
  if (!Array.isArray(sources) || !sources.length || sources.length > MAX_SOURCES) throw new Error("拖入的文件无效");
  const plans: Plan[] = [];
  let files = 0, bytes = 0;
  for (const source of sources) {
    if (typeof source !== "string" || !path.isAbsolute(source) || source.includes("\0")) throw new Error("拖入的文件路径无效");
    // The app's data folder and heyClaude's settings hold keys and session credentials: never copied, even by the user.
    assertAllowedPath(source, safety);
    for (const protectedDir of [safety.userData, path.join(safety.home ?? process.env.HOME ?? "", ".config", "heyclaude")]) {
      if (protectedDir && isPathWithin(protectedDir, source)) throw new Error(`${path.basename(source)} 里包含应用数据或 heyClaude 配置目录，不能复制进工作区。`);
    }
    const stat = await fs.lstat(source);
    if (stat.isSymbolicLink()) throw new Error(`${path.basename(source)} 是符号链接，没有复制。`);
    const plan: Plan = { source, directory: stat.isDirectory(), files: [], folders: [] };
    if (stat.isFile()) { plan.files.push({ from: source, rel: "" }); files++; bytes += stat.size; }
    else if (stat.isDirectory()) {
      // Symbolic links and special files inside are skipped, never followed.
      const walk = async (dir: string, rel: string) => {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const from = path.join(dir, entry.name), sub = rel ? path.join(rel, entry.name) : entry.name;
          if (entry.isDirectory()) { plan.folders.push(sub); await walk(from, sub); }
          else if (entry.isFile()) {
            if (++files > MAX_IMPORT_FILES) throw new Error(`文件太多（超过 ${MAX_IMPORT_FILES} 个），没有复制。`);
            bytes += (await fs.lstat(from)).size;
            if (bytes > MAX_IMPORT_BYTES) throw new Error("文件太大（合计超过 1 GB），没有复制。");
            plan.files.push({ from, rel: sub });
          }
        }
      };
      await walk(source, "");
    } else throw new Error(`${path.basename(source)} 不是普通文件或文件夹。`);
    if (files > MAX_IMPORT_FILES) throw new Error(`文件太多（超过 ${MAX_IMPORT_FILES} 个），没有复制。`);
    if (bytes > MAX_IMPORT_BYTES) throw new Error("文件太大（合计超过 1 GB），没有复制。");
    plans.push(plan);
  }
  const copied: string[] = [];
  for (const plan of plans) {
    const destination = await freeName(target, path.basename(plan.source), plan.directory);
    if (plan.directory) {
      await fs.mkdir(destination);
      for (const folder of plan.folders) await fs.mkdir(target.assertWritablePath(path.join(destination, folder)));
      for (const file of plan.files) await fs.copyFile(file.from, target.assertWritablePath(path.join(destination, file.rel)), constants.COPYFILE_EXCL);
    } else await fs.copyFile(plan.source, destination, constants.COPYFILE_EXCL);
    copied.push(target.rel(destination));
  }
  return copied;
}

/** `name`, or `name 2`, `name 3`… (before the extension, as Finder does) where nothing exists yet. Never overwrites. */
async function freeName(target: ImportTarget, name: string, directory: boolean): Promise<string> {
  const extension = directory ? "" : path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let n = 1; n < 1000; n++) {
    const candidate = target.assertWritablePath(path.join(target.dir, n === 1 ? name : `${stem} ${n}${extension}`));
    try { await fs.lstat(candidate); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate; throw error; }
  }
  throw new Error(`工作区里已经有太多同名的 ${name}。`);
}
