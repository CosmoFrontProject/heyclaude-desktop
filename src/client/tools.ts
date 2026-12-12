// File paging and editing adapted from clouddev-base src/tools/files.ts (MIT license).
// Original MIT copyright and permission notice: ./shell.ts.
// Local tool executor. Runs on the user's machine, confined to one workspace folder.
import { promises as fs, realpathSync, lstatSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { LOCAL_UI_TOOLS, SESSION_PEER_TOOLS, READ_ONLY_TOOLS, type ToolName, type ToolResult } from "../protocol.js";
import { MAX_READ_LINES, MAX_READ_IMAGE_BYTES, DEFAULT_TIMEOUT_MS, BINARY_PROBE_BYTES, MAX_DOCUMENT_FILE_BYTES } from "../limits.js";
import { documentHeader, documentKind, documentSignature, extractDocument, type DocumentResult } from "./documents.js";
import { imageInfo } from "./images.js";
import { assertLocalNetworkPolicy } from "./claude-network.js";
import { fetchPage } from "./web.js";
import type { ProcessRegistry } from "./process-registry.js";
import type { BackgroundManager } from "./background.js";
import { editNotebook, formatNotebook } from "./notebook.js";
import { WorktreeManager } from "./worktrees.js";
import { LspManager } from "./lsp.js";
import { clipStart, fitResult, MAX_RESULT_BYTES, MAX_RESULT_CHARS } from "./result-budget.js";
import { applyToRaw, decodeUtf8, ensureFreeSpace, keepFileStyle, MAX_EDIT_FILE_BYTES, looksBinary, MAX_READ_FILE_BYTES, normalizeNewlines, openChecked, overwriteFile, readBytes, readEditableFile, saveEditedFile, withFileLock } from "./file-safety.js";
import { planEdits } from "./edits.js";
import { runCommand } from "./shell.js";
import { assertAllowedPath, assertLocalWindowsPath, canonicalPath, isPathWithin, protectedSearchPaths } from "./workspace-safety.js";
import { credentialSearchRules } from "./credential-paths.js";
import { grep, glob, type SearchOptions } from "./search.js";
import { monitorBufferingWarning } from "./monitor-buffering.js";

export interface ToolOutcome extends ToolResult {}

export const DESKTOP_ONLY_TOOLS: ReadonlySet<ToolName> = new Set([
  ...SESSION_PEER_TOOLS, "schedule_task", "list_scheduled_tasks", "update_scheduled_task", "delete_scheduled_task", "notify_user",
  ...LOCAL_UI_TOOLS,
]);

const continuationHint = (name: ToolName) => {
  switch (name) {
    case "read_file": return "Use read_file with offset/limit for another page; use bash cut -c or head -c for a long line.";
    case "grep": return "Narrow pattern/path/glob, or use bash to save matches and read_file to page through them.";
    case "glob": return "Narrow pattern/path or list a smaller directory with read_file.";
    case "bash": return "Redirect verbose output to a file and inspect it with read_file, head, tail or cut.";
    case "web_fetch": return "Use bash to fetch the URL to a file, then read_file with offset/limit.";
    case "task_output": return "Use task_output with tail_lines, or inspect the task's output file with bash.";
    case "lsp": return "Narrow the query or inspect the reported source file with read_file.";
    default: return "Use a narrower request and read_file or bash to inspect any affected files.";
  }
};

export interface RunOptions { allowPrivateHost?: string; onOutput?: (text: string) => void; signal?: AbortSignal }

const FILE_TOOLS: ReadonlySet<ToolName> = new Set(["read_file", "write_file", "edit_file", "notebook_edit"]);
const NOT_FOUND = new Set(["ENOENT", "ENOTDIR"]);

/** An image above MAX_READ_IMAGE_BYTES: described without its bytes (they are never read), with a way forward. */
const oversizedImage = (mimeType: string, size: number) =>
  `Image file (${mimeType}, ${size} bytes) is above the ${MAX_READ_IMAGE_BYTES / 1024 / 1024}MB read_file image limit; content is not shown. ` +
  "To view it, make a smaller copy with bash inside the workspace (macOS: sips -Z 2000 <file> --out <copy>; elsewhere ImageMagick: magick <file> -resize 2000x2000 <copy>) and read the copy.";

export class Workspace {
  readonly root: string;
  /** Identity of the root folder when the session opened it; a renamed or replaced folder no longer matches. */
  private readonly rootId: { dev: number; ino: number };
  private worktrees: WorktreeManager;
  private lsp: LspManager;
  private foreground = new Map<AbortController, Promise<void>>();
  /** Issue #72 E: identity, size and modification time of each file when this session last read or wrote it. */
  private seen = new Map<string, FileState>();
  private closing?: Promise<void>;
  /** The text of the document read_file extracted last, kept while that file stays as it was (for reading it in pages). */
  private lastDocument?: { key: string; document: DocumentResult };
  directoryVersion = 0;
  /** Set by clients that can deliver background events back to the agent (the desktop app). */
  background?: BackgroundManager;

  /**
   * readOnlyRoots: folders besides the workspace that read_file, grep and glob may read (the desktop's local skills
   * folder, while its setting is on). Asked on every call; each must be a real path (symlinks already resolved).
   * Nothing is ever written there, and no other tool looks at it.
   */
  constructor(root: string, private readonly options: { userData?: string; serverKey?: string; processes?: ProcessRegistry; readOnlyRoots?: () => readonly string[] } = {}) {
    assertLocalWindowsPath(root);
    this.root = realpathSync.native(path.resolve(root));
    assertLocalWindowsPath(this.root);
    const stats = statSync(this.root);
    this.rootId = { dev: stats.dev, ino: stats.ino };
    this.worktrees = new WorktreeManager(this.root, (p) => this.resolve(p), options.serverKey);
    this.lsp = new LspManager({ root: this.root, resolve: (p) => this.resolve(p), rel: (p) => path.relative(this.root, p) || ".", cwd: () => this.cwd }, { processes: options.processes });
  }

  get cwd() { return this.worktrees.cwd; }
  get worktree() { return this.worktrees.current; }
  /** Issue #64: re-enter the worktree a continued conversation was in (checked; throws when it does not check out). */
  async restoreWorktree(saved: { name?: unknown; path?: unknown; branch?: unknown }) {
    const restored = await this.worktrees.restore(saved);
    this.directoryVersion++;
    return restored;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.all([this.interruptForeground(), this.lsp.close()]).then(() => {});
    return this.closing;
  }

  /** Stop current foreground commands without closing the workspace or its background tasks. */
  async interruptForeground(): Promise<void> {
    const running = [...this.foreground.entries()];
    for (const [controller] of running) controller.abort();
    await Promise.all(running.map(([, finished]) => finished));
  }

  /**
   * The folder opened at session start must still be here: after a rename, writes would otherwise
   * recreate the old path (mkdir -p) and land outside the user's real project.
   */
  assertWorkspacePresent(): void {
    const gone = (what: string): never => {
      throw new Error(`The workspace no longer exists (工作区已不存在): ${what}. Nothing was read or written. Ask the user to reopen the project folder from its current location.`);
    };
    const root = statOrUndefined(this.root, true);
    if (!root?.isDirectory() || root.dev !== this.rootId.dev || root.ino !== this.rootId.ino) {
      gone(root ? `${this.root} is now a different folder than the one this session opened` : `${this.root} was moved, renamed or deleted`);
    }
    if (this.cwd !== this.root && !statOrUndefined(this.cwd, true)?.isDirectory()) gone(`the current working directory ${this.cwd} was moved or deleted`);
  }

  /** The real path, after the checks that hold everywhere, and whether it is inside the workspace. */
  private locate(p: string | undefined): { real: string; inside: boolean } {
    this.assertWorkspacePresent();
    assertLocalWindowsPath(p ?? ".");
    const real = canonicalPath(path.resolve(this.cwd, p ?? "."));
    assertLocalWindowsPath(real);
    assertAllowedPath(real, this.options);
    const rel = path.relative(this.root, real);
    return { real, inside: !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) };
  }

  /** Resolve a path and refuse anything outside the workspace (symlinks included). */
  resolve(p: string | undefined): string {
    return this.locateIn(p, false).real;
  }

  /**
   * read_file, grep and glob only: as `resolve`, but a path inside one of `options.readOnlyRoots` is accepted too.
   * Judged by the real path, so a link inside such a folder that leads out of it is refused like any outside path.
   */
  resolveForRead(p: string | undefined): string {
    return this.locateIn(p, true).real;
  }

  /** `boundary`: the folder the path was accepted in (the workspace root, or a read-only root). */
  private locateIn(p: string | undefined, reading: boolean): { real: string; boundary: string } {
    const { real, inside } = this.locate(p);
    if (inside) return { real, boundary: this.root };
    if (reading) {
      for (const root of this.options.readOnlyRoots?.() ?? []) {
        // Only a folder that is its own real path counts; a root that changed under us opens nothing.
        let ok = false;
        try { ok = path.isAbsolute(root) && realpathSync.native(root) === root && statSync(root).isDirectory(); } catch { /* gone */ }
        if (ok && isPathWithin(real, root)) return { real, boundary: root };
      }
    }
    throw new Error(`Path is outside the workspace (${this.root}): ${p}`);
  }

  /** Run before previews/approvals as well as immediately before file-tool writes. */
  assertWritablePath(p: string | undefined): string {
    const requested = path.resolve(this.cwd, p ?? ".");
    const refuse = (reason: string): never => {
      throw new Error(`Refusing to write ${p ?? "."}: ${reason}; Git config and hooks can execute commands. Use git commands through bash instead (subject to approval).`);
    };
    const hasGitName = (file: string) => file.split(path.sep).some((part) => part.toLowerCase() === ".git");
    if (hasGitName(requested)) refuse("the requested path is inside .git");
    const real = this.resolve(p);
    if (hasGitName(real)) refuse("the real path is inside .git");
    // Check ancestors above the workspace too: it may itself be inside a bare repository.
    for (let folder = real; ; folder = path.dirname(folder)) {
      const head = statOrUndefined(path.join(folder, "HEAD"), true);
      if ((head?.isFile() || head?.isSymbolicLink())
        && statOrUndefined(path.join(folder, "objects"))?.isDirectory()
        && statOrUndefined(path.join(folder, "refs"))?.isDirectory()) {
        refuse(`${folder} is a Git directory (HEAD, objects/ and refs/)`);
      }
      // A .git file below a bare repository does not exempt its ancestors from this rule.
      if (path.dirname(folder) === folder) break;
    }
    return real;
  }

  rel(abs: string) {
    return path.relative(this.cwd, abs).split(path.sep).join("/") || ".";
  }

  /**
   * allowPrivateHost: only set after the user explicitly approved fetching an intranet/localhost URL; the host they
   * approved (issue #72 C), so redirects to any other private address are still refused.
   * signal: stops this call's foreground command or search (like interruptForeground, but for this call only).
   */
  async run(name: ToolName, input: any, opts: RunOptions = {}): Promise<ToolOutcome> {
    const result = await this.dispatch(name, input, opts);
    return { ...result, text: fitResult(result.text, continuationHint(name), !!result.isError) };
  }

  private async dispatch(name: ToolName, input: any, opts: RunOptions): Promise<ToolOutcome> {
    if (this.closing) return { text: "This workspace session is closed.", isError: true };
    if (DESKTOP_ONLY_TOOLS.has(name)) return { text: `${name} is not supported in the terminal client. Use the desktop app.`, isError: true };
    try {
      assertLocalNetworkPolicy(name, input);
      switch (name) {
        case "read_file": return await this.readFile(input, opts.signal);
        case "write_file": return await this.writeFile(input);
        case "edit_file": return await this.editFile(input);
        case "notebook_edit": return await this.notebookEdit(input);
        case "enter_worktree": {
          const out = await this.worktrees.enter(input);
          if (!out.isError) this.directoryVersion++;
          return out;
        }
        case "exit_worktree": {
          if (input?.keep === false && this.background?.running()) return { text: "Stop running background tasks before removing a worktree.", isError: true };
          const out = await this.worktrees.exit(input);
          if (!out.isError) this.directoryVersion++;
          return out;
        }
        case "lsp": return await this.lsp.run(input);
        case "glob": return await this.search("glob", input, opts.signal);
        case "grep": return await this.search("grep", input, opts.signal);
        case "bash": return input?.run_in_background ? this.bashBackground(input) : await this.bash(input, opts.onOutput, opts.signal);
        case "task_output": return { text: await this.bg().output(String(input?.id ?? ""), Number(input?.tail_lines) || undefined) };
        case "task_stop": return { text: this.bg().stop(String(input?.id ?? "")) };
        case "monitor": {
          const t = this.bg().startMonitor(String(input?.command ?? ""), String(input?.description ?? "monitor"), Number(input?.timeout_ms) || undefined, this.resolve("."));
          return { text: `Monitor ${t.id} started. Each batch of stdout lines will reach you as an event message when you are idle; you will also get one when it ends (exit, timeout or flood). Stop it early with task_stop {"id":"${t.id}"}. Continue any work that does not depend on this result, then end your turn. Its event will wake you to continue.${monitorBufferingWarning(t.command, t.id)}` };
        }
        case "schedule_wakeup": return { text: "This client cannot schedule wakeups.", isError: true };
        case "web_fetch": return await fetchPage(String(input?.url ?? ""), { maxChars: Number(input?.max_chars) || undefined, allowPrivate: opts.allowPrivateHost || false });
        default: return { text: `Unknown tool: ${name}`, isError: true };
      }
    } catch (e: any) {
      return { text: this.describeError(name, e), isError: true };
    }
  }

  /** Node's filesystem errors name the absolute path; show it relative to cwd, with a next step. */
  private describeError(name: ToolName, e: any): string {
    let text = String(e?.message ?? e);
    if (typeof e?.code === "string" && typeof e?.path === "string") {
      const shown = this.rel(e.path);
      if (NOT_FOUND.has(e.code) && FILE_TOOLS.has(name) && name !== "write_file") {
        return `File not found: ${shown}.`
          + (name === "edit_file" || name === "notebook_edit" ? ` ${name} only changes an existing file; use write_file to create a new one.` : " Check the path with glob or by listing its folder with read_file.");
      }
      text = text.split(e.path).join(shown);
    }
    return text;
  }

  private async readFile({ path: p, offset = 1, limit = MAX_READ_LINES, raw = false }: any, signal?: AbortSignal): Promise<ToolOutcome> {
    const abs = this.resolveForRead(p);
    const { handle, stats } = await openChecked(abs);
    try {
      if (stats.isDirectory()) {
        const unchangedDirectory = async () => {
          const current = await fs.lstat(abs);
          if (!current.isDirectory() || current.dev !== stats.dev || current.ino !== stats.ino) throw new Error("Directory changed while it was being listed; retry the request.");
        };
        await unchangedDirectory();
        const names = (await fs.readdir(abs, { withFileTypes: true }))
          .map((d) => d.name + (d.isDirectory() ? "/" : "")).sort();
        await unchangedDirectory();
        return { text: names.length ? pageLines(names, offset, limit, "", false) : "(empty directory)" };
      }
      // Sniff before the text limit: even a huge image gets a binary description without reading its body.
      const header = await readBytes(handle, Math.min(stats.size, 64));
      const detected = imageInfo(header);
      if (detected && stats.size > MAX_READ_IMAGE_BYTES) return { text: oversizedImage(detected.mimeType, stats.size) };
      // PDF and Office documents (by extension and first bytes) are read as extracted text; raw=true skips this.
      const kind = raw || detected ? undefined : documentKind(abs);
      const signature = kind && documentSignature(kind, kind === "pdf" ? await readBytes(handle, Math.min(stats.size, 1024)) : header);
      if (kind && signature === "protected") {
        throw new Error(`${this.rel(abs)} is not a readable ${path.extname(abs).toLowerCase()} file: it is password-protected (encrypted), or an old binary Office file (.doc/.xls/.ppt) with a new extension. Ask the user for an unprotected copy saved in the current format.`);
      }
      if (kind && signature) {
        if (stats.size > MAX_DOCUMENT_FILE_BYTES) throw new Error(`File is ${stats.size} bytes, above the ${MAX_DOCUMENT_FILE_BYTES / 1024 / 1024}MB limit for reading ${path.extname(abs).toLowerCase()} documents. Ask the user for a smaller copy or an export of the part that matters.`);
        // Reading on with offset/limit does not parse the same unchanged file again.
        const key = `${abs}\0${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
        let document = this.lastDocument?.key === key ? this.lastDocument.document : undefined;
        if (!document) {
          const data = await readBytes(handle, stats.size);
          const { controller, done } = this.startForeground(signal);
          try { document = await extractDocument(data, kind, { signal: controller.signal }); } finally { done(); }
          this.lastDocument = { key, document };
        }
        this.seen.set(abs, fileState(stats));
        const about = `${documentHeader(kind, stats.size, document)}\n`;
        return { text: document.text ? pageLines(document.text.split("\n"), offset, limit, about) : `${about}(no text in this document)` };
      }
      if (stats.size > MAX_READ_FILE_BYTES) throw new Error(`File is ${stats.size} bytes, above the ${MAX_READ_FILE_BYTES / 1024 / 1024}MB read_file limit. Use bash (head, tail, sed -n, grep) to inspect parts of it.`);
      const data = await readBytes(handle, stats.size);
      this.seen.set(abs, fileState(stats));
      const image = imageInfo(data);
      if (image && data.length > MAX_READ_IMAGE_BYTES) return { text: oversizedImage(image.mimeType, data.length) };
      if (image) {
        const text = `Image ${this.rel(abs)} (${image.mimeType}, ${image.width && image.height ? `${image.width}×${image.height}, ` : ""}${data.length} bytes)`;
        return { text, content: [{ type: "text", text }, { type: "image", data: data.toString("base64"), ...image }] };
      }
      const utf16 = utf16ByteOrder(data);
      if (utf16) {
        const warning = `[${utf16} text (byte-order mark ${utf16 === "UTF-16LE" ? "FF FE" : "FE FF"}), decoded for display. edit_file/notebook_edit refuse UTF-16 files: to edit, first convert it with bash, e.g. iconv -f ${utf16} -t UTF-8 <file> > <file>.utf8, and replace the original only if the user wants the file stored as UTF-8.]\n`;
        const content = new TextDecoder(utf16.toLowerCase()).decode(data);
        const text = abs.toLowerCase().endsWith(".ipynb") && !raw ? formatNotebook(content) : content;
        const lines = text.split(/\r?\n/);
        if (lines.at(-1) === "") lines.pop();
        return { text: lines.length ? pageLines(lines, offset, limit, warning) : warning + "(empty file)" };
      }
      if (looksBinary(data)) {
        const kind = path.extname(abs) || "unknown type";
        return { text: `Binary file (${kind}, ${stats.size} bytes; NUL in the first ${BINARY_PROBE_BYTES} bytes). Content is not shown. Use bash or a suitable binary viewer to inspect it.` };
      }
      const decoded = decodeUtf8(data);
      const warning = decoded === undefined ? "[Not valid UTF-8: displayed with replacement characters. edit_file/notebook_edit will refuse this file; convert it with iconv first.]\n" : "";
      const content = (decoded ?? data.toString("utf8")).replace(/^\uFEFF/, "");
      const text = abs.toLowerCase().endsWith(".ipynb") && !raw ? formatNotebook(content) : content;
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      return { text: lines.length ? pageLines(lines, offset, limit, warning) : warning + "(empty file)" };
    } finally { await handle.close(); }
  }

  private async writeFile({ path: p, content }: any): Promise<ToolOutcome> {
    const abs = this.assertWritablePath(p);
    return withFileLock(abs, async () => {
      if (this.assertWritablePath(p) !== abs) throw new Error("Path changed while waiting to write; retry the request.");
      // Issue #72 E: overwriting needs a read of the file in this session, and no change since (by the user's editor,
      // a command, an undo). An empty file has nothing to lose.
      const current = await fs.lstat(abs).catch(() => undefined);
      let text = String(content ?? ""), kept: string[] = [];
      if (current?.isFile() && current.size > 0) {
        const seen = this.seen.get(abs);
        if (!seen) throw new Error(`${this.rel(abs)} already exists and has not been read in this session; write_file would replace all of it. Read it with read_file first (or use edit_file for a partial change). Nothing was written.`);
        if (!sameFile(current, seen)) throw new Error(`${this.rel(abs)} changed after you last read or wrote it (by the user, a command or an undo); write_file would discard that change. Read it again with read_file first. Nothing was written.`);
        if (current.size <= MAX_EDIT_FILE_BYTES) {
          const { handle } = await openChecked(abs);
          try { ({ content: text, kept } = keepFileStyle(await readBytes(handle, current.size), text)); } finally { await handle.close(); }
        }
      }
      // Refuse before creating parent folders, so a full disk leaves no trace.
      await ensureFreeSpace(abs, Buffer.byteLength(text));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      try { await overwriteFile(abs, text); } finally { await this.remember(abs); }
      return { text: `Wrote ${Buffer.byteLength(text)} bytes to ${this.rel(abs)}${kept.length ? ` (kept the file's ${kept.join(" and ")})` : ""}` };
    });
  }

  /** Issue #72 E: note the file as this session last saw it (after a read or its own write). */
  private async remember(abs: string): Promise<void> {
    const stats = await fs.lstat(abs).catch(() => undefined);
    if (stats?.isFile()) this.seen.set(abs, fileState(stats));
    else this.seen.delete(abs);
  }

  private async notebookEdit(input: any): Promise<ToolOutcome> {
    const abs = this.assertWritablePath(input.path);
    if (!abs.toLowerCase().endsWith(".ipynb")) throw new Error("notebook_edit requires an .ipynb file.");
    return withFileLock(abs, async () => {
      if (this.assertWritablePath(input.path) !== abs) throw new Error("Path changed while waiting to edit; retry the request.");
      const original = await readEditableFile(abs);
      const edited = editNotebook(original.content, { ...input, ...(typeof input.new_source === "string" ? { new_source: normalizeNewlines(input.new_source) } : {}) });
      try { await saveEditedFile(abs, original, edited.content); } finally { await this.remember(abs); }
      return { text: `Edited ${this.rel(abs)}: ${edited.label}` };
    });
  }

  private async editFile(input: any): Promise<ToolOutcome> {
    const p = input?.path;
    const abs = this.assertWritablePath(p);
    return withFileLock(abs, async () => {
      if (this.assertWritablePath(p) !== abs) throw new Error("Path changed while waiting to edit; retry the request.");
      const original = await readEditableFile(abs);
      const plan = planEdits(original.content, input ?? {}, this.rel(abs));
      if (!plan.ok) return { text: plan.error, isError: true };
      // Issue #72 E: only the replaced text changes; untouched lines keep their own line endings.
      try { await saveEditedFile(abs, original, { raw: applyToRaw(original.raw, plan.ranges) }); } finally { await this.remember(abs); }
      const edits = Array.isArray(input?.edits) ? `${plan.edits} edit${plan.edits === 1 ? "" : "s"}, ` : "";
      return { text: `Edited ${this.rel(abs)} (${edits}${plan.replacements} replacement${plan.replacements === 1 ? "" : "s"})` };
    });
  }

  /** A foreground controller that also follows the caller's per-call signal. */
  private startForeground(signal?: AbortSignal) {
    const controller = new AbortController();
    let finished!: () => void;
    this.foreground.set(controller, new Promise<void>((done) => { finished = done; }));
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    return { controller, done: () => { signal?.removeEventListener("abort", abort); this.foreground.delete(controller); finished(); } };
  }

  private async search(op: "grep" | "glob", input: any, signal?: AbortSignal): Promise<ToolOutcome> {
    // Check the caller-selected root once, including protected aliases. The search stays inside the folder the path
    // was accepted in: the workspace, or a read-only root (never both in one search).
    const { boundary } = this.locateIn(input.path, true);
    const target = path.resolve(this.cwd, input.path ?? ".");
    const { controller, done } = this.startForeground(signal);
    try {
      const options: SearchOptions = {
        pattern: input.pattern, glob: input.glob, ignoreCase: input.ignore_case,
        filesOnly: input.files_only, maxResults: input.max_results,
        workspaceRoot: boundary, protectedPaths: protectedSearchPaths(this.options),
        credentialRules: credentialSearchRules(), signal: controller.signal,
      };
      return await (op === "grep" ? grep : glob)(target, this.cwd, options);
    } finally { done(); }
  }

  private bg(): BackgroundManager {
    if (!this.background) throw new Error("This client does not support background tasks or monitors; run the command in the foreground instead.");
    return this.background;
  }

  private bashBackground({ command }: any): ToolOutcome {
    const t = this.bg().startBash(String(command ?? ""), this.resolve("."));
    return { text: `Started in the background as ${t.id}. You will get an event message when it exits; do not poll for it. Read output any time with task_output {"id":"${t.id}"} (add tail_lines for the end only), stop it with task_stop. Continue any work that does not depend on this result, then end your turn. Its event will wake you to continue.` };
  }

  private async bash({ command, timeout_ms = DEFAULT_TIMEOUT_MS }: any, onOutput?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutcome> {
    const { controller, done } = this.startForeground(signal);
    try {
      const result = await runCommand(String(command ?? ""), this.resolve("."), timeout_ms, controller.signal, { onOutput, processes: this.options.processes });
      return { ...result, isError: !!result.isError };
    }
    finally { done(); }
  }
}

interface FileState { dev: number; ino: number; size: number; mtimeMs: number }
const fileState = (stats: Stats): FileState => ({ dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs });
const sameFile = (stats: Stats, seen: FileState) => stats.dev === seen.dev && stats.ino === seen.ino && stats.size === seen.size && stats.mtimeMs === seen.mtimeMs;

function utf16ByteOrder(data: Buffer): "UTF-16LE" | "UTF-16BE" | undefined {
  // FF FE 00 00 is UTF-32LE, which is not decoded here (same rule as the search worker).
  if (data[0] === 0xff && data[1] === 0xfe && !(data[2] === 0 && data[3] === 0)) return "UTF-16LE";
  if (data[0] === 0xfe && data[1] === 0xff) return "UTF-16BE";
  return undefined;
}

function statOrUndefined(file: string, noFollow = false) {
  try { return noFollow ? lstatSync(file) : statSync(file); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

/** Fit as many whole lines as possible, including the changing paging note in both budgets. */
function pageLines(lines: string[], offset: number, limit: number, warning: string, numbered = true): string {
  const start = Math.max(1, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 1);
  const count = Math.min(MAX_READ_LINES, Math.max(1, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : MAX_READ_LINES));
  if (start > lines.length) throw new Error(`Offset ${start} is beyond the end (${lines.length} ${numbered ? "lines" : "entries"}).`);
  const render = (index: number) => (numbered ? `${String(index + 1).padStart(6)}\t` : "") + lines[index];
  // A complete last page needs no continuation note. Check it first: its first line might only fit without one.
  if (lines.length - start + 1 <= count) {
    const all = warning + lines.slice(start - 1).map((_, i) => render(start - 1 + i)).join("\n");
    if (all.length <= MAX_RESULT_CHARS && Buffer.byteLength(all) <= MAX_RESULT_BYTES) return all;
  }
  const note = (end: number) => end < lines.length
    ? `[Showing ${numbered ? "lines" : "entries"} ${start}-${end} of ${lines.length}. Use offset=${end + 1} to continue.]\n`
    : "";
  const selected: string[] = [];
  let chars = warning.length, bytes = Buffer.byteLength(warning);
  for (let index = start - 1; index < Math.min(lines.length, start - 1 + count); index++) {
    const line = render(index);
    const prefix = selected.length ? "\n" : "";
    const header = note(index + 1);
    if (chars + prefix.length + line.length + header.length > MAX_RESULT_CHARS
      || bytes + prefix.length + Buffer.byteLength(line) + Buffer.byteLength(header) > MAX_RESULT_BYTES) break;
    selected.push(line);
    chars += prefix.length + line.length;
    bytes += prefix.length + Buffer.byteLength(line);
  }
  if (selected.length) return note(start + selected.length - 1) + warning + selected.join("\n");
  const after = start < lines.length ? ` Use offset=${start + 1} to continue after it.` : "";
  const header = `[Line ${start} exceeds the result budget; only its beginning is shown. Use bash: sed -n '${start}p' <file> | cut -c START-END (or head -c for byte ranges) to inspect the rest.${after}]\n`;
  const lineNumber = numbered ? `${String(start).padStart(6)}\t` : "";
  const prefix = header + warning + lineNumber;
  return prefix + clipStart(lines[start - 1], MAX_RESULT_CHARS - prefix.length, MAX_RESULT_BYTES - Buffer.byteLength(prefix));
}

export const READ_ONLY = READ_ONLY_TOOLS;
