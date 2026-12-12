import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { parseLoginEnvironment, loadLoginEnvironment, initializeCommandEnvironment, startCommandEnvironment, commandEnvironmentReady, LOGIN_ENV_EXIT_GRACE_MS } from "../src/main/login-environment";
import { commandEnvironment, setCommandEnvironment } from "../../src/client/command-environment";
import { runCommand } from "../../src/client/shell";
import { BackgroundManager, type BackgroundEvent } from "../../src/client/background";
import { installedCommand, LspManager } from "../../src/client/lsp";

function fixture(t: TestContext, script: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-login-env-")));
  const shell = path.join(root, "login-shell");
  fs.writeFileSync(shell, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  const logs: string[] = [];
  const env = { SHELL: shell, PATH: "/usr/bin:/bin", HOME: root };
  t.after(() => { setCommandEnvironment(undefined); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, shell, env, logs, log: (message: string) => logs.push(message) };
}

test("login environment parser ignores banners and preserves newlines, equals and Unicode", () => {
  const output = Buffer.from("banner\n\0random:start\0PATH=/tools/bin\0MULTI=first\n第二行=a=b\0EMPTY=\0\0random:end\0after\n");
  const parsed = parseLoginEnvironment(output, "random");
  assert.deepEqual({ ...parsed }, { PATH: "/tools/bin", MULTI: "first\n第二行=a=b", EMPTY: "" });
  assert.equal(parseLoginEnvironment(output, "different"), undefined);
});

test("login environment parser rejects incomplete, empty and malformed frames", () => {
  for (const content of ["PATH=x", "", "=bad\0", "PATH=x\0bad\0"]) {
    assert.equal(parseLoginEnvironment(Buffer.from(`\0test:start\0${content}\0test:end\0`), "test"), undefined);
  }
  assert.equal(parseLoginEnvironment(Buffer.from("\0test:start\0PATH=x\0"), "test"), undefined);
});

test("login environment uses -ilc once, strips startup hooks and keeps stdout out of logs", async (t) => {
  const f = fixture(t, "test \"$1\" = '-ilc' || exit 7\nprintf 'startup banner\\n'\nprintf 'startup stderr\\n' >&2\nexport CAPTURED_TOOL_ENV=present\nexport BASH_ENV=/unused ENV=/unused\nexec /bin/sh -c \"$2\"");
  const env = await loadLoginEnvironment(f);
  assert.equal(env.CAPTURED_TOOL_ENV, "present");
  assert.equal(env.BASH_ENV, undefined);
  assert.equal(env.ENV, undefined);
  assert.deepEqual(f.logs, []);
});

test("login environment timeout returns the original environment promptly and logs only a reason", async (t) => {
  const f = fixture(t, "printf 'do not log this text\\n' >&2\nexec /bin/sleep 30");
  const start = Date.now();
  assert.deepEqual(await loadLoginEnvironment({ ...f, timeoutMs: 75 }), f.env);
  assert.ok(Date.now() - start < 2000);
  assert.deepEqual(f.logs, ["登录 shell 环境读取超时，沿用应用启动环境。"]);
});

for (const [name, script] of [
  ["missing frame", "printf 'not an environment'"],
  ["nonzero exit", "exit 4"],
  ["stdout limit", "printf '%200s' x"],
  ["stderr limit", "printf '%200s' x >&2"],
]) {
  test(`login environment falls back after ${name}`, async (t) => {
    const f = fixture(t, script);
    assert.deepEqual(await loadLoginEnvironment({ ...f, maxBytes: 100 }), f.env);
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0], /沿用应用启动环境/);
  });
}

