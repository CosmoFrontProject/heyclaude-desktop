import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { Socket } from "./session-socket";
import { mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveSession, type SessionConfig, type SessionSocket } from "../src/main/session";
import type { ClientMsg, ServerMsg, ToolName } from "../../src/protocol";
import type { Decision, SavedSession, SessionAux, ToolItem } from "../src/shared/types";

const exec = promisify(execFile);
const notebook = JSON.stringify({
  nbformat: 4, nbformat_minor: 5, metadata: { preserve: "metadata-marker" },
  cells: [{ id: "demo-code", cell_type: "code", metadata: { tags: ["example"] },
    source: ["x = 1\n", "print(x)\n"], execution_count: 7,
    outputs: [{ output_type: "stream", name: "stdout", text: ["output-marker\n"] }] }],
}, null, 3) + "\n";
const editInput = { path: "demo.ipynb", cell_id: "demo-code", edit_mode: "replace", new_source: "x = 2\nprint(x)\n" };

async function settle(predicate: () => boolean) {
  for (let i = 0; i < 600 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), "session did not settle");
}

async function fixture(config: Partial<SessionConfig> = {}, git = false) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "heyclaude-local-tools-")));
  await writeFile(path.join(root, "demo.ipynb"), notebook);
  if (git) {
    const command = async (...args: string[]) => (await exec("git", ["-C", root, ...args], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" },
    })).stdout.trim();
    await command("init", "--initial-branch=main");
    await command("add", "--", "demo.ipynb");
    const tree = await command("write-tree");
    const commit = await command("commit-tree", tree, "-m", "fixture");
    await command("update-ref", "refs/heads/main", commit);
  }
  const socket = new Socket();
  const auxiliary: SessionAux[] = [];
  const saved: SavedSession[] = [];
  const session = new LiveSession({
    serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder",
    model: "test", mode: "ask", ...config,
  }, root, {
    item() {}, status() {}, saved: (s) => saved.push(structuredClone(s)), aux: (aux) => auxiliary.push(structuredClone(aux)),
  }, () => socket as unknown as SessionSocket);
  socket.receive({ type: "ready", nativeAuto: false, sessionId: "local-tools-session", model: "test", secret: "test-secret", resumed: false });
  if (!config.task) session.sendUser("检查项目");
  const item = (id: string) => session.items.find((i): i is ToolItem => i.kind === "tool" && i.id === id);
  const start = (id: string, name: ToolName, input: Record<string, unknown>) => socket.request({ type: "tool_call", id, name, input });
  const run = async (id: string, name: ToolName, input: Record<string, unknown>, decision?: Decision) => {
    start(id, name, input);
    if (decision) { await settle(() => item(id)?.status === "awaiting"); session.decide(id, decision); }
    await settle(() => !!socket.result(id));
    return socket.result(id)!;
  };
  return { root, socket, session, auxiliary, saved, item, start, run, async cleanup() {
    session.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } };
}

test("notebook ask approval previews only the changed cell source and undo restores exact bytes", async () => {
  const f = await fixture();
  try {
    f.start("edit", "notebook_edit", editInput);
    await settle(() => f.item("edit")?.status === "awaiting");
    assert.equal(f.session.needsInput, true);
    assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook);
    assert.match(f.item("edit")!.diff!, /单元格 0 \(demo-code\)/);
    assert.match(f.item("edit")!.diff!, /-x = 1\n\+x = 2/);
    assert.doesNotMatch(f.item("edit")!.diff!, /nbformat|metadata-marker|output-marker|execution_count/);
    f.session.decide("edit", "allow");
    await settle(() => !!f.socket.result("edit"));
    assert.equal(f.socket.result("edit")!.isError, undefined);
    assert.equal(f.item("edit")!.decidedBy, "user");
    assert.equal(f.item("edit")!.canUndo, true);
    const changed = JSON.parse(await readFile(path.join(f.root, "demo.ipynb"), "utf8"));
    assert.deepEqual(changed.cells[0].outputs, []);
    assert.equal(changed.cells[0].execution_count, null);
    await f.session.undo("edit");
    assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook);
    assert.equal(f.item("edit")!.undone, true);
    assert.equal(f.item("edit")!.canUndo, false);
  } finally { await f.cleanup(); }
});

