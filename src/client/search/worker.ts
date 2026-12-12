// Adapted from clouddev-base src/tools/search-worker.ts and common.ts (MIT; see LICENSE.clouddev-base).
import type { createGlobMatchers } from "./glob-match.js";
import type { createGitIgnore } from "./gitignore.js";
import type { createGitIndex } from "./git-index.js";
import type { SEARCH_FILE_LIMITS } from "../../limits.js";
import type { createFileList } from "./file-list.js";
import type { CredentialSearchRules } from "../credential-paths.js";

export interface SearchRequest {
  op: "grep" | "glob";
  target: string;
  expectedRealTarget: string;
  boundary: string;
  displayRoot: string;
  pattern: string;
  glob?: string;
  ignoreCase?: boolean;
  filesOnly?: boolean;
  maxResults: number;
  fileLimit: number;
  protectedPaths: string[];
  credentialRules: CredentialSearchRules;
  maxOutputChars: number;
  maxOutputBytes: number;
  maxSearchedBytes: number;
  binaryProbeBytes: number;
  maxLineChars: number;
  fileLimits: typeof SEARCH_FILE_LIMITS;
}

export interface SearchReply {
  items: string[];
  notes: string[];
  isError?: boolean;
}

export type WorkerMessage = { ok: true; reply: SearchReply } | { ok: false; error: string };

