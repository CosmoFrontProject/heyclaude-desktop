import { stopWindowsTree } from "./windows.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, promises as fs, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commandEnvironment } from "./command-environment.js";
import { type ProcessRegistry, trackProcessGroup } from "./process-registry.js";

const MAX_FRAME = 8 * 1024 * 1024;
const MAX_FILE = 2 * 1024 * 1024;
const MAX_OUTPUT = 30_000;
const clip = (s: string, max = MAX_OUTPUT) => s.length > max ? s.slice(0, max) + "\n…[truncated]" : s;

type Message = { jsonrpc?: string; id?: number | string; method?: string; params?: any; result?: any; error?: { message?: string; code?: number } };
export function encodeLspMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/** LSP lengths count UTF-8 bytes, and a stream chunk may contain any part of any message. */
export class LspFramer {
  private buffer: Buffer = Buffer.alloc(0);
  private length: number | undefined;
  constructor(private receive: (message: Message) => void) {}
  push(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      if (this.length === undefined) {
        const end = this.buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          if (this.buffer.length > 8192) throw new Error("Invalid LSP header: too large");
          return;
        }
        if (end > 8192) throw new Error("Invalid LSP header: too large");
        const lengths = this.buffer.subarray(0, end).toString("ascii").split("\r\n")
          .filter((line) => /^content-length:/i.test(line));
        if (lengths.length !== 1 || !/^content-length:\s*\d+\s*$/i.test(lengths[0])) throw new Error("Invalid LSP Content-Length");
        this.length = Number(lengths[0].slice(lengths[0].indexOf(":") + 1).trim());
        if (!Number.isSafeInteger(this.length) || this.length < 1 || this.length > MAX_FRAME) throw new Error("LSP message exceeds size limit");
        this.buffer = this.buffer.subarray(end + 4);
      }
      if (this.buffer.length < this.length) return;
      const body = this.buffer.subarray(0, this.length).toString("utf8");
      this.buffer = this.buffer.subarray(this.length);
      this.length = undefined;
      const message = JSON.parse(body);
      if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid LSP message");
      this.receive(message);
    }
  }
}

type Language = "typescript" | "python";
type Command = { command: string; args: string[]; initializationOptions?: Record<string, unknown> };
export interface LspWorkspace {
  root: string;
  resolve(p?: string): string;
  rel(abs: string): string;
  cwd(): string;
}
export interface LspOptions {
  processes?: ProcessRegistry;
  /** Test seam: production only uses executables already installed on the user's machine. */
  findCommand?: (language: Language, cwd: string) => Command | undefined;
  requestTimeoutMs?: number;
  diagnosticsTimeoutMs?: number;
}