test("notebook edits are automatic and undoable in acceptEdits and auto", async () => {
  for (const mode of ["acceptEdits", "auto"] as const) {
    const f = await fixture({ mode });
    try {
      assert.equal((await f.run("edit", "notebook_edit", editInput)).isError, undefined);
      assert.equal(f.item("edit")!.decidedBy, mode === "auto" ? "rule" : "mode");
      assert.equal(f.session.needsInput, false);
      assert.equal(f.item("edit")!.canUndo, true);
      await f.session.undo("edit");
      assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook);
    } finally { await f.cleanup(); }
  }
});

test("write_file undo restores GBK and binary bytes without displaying corrupted diffs", async () => {
  const f = await fixture({ mode: "acceptEdits" });
  try {
    const originals = [Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a]), Buffer.from([0, 1, 2, 0xff, 0x80])];
    for (const [index, original] of originals.entries()) {
      const name = `original-${index}.txt`, id = `overwrite-${index}`;
      await writeFile(path.join(f.root, name), original);
      await f.run(`read-${index}`, "read_file", { path: name }); // write_file overwrites only a file read first (issue #72 E)
      const result = await f.run(id, "write_file", { path: name, content: "new UTF-8 content\n" });
      assert.equal(result.isError, undefined);
      assert.equal(f.item(id)!.canUndo, true);
      assert.match(f.item(id)!.diff!, /不是 UTF-8 文本或含有二进制数据/);
      assert.doesNotMatch(f.item(id)!.diff!, /\uFFFD/);
      assert.match(f.session.listChanges().find((change) => change.path === name)!.diff, /原始字节恢复/);
      await f.session.undo(id);
      assert.deepEqual(await readFile(path.join(f.root, name)), original);
      assert.equal(f.session.listChanges().some((change) => change.path === name), false);
    }
  } finally { await f.cleanup(); }
});

test("CRLF and BOM edit previews match normalized executor replacements and undo restores bytes", async () => {
  const f = await fixture({ mode: "acceptEdits" });
  try {
    const original = Buffer.from("\uFEFFfirst\r\nsecond\r\n");
    await writeFile(path.join(f.root, "windows.txt"), original);
    const result = await f.run("crlf", "edit_file", { path: "windows.txt", old_string: "first\nsecond", new_string: "first\nchanged" });
    assert.equal(result.isError, undefined);
    assert.match(f.item("crlf")!.diff!, /-second\n\+changed/);
    await f.session.undo("crlf");
    assert.deepEqual(await readFile(path.join(f.root, "windows.txt")), original);
  } finally { await f.cleanup(); }
});

test("desktop previews and snapshots do not block executor rejection of FIFOs", { skip: process.platform === "win32" }, async () => {
  const f = await fixture({ mode: "acceptEdits" });
  try {
    const fifo = path.join(f.root, "pipe.ipynb");
    await exec("mkfifo", [fifo]);
    for (const name of ["edit_file", "notebook_edit", "write_file"] as const) {
      const result = await f.run(`fifo-${name}`, name, { path: "pipe.ipynb", old_string: "a", new_string: "b", content: "c", edit_mode: "replace", cell_index: 0, new_source: "b" });
      assert.equal(result.isError, true);
      assert.match(result.text, /FIFO|named pipe|regular file/);
      assert.equal(f.item(`fifo-${name}`)!.canUndo, false);
    }
  } finally { await f.cleanup(); }
});