test("login environment missing executable falls back without logging the path", async (t) => {
  const f = fixture(t, "exit 0");
  const env = { ...f.env, SHELL: path.join(f.root, "missing") };
  assert.deepEqual(await loadLoginEnvironment({ env, log: f.log }), env);
  assert.deepEqual(f.logs, ["登录 shell 环境读取失败，沿用应用启动环境。"]);
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The fixture's own background process, stopped after the test by the pid it recorded (never by name). */
async function pidFrom(t: TestContext, file: string): Promise<number> {
  for (let i = 0; i < 200 && !fs.existsSync(file); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const pid = Number(fs.readFileSync(file, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0, "fixture recorded its pid");
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
  return pid;
}
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 200 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  return !alive(pid);
}

test("login environment is adopted at exit when a startup job keeps the pipes open, and the job is ended", async (t) => {
  // Issue #23: `close` never comes while the job holds stdout and stderr; waiting for it used to discard the result.
  const f = fixture(t, "/bin/sh -c 'echo $$ > \"$HOME/holder.pid\"; exec /bin/sleep 30' &\nuntil [ -s \"$HOME/holder.pid\" ]; do /bin/sleep 0.02; done\nexport CAPTURED_TOOL_ENV=present\nexec /bin/sh -c \"$2\"");
  const pidFile = path.join(f.root, "holder.pid");
  const start = Date.now();
  const env = await loadLoginEnvironment({ ...f, timeoutMs: 60_000 });
  // Far below the 60 s timeout even on a loaded machine (a full parallel run took about 4 s).
  assert.ok(Date.now() - start < 20_000, "did not wait for the timeout");
  assert.equal(env.CAPTURED_TOOL_ENV, "present");
  assert.deepEqual(f.logs, []);
  assert.ok(await gone(await pidFrom(t, pidFile)), "the job holding the pipes is ended with the probe group");
});

test("login environment keeps background jobs that do not hold its pipes", async (t) => {
  const f = fixture(t, "/bin/sh -c 'echo $$ > \"$HOME/quiet.pid\"; exec /bin/sleep 30' >/dev/null 2>&1 &\nuntil [ -s \"$HOME/quiet.pid\" ]; do /bin/sleep 0.02; done\nexport CAPTURED_TOOL_ENV=present\nexec /bin/sh -c \"$2\"");
  const pidFile = path.join(f.root, "quiet.pid");
  const env = await loadLoginEnvironment({ ...f, timeoutMs: 60_000 });
  assert.equal(env.CAPTURED_TOOL_ENV, "present");
  const pid = await pidFrom(t, pidFile);
  await new Promise((resolve) => setTimeout(resolve, LOGIN_ENV_EXIT_GRACE_MS + 300));
  assert.ok(alive(pid), "a job with its own output is the user's, not a pipe holder");
});

test("login environment falls back at once after a failed exit even when a job keeps the pipes open", async (t) => {
  const f = fixture(t, "/bin/sh -c 'echo $$ > \"$HOME/holder.pid\"; exec /bin/sleep 30' &\nuntil [ -s \"$HOME/holder.pid\" ]; do /bin/sleep 0.02; done\nexit 3");
  const pidFile = path.join(f.root, "holder.pid");
  const start = Date.now();
  assert.deepEqual(await loadLoginEnvironment({ ...f, timeoutMs: 60_000 }), f.env);
  // Far below the 60 s timeout even on a loaded machine (a full parallel run took about 4 s).
  assert.ok(Date.now() - start < 20_000, "did not wait for the timeout");
  assert.deepEqual(f.logs, ["登录 shell 环境读取失败，沿用应用启动环境。"]);
  assert.ok(await gone(await pidFrom(t, pidFile)));
});

test("startCommandEnvironment returns at once; commandEnvironmentReady resolves after the environment is installed", async (t) => {
  const f = fixture(t, "/bin/sleep 1\nexport CAPTURED_TOOL_ENV=present\nexec /bin/sh -c \"$2\"");
  const start = Date.now();
  const loading = startCommandEnvironment(true, f);
  assert.ok(Date.now() - start < 500, "starting does not wait for the 1 s shell");
  assert.equal(commandEnvironment().CAPTURED_TOOL_ENV, undefined);
  let settled = false;
  void commandEnvironmentReady().then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, "sessions keep waiting while the shell runs");
  await commandEnvironmentReady();
  assert.equal(commandEnvironment().CAPTURED_TOOL_ENV, "present");
  await loading;
  assert.deepEqual(f.logs, []);
});

test("startCommandEnvironment reports a fallback through the given log only", async (t) => {
  const f = fixture(t, "printf 'secret-looking startup text\\n' >&2\nexit 9");
  await startCommandEnvironment(true, f);
  await commandEnvironmentReady();
  assert.deepEqual(f.logs, ["登录 shell 环境读取失败，沿用应用启动环境。"]);
  assert.equal(commandEnvironment().CAPTURED_TOOL_ENV, undefined);
});

test("development leaves process environment unchanged; explicit override enables shell loading", async (t) => {
  const f = fixture(t, "export CAPTURED_TOOL_ENV=present\nexec /bin/sh -c \"$2\"");
  const before = commandEnvironment();
  await initializeCommandEnvironment(false, f);
  assert.deepEqual(commandEnvironment(), before);
  await initializeCommandEnvironment(false, { ...f, env: { ...f.env, HEYCLAUDE_LOAD_SHELL_ENV: "1" } });
  assert.equal(commandEnvironment().CAPTURED_TOOL_ENV, "present");
  assert.equal(process.env.CAPTURED_TOOL_ENV, before.CAPTURED_TOOL_ENV);
});

test("packaged environment reaches foreground, background, monitor and LSP with service secrets removed", async (t) => {
  const f = fixture(t, "export SHELL=/bin/sh CAPTURED_TOOL_ENV=present\nexport ANTHROPIC_API_KEY=offline-fixture HEYCLAUDE_SESSION_SECRET=offline-fixture\nexec /bin/sh -c \"$2\"");
  await initializeCommandEnvironment(true, f);
  const env = commandEnvironment();
  assert.equal(env.CAPTURED_TOOL_ENV, "present");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.HEYCLAUDE_SESSION_SECRET, undefined);
  const condition = 'process.env.CAPTURED_TOOL_ENV === "present" && process.env.ANTHROPIC_API_KEY === undefined && process.env.HEYCLAUDE_SESSION_SECRET === undefined';
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const command = `${quote(process.execPath)} -e ${quote(`console.log(${condition} ? 'inherited safely' : 'wrong environment')`)}`;
  assert.match((await runCommand(command, f.root)).text, /inherited safely/);
  const events: BackgroundEvent[] = [];
  const background = new BackgroundManager(f.root, (event) => events.push(event));
  t.after(() => { background.stopAll(); });
  const task = background.startBash(command);
  background.startMonitor(command, "login environment");
  const deadline = Date.now() + 5000;
  while (!events.some((event) => event.kind === "task_exit") || !events.some((event) => event.kind === "monitor_end")) {
    assert.ok(Date.now() < deadline, "background tasks finish");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.match(await background.output(task.id), /inherited safely/);
  assert.ok(events.some((event) => event.kind === "monitor_lines" && event.lines.includes("inherited safely")));

  fs.writeFileSync(path.join(f.root, "a.ts"), "const value = 1;\n");
  const lspScript = path.join(f.root, "language-server.mjs");
  const lspFixture = new URL("../../test/fixtures/fake-lsp.mjs", import.meta.url).href;
  fs.writeFileSync(lspScript, `import fs from 'node:fs'; fs.writeFileSync('env-check', String(${condition})); await import(${JSON.stringify(lspFixture)});`);
  const manager = new LspManager({ root: f.root, cwd: () => f.root, rel: (p) => path.relative(f.root, p), resolve: (p = ".") => path.resolve(f.root, p) }, {
    findCommand: () => ({ command: process.execPath, args: [lspScript, path.join(f.root, "lsp-log")] }),
  });
  try {
    assert.equal((await manager.run({ operation: "hover", path: "a.ts", line: 1, character: 1 })).isError, undefined);
    assert.equal(fs.readFileSync(path.join(f.root, "env-check"), "utf8"), "true");
  } finally { await manager.close(); }
});

test("LSP executable discovery uses the installed environment PATH outside the workspace", (t) => {
  const f = fixture(t, "exit 0");
  const workspace = path.join(f.root, "project");
  const bin = path.join(f.root, "global-bin");
  fs.mkdirSync(workspace); fs.mkdirSync(bin);
  const executable = path.join(bin, "pylsp");
  fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  setCommandEnvironment({ ...f.env, PATH: bin });
  assert.equal(installedCommand("python", workspace, workspace)?.command, executable);
});