/** Kept self-contained so tsx, electron-vite dev and packaged apps use exactly the same worker. */
export function searchWorkerMain(
  makeGlobs: typeof createGlobMatchers,
  makeIgnore: typeof createGitIgnore,
  makeIndex: typeof createGitIndex,
  makeFiles: typeof createFileList,
  nodeRequire: NodeJS.Require,
) {
  const { parentPort, workerData } = nodeRequire("node:worker_threads") as typeof import("node:worker_threads");
  const { lstatSync, realpathSync } = nodeRequire("node:fs") as typeof import("node:fs");
  const { relative, sep, join, dirname } = nodeRequire("node:path") as typeof import("node:path");
  const request = workerData as SearchRequest;
  const display = (file: string) => relative(request.displayRoot, file).split(sep).join("/") || ".";
  const inside = (file: string, root: string) => file === root || file.startsWith(root + sep);
  const protectedPath = (file: string) => request.protectedPaths.some((root) => inside(file, root));
  const noSkips = () => ({ count: 0, paths: [] as string[] });
  const skipped = { binary: noSkips(), large: noSkips(), unreadable: noSkips(), folders: noSkips() };
  const addSkip = (kind: keyof typeof skipped, file: string) => {
    skipped[kind].count++;
    if (skipped[kind].paths.length < 3) skipped[kind].paths.push(display(file) + (kind === "folders" ? "/" : ""));
  };

  const utf16ByteOrder = (data: Buffer) => {
    if (data[0] === 0xff && data[1] === 0xfe && !(data[2] === 0 && data[3] === 0)) return "utf-16le";
    if (data[0] === 0xfe && data[1] === 0xff) return "utf-16be";
    return undefined;
  };
  const binary = (data: Buffer) => !utf16ByteOrder(data) && data.subarray(0, 8000).includes(0);
  const decodeText = (data: Buffer) => {
    const encoding = utf16ByteOrder(data);
    return encoding ? new TextDecoder(encoding).decode(data) : data.toString("utf8").replace(/^\uFEFF/, "");
  };

  const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
  const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
  let clippedLines = 0;
  /** A long line shows a window around its first match, never splitting a surrogate pair. */
  const clipLine = (line: string, match: RegExpExecArray): string => {
    const max = request.maxLineChars;
    if (line.length <= max) return line;
    clippedLines++;
    const at = match.index, length = Math.min(match[0].length, max);
    let start = at + length <= max ? 0 : Math.max(0, Math.min(at - Math.floor((max - length) / 2), line.length - max));
    let end = Math.min(line.length, start + max);
    if (start > 0 && isLow(line.charCodeAt(start)) && isHigh(line.charCodeAt(start - 1))) start++;
    if (end < line.length && isLow(line.charCodeAt(end)) && isHigh(line.charCodeAt(end - 1))) end--;
    return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""} [clipped: characters ${start + 1}-${end} of ${line.length}]`;
  };

  const run = (): SearchReply => {
    let regex: RegExp | undefined;
    if (request.op === "grep") {
      try { regex = new RegExp(request.pattern, request.ignoreCase ? "i" : ""); }
      catch (error) { throw new Error(`Invalid JavaScript regular expression: ${(error as Error).message}`); }
    }
    const stats = lstatSync(request.target);
    if (stats.isSymbolicLink() || (!stats.isFile() && !stats.isDirectory())) {
      return { items: [], notes: ["Not searched: the requested path is a symlink or is not a regular file/folder."], isError: true };
    }
    if (request.op === "glob" && !stats.isDirectory()) throw new Error("glob path must be a folder.");
    const real = realpathSync.native(request.target);
    if (real !== request.target) return { items: [], notes: ["Not searched: the requested path passes through a symlink. Use its real path within the workspace."], isError: true };
    if (real !== request.expectedRealTarget || !inside(real, request.boundary) || protectedPath(real)) {
      throw new Error("The search path changed or is outside the allowed workspace. Search again.");
    }
    if (request.target.split(sep).some((part) => part.toLowerCase() === ".git")) {
      return { items: [], notes: ["Not searched: .git directories are excluded, including an explicitly selected .git directory."] };
    }
    const matchers = makeGlobs();
    const files = makeFiles(makeIgnore(matchers.compileWildmatch), makeIndex(), {
      boundary: request.boundary, protectedPaths: request.protectedPaths,
      credentialRules: request.credentialRules, skipCredentials: request.op === "grep", fileLimits: request.fileLimits,
    }, nodeRequire);
    const listing = stats.isDirectory()
      ? files.listFiles(request.target, request.boundary, request.fileLimit)
      : { files: [request.target], capped: false, unreadable: [], credentials: [], warnings: [] };
    const notes: string[] = [];
    if (listing.credentials.length) {
      // Enumeration filters before reading or matching, even if glob/pattern would not match.
      const named: string[] = [];
      let bytes = 0;
      for (const file of listing.credentials.sort()) {
        const name = JSON.stringify(display(file));
        if (bytes + Buffer.byteLength(name) > 12_000) break;
        named.push(name);
        bytes += Buffer.byteLength(name) + 2;
      }
      notes.push(`Skipped credential files: use read_file on each file to request access; it requires user confirmation (the terminal client refuses credential reads). Paths: ${named.join(", ")}${named.length < listing.credentials.length ? `; ${listing.credentials.length - named.length} more paths omitted; narrow path to see them` : ""}.`);
    }
    if (listing.capped) notes.push(`Only the first ${request.fileLimit} files were considered; the file limit was reached. Narrow path or glob.`);
    notes.push(...listing.warnings);
    for (const folder of listing.unreadable) addSkip("folders", join(request.target, folder));
    const globPattern = request.op === "glob" ? request.pattern : request.glob;
    const matchesGlob = globPattern ? matchers.compileGlob(globPattern) : undefined;
    const candidates = stats.isDirectory()
      ? listing.files.filter((file) => !matchesGlob || matchesGlob(file)).sort().map((file) => join(request.target, file))
      : listing.files;
    const items: string[] = [];
    let chars = 0, bytes = 0, outputFull = false, resultFull = false;
    const push = (item: string) => {
      // Preserve one item beyond the executor budget so fitResult emits its existing continuation note.
      items.push(item);
      chars += item.length + 1;
      bytes += Buffer.byteLength(item) + 1;
      if (chars > request.maxOutputChars || bytes > request.maxOutputBytes) outputFull = true;
      if (items.length >= request.maxResults) resultFull = true;
    };
    const knownFolders = new Map<string, boolean>();
    const checkFolder = (folder: string): boolean => {
      let ok = knownFolders.get(folder);
      if (ok === undefined) {
        try {
          const realFolder = realpathSync.native(folder);
          ok = realFolder === folder && lstatSync(folder).isDirectory() && inside(realFolder, request.boundary) && !protectedPath(realFolder);
        } catch { ok = false; }
        knownFolders.set(folder, ok);
      }
      return ok;
    };
    let singleSkipped = false;
    let singleReason: "binary" | "large" | "unreadable" | "missing" | undefined;
    for (const file of candidates) {
      if (!checkFolder(dirname(file))) { addSkip("unreadable", file); continue; }
      if (request.op === "glob") {
        // The directory was checked once; O_NOFOLLOW is only needed for content reads.
        // lstat also notices a final component replaced by a link after enumeration.
        try { if (!lstatSync(file).isFile()) continue; } catch { addSkip("unreadable", file); continue; }
        push(display(file));
      } else {
        const read = files.tryReadRegularFile(file, request.maxSearchedBytes, false, request.binaryProbeBytes);
        if ("reason" in read) {
          const kind = read.reason === "too-large" ? (read.head && binary(read.head) ? "binary" : "large")
            : read.reason === "missing" ? "missing" : "unreadable";
          if (!stats.isDirectory()) { singleSkipped = true; singleReason = kind; }
          else if (kind !== "missing") addSkip(kind, file);
          continue;
        }
        if (binary(read.data)) {
          if (!stats.isDirectory()) { singleSkipped = true; singleReason = "binary"; }
          else addSkip("binary", file);
          continue;
        }
        const text = decodeText(read.data);
        const lines = text.split(/\r?\n/);
        if (lines.at(-1) === "") lines.pop();
        for (let i = 0; i < lines.length; i++) {
          const match = regex!.exec(lines[i]!);
          if (!match) continue;
          push(request.filesOnly ? display(file) : `${display(file)}:${i + 1}:${clipLine(lines[i]!, match)}`);
          if (request.filesOnly || outputFull || resultFull) break;
        }
      }
      if (outputFull || resultFull) break;
    }
    if (resultFull) notes.push(`Stopped after ${request.maxResults} results (max_results). Narrow pattern/path/glob or increase max_results.`);
    const kinds = { binary: "binary files", large: "files over 2MB", unreadable: "unreadable files", folders: "unreadable folders" };
    const notSearched = (Object.keys(skipped) as Array<keyof typeof skipped>)
      .filter((kind) => skipped[kind].count)
      .map((kind) => `${skipped[kind].count} ${kinds[kind]} (${skipped[kind].paths.map((name) => JSON.stringify(name)).join(", ")}${skipped[kind].count > skipped[kind].paths.length ? ", …" : ""})`);
    if (notSearched.length) notes.push(`Not searched: ${notSearched.join("; ")}.`);
    if (singleReason) {
      // A single named file: say only why it was not searched and what to use instead (no "No matches").
      const name = JSON.stringify(display(request.target));
      const syntax = "bash grep -E syntax differs slightly from JavaScript regular expressions";
      notes.push(`Not searched: ${name} ${{
        binary: `looks binary (NUL in its first ${request.binaryProbeBytes} bytes). To search it anyway, use bash: grep -a -n -E '<pattern>' ${name} (${syntax})`,
        large: `is over ${request.maxSearchedBytes / 1024 / 1024}MB, grep's per-file limit. Use bash instead: grep -n -E '<pattern>' ${name} (${syntax})`,
        unreadable: "could not be read (permission denied, or it changed while being read)",
        missing: "no longer exists",
      }[singleReason]}.`);
    }
    if (clippedLines) notes.push(`${clippedLines} matching line${clippedLines === 1 ? " was" : "s were"} longer than ${request.maxLineChars} characters and clipped around the first match (marked "[clipped: …]"). To see more of one, use bash: sed -n '<line>p' <file> | cut -c <start>-<end>`);
    return { items, notes, ...(singleSkipped ? { isError: true } : {}) };
  };
  try { parentPort!.postMessage({ ok: true, reply: run() } satisfies WorkerMessage); }
  catch (error) { parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies WorkerMessage); }
}