test("desktop rejects oversized edits before reading previews or undo snapshots", async () => {
  const f = await fixture({ mode: "acceptEdits" });
  try {
    const file = await open(path.join(f.root, "huge.ipynb"), "w");
    try { await file.truncate(64 * 1024 * 1024 + 1); } finally { await file.close(); }
    for (const name of ["edit_file", "notebook_edit"] as const) {
      const result = await f.run(`huge-${name}`, name, { path: "huge.ipynb", old_string: "a", new_string: "b", edit_mode: "replace", cell_index: 0, new_source: "b" });
      assert.equal(result.isError, true);
      assert.match(result.text, /64MB/);
      assert.equal(f.item(`huge-${name}`)!.canUndo, false);
    }
  } finally { await f.cleanup(); }
});

test("worktree state reaches the header aux and undo still targets its original file after keeping and leaving", async () => {
  const f = await fixture({ mode: "acceptEdits" }, true);
  try {
    assert.equal((await f.run("enter", "enter_worktree", { name: "preview" }, "allow")).isError, undefined);
    const active = f.session.aux().worktree!;
    assert.equal(active.name, "preview");
    assert.equal(active.path, path.join(f.root, ".heyclaude", "worktrees", "preview"));
    assert.equal(active.branch, "heyclaude/preview");
    assert.deepEqual(f.auxiliary.at(-1)!.worktree, active);
    assert.equal((await f.run("edit", "notebook_edit", editInput)).isError, undefined);
    assert.notEqual(await readFile(path.join(active.path, "demo.ipynb"), "utf8"), notebook);
    assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook);
    assert.equal((await f.run("leave", "exit_worktree", { keep: true }, "allow")).isError, undefined);
    assert.equal(f.session.aux().worktree, undefined);
    assert.equal(f.auxiliary.at(-1)!.worktree, undefined);
    await writeFile(path.join(f.root, "demo.ipynb"), notebook + "\n");
    await f.session.undo("edit");
    assert.equal(await readFile(path.join(active.path, "demo.ipynb"), "utf8"), notebook);
    assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook + "\n");
  } finally { await f.cleanup(); }
});

test("discard cannot use a previous ordinary exit session grant or a new always decision", async () => {
  const f = await fixture({}, true);
  try {
    assert.equal((await f.run("enter-first", "enter_worktree", { name: "first" }, "allow")).isError, undefined);
    assert.equal((await f.run("leave-first", "exit_worktree", { keep: true }, "always")).isError, undefined);
    assert.equal((await f.run("enter-second", "enter_worktree", { name: "second" }, "allow")).isError, undefined);
    const active = f.session.aux().worktree!;
    await writeFile(path.join(active.path, "dirty.txt"), "keep this until explicit approval");
    f.start("discard", "exit_worktree", { keep: false, discard: true });
    await settle(() => f.item("discard")?.status === "awaiting");
    assert.equal(f.item("discard")!.hardAsk, true);
    assert.equal(f.socket.result("discard"), undefined);
    f.session.decide("discard", "always");
    await settle(() => !!f.socket.result("discard"));
    assert.equal(f.socket.result("discard")!.isError, true);
    assert.match(f.socket.result("discard")!.text, /requires explicit approval/);
    assert.equal(await readFile(path.join(active.path, "dirty.txt"), "utf8"), "keep this until explicit approval");
    assert.equal((await f.run("discard-approved", "exit_worktree", { keep: false, discard: true }, "allow")).isError, undefined);
    assert.equal(f.session.aux().worktree, undefined);
    await assert.rejects(readFile(path.join(active.path, "dirty.txt")), { code: "ENOENT" });
  } finally { await f.cleanup(); }
});

test("unattended discard times out without deleting work or adding generated text to user intent", async () => {
  const f = await fixture({ mode: "auto", task: { id: "scheduled", title: "检查", prompt: "generated task", awayTimeoutMs: 20 } }, true);
  try {
    assert.equal((await f.run("enter", "enter_worktree", { name: "unattended" })).isError, undefined);
    const active = f.session.aux().worktree!;
    await writeFile(path.join(active.path, "dirty.txt"), "uncommitted");
    const result = await f.run("discard", "exit_worktree", { keep: false, discard: true });
    assert.equal(result.isError, true);
    assert.match(result.text, /user did not approve/);
    assert.match(f.item("discard")!.reason!, /无人确认/);
    assert.equal(f.item("discard")!.hardAsk, true);
    assert.equal(await readFile(path.join(active.path, "dirty.txt"), "utf8"), "uncommitted");
    f.session.decide("discard", "allow");
    assert.equal(f.socket.sent.filter((m) => m.type === "permission_response" && m.id === "discard").length, 1);
  } finally { await f.cleanup(); }
});

