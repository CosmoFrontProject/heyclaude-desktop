import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, readFileSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DESKTOP_ONLY_TOOLS, Workspace } from "../src/client/tools.js";
import { BackgroundManager } from "../src/client/background.js";

const root = mkdtempSync(path.join(os.tmpdir(), "hc-ws-"));
const outside = mkdtempSync(path.join(os.tmpdir(), "hc-out-"));
mkdirSync(path.join(root, "src"));
writeFileSync(path.join(root, "src/a.ts"), "const x = 1;\nconst y = 2;\nconst x2 = 1;\n");
writeFileSync(path.join(outside, "secret.txt"), "secret");
symlinkSync(outside, path.join(root, "link-out"));
const ws = new Workspace(root);

test("desktop scheduling, notification and session tools do not fall through to local execution", async () => {
  assert.deepEqual([...DESKTOP_ONLY_TOOLS].sort(), ["schedule_task", "list_scheduled_tasks", "update_scheduled_task",
    "delete_scheduled_task", "notify_user", "list_sessions", "send_to_session", "start_session",
    // Local UI (preview browser, window capture): the desktop app only.
    "preview_open", "preview_screenshot", "preview_snapshot", "preview_console", "preview_input", "preview_eval", "preview_close", "window_screenshot"].sort());
  for (const name of DESKTOP_ONLY_TOOLS) {
    const result = await ws.run(name, {});
    assert.equal(result.isError, true);
    assert.match(result.text, /not supported in the terminal client/);
  }
});

test("the executor rejects foreground, background and monitor calls before starting a process", async () => {
  for (const name of ["bash", "monitor"] as const) {
    for (const run_in_background of [false, true]) {
      const result = await ws.run(name, { command: "echo claude.ai", description: "List files", run_in_background });
      assert.ok(result.isError);
      assert.match(result.text, /该域名只能经服务器访问，本机不连接/);
    }
  }
});

test("read with line numbers", async () => {
  const r = await ws.run("read_file", { path: "src/a.ts" });
  assert.equal(r.isError, undefined);
  assert.match(r.text, /^\s+1\tconst x = 1;/);
});

test("refuses paths outside the workspace", async () => {
  for (const p of ["../x", "/etc/passwd", path.join(outside, "secret.txt"), "link-out/secret.txt", "link-out/new.txt"]) {
    const r = await ws.run("read_file", { path: p });
    assert.equal(r.isError, true, p);
    assert.match(r.text, /outside the workspace/, p);
  }
  const w = await ws.run("write_file", { path: "link-out/pwn.txt", content: "x" });
  assert.equal(w.isError, true);
});

test("write creates parents, edit enforces uniqueness", async () => {
  assert.equal((await ws.run("write_file", { path: "new/dir/b.txt", content: "hello" })).isError, undefined);
  assert.equal(readFileSync(path.join(root, "new/dir/b.txt"), "utf8"), "hello");
  const amb = await ws.run("edit_file", { path: "src/a.ts", old_string: "= 1;", new_string: "= 9;" });
  assert.equal(amb.isError, true);
  assert.match(amb.text, /appears 2 times/);
  assert.equal((await ws.run("edit_file", { path: "src/a.ts", old_string: "= 1;", new_string: "= $&9;", replace_all: true })).isError, undefined);
  assert.equal(readFileSync(path.join(root, "src/a.ts"), "utf8"), "const x = $&9;\nconst y = 2;\nconst x2 = $&9;\n");
  assert.equal((await ws.run("edit_file", { path: "src/a.ts", old_string: "y = 2", new_string: "y = $1" })).isError, undefined);
  assert.match(readFileSync(path.join(root, "src/a.ts"), "utf8"), /y = \$1/);
});

test("glob and grep", async () => {
  const g = await ws.run("glob", { pattern: "**/*.ts" });
  assert.equal(g.text.trim(), "src/a.ts");
  const s = await ws.run("grep", { pattern: "const y" });
  assert.match(s.text, /src\/a\.ts:2:const y/);
  assert.equal((await ws.run("grep", { pattern: "nope_nope" })).text, "No matches");
});

test("bash runs in the workspace and reports exit codes", async () => {
  const command = "pwd -P && echo hi >&2";
  const r = await ws.run("bash", { command, description: "exit 17" });
  assert.deepEqual(r, await ws.run("bash", { command }));
  assert.match(r.text, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(r.text, /hi/);
  const f = await ws.run("bash", { command: "exit 3" });
  assert.equal(f.isError, true);
  assert.match(f.text, /\[exit 3\]/);
  const t = await ws.run("bash", { command: "sleep 5", timeout_ms: 300 });
  assert.match(t.text, /timed out.*300 ms|timed out.*0\.3.*second/i);
  assert.match(t.text, /SIGTERM/);
});

test("closing a workspace terminates foreground command descendants before resolving", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "hc-close-"));
  const workspace = new Workspace(directory);
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const script = 'require("node:fs").writeFileSync("child.pid", String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)';
  const output = workspace.run("bash", { command: `${quote(process.execPath)} -e ${quote(script)} & wait`, timeout_ms: 10_000 });
  try {
    const file = path.join(directory, "child.pid");
    for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(existsSync(file), "foreground child started");
    const pid = Number(readFileSync(file, "utf8"));
    await workspace.close();
    assert.equal((await output).isError, true);
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal((await workspace.run("bash", { command: "echo must-not-run" })).isError, true);
    await workspace.close();
  } finally { await workspace.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("interrupt stops foreground execution but preserves the workspace and independent background work", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "hc-interrupt-"));
  const workspace = new Workspace(directory);
  const background = new BackgroundManager(directory, () => {});
  workspace.background = background;
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const command = (file: string, trap: string) => `exec ${quote(process.execPath)} -e ${quote(`${trap}; require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)` )}`;
  const bg = background.startBash(command("background.pid", ""));
  const output = workspace.run("bash", { command: command("foreground.pid", 'process.on("SIGTERM", () => process.exit(0))'), timeout_ms: 10_000 });
  try {
    const foregroundFile = path.join(directory, "foreground.pid"), backgroundFile = path.join(directory, "background.pid");
    for (let i = 0; i < 100 && (!existsSync(foregroundFile) || !existsSync(backgroundFile)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(existsSync(foregroundFile) && existsSync(backgroundFile), "both commands started");
    await workspace.interruptForeground();
    const result = await output;
    assert.equal(result.isError, true, "even a graceful exit is reported as interrupted");
    assert.match(result.text, /\[interrupted\]/);
    assert.equal(background.list().find((task) => task.id === bg.id)?.status, "running");
    assert.doesNotThrow(() => process.kill(Number(readFileSync(backgroundFile, "utf8")), 0));
    const next = await workspace.run("bash", { command: "echo still-open" });
    assert.equal(next.isError, false);
    assert.match(next.text, /still-open/);
  } finally { background.stopAll(); await workspace.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
