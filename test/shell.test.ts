// Adapted test scenarios from clouddev-base test/shell.test.ts and shell-output.test.ts (MIT).
// Source and MIT copyright/permission notice: ../src/client/shell.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand, keepDraining, MAX_DISCARD_BYTES, DISCARD_WINDOW_MS } from "../src/client/shell.js";
import { commandEnvironment } from "../src/client/command-environment.js";
import { BackgroundManager, type BackgroundEvent } from "../src/client/background.js";
import { Workspace } from "../src/client/tools.js";
import { LspManager } from "../src/client/lsp.js";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const node = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`;
function setup(t: { after(fn: () => void | Promise<void>): void }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-shell-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}
async function until(check: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) { assert.ok(Date.now() < end, "condition was reached before deadline"); await delay(20); }
}
function killGroup(pid: number) {
  if (pid > 1) try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
}
function budget(text: string, error = false) {
  assert.ok(text.length <= (error ? 9500 : 45000));
  assert.ok(Buffer.byteLength(text) <= 50 * 1024);
  assert.doesNotMatch(text, /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
}

test("bash has no stdin, so cat completes without waiting for timeout", async (t) => {
  const root = setup(t), start = performance.now();
  const result = await runCommand("cat", root, 3000);
  assert.equal(result.isError, undefined);
  assert.match(result.text, /\[exit 0\]$/);
  assert.ok(performance.now() - start < 2000);
});

test("shell exit returns promptly and leaves an intentional background sleeper alive, including workspace close", async (t) => {
  const root = setup(t), ws = new Workspace(root), start = performance.now();
  const result = await ws.run("bash", { command: "sleep 6 & echo $$ $! > pids; echo started", timeout_ms: 2500 });
  const [group, sleeper] = readFileSync(path.join(root, "pids"), "utf8").trim().split(/\s+/).map(Number);
  t.after(() => killGroup(group));
  await ws.close();
  assert.equal(result.isError, false);
  assert.ok(performance.now() - start < 2000);
  assert.match(result.text, /^\[A background process still holds/);
  assert.match(result.text, /started/);
  assert.doesNotThrow(() => process.kill(sleeper, 0));
});

test("background writers keep open pipes after the result until they flood", async (t) => {
  const root = setup(t);
  const command = `${node('setInterval(() => console.log("tick"), 20); setTimeout(() => process.exit(), 10000)')} & echo $$ $! > pids; echo started`;
  const result = await runCommand(command, root);
  const [group, writer] = readFileSync(path.join(root, "pids"), "utf8").trim().split(/\s+/).map(Number);
  t.after(() => killGroup(group));
  assert.match(result.text, /^\[A background process still holds/);
  await delay(300);
  assert.doesNotThrow(() => process.kill(writer, 0));
  assert.equal(MAX_DISCARD_BYTES, 16 * 1024 * 1024);
  assert.equal(DISCARD_WINDOW_MS, 60_000);
  const flood = new PassThrough(), steady = new PassThrough();
  t.after(() => { flood.destroy(); steady.destroy(); });
  keepDraining([flood], 1000, 60_000);
  flood.write(Buffer.alloc(600)); flood.write(Buffer.alloc(500));
  assert.equal(flood.destroyed, true);
  keepDraining([steady], 1000, 100);
  for (let i = 0; i < 4; i++) { steady.write(Buffer.alloc(600)); await delay(120); }
  assert.equal(steady.destroyed, false);
});

test("failed output keeps its first cause and final error after 5000 lines", async (t) => {
  const root = setup(t);
  // A shell writer, not Node: on Linux a Node child writes stdout to the spawn socket asynchronously, so its
  // console.error can overtake queued console.log lines and FINAL_ERROR really is printed mid-stream (seen on CI).
  const result = await runCommand(`echo FIRST_CAUSE; i=1; while [ $i -le 5000 ]; do printf 'line %s%50s\\n' "$i" ''; i=$((i+1)); done; echo FINAL_ERROR >&2; exit 7`, root);
  assert.equal(result.isError, true);
  budget(result.text, true);
  assert.match(result.text, /^\[Output truncated:/);
  assert.match(result.text, /FIRST_CAUSE/);
  assert.match(result.text, /FINAL_ERROR\n\n\[exit 7\]$/);
});

test("successful output keeps the end and respects byte budget for Chinese text", async (t) => {
  const root = setup(t);
  const result = await runCommand(node('for(let i=1;i<=3000;i++)console.log(i+" 中".repeat(100)); console.log("FINAL_SUCCESS")'), root);
  assert.equal(result.isError, undefined);
  budget(result.text);
  assert.match(result.text, /^\[Output truncated:/);
  assert.match(result.text, /FINAL_SUCCESS\n\[exit 0\]$/);
});

test("rolling buffer retains the real ends of multi-megabyte output and long lines", async (t) => {
  const root = setup(t);
  for (const error of [false, true]) {
    const result = await runCommand(node(`process.stdout.write("BEGIN" + "中😀".repeat(500000) + "END\\n"); process.exitCode=${error ? 1 : 0}`), root);
    budget(result.text, error);
    assert.match(result.text, /^\[Output truncated:/);
    assert.match(result.text, /BEGIN/);
    assert.match(result.text, /bytes omitted/);
    assert.match(result.text, /END/);
  }
});

test("stdout and stderr each decode split Unicode characters before merging", async (t) => {
  const root = setup(t);
  const script = 'const b=Buffer.from("中文😀");process.stdout.write(b.subarray(0,1));setTimeout(()=>{process.stderr.write("err\\n");process.stdout.write(b.subarray(1,5));setTimeout(()=>process.stdout.write(b.subarray(5)),20)},20)';
  const result = await runCommand(node(script), root);
  budget(result.text);
  assert.match(result.text, /中文😀/);
  assert.match(result.text, /err/);
});

test("ANSI escapes disappear and carriage-return progress keeps the final frame", async (t) => {
  const root = setup(t);
  writeFileSync(path.join(root, "output"), "\x1b[31mred\x1b[0m\n\x1b]0;title\x07ready\n\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\nfirst\rsecond\rfinal\nCRLF\r\n");
  const result = await runCommand("cat output", root);
  assert.doesNotMatch(result.text, /\x1b|\r|first|second|title/);
  assert.match(result.text, /^\[Folded 2 progress redraws/);
  assert.match(result.text, /red\nready\nlink\nfinal\nCRLF\n\[exit 0\]$/);
});

test("timeout sends SIGTERM first and lets cleanup run", async (t) => {
  const root = setup(t);
  const result = await runCommand("trap 'echo cleaned > cleanup' TERM; echo ready; sleep 10", root, 500);
  assert.equal(result.isError, true);
  assert.match(result.text, /timed out after 500 ms: sent SIGTERM and its process group exited \(a process that started its own group is not tracked/);
  assert.doesNotMatch(result.text, /SIGKILL/);
  assert.equal(readFileSync(path.join(root, "cleanup"), "utf8").trim(), "cleaned");
});

test("a command ignoring SIGTERM receives SIGKILL after three seconds", async (t) => {
  const root = setup(t), start = performance.now();
  const result = await runCommand(`exec ${node('process.on("SIGTERM",()=>{});require("node:fs").writeFileSync("pids",String(process.pid));console.log("ready");setInterval(()=>{},1000)')}`, root, 300);
  const [group] = readFileSync(path.join(root, "pids"), "utf8").trim().split(/\s+/).map(Number);
  t.after(() => killGroup(group));
  const elapsed = performance.now() - start;
  assert.equal(result.isError, true);
  assert.match(result.text, /sent SIGTERM, then SIGKILL 3 seconds later/);
  assert.ok(elapsed >= 3200 && elapsed < 6000, `elapsed ${elapsed} ms`);
});

test("abort stops the whole foreground group and preserves cleanup output", async (t) => {
  const root = setup(t), controller = new AbortController();
  // The foreground child writes "ready" itself. When the shell wrote it before forking `sleep`, an abort could land
  // in between: the later `sleep` never got SIGTERM and the shell defers its trap until the foreground command ends.
  const pending = runCommand("trap 'echo cleanup; exit 0' TERM; sh -c 'echo ready > ready; exec sleep 30'", root, 10_000, controller.signal);
  await until(() => existsSync(path.join(root, "ready")));
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.text, /cleanup/);
  assert.match(result.text, /\[interrupted\]/);
  assert.match(result.text, /sent SIGTERM and its process group exited \(a process that started its own group is not tracked/);
});

test("front/background/monitor children do not inherit service secrets and proxies bypass loopback", async (t) => {
  const root = setup(t);
  const privateNames = ["HEYCLAUDE_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "HEYCLAUDE_START_NONCE", "HEYCLAUDE_SESSION_SECRET"];
  const names = [...privateNames, "http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "no_proxy", "NO_PROXY"];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of saved) value === undefined ? delete process.env[name] : process.env[name] = value; });
  for (const name of names) delete process.env[name];
  assert.equal(commandEnvironment().no_proxy, undefined);
  for (const name of privateNames) process.env[name] = "offline-test-value";
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  process.env.NO_PROXY = "corp.example,LOCALHOST";
  const env = commandEnvironment();
  assert.equal(env.no_proxy, "corp.example,LOCALHOST,127.0.0.1,::1");
  assert.equal(env.NO_PROXY, env.no_proxy);
  for (const name of privateNames) { assert.equal(env[name], undefined); assert.equal(process.env[name], "offline-test-value"); }
  const script = `console.log(${JSON.stringify(privateNames)}.every(n=>process.env[n]===undefined)?"secrets absent":"unexpected inherited variables")`;
  assert.match((await runCommand(node(script), root)).text, /secrets absent/);
  const events: BackgroundEvent[] = [], bg = new BackgroundManager(root, (e) => events.push(e));
  t.after(() => { bg.stopAll(); });
  const task = bg.startBash(node(script));
  bg.startMonitor(node(script), "env check");
  await until(() => events.some(e => e.kind === "task_exit") && events.some(e => e.kind === "monitor_end"));
  assert.match(await bg.output(task.id), /secrets absent/);
  assert.ok(events.some(e => e.kind === "monitor_lines" && e.lines.includes("secrets absent")));
  // Exercise the LSP spawn too, not just the shared environment helper.
  writeFileSync(path.join(root, "a.ts"), "const value = 1;\n");
  writeFileSync(path.join(root, "language-server.mjs"),
    `import fs from 'node:fs'; fs.writeFileSync('env-check', String(${JSON.stringify(privateNames)}.every(n=>process.env[n]===undefined)));\n` +
    `await import(${JSON.stringify(new URL("./fixtures/fake-lsp.mjs", import.meta.url).href)});\n`);
  const lsp = new LspManager({ root, cwd: () => root, rel: (p) => path.relative(root, p), resolve: (p = ".") => path.resolve(root, p) }, {
    findCommand: () => ({ command: process.execPath, args: [path.join(root, "language-server.mjs"), path.join(root, "lsp-log")] }),
  });
  try {
    assert.equal((await lsp.run({ operation: "hover", path: "a.ts", line: 1, character: 1 })).isError, undefined);
    assert.equal(readFileSync(path.join(root, "env-check"), "utf8"), "true");
  } finally { await lsp.close(); }
  process.env.no_proxy = "*";
  assert.equal(commandEnvironment().no_proxy, "*");
});

test("task_output and monitor events preserve UTF-8 split between chunks and pipes", async (t) => {
  const root = setup(t), events: BackgroundEvent[] = [], bg = new BackgroundManager(root, (e) => events.push(e));
  t.after(() => { bg.stopAll(); });
  const script = 'const b=Buffer.from("中文😀\\n");process.stdout.write(b.subarray(0,1));setTimeout(()=>{process.stderr.write("stderr\\n");process.stdout.write(b.subarray(1,5));setTimeout(()=>process.stdout.write(b.subarray(5)),30)},30)';
  const task = bg.startBash(node(script));
  bg.startMonitor(node(script), "unicode");
  await until(() => events.some(e => e.kind === "task_exit") && events.some(e => e.kind === "monitor_end"));
  const output = await bg.output(task.id);
  assert.doesNotMatch(output, /\uFFFD/);
  assert.match(output, /中文😀/);
  const lines = events.flatMap(e => e.kind === "monitor_lines" ? e.lines : []);
  assert.deepEqual(lines, ["中文😀"]);
});

test("monitor flushes a final decoded line without a newline", async (t) => {
  const root = setup(t), events: BackgroundEvent[] = [], bg = new BackgroundManager(root, (e) => events.push(e));
  t.after(() => { bg.stopAll(); });
  bg.startMonitor(node('const b=Buffer.from("尾行😀");process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),20)'), "no newline");
  await until(() => events.some(e => e.kind === "monitor_end"));
  assert.deepEqual(events.flatMap(e => e.kind === "monitor_lines" ? e.lines : []), ["尾行😀"]);
});

test("executor task_output preserves the real Chinese tail within both budgets", async (t) => {
  const root = setup(t), events: BackgroundEvent[] = [], bg = new BackgroundManager(root, (e) => events.push(e));
  const ws = new Workspace(root);
  ws.background = bg;
  t.after(async () => { bg.stopAll(); await ws.close(); });
  const task = bg.startBash("true");
  await until(() => events.some(e => e.kind === "task_exit"));
  writeFileSync(task.outputFile, "中文😀".repeat(25_000) + "\nFINAL_TAIL_MARKER");
  for (const tailLines of [undefined, 2]) {
    const direct = await bg.output(task.id, tailLines);
    const result = await ws.run("task_output", { id: task.id, tail_lines: tailLines });
    assert.equal(result.isError, undefined);
    budget(result.text);
    assert.equal(result.text, direct, "the final executor guard must not truncate this result again");
    // Only the file's end is read, so the note counts bytes (characters only when the whole file was read).
    assert.match(result.text, /^\[Earlier output truncated: (\d+ characters \/ )?\d+ UTF-8 bytes omitted\./);
    assert.match(result.text, /bash head\/tail\/cut/);
    assert.ok(result.text.includes(task.outputFile), "the continuation hint names the output file");
    assert.match(result.text, /FINAL_TAIL_MARKER$/);
  }
});