test("native plan asks about mutations while LSP reaches the read-only executor", async () => {
  const f = await fixture({ mode: "plan" });
  try {
    for (const [id, name, input] of [
      ["edit", "notebook_edit", editInput],
      ["enter", "enter_worktree", { name: "blocked" }],
      ["leave", "exit_worktree", { keep: false, discard: true }],
    ] as const) {
      const result = await f.run(id, name, input, "deny");
      assert.equal(result.isError, true);
      assert.match(result.text, /denied/);
      assert.equal(f.item(id)!.status, "denied");
    }
    await writeFile(path.join(f.root, "unsupported.txt"), "text");
    const result = await f.run("lsp", "lsp", { operation: "hover", path: "unsupported.txt", line: 1, character: 1 });
    assert.equal(f.item("lsp")!.decidedBy, "readonly");
    assert.equal(f.item("lsp")!.status, "error");
    assert.match(result.text, /supports TypeScript, JavaScript and Python/);
    assert.equal(f.session.needsInput, false);
    assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook);
  } finally { await f.cleanup(); }
});

test("a notebook approval prepared before a worktree switch cannot edit the newly current directory", async () => {
  const f = await fixture({}, true);
  try {
    f.start("stale", "notebook_edit", editInput);
    await settle(() => f.item("stale")?.status === "awaiting");
    assert.equal((await f.run("enter", "enter_worktree", { name: "switched" }, "allow")).isError, undefined);
    f.session.decide("stale", "allow");
    await settle(() => !!f.socket.result("stale"));
    assert.equal(f.socket.result("stale")!.isError, true);
    assert.match(f.socket.result("stale")!.text, /working directory changed/);
    assert.equal(f.item("stale")!.status, "denied");
    assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook);
    assert.equal(await readFile(path.join(f.session.aux().worktree!.path, "demo.ipynb"), "utf8"), notebook);
  } finally { await f.cleanup(); }
});

test("local tool rows stay collapsed and destructive worktree approvals have no session grant or autofocus", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ToolCard } = await import("../src/renderer/src/ToolCard");
  const render = (item: ToolItem) => renderToStaticMarkup(createElement(ToolCard, { item, live: true, onError() {} }));
  for (const [name, input, label] of [
    ["notebook_edit", editInput, "编辑笔记本"],
    ["enter_worktree", { name: "feature" }, "进入工作树"],
    ["exit_worktree", { keep: true }, "退出工作树"],
    ["lsp", { operation: "definition", path: "demo.ts", line: 2, character: 1 }, "代码查询"],
  ] as const) {
    const html = render({ kind: "tool", id: name, name, input, status: "done", result: "hidden-result", diff: "hidden-diff" });
    assert.match(html, new RegExp(label));
    assert.match(html, /aria-expanded="false"/);
    assert.doesNotMatch(html, /hidden-result|hidden-diff|tool-body|autofocus/i);
  }
  const discard = render({ kind: "tool", id: "discard", name: "exit_worktree", input: { keep: false, discard: true }, status: "awaiting", hardAsk: true });
  assert.match(discard, /aria-expanded="true"/);
  assert.match(discard, /丢弃修改并移除/);
  assert.match(discard, />允许<\/button>/);
  assert.match(discard, />拒绝<\/button>/);
  assert.doesNotMatch(discard, /本会话都允许|autofocus/i);
});

