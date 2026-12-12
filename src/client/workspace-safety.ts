// Shared client-side workspace boundary. No server policy can relax these checks.
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WorkspaceSafetyOptions {
  userData?: string;
  home?: string;
  allowBroadWorkspace?: boolean;
  allowHint?: string;
}

export function assertLocalWindowsPath(file: string): void {
  if (process.platform !== "win32") return;
  const name = file.replaceAll("\\", "/");
  const parts = name.replace(/^[A-Z]:\//i, "").split("/");
  if (name.startsWith("//") || parts.some(part => part !== "." && part !== ".." &&
    (part.includes(":") || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(part)))) {
    throw new Error("工作区仅支持普通本地磁盘路径");
  }
}

/** Resolve existing ancestors too, so a not-yet-created configuration folder stays protected. */
export function canonicalPath(file: string): string {
  assertLocalWindowsPath(file);
  return resolveAncestors(file, new Set());
}

function resolveAncestors(file: string, links: Set<string>): string {
  const absolute = path.resolve(file);
  for (let ancestor = absolute; ; ancestor = path.dirname(ancestor)) {
    try { return path.resolve(realpathSync.native(ancestor), path.relative(ancestor, absolute)); }
    catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      // realpath cannot resolve a dangling link. Still protect its future target before a
      // write creates it; otherwise mkdir could turn an allowed path into application data.
      let link = false;
      try { link = lstatSync(ancestor).isSymbolicLink(); }
      catch (entryError) {
        if (!["ENOENT", "ENOTDIR"].includes((entryError as NodeJS.ErrnoException).code ?? "")) throw entryError;
      }
      if (link) {
        if (links.has(ancestor) || links.size >= 40) throw new Error(`路径包含循环或过多符号链接：${file}`);
        links.add(ancestor);
        const destination = path.resolve(path.dirname(ancestor), readlinkSync(ancestor));
        return path.resolve(resolveAncestors(destination, links), path.relative(ancestor, absolute));
      }
      if (path.dirname(ancestor) === ancestor) throw error;
    }
  }
}

const inside = (file: string, directory: string) => {
  const relative = path.relative(directory, file);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};

function identity(file: string): string | undefined {
  try { const s = statSync(file, { bigint: true }); return `${s.dev}:${s.ino}`; }
  catch { return undefined; }
}

/** realpath leaves macOS firmlinks alone. Only treat the data-volume name as an alias if identities agree. */
function names(file: string): string[] {
  const real = canonicalPath(file);
  if (process.platform !== "darwin") return [real];
  let existing = real;
  while (identity(existing) === undefined && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const data = "/System/Volumes/Data";
  const alias = inside(existing, data) ? path.resolve("/", path.relative(data, existing)) : path.join(data, existing);
  const id = identity(existing);
  return id !== undefined && id === identity(alias) ? [real, path.join(alias, path.relative(existing, real))] : [real];
}

/** Precompute aliases once for a worker that never follows directory entries that are symlinks. */
export function canonicalPathNames(file: string): string[] { return names(file); }

export function protectedSearchPaths(options: WorkspaceSafetyOptions = {}): string[] {
  return protectedDirectories(options).flatMap(({ directory }) => names(directory));
}

/** Compare real paths, including macOS data-volume aliases and missing final components. */
export function isPathWithin(file: string, directory: string): boolean {
  const folders = names(directory);
  return names(file).some((name) => folders.some((folder) => inside(name, folder)));
}

function protectedDirectories(options: WorkspaceSafetyOptions): Array<{ directory: string; label: string }> {
  return [
    { directory: path.join(options.home ?? os.homedir(), ".config", "heyclaude"), label: "heyClaude 配置目录" },
    ...(options.userData ? [{ directory: options.userData, label: "应用数据目录" }] : []),
  ];
}

export type WorkspaceProblem = { kind: "broad" | "protected"; reason: string };

export function workspaceProblems(root: string, options: WorkspaceSafetyOptions = {}): WorkspaceProblem[] {
  const home = options.home ?? os.homedir();
  const problems: WorkspaceProblem[] = [];
  if (isPathWithin(home, root) || canonicalPath(root) === path.parse(canonicalPath(root)).root) {
    problems.push({ kind: "broad", reason: "是家目录或包含家目录的上级目录，范围过宽，可能暴露个人文件和凭据" });
  }
  for (const { directory, label } of protectedDirectories(options)) {
    if (isPathWithin(directory, root)) problems.push({ kind: "protected", reason: `包含${label}（${directory}），其中保存密钥、设置或会话恢复凭据` });
    else if (isPathWithin(root, directory)) problems.push({ kind: "protected", reason: `位于${label}（${directory}）内，其中保存密钥、设置或会话恢复凭据` });
  }
  return problems;
}

export function assertWorkspaceAllowed(root: string, options: WorkspaceSafetyOptions = {}): void {
  assertLocalWindowsPath(root);
  const problems = workspaceProblems(root, options);
  const protectedProblem = problems.some((problem) => problem.kind === "protected");
  if (!protectedProblem && (options.allowBroadWorkspace || problems.length === 0)) return;
  const hint = protectedProblem
    ? "即使打开“允许把家目录或更大的目录当工作区”或使用 --allow-broad-workspace，也不能开放包含应用数据或 heyClaude 配置目录的工作区。"
    : `确实需要时，可${options.allowHint ?? "在设置中打开“允许把家目录或更大的目录当工作区”，或在终端使用 --allow-broad-workspace"}。`;
  throw new Error(`不能使用工作区 ${root}：${problems.map((problem) => problem.reason).join("；")}。请改选独立的项目目录，例如 ~/projects/my-project。${hint}`);
}

/** Called on every file resolution, independently of the broad-workspace setting. */
export function assertAllowedPath(file: string, options: WorkspaceSafetyOptions = {}): void {
  for (const { directory, label } of protectedDirectories(options)) {
    if (isPathWithin(file, directory)) throw new Error(`拒绝访问${label}（${directory}）：其中保存密钥、设置或会话恢复凭据，文件工具不能读写。请在独立的项目目录中操作。`);
  }
}