type Pending = { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout };
class RpcProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly documents = new Map<string, { text: string; version: number }>();
  private nextId = 0;
  private pending = new Map<number | string, Pending>();
  private diagnostics = new Map<string, { version: number; resolve(value: any[] | undefined): void; timer: NodeJS.Timeout }>();
  private failed?: Error;
  private closing?: Promise<void>;
  private exited: Promise<void>;
  constructor(command: Command, readonly cwd: string, private timeout: number, processes?: ProcessRegistry) {
    this.child = spawn(command.command, command.args, { cwd, env: commandEnvironment(), stdio: "pipe", windowsHide: true, detached: process.platform !== "win32" });
    // Issue #19: listed until it exits, so a launch after a crash can stop it (see process-registry.ts).
    const untrack = trackProcessGroup(this.child.pid, "lsp", processes);
    this.child.once("exit", untrack);
    this.child.once("error", untrack);
    this.exited = new Promise((resolve) => this.child.once("close", () => resolve()));
    const framer = new LspFramer((message) => this.receive(message));
    this.child.stdout.on("data", (chunk: Buffer) => {
      try { framer.push(chunk); } catch { this.fail(new Error("Language server sent an invalid LSP message")); this.kill("SIGKILL"); }
    });
    // Never echo a server's stderr: it may contain source text or environment details.
    this.child.stderr.resume();
    this.child.stdin.on("error", () => this.fail(new Error("Language server input stream closed")));
    this.child.on("error", () => this.fail(new Error("Could not start the installed language server")));
    this.child.on("close", () => this.fail(new Error("Language server exited")));
  }
  get dead() { return !!this.failed; }
  private fail(error: Error) {
    this.failed = error;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    for (const pending of this.diagnostics.values()) { clearTimeout(pending.timer); pending.resolve(undefined); }
    this.diagnostics.clear();
  }
  private write(message: Message) {
    if (this.failed) throw this.failed;
    this.child.stdin.write(encodeLspMessage(message));
  }
  notify(method: string, params?: unknown) { this.write({ jsonrpc: "2.0", method, params }); }
  request(method: string, params?: unknown, timeout = this.timeout): Promise<any> {
    if (this.failed) return Promise.reject(this.failed);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try { this.notify("$/cancelRequest", { id }); } catch { /* process already stopped */ }
        reject(new Error(`Language server timed out: ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ jsonrpc: "2.0", id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  waitDiagnostics(uri: string, version: number, timeout: number): Promise<any[] | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.diagnostics.delete(uri); resolve(undefined); }, timeout);
      this.diagnostics.set(uri, { version, resolve, timer });
    });
  }
  private receive(message: Message) {
    if (message.method) {
      if (message.id !== undefined) {
        // A language server cannot ask the client to edit files, execute commands, or read arbitrary paths.
        let result: unknown;
        if (message.method === "workspace/configuration") result = (message.params?.items ?? []).map(() => ({}));
        else if (message.method === "workspace/workspaceFolders") result = [{ uri: pathToFileURL(this.cwd).href, name: path.basename(this.cwd) }];
        else if (message.method === "workspace/applyEdit") result = { applied: false, failureReason: "This LSP client is read-only" };
        else if (message.method === "client/registerCapability" || message.method === "client/unregisterCapability" || message.method === "window/workDoneProgress/create") result = null;
        else { this.write({ jsonrpc: "2.0", id: message.id, error: { message: "Unsupported client request", code: -32601 } }); return; }
        this.write({ jsonrpc: "2.0", id: message.id, result });
      } else if (message.method === "textDocument/publishDiagnostics") {
        const p = message.params;
        const pending = this.diagnostics.get(p?.uri);
        if (pending && Array.isArray(p.diagnostics) && (p.version === undefined || p.version === pending.version)) {
          clearTimeout(pending.timer); this.diagnostics.delete(p.uri); pending.resolve(p.diagnostics);
        }
      }
      return;
    }
    const pending = message.id === undefined ? undefined : this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id!); clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(`Language server error: ${clip(String(message.error.message ?? "request failed"), 500)}`));
    else pending.resolve(message.result);
  }
  private kill(signal: NodeJS.Signals) {
    if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    try {
      if (process.platform === "win32") stopWindowsTree(this.child.pid);
      else process.kill(-this.child.pid, signal);
    } catch { /* process group already exited */ }
  }
  close(): Promise<void> {
    return this.closing ??= this.stop();
  }
  private async stop() {
    if (!this.failed) {
      try { await this.request("shutdown", undefined, 500); this.notify("exit"); } catch { /* terminate below */ }
      this.child.stdin.end();
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 300); })]);
    clearTimeout(timer);
    this.kill("SIGTERM");
    // The server may exit before a child it spawned; clean the whole process group as well.
    this.kill("SIGKILL");
    this.fail(new Error("Language server closed"));
    await Promise.race([this.exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 300); })]);
    clearTimeout(timer);
  }
}

const installHelp: Record<Language, string> = {
  typescript: "未找到全局安装的 TypeScript/JavaScript 语言服务器。请自行安装：npm install -g typescript typescript-language-server。为了安全，不会运行工作目录里的语言服务器或 TypeScript，也不会自动安装。",
  python: "未找到 Python 语言服务器。请自行安装：npm install -g pyright，或 pip install python-lsp-server。不会自动安装。",
};
/**
 * Finds a language server installed outside the workspace. Programs inside the workspace (node_modules/.bin,
 * a project-local TypeScript) are never run: the lsp tool is approved as read-only, and in "每次询问" or plan mode
 * the user expects nothing from the project to execute without asking.
 */
export function installedCommand(language: Language, _cwd: string, root: string, pathEnv = commandEnvironment().PATH ?? ""): Command | undefined {
  const realRoot = (() => { try { return realpathSync(root); } catch { return root; } })();
  const inside = (p: string) => p === realRoot || p.startsWith(realRoot + path.sep);
  const dirs = pathEnv.split(path.delimiter).filter((d) => path.isAbsolute(d)).filter((d) => {
    try { return !inside(realpathSync(d)); } catch { return false; }
  });
  const windows = process.platform === "win32";
  const node = windows && dirs.map(dir => path.join(dir, "node.exe")).find(file => {
    try { return statSync(file).isFile() && !inside(realpathSync(file)); } catch { return false; }
  });
  const names = language === "typescript" ? ["typescript-language-server"] : ["pyright-langserver", "pylsp"];
  for (const name of names) for (const dir of dirs) {
    let executable = path.join(dir, name);
    let runtime: string | undefined;
    try {
      if (windows && name === "pylsp") executable += ".exe";
      else if (windows) {
        if (!node) continue;
        // npm's .cmd shims need cmd.exe. Run the installed package's declared JS entry directly.
        const pkg = path.join(dir, "node_modules", name === "pyright-langserver" ? "pyright" : name);
        const manifest = JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8"));
        const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[name];
        if (typeof bin !== "string") continue;
        executable = path.resolve(pkg, bin);
        const realPkg = realpathSync(pkg);
        if (inside(realPkg) || !realpathSync(executable).startsWith(realPkg + path.sep)) continue;
        runtime = node;
      }
      accessSync(executable, constants.X_OK);
      if (!statSync(executable).isFile()) continue;
      const real = realpathSync(executable);
      if (inside(real)) continue;
      const command = runtime || executable;
      const args = [...(runtime ? [real] : []), ...(name === "pylsp" ? [] : ["--stdio"])];
      if (name !== "typescript-language-server") return { command, args };
      // Pin tsserver to a TypeScript installed next to the server, never the project's node_modules/typescript.
      const tsserver = globalTsserver(real);
      if (tsserver && !inside(tsserver)) return { command, args, initializationOptions: { tsserver: { path: tsserver }, disableAutomaticTypingAcquisition: true } };
    } catch { /* try another installed executable */ }
  }
  return undefined;
}

/** tsserver.js from the same global install as typescript-language-server (its own dependency or a sibling package). */
function globalTsserver(serverReal: string): string | undefined {
  for (let dir = path.dirname(serverReal); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    for (const candidate of [path.join(dir, "node_modules", "typescript", "lib", "tsserver.js"), path.join(dir, "typescript", "lib", "tsserver.js")]) {
      try { if (statSync(candidate).isFile()) return realpathSync(candidate); } catch { /* keep looking */ }
    }
  }
  return undefined;
}
function languageFor(file: string): { language: Language; id: string } {
  const ext = path.extname(file).toLowerCase();
  if ([".ts", ".mts", ".cts", ".tsx"].includes(ext)) return { language: "typescript", id: ext === ".tsx" ? "typescriptreact" : "typescript" };
  if ([".js", ".mjs", ".cjs", ".jsx"].includes(ext)) return { language: "typescript", id: ext === ".jsx" ? "javascriptreact" : "javascript" };
  if (ext === ".py" || ext === ".pyi") return { language: "python", id: "python" };
  throw new Error("LSP currently supports TypeScript, JavaScript and Python files. Provide a supported file path.");
}

export class LspManager {
  private servers = new Map<string, { rpc: RpcProcess; ready: Promise<void> }>();
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private workspace: LspWorkspace, private options: LspOptions = {}) {}
  run(input: any): Promise<{ text: string; isError?: boolean }> {
    let cwd: string, request: any;
    try {
      // A worktree switch while this call is queued must not redirect its relative paths.
      cwd = this.workspace.resolve(this.workspace.cwd());
      request = { ...(input ?? {}) };
      if (typeof request.path === "string" && request.path) request.path = this.workspace.resolve(path.resolve(cwd, request.path));
    } catch (error) { return Promise.resolve({ text: clip(String((error as Error).message)), isError: true }); }
    const next = this.queue.then(async () => {
      try {
        if (this.closed) throw new Error("LSP session is closed");
        return { text: clip(await this.query(request, cwd)) };
      } catch (error) { return { text: clip(String((error as Error).message)), isError: true }; }
    });
    this.queue = next;
    return next;
  }
  private async server(language: Language, cwd: string): Promise<RpcProcess> {
    if (this.closed) throw new Error("LSP session is closed");
    const key = `${cwd}\0${language}`;
    let entry = this.servers.get(key);
    if (entry?.rpc.dead) { await entry.rpc.close(); this.servers.delete(key); entry = undefined; }
    if (!entry) {
      if (this.closed) throw new Error("LSP session is closed");
      const command = this.options.findCommand ? this.options.findCommand(language, cwd) : installedCommand(language, cwd, this.workspace.root);
      if (!command) throw new Error(installHelp[language]);
      const rpc = new RpcProcess(command, cwd, this.options.requestTimeoutMs ?? 10_000, this.options.processes);
      const ready = rpc.request("initialize", {
        processId: process.pid, clientInfo: { name: "heyClaude", version: "0.1.0" },
        ...(command.initializationOptions ? { initializationOptions: command.initializationOptions } : {}),
        rootUri: pathToFileURL(cwd).href, workspaceFolders: [{ uri: pathToFileURL(cwd).href, name: path.basename(cwd) }],
        capabilities: { general: { positionEncodings: ["utf-16"] }, workspace: { configuration: true, workspaceFolders: true },
          textDocument: { synchronization: { didSave: false }, hover: { contentFormat: ["plaintext", "markdown"] }, publishDiagnostics: { versionSupport: true } } },
      }).then(() => { rpc.notify("initialized", {}); });
      entry = { rpc, ready }; this.servers.set(key, entry);
    }
    try { await entry.ready; }
    catch (error) { await entry.rpc.close(); this.servers.delete(key); throw error; }
    if (this.closed) throw new Error("LSP session is closed");
    return entry.rpc;
  }
  private async read(file: string): Promise<string> {
    const abs = this.workspace.resolve(file);
    const stat = await fs.stat(abs);
    if (!stat.isFile()) throw new Error("LSP path must be a file");
    if (stat.size > MAX_FILE) throw new Error("LSP file exceeds the 2 MiB limit");
    return fs.readFile(abs, "utf8");
  }
  private async query(input: any, cwd: string): Promise<string> {
    const operations = ["definition", "references", "hover", "document_symbols", "workspace_symbols", "diagnostics"];
    if (!operations.includes(input.operation)) throw new Error("Unknown LSP operation");
    this.workspace.resolve(cwd);
    if (input.path !== undefined && (typeof input.path !== "string" || !input.path)) throw new Error("LSP path must be a non-empty string");
    if (input.operation === "workspace_symbols" && input.path === undefined) {
      const results: string[] = [], errors: string[] = [];
      for (const language of ["typescript", "python"] as const) {
        try {
          const rpc = await this.server(language, cwd);
          const symbols = await rpc.request("workspace/symbol", { query: String(input.query ?? "") });
          results.push(await this.symbols(symbols));
        } catch (error) { errors.push(String((error as Error).message)); }
      }
      if (!results.length) throw new Error(errors.join("\n"));
      return results.join("\n") + (errors.length ? `\n${errors.join("\n")}` : "");
    }
    if (!input.path) throw new Error("This LSP operation requires path (workspace_symbols may omit it to query installed servers).");
    const file = this.workspace.resolve(input.path), uri = pathToFileURL(file).href;
    const language = languageFor(file);
    const text = await this.read(file);
    const positionOperation = ["definition", "references", "hover"].includes(input.operation);
    let position: { line: number; character: number } | undefined;
    if (positionOperation) {
      if (!Number.isInteger(input.line) || input.line < 1 || !Number.isInteger(input.character) || input.character < 1) throw new Error("line and character must be positive, 1-based integers");
      const lines = text.split("\n");
      if (input.line > lines.length || input.character > lines[input.line - 1].replace(/\r$/, "").length + 1) throw new Error("LSP position is outside the file");
      position = { line: input.line - 1, character: input.character - 1 };
    }
    const rpc = await this.server(language.language, cwd);
    const old = rpc.documents.get(uri), version = (old?.version ?? 0) + 1;
    const diagnostics = input.operation === "diagnostics" ? rpc.waitDiagnostics(uri, version, Math.max(1, Math.min(this.options.diagnosticsTimeoutMs ?? 2500, 3000))) : undefined;
    if (!old) rpc.notify("textDocument/didOpen", { textDocument: { uri, languageId: language.id, version, text } });
    else if (old.text !== text || diagnostics) rpc.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
    rpc.documents.set(uri, { text, version: old && old.text === text && !diagnostics ? old.version : version });
    if (diagnostics) {
      const result = await diagnostics;
      if (!result) return "未在等待时间内收到诊断；语言服务器可能仍在分析或不支持诊断。";
      if (!result.length) return "没有诊断问题。";
      const rows: string[] = [];
      for (const diagnostic of result.slice(0, 100)) {
        const location = await this.location(uri, diagnostic.range);
        if (location) rows.push(`${location}\n${["", "error", "warning", "information", "hint"][diagnostic.severity] ?? "diagnostic"}: ${clip(String(diagnostic.message ?? ""), 2000)}`);
      }
      return rows.join("\n\n") + (result.length > 100 ? "\n…[first 100 diagnostics]" : "");
    }
    const methods: Record<string, string> = { definition: "textDocument/definition", references: "textDocument/references", hover: "textDocument/hover", document_symbols: "textDocument/documentSymbol", workspace_symbols: "workspace/symbol" };
    const result = await rpc.request(methods[input.operation], input.operation === "workspace_symbols" ? { query: String(input.query ?? "") }
      : { textDocument: { uri }, ...(position ? { position } : {}), ...(input.operation === "references" ? { context: { includeDeclaration: true } } : {}) });
    if (input.operation === "hover") {
      if (!result) return "No hover information.";
      const contents = (value: any): string => typeof value === "string" ? value : Array.isArray(value) ? value.map(contents).join("\n\n") : String(value?.value ?? "");
      return `${await this.location(uri, result.range ?? { start: position, end: position })}\n${clip(contents(result.contents), 12_000)}`;
    }
    if (input.operation === "document_symbols" || input.operation === "workspace_symbols") return this.symbols(result, uri);
    const locations = Array.isArray(result) ? result : result ? [result] : [];
    const rows: string[] = [];
    for (const loc of locations.slice(0, 100)) {
      const row = await this.location(loc.targetUri ?? loc.uri, loc.targetSelectionRange ?? loc.range);
      if (row) rows.push(row);
    }
    return (rows.join("\n\n") || "No locations inside the workspace.") + (locations.length > 100 ? "\n…[first 100 locations]" : "");
  }
  private async location(uri: unknown, range: any): Promise<string | undefined> {
    if (typeof uri !== "string" || !uri.startsWith("file:")) return undefined;
    let abs: string;
    try { abs = this.workspace.resolve(fileURLToPath(uri)); } catch { return undefined; }
    const start = range?.start, end = range?.end;
    if (!start) return this.workspace.rel(abs);
    if (!Number.isInteger(start.line) || start.line < 0 || !Number.isInteger(start.character) || start.character < 0) return undefined;
    const finish = end && Number.isInteger(end.line) && end.line >= 0 && Number.isInteger(end.character) && end.character >= 0 ? `-${end.line + 1}:${end.character + 1}` : "";
    const label = `${this.workspace.rel(abs)}:${start.line + 1}:${start.character + 1}${finish}`;
    try {
      const lines = (await this.read(abs)).split("\n");
      const first = Math.max(0, start.line - 1), last = Math.min(lines.length, start.line + 2);
      return label + "\n" + lines.slice(first, last).map((line, i) => `  ${first + i + 1} | ${clip(line, 500)}`).join("\n");
    } catch { return label; }
  }
  private async symbols(result: any, documentUri?: string): Promise<string> {
    const rows: string[] = [];
    const visit = async (symbols: any[], depth: number) => {
      if (!Array.isArray(symbols) || depth > 20) return;
      for (const symbol of symbols) {
        if (rows.length >= 100) return;
        const location = await this.location(symbol.location?.uri ?? documentUri, symbol.location?.range ?? symbol.selectionRange ?? symbol.range);
        if (location) rows.push(`${clip(String(symbol.name ?? "(unnamed)"), 200)}\n${location}`);
        if (symbol.children) await visit(symbol.children, depth + 1);
      }
    };
    await visit(result, 0);
    return (rows.join("\n\n") || "No symbols inside the workspace.") + (rows.length >= 100 ? "\n…[first 100 symbols]" : "");
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.servers.values()].map(({ rpc }) => rpc.close()));
    this.servers.clear();
  }
}