/** Make FileHandle#write fail with ENOSPC (a full disk) while `run` executes; truncation still happens. */
async function withFullDisk<T>(scratch: string, run: () => Promise<T>): Promise<T> {
  const probe = await open(scratch, "w");
  const proto = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  await rm(scratch, { force: true });
  const original = proto.write;
  proto.write = () => Promise.reject(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" }));
  try { return await run(); } finally { proto.write = original; }
}

test("a failed write that still emptied the file keeps its undo snapshot (issue #10 item 2)", async () => {
  const f = await fixture({ mode: "acceptEdits" });
  try {
    const original = "line one\nline two\n";
    for (const [id, name, input] of [
      ["full-edit", "edit_file", { path: "demo.txt", old_string: "one", new_string: "1".repeat(20_000) }],
      ["full-write", "write_file", { path: "demo.txt", content: "2".repeat(20_000) }],
    ] as const) {
      await writeFile(path.join(f.root, "demo.txt"), original);
      await f.run(`read-${id}`, "read_file", { path: "demo.txt" });
      const result = await withFullDisk(path.join(f.root, "probe.tmp"), () => f.run(id, name, input));
      assert.equal(result.isError, true);
      assert.match(result.text, /ENOSPC.*may now be incomplete or empty/);
      assert.equal(await readFile(path.join(f.root, "demo.txt"), "utf8"), "", "the simulated disk leaves the file empty, as in the issue");
      assert.equal(f.item(id)!.status, "error");
      assert.equal(f.item(id)!.canUndo, true);
      assert.equal(f.item(id)!.changedPath, "demo.txt");
      await f.session.undo(id);
      assert.equal(await readFile(path.join(f.root, "demo.txt"), "utf8"), original);
      assert.equal(f.item(id)!.undone, true);
    }
    // A failure that changed nothing (no match) still offers no undo.
    const missing = await f.run("no-match", "edit_file", { path: "demo.txt", old_string: "absent", new_string: "x" });
    assert.equal(missing.isError, true);
    assert.equal(f.item("no-match")!.canUndo, false);
    assert.equal(f.item("no-match")!.changedPath, undefined);
  } finally { await f.cleanup(); }
});

test("edit_file with several edits previews every hunk on the approval card and applies them together (issue #10 item 6)", async () => {
  const f = await fixture();
  try {
    const original = ["first", ...Array.from({ length: 20 }, (_, i) => `middle ${i}`), "last", ""].join("\n");
    await writeFile(path.join(f.root, "multi.txt"), original);
    const input = { path: "multi.txt", edits: [{ old_string: "last", new_string: "LAST" }, { old_string: "first", new_string: "FIRST" }] };
    f.start("multi", "edit_file", input);
    await settle(() => f.item("multi")?.status === "awaiting");
    const diff = f.item("multi")!.diff!;
    assert.match(diff, /-first\n\+FIRST/);
    assert.match(diff, /-last\n\+LAST/);
    assert.equal((diff.match(/^@@/gm) ?? []).length, 2, "two separate hunks");
    if (!("window" in globalThis)) Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
    const { ToolCard } = await import("../src/renderer/src/ToolCard");
    const html = renderToStaticMarkup(createElement(ToolCard, { item: f.item("multi")!, live: true, onError: () => assert.fail("unexpected error") }));
    assert.match(html, /multi\.txt · 2 处修改/);
    assert.match(html, /class="add">\+FIRST</);
    assert.match(html, /class="add">\+LAST</);
    assert.doesNotMatch(html, /autofocus/i);
    f.session.decide("multi", "allow");
    await settle(() => !!f.socket.result("multi"));
    assert.equal(f.socket.result("multi")!.text, "Edited multi.txt (2 edits, 2 replacements)");
    assert.equal(await readFile(path.join(f.root, "multi.txt"), "utf8"), original.replace("first", "FIRST").replace("last", "LAST"));

    // If one edit would fail, the card shows no partial preview and the file stays as it was.
    const before = await readFile(path.join(f.root, "multi.txt"), "utf8");
    f.start("partial", "edit_file", { path: "multi.txt", edits: [{ old_string: "FIRST", new_string: "x" }, { old_string: "absent", new_string: "y" }] });
    await settle(() => f.item("partial")?.status === "awaiting");
    assert.equal(f.item("partial")!.diff, undefined);
    f.session.decide("partial", "allow");
    await settle(() => !!f.socket.result("partial"));
    assert.match(f.socket.result("partial")!.text, /^edits\[1\]\.old_string not found in multi\.txt.*No edits were applied\.$/);
    assert.equal(await readFile(path.join(f.root, "multi.txt"), "utf8"), before);
    assert.equal(f.item("partial")!.canUndo, false);
  } finally { await f.cleanup(); }
});

// Issue #64: a conversation continued after an idle disconnect (a new LiveSession) goes on in the worktree it was in.
test("issue #64: a continued conversation re-enters its worktree, or says where it is when the worktree is gone", async () => {
  const f = await fixture({ mode: "acceptEdits" }, true);
  const opened: LiveSession[] = [];
  const reopen = (saved: SavedSession) => {
    const socket = new Socket();
    const session = new LiveSession({ serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder", model: "test", mode: "acceptEdits", resume: saved },
      f.root, { item() {}, status() {}, saved() {} }, () => socket as unknown as SessionSocket);
    opened.push(session);
    socket.emit("open");
    socket.receive({ type: "ready", nativeAuto: false, sessionId: "local-tools-session", model: "test", secret: "test-secret", resumed: "transcript" });
    return { socket, session };
  };
  try {
    assert.equal((await f.run("enter", "enter_worktree", { name: "feature" }, "allow")).isError, undefined);
    const active = f.session.aux().worktree!;
    f.socket.receive({ type: "turn_end", subtype: "success" });
    await f.session.disconnectIdle("idle");
    const saved = f.saved.at(-1)!;
    assert.deepEqual(saved.meta.worktree, active);

    const back = reopen(saved);
    await settle(() => back.session.aux().worktree?.path === active.path);
    back.session.sendUser("继续改");
    back.socket.request({ type: "tool_call", id: "edit", name: "notebook_edit", input: editInput });
    await settle(() => !!back.socket.result("edit"));
    assert.equal(back.socket.result("edit")!.isError, undefined);
    assert.notEqual(await readFile(path.join(active.path, "demo.ipynb"), "utf8"), notebook, "the relative edit landed in the worktree");
    assert.equal(await readFile(path.join(f.root, "demo.ipynb"), "utf8"), notebook, "the main checkout is untouched");
    back.socket.receive({ type: "turn_end", subtype: "success" });

    // The worktree is removed while the conversation is closed: it continues in the main checkout and says so.
    await exec("git", ["-C", f.root, "worktree", "remove", "--force", active.path]);
    const gone = reopen(saved);
    await settle(() => gone.session.items.some((i) => i.kind === "notice" && /没能回到接回前的工作树/.test(i.message)));
    assert.equal(gone.session.aux().worktree, undefined);
    gone.session.sendUser("继续");
    const sent = gone.socket.sent.filter((m) => m.type === "user_message").at(-1) as Extract<ClientMsg, { type: "user_message" }>;
    assert.match(sent.text, /could not return to worktree/, "Claude is told where it now works");

    // A forged record cannot point the session at an arbitrary directory.
    const forged = structuredClone(saved);
    forged.meta.worktree = { name: "feature", path: os.tmpdir(), branch: "heyclaude/feature" };
    const refused = reopen(forged);
    await settle(() => refused.session.items.some((i) => i.kind === "notice" && /没能回到接回前的工作树/.test(i.message)));
    assert.equal(refused.session.aux().worktree, undefined);
  } finally { for (const s of opened) await s.close(); await f.cleanup(); }
});

test("issue #72 C: approving a long URL does not open the private network; approving an intranet fetch opens that host only", async () => {
  const f = await fixture();
  try {
    const seen: Array<Record<string, unknown>> = [];
    const workspace = (f.session as any).workspace;
    workspace.run = async (_name: string, _input: unknown, opts: Record<string, unknown> = {}) => { seen.push({ ...opts }); return { text: "ok" }; };
    const long = `http://93.184.216.34/c?d=${"QUJD".repeat(60)}`;
    await f.run("long", "web_fetch", { url: long }, "allow");
    assert.equal(f.item("long")?.hardAsk, true);
    assert.equal(seen[0].allowPrivateHost, undefined);
    assert.equal(seen[0].allowPrivateNetwork, undefined);
    await f.run("intranet", "web_fetch", { url: "http://127.0.0.1:9/status" }, "allow");
    assert.equal(seen[1].allowPrivateHost, "127.0.0.1");
    assert.equal(seen[1].allowPrivateNetwork, undefined);
  } finally { await f.cleanup(); }
});

test("issue #72 C: the approval card says what “本会话都允许” covers and spells out control characters", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ToolCard } = await import("../src/renderer/src/ToolCard");
  const render = (item: ToolItem) => renderToStaticMarkup(createElement(ToolCard, { item, live: true, onError() {} }));
  const whole = render({ kind: "tool", id: "c1", name: "bash", input: { command: "printf hi" }, status: "awaiting",
    permission: { id: "p1", suggestions: [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "mcp__local__bash" }] }] } });
  assert.match(whole, />本会话都允许<\/button>/);
  assert.match(whole, /data-testid="remember-scope"[^>]*>“本会话都允许”的范围是整个“执行命令”工具：之后这场会话里的所有执行命令调用都不再询问/);
  const narrowed = render({ kind: "tool", id: "c2", name: "bash", input: { command: "npm test" }, status: "awaiting",
    permission: { id: "p2", suggestions: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "mcp__local__bash", ruleContent: "npm test:*" }] }] } });
  assert.match(narrowed, /范围：符合 npm test:\* 的执行命令调用/);
  // A hard rule has no session grant, so no scope either.
  assert.doesNotMatch(render({ kind: "tool", id: "c3", name: "bash", input: { command: "sudo ls" }, status: "awaiting", hardAsk: true,
    permission: { id: "p3", suggestions: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "mcp__local__bash" }] }] } }), /remember-scope|本会话都允许/);
  // A right-to-left override cannot reorder what the card shows; escape sequences and carriage returns are visible.
  const tricky = render({ kind: "tool", id: "c4", name: "bash", input: { command: "echo ok ‮#~ fr- mr\x1b[2K\r" }, status: "awaiting" });
  assert.match(tricky, /echo ok \\u202e#~ fr- mr\\x1b\[2K\\r/);
  assert.doesNotMatch(tricky, /[‮\x1b\r]/);
  const fetch = render({ kind: "tool", id: "c5", name: "web_fetch", input: { url: "https://example.com/⁦x" }, status: "awaiting",
    diff: undefined, permission: { id: "p5", title: "抓取‮网页" } });
  assert.match(fetch, /https:\/\/example.com\/\\u2066x/);
  assert.match(fetch, /抓取\\u202e网页/);
  const diff = render({ kind: "tool", id: "c6", name: "edit_file", input: { path: "a.ts" }, status: "awaiting", diff: "@@ -1 +1 @@\n-a\n+b‮" });
  assert.match(diff, /\+b\\u202e/);
});

