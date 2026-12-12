// Issue #20: the file-link menu: open in an editor, show in Finder, copy the path. No Electron import (the caller
// injects the system calls), so tests never open anything of the user's.
// Every action first goes through the workspace's own confinement (WorkspaceFiles → Workspace.resolve). A file the
// system would run when "opened" (execute bit, app bundles, installers, Terminal and Automator files) is never handed
// to anything that opens it: "在编辑器中打开" only shows it in Finder instead. Other files open as a text document
// (VS Code's URL, or `open -t` for the default text editor), never with the file's default app.
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import type { FileAction } from "../shared/types";

/**
 * Extensions macOS (or its default app) runs, installs, mounts or follows when opened. Compared lower-case.
 * Plain source files (.py, .sh without an execute bit…) are not here: "在编辑器中打开" opens them as text, never with
 * their default app, so they cannot run.
 */
export const RUNS_WHEN_OPENED = new Set([
  ...(process.platform === "win32" ? [".exe", ".com", ".bat", ".cmd", ".lnk", ".msi", ".scr", ".ps1", ".vbs", ".hta", ".reg"] : []),
  ".app", ".command", ".tool", ".pkg", ".mpkg", ".dmg", ".terminal",
  ".scpt", ".scptd", ".applescript", ".workflow", ".action", ".jar",
  ".webloc", ".inetloc", ".fileloc", ".url", ".prefpane", ".kext", ".plugin", ".bundle", ".framework", ".osax", ".xpc",
  ".appex", ".mobileconfig", ".configprofile", ".shortcut", ".saver", ".qlgenerator", ".mdimporter", ".dylib", ".so",
]);

export function runsWhenOpened(absolute: string, stat: Pick<Stats, "mode" | "isFile" | "isDirectory">): boolean {
  const parts = absolute.split(path.sep);
  // Anything inside an app or other bundle counts as part of it.
  if (parts.some((part) => RUNS_WHEN_OPENED.has(path.extname(part).toLowerCase()))) return true;
  if (stat.isFile() && (stat.mode & 0o111) !== 0) return true;
  return !stat.isFile() && !stat.isDirectory();
}

export interface FileActionDeps {
  /** Open as a document in a text editor (never runs it). `line` is a hint the editor may ignore. */
  openInEditor(absolute: string, line?: number): Promise<void>;
  reveal(absolute: string): void;
  copy(text: string): void;
  stat?(absolute: string): Promise<Stats>;
}

/** Returns a note for the user when the action was changed (a file that would run is only shown). */
export async function runFileAction(files: { absolute(input: string): string }, input: string, action: FileAction, line: number | undefined, deps: FileActionDeps): Promise<string | undefined> {
  if (!["editor", "finder", "copy"].includes(action)) throw new Error("文件操作无效");
  const absolute = files.absolute(input);
  if (action === "copy") { deps.copy(absolute); return undefined; }
  const stat = await (deps.stat ?? fs.stat)(absolute);
  if (action === "finder") { deps.reveal(absolute); return undefined; }
  if (stat.isDirectory() || runsWhenOpened(absolute, stat)) {
    deps.reveal(absolute);
    if (process.platform === "win32") return "已在文件资源管理器中显示";
    return stat.isDirectory() ? "这是文件夹，已在访达中显示" : "这个文件打开时可能会被执行，只在访达中显示，没有打开";
  }
  const at = typeof line === "number" && Number.isInteger(line) && line > 0 && line < 10_000_000 ? line : undefined;
  await deps.openInEditor(absolute, at);
  return undefined;
}

/**
 * Issue #72 G: how Windows opens a file in Notepad. Its working directory is the file's folder: inherited from the
 * app it could be the portable app's own folder (Explorer starts programs there), and a Notepad left open would then
 * keep that folder from being renamed when an update is put in place.
 */
export function windowsEditorCommand(absolute: string, systemRoot: string): { file: string; args: string[]; options: { cwd: string; stdio: "ignore"; detached: true } } {
  return { file: path.win32.join(systemRoot, "System32", "notepad.exe"), args: [absolute], options: { cwd: path.win32.dirname(absolute), stdio: "ignore", detached: true } };
}

/** VS Code's own URL: it opens the file as a document at the line. Each path part is encoded (spaces, #, ?). */
export function vscodeUrl(absolute: string, line?: number): string {
  return `vscode://file${absolute.split("/").map(encodeURIComponent).join("/")}${line ? `:${line}` : ""}`;
}
