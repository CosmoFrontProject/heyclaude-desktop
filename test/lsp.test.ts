import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, realpathSync, symlinkSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeLspMessage, LspFramer, LspManager } from "../src/client/lsp.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-lsp.mjs", import.meta.url));
function setup(mode = "", missing = false, requestTimeoutMs = 1500) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-lsp-")));
  let cwd = root;
  const log = path.join(root, "rpc.jsonl");
  writeFileSync(path.join(root, "a.ts"), "const value = 1;\nconsole.log(value);\n");
  writeFileSync(path.join(root, "a.py"), "value = 1\n");
  const calls: string[] = [];
  const manager = new LspManager({ root, cwd: () => cwd, rel: (p) => path.relative(root, p), resolve: (p = ".") => {
    const abs = realpathSync(path.resolve(cwd, p));
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error("outside the workspace");
    return abs;
  } }, {
    findCommand: (language) => { calls.push(language); return missing ? undefined : { command: process.execPath, args: [fixture, log, mode] }; },
    diagnosticsTimeoutMs: 100,
    requestTimeoutMs,
  });
  return { root, manager, calls, setCwd: (p: string) => { cwd = p; }, messages: () => readFileSync(log, "utf8").trim().split("\n").map((s) => JSON.parse(s)),
    cleanup: async () => { await manager.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}
const position = { path: "a.ts", line: 2, character: 13 };

test("LSP framing uses UTF-8 bytes and handles fragmented/coalesced messages", () => {
  const messages = [{ id: 1, result: "你好 🌿" }, { method: "initialized", params: {} }];
  const frame = Buffer.concat(messages.map(encodeLspMessage));
  const received: unknown[] = [];
  const parser = new LspFramer((m) => received.push(m));
  for (const byte of frame) parser.push(Buffer.from([byte]));
  assert.deepEqual(received, messages);
  const receivedTogether: unknown[] = [];
  new LspFramer((m) => receivedTogether.push(m)).push(frame);
  assert.deepEqual(receivedTogether, messages);
});

test("LSP framing rejects malformed headers, oversized bodies and invalid JSON", () => {
  for (const text of ["Content-Length: -1\r\n\r\n", "Content-Length: 9000000\r\n\r\n", "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}", "Content-Length: 1\r\n\r\nx", "x".repeat(8193)]) {
    assert.throws(() => new LspFramer(() => {}).push(Buffer.from(text)));
  }
});

test("LSP lazily initializes, converts positions, confines locations and syncs edited files", async () => {
  const f = setup();
  try {
    assert.deepEqual(f.calls, []);
    const definition = await f.manager.run({ operation: "definition", ...position });
    assert.equal(definition.isError, undefined);
    assert.match(definition.text, /a.ts:1:7-1:12/);
    assert.match(definition.text, /1 \| const value = 1/);
    assert.doesNotMatch(definition.text, /private|outside-the-workspace/);
    const refs = await f.manager.run({ operation: "references", ...position });
    assert.match(refs.text, /a.ts:1:7/);
    const hover = await f.manager.run({ operation: "hover", ...position });
    assert.match(hover.text, /position 1:12/);
    writeFileSync(path.join(f.root, "a.ts"), "const value = 2;\nconsole.log(value);\n");
    assert.match((await f.manager.run({ operation: "hover", ...position })).text, /value = 2/);
    const symbols = await f.manager.run({ operation: "document_symbols", path: "a.ts" });
    assert.match(symbols.text, /value\n/); assert.match(symbols.text, /child\n/);
    assert.match((await f.manager.run({ operation: "workspace_symbols", path: "a.ts", query: "needle" })).text, /needle/);
    assert.deepEqual(f.calls, ["typescript"]);
    const messages = f.messages();
    assert.equal(messages[1].method, "initialize");
    assert.equal(messages[2].method, "initialized");
    assert.equal(messages.filter((m) => m.method === "textDocument/didOpen").length, 1);
    assert.equal(messages.filter((m) => m.method === "textDocument/didChange").length, 1);
    assert.deepEqual(messages.find((m) => m.method === "textDocument/references").params.context, { includeDeclaration: true });
    await f.manager.close();
    assert.ok(f.messages().some((m) => m.method === "shutdown"));
    assert.ok(f.messages().some((m) => m.method === "exit"));
    assert.equal((await f.manager.run({ operation: "hover", ...position })).isError, true);
  } finally { await f.cleanup(); }
});

test("diagnostics ignores stale versions, refreshes same files and bounds waiting", async () => {
  const f = setup();
  try {
    writeFileSync(path.join(f.root, "a.ts"), "const bad = 1;\n");
    const first = await f.manager.run({ operation: "diagnostics", path: "a.ts" });
    assert.match(first.text, /bad symbol/); assert.doesNotMatch(first.text, /stale/);
    const second = await f.manager.run({ operation: "diagnostics", path: "a.ts" });
    assert.match(second.text, /bad symbol/);
    writeFileSync(path.join(f.root, "a.ts"), "const value = 1;\n");
    assert.match((await f.manager.run({ operation: "diagnostics", path: "a.ts" })).text, /没有诊断问题/);
    writeFileSync(path.join(f.root, "silent.ts"), "const value = 1;\n");
    const before = Date.now();
    assert.match((await f.manager.run({ operation: "diagnostics", path: "silent.ts" })).text, /未在等待时间内/);
    assert.ok(Date.now() - before < 1000);
  } finally { await f.cleanup(); }
});

test("workspace symbol search supports no path and worktree cwd gets a distinct server", async () => {
  const f = setup();
  try {
    assert.equal((await f.manager.run({ operation: "workspace_symbols", query: "value" })).isError, undefined);
    assert.deepEqual(f.calls, ["typescript", "python"]);
    const other = path.join(f.root, "tree"); mkdirSync(other);
    writeFileSync(path.join(other, "a.ts"), "const value = 9;\nconsole.log(value);\n"); f.setCwd(other);
    assert.match((await f.manager.run({ operation: "hover", ...position })).text, /tree\/a.ts/);
    assert.equal(f.messages().filter((m) => m.event === "start").length, 3);
    assert.ok(f.messages().some((m) => m.method === "initialize" && m.params.rootUri.endsWith("/tree")));
  } finally { await f.cleanup(); }
});

test("missing installed servers give installation help without spawning or installing", async () => {
  const f = setup("", true);
  try {
    const ts = await f.manager.run({ operation: "definition", ...position });
    assert.equal(ts.isError, true); assert.match(ts.text, /npm install -g typescript typescript-language-server/);
    const py = await f.manager.run({ operation: "hover", path: "a.py", line: 1, character: 1 });
    assert.equal(py.isError, true); assert.match(py.text, /pyright/); assert.match(py.text, /python-lsp-server/);
  } finally { await f.cleanup(); }
});

test("LSP rejects external symlinks, invalid positions and unsupported files before startup", async () => {
  const f = setup();
  const outside = mkdtempSync(path.join(os.tmpdir(), "hc-lsp-out-"));
  try {
    writeFileSync(path.join(outside, "a.ts"), "const secret = 1;"); symlinkSync(path.join(outside, "a.ts"), path.join(f.root, "link.ts"));
    writeFileSync(path.join(f.root, "a.txt"), "hello");
    for (const request of [{ operation: "hover", path: "link.ts", line: 1, character: 1 }, { operation: "hover", ...position, line: 0 }, { operation: "hover", ...position, character: 500 }, { operation: "document_symbols", path: "a.txt" }]) {
      assert.equal((await f.manager.run(request)).isError, true);
    }
    assert.deepEqual(f.calls, []);
  } finally { await f.cleanup(); rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("server edit requests cannot mutate files", async () => {
  const f = setup("request-edit");
  try {
    await f.manager.run({ operation: "hover", ...position });
    await f.manager.close();
    assert.doesNotMatch(readFileSync(path.join(f.root, "a.ts"), "utf8"), /MUTATED/);
    assert.equal(f.messages().find((m) => m.id === "server-edit").result.applied, false);
  } finally { await f.cleanup(); }
});

test("crashed servers fail requests and shutdown cannot hang", async () => {
  const f = setup("crash");
  try { assert.equal((await f.manager.run({ operation: "hover", ...position })).isError, true); }
  finally { await f.cleanup(); }
  const hanging = setup("hang-close");
  try {
    await hanging.manager.run({ operation: "hover", ...position });
    const started = Date.now(); await hanging.manager.close();
    assert.ok(Date.now() - started < 1500);
    assert.throws(() => process.kill(hanging.messages().find((m) => m.event === "start").pid, 0));
  } finally { await hanging.cleanup(); }
});

test("request timeouts send cancellation and output and source sizes are capped", async () => {
  const timeout = setup("timeout", false, 100);
  try {
    const result = await timeout.manager.run({ operation: "hover", ...position });
    assert.equal(result.isError, true); assert.match(result.text, /timed out/);
    await timeout.manager.close();
    assert.ok(timeout.messages().some((m) => m.method === "$/cancelRequest"));
  } finally { await timeout.cleanup(); }
  const f = setup();
  try {
    writeFileSync(path.join(f.root, "a.ts"), "a".repeat(50_000));
    const hover = await f.manager.run({ operation: "hover", path: "a.ts", line: 1, character: 1 });
    assert.ok(hover.text.length < 30_100); assert.match(hover.text, /truncated/);
    writeFileSync(path.join(f.root, "a.ts"), "a".repeat(2 * 1024 * 1024 + 1));
    const huge = await f.manager.run({ operation: "hover", path: "a.ts", line: 1, character: 1 });
    assert.equal(huge.isError, true); assert.match(huge.text, /2 MiB/);
  } finally { await f.cleanup(); }
});

test("closing during initialization cannot start another language server", async () => {
  const f = setup("hang-init");
  try {
    const pending = f.manager.run({ operation: "workspace_symbols" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await f.manager.close();
    assert.equal((await pending).isError, true);
    assert.deepEqual(f.calls, ["typescript"]);
    assert.throws(() => process.kill(f.messages().find((m) => m.event === "start").pid, 0));
  } finally { await f.cleanup(); }
});

test("queued LSP calls keep the cwd and relative path from when they were requested", async () => {
  const f = setup();
  try {
    writeFileSync(path.join(f.root, "silent.ts"), "const value = 1;\n");
    const other = path.join(f.root, "tree"); mkdirSync(other);
    writeFileSync(path.join(other, "a.ts"), "const value = 99;\nconsole.log(value);\n");
    const first = f.manager.run({ operation: "diagnostics", path: "silent.ts" });
    const queued = f.manager.run({ operation: "hover", ...position });
    f.setCwd(other);
    await first;
    const result = await queued;
    assert.equal(result.isError, undefined);
    assert.match(result.text, /^a\.ts:/);
    assert.match(result.text, /value = 1;/);
    assert.doesNotMatch(result.text, /value = 99|tree\/a\.ts/);
    assert.deepEqual(f.messages().filter((m) => m.event === "start").map((m) => m.cwd), [f.root]);
  } finally { await f.cleanup(); }
});

import { chmodSync, mkdirSync as mkdirSync2, mkdtempSync as mkdtempSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedCommand } from "../src/client/lsp.js";

test("language servers inside the workspace are never used; TypeScript is pinned to a global tsserver", () => {
  const base = mkdtempSync2(join(tmpdir(), "hc-lspfind-"));
  const root = join(base, "proj"), global = join(base, "global");
  const exe = (p: string) => { mkdirSync2(join(p, ".."), { recursive: true }); writeFileSync2(p, "#!/bin/sh\n"); chmodSync(p, 0o755); };
  exe(join(root, "node_modules", ".bin", "typescript-language-server"));
  exe(join(root, "bin", "pyright-langserver"));
  // Only workspace copies: nothing usable, even when the workspace is on PATH (absolute or relative).
  const workspaceOnly = [join(root, "node_modules", ".bin"), join(root, "bin"), "node_modules/.bin", "./bin"].join(":");
  assert.equal(installedCommand("typescript", root, root, workspaceOnly), undefined);
  assert.equal(installedCommand("python", root, root, workspaceOnly), undefined);
  // A global server without a global TypeScript is not used (it would fall back to the project's tsserver).
  const pkg = join(global, "lib", "node_modules", "typescript-language-server");
  exe(join(pkg, "lib", "cli.mjs"));
  mkdirSync2(join(global, "bin"), { recursive: true });
  symlinkSync(join(pkg, "lib", "cli.mjs"), join(global, "bin", "typescript-language-server"));
  assert.equal(installedCommand("typescript", root, root, `${join(root, "node_modules", ".bin")}:${join(global, "bin")}`), undefined);
  // With a global TypeScript next to it, it is used and tsserver is pinned there.
  mkdirSync2(join(global, "lib", "node_modules", "typescript", "lib"), { recursive: true });
  writeFileSync2(join(global, "lib", "node_modules", "typescript", "lib", "tsserver.js"), "");
  const cmd = installedCommand("typescript", root, root, `${join(root, "node_modules", ".bin")}:${join(global, "bin")}`);
  assert.equal(cmd?.command, join(global, "bin", "typescript-language-server"));
  assert.match(String((cmd?.initializationOptions as any)?.tsserver?.path), /global\/lib\/node_modules\/typescript\/lib\/tsserver\.js$/);
});
