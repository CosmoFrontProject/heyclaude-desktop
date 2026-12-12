import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { MAX_INPUT_CHARS, MAX_TERMINALS, TerminalManager, defaultShell, terminalEnvironment, type PtyProcess, type PtySpawn, type TerminalEvent } from "../src/main/terminal";
import { MAX_TERMINAL_COMMAND, SHELL_LANGUAGES, terminalCommand, terminalInput } from "../src/shared/terminal-command";

// Embedded terminal: the user's own shell. These tests use the real node-pty with /bin/sh (no profile) where it runs.
const settle = async (check: () => boolean, what: string, ms = 5000) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check(), `${what} did not happen`);
};

test("a real shell starts in the session's folder, echoes what is typed and ends on close", { skip: process.platform === "win32" ? "POSIX shell" : false }, async () => {
  const pty = createRequire(import.meta.url)("node-pty") as { spawn: PtySpawn };
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-terminal-")));
  const events: TerminalEvent[] = [];
  const manager = new TerminalManager(pty.spawn, (e) => events.push(e), { shell: () => ({ file: "/bin/sh", args: [] }) });
  try {
    const { id, cwd } = manager.open(root, 100, 30);
    assert.equal(cwd, root);
    const output = () => events.filter((e) => e.type === "terminal_data" && e.id === id).map((e) => (e as { data: string }).data).join("");
    manager.write(id, "echo here-$((6*7)); pwd\r");
    await settle(() => output().includes("here-42") && output().includes(root), "the command's output");
    assert.match(manager.scrollback(id)!, /here-42/, "kept for a reloaded window");
    manager.resize(id, 120, 40);
    manager.resize(id, -1, 0); // ignored, never thrown
    assert.throws(() => manager.write(id, "x".repeat(MAX_INPUT_CHARS + 1)), /太长/);
    manager.close(id);
    await settle(() => events.some((e) => e.type === "terminal_exit" && e.id === id), "the exit");
    assert.equal(manager.count, 0);
    manager.write(id, "echo after\r"); // a closed terminal takes nothing
  } finally {
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("the terminal gets the user's command environment without the app's secrets or Electron's switches", () => {
  const env = terminalEnvironment({ PATH: "/usr/bin", HOME: "/Users/me", ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ATTACH_CONSOLE: "1" });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.TERM, "xterm-256color");
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.ELECTRON_NO_ATTACH_CONSOLE, undefined);
  // The default base is commandEnvironment(), which already drops the server's credentials.
  process.env.HEYCLAUDE_TOKEN = "test-placeholder";
  try { assert.equal(terminalEnvironment().HEYCLAUDE_TOKEN, undefined); }
  finally { delete process.env.HEYCLAUDE_TOKEN; }
  assert.deepEqual(defaultShell({ SHELL: "/opt/homebrew/bin/fish" }, "darwin"), { file: "/opt/homebrew/bin/fish", args: ["-l"] });
  assert.deepEqual(defaultShell({ SHELL: "fish" }, "darwin"), { file: "/bin/zsh", args: ["-l"] }, "a relative SHELL is not trusted");
  assert.equal(defaultShell({}, "win32").file, "powershell.exe");
});

test("terminals are limited, output is batched, and closing a stubborn shell kills it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spawned: Array<PtyProcess & { kills: Array<string | undefined>; data(s: string): void }> = [];
  const fake: PtySpawn = () => {
    let onData: (d: string) => void = () => {};
    const pty = { pid: 1, kills: [] as Array<string | undefined>, onData: (fn: (d: string) => void) => { onData = fn; return { dispose() {} }; },
      onExit: () => ({ dispose() {} }), write() {}, resize() {}, kill(signal?: string) { pty.kills.push(signal); }, data: (s: string) => onData(s) };
    spawned.push(pty);
    return pty;
  };
  const events: TerminalEvent[] = [];
  const manager = new TerminalManager(fake, (e) => events.push(e), { shell: () => ({ file: "/bin/sh", args: [] }), env: () => ({}) });
  for (let i = 0; i < MAX_TERMINALS; i++) manager.open("/tmp");
  assert.throws(() => manager.open("/tmp"), /最多/);
  spawned[0].data("a"); spawned[0].data("b"); spawned[0].data("c");
  assert.equal(events.length, 0);
  t.mock.timers.tick(20);
  assert.deepEqual(events, [{ type: "terminal_data", id: "t1", data: "abc" }], "one message for the burst");
  manager.close("t1");
  assert.deepEqual(spawned[0].kills, [undefined]);
  t.mock.timers.tick(3000);
  assert.deepEqual(spawned[0].kills, [undefined, process.platform === "win32" ? undefined : "SIGKILL"]);
  t.mock.timers.reset();
});

test("在终端运行 types exactly what the block shows and never presses Enter", () => {
  const single = terminalCommand("npm test -- --watch=false\n");
  assert.deepEqual(single, { ok: true, text: "npm test -- --watch=false", multiline: false });
  assert.equal(terminalInput(single as Extract<typeof single, { ok: true }>, false), "npm test -- --watch=false", "no newline at the end");
  const multi = terminalCommand("cd app\nnpm ci\n") as Extract<ReturnType<typeof terminalCommand>, { ok: true }>;
  assert.equal(multi.multiline, true);
  assert.equal(terminalInput(multi, false), undefined, "without bracketed paste a newline would run the first line");
  assert.equal(terminalInput(multi, true), "\x1b[200~cd app\rnpm ci\x1b[201~", "bracketed: the shell keeps it as text until Enter");
  assert.equal(terminalInput(terminalCommand("printf 'a\\tb'\tx") as Extract<ReturnType<typeof terminalCommand>, { ok: true }>, false), undefined, "a tab would complete");
  for (const [code, reason] of [
    ["echo safe\x1b[201~; rm -rf ~", /控制字符/], // would close a bracketed paste early and run the rest
    ["echo hi\x07", /控制字符/],
    ["ls ‮/cod.sh", /控制字符/],
    ["echo a\rrm -rf ~", /控制字符/], // a carriage return inside would press Enter
    ["   \n", /空/],
    ["x".repeat(MAX_TERMINAL_COMMAND + 1), /太长/],
  ] as const) {
    const result = terminalCommand(code);
    assert.equal(result.ok, false, JSON.stringify(code));
    if (!result.ok) assert.match(result.reason, reason);
  }
  assert.ok(SHELL_LANGUAGES.has("bash") && SHELL_LANGUAGES.has("zsh") && !SHELL_LANGUAGES.has("python"));
});