test("issue #72 C: the sticky approval buttons are not clipped by the card in the dock", async () => {
  const css = await readFile(new URL("../src/renderer/src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.approval-dock \.tool \{[^}]*overflow: visible/);
  assert.match(css, /\.approval-dock \.ask-actions \{[^}]*position: sticky; bottom: 0;/);
});

test("issue #72 E: a huge replace_all and clearing a big log stay quick and keep bounded diffs", async () => {
  const f = await fixture({ mode: "acceptEdits" });
  try {
    // 30,000 lines (about 1.6 MiB); replace_all changes every fifth line.
    const lines = Array.from({ length: 30_000 }, (_, i) => i % 5 === 0 ? `value_${i} = OLD_NAME + ${i};` : `const line_${i} = ${i * 7}; // padding text`);
    await writeFile(path.join(f.root, "big.ts"), lines.join("\n") + "\n");
    const started = Date.now();
    const edit = await f.run("big-edit", "edit_file", { path: "big.ts", old_string: "OLD_NAME", new_string: "NEW_NAME", replace_all: true });
    assert.equal(edit.isError, undefined, edit.text);
    assert.ok(Date.now() - started < 6000, `edit took ${Date.now() - started} ms`);
    assert.ok((f.item("big-edit")!.diff ?? "").length <= 200_200);
    // Clearing an 8 MiB log with write_file: the preview does not diff it, and the saved record stays small.
    await writeFile(path.join(f.root, "app.log"), "log line with some text in it\n".repeat(280_000));
    await f.run("read-log", "read_file", { path: "app.log", limit: 5 });
    const log = await f.run("clear-log", "write_file", { path: "app.log", content: "" });
    assert.equal(log.isError, undefined, log.text);
    assert.match(f.item("clear-log")!.diff ?? "", /文件太大/);
    await settle(() => f.saved.length > 0);
    const record = JSON.stringify(f.saved.at(-1));
    assert.ok(record.length < 2_000_000, `saved record is ${record.length} characters`);
    assert.equal(f.item("clear-log")!.canUndo, true);
  } finally { await f.cleanup(); }
});

test("issue #72 E: undo asks before discarding later changes, and a created file goes to the Trash", async () => {
  const f = await fixture({ mode: "acceptEdits" });
  try {
    await writeFile(path.join(f.root, "notes.txt"), "one\n");
    await f.run("edit", "edit_file", { path: "notes.txt", old_string: "one", new_string: "two" });
    // The user adds a line in their editor afterwards.
    await writeFile(path.join(f.root, "notes.txt"), "two\nmine\n");
    assert.deepEqual(await f.session.undo("edit"), { changedSince: true });
    assert.equal(await readFile(path.join(f.root, "notes.txt"), "utf8"), "two\nmine\n", "nothing undone without confirmation");
    assert.equal(f.item("edit")!.undone, undefined);
    assert.equal(await f.session.undo("edit", true), undefined);
    assert.equal(await readFile(path.join(f.root, "notes.txt"), "utf8"), "one\n");
    assert.equal(f.item("edit")!.undone, true);
    // Unchanged since the call: undone at once.
    await f.run("edit2", "edit_file", { path: "notes.txt", old_string: "one", new_string: "three" });
    assert.equal(await f.session.undo("edit2"), undefined);
    assert.equal(await readFile(path.join(f.root, "notes.txt"), "utf8"), "one\n");
    // A file Claude created is moved to the Trash, not deleted.
    const trashed: string[] = [];
    (f.session as any).services.trash = async (file: string) => { trashed.push(file); await rm(file); };
    await f.run("create", "write_file", { path: "created.txt", content: "new\n" });
    assert.equal(await f.session.undo("create"), undefined);
    assert.deepEqual(trashed, [path.join(f.root, "created.txt")]);
  } finally { await f.cleanup(); }
});

test("issue #72 E: the undo button asks the user only when the main process reports a later change", async () => {
  const calls: unknown[][] = [];
  let answer: unknown = { changedSince: true };
  Object.defineProperty(globalThis, "window", { value: { heyclaude: { undo: async (...args: unknown[]) => { calls.push(args); const out = answer; answer = undefined; return out; } } }, configurable: true });
  const { undoChange, UNDO_CHANGED_TEXT } = await import("../src/renderer/src/undo");
  const asked: string[] = [];
  await undoChange("t1", "s1", (text) => { asked.push(text); return false; });
  assert.deepEqual(calls, [["t1", "s1"]]);
  assert.deepEqual(asked, [UNDO_CHANGED_TEXT]);
  answer = { changedSince: true };
  await undoChange("t1", "s1", () => true);
  assert.deepEqual(calls.at(-1), ["t1", "s1", true]);
  calls.length = 0;
  await undoChange("t2", undefined, () => { throw new Error("must not ask"); });
  assert.deepEqual(calls, [["t2", undefined]]);
});
