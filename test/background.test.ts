import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackgroundManager, type BackgroundEvent } from "../src/client/background.js";
import { Workspace } from "../src/client/tools.js";
import { MONITOR_MAX_MS } from "../src/limits.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-bg-"));
  const events: BackgroundEvent[] = [];
  const mgr = new BackgroundManager(root, (e) => events.push(e));
  return { root, events, mgr };
}
async function until(cond: () => boolean, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await sleep(20); }
}

test("background bash reports its exit with the output tail", async () => {
  const { events, mgr } = setup();
  const t = mgr.startBash("echo hi; sleep 0.1; echo bye >&2; exit 3");
  assert.equal(t.status, "running");
  await until(() => events.length > 0);
  const e = events[0];
  assert.equal(e.kind, "task_exit");
  if (e.kind === "task_exit") { assert.equal(e.code, 3); assert.match(e.tail, /hi\nbye/); }
  assert.match(await mgr.output(t.id), /exit 3[\s\S]*hi/);
});

test("monitor batches lines and reports the end", async () => {
  const { events, mgr } = setup();
  mgr.startMonitor("for i in 1 2 3; do echo line$i; done; sleep 0.4; echo late", "test monitor");
  await until(() => events.some((e) => e.kind === "monitor_end"));
  const batches = events.filter((e) => e.kind === "monitor_lines").map((e) => (e as any).lines);
  assert.deepEqual(batches[0], ["line1", "line2", "line3"], "lines within 200ms arrive together");
  assert.deepEqual(batches.at(-1), ["late"]);
  const end = events.at(-1) as any;
  assert.equal(end.reason, "exit");
  assert.equal(end.code, 0);
});

test("a monitor may watch for up to 6 hours; a longer timeout is cut to 6 hours", async (t) => {
  // 30 minutes made Claude re-arm a monitor every half hour on long jobs, each round an automatic turn of its own.
  assert.equal(MONITOR_MAX_MS, 6 * 60 * 60_000);
  const { events, mgr } = setup();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    mgr.startMonitor("sleep 41.317", "long job", MONITOR_MAX_MS + 60 * 60_000);
    t.mock.timers.tick(MONITOR_MAX_MS - 1);
    assert.ok(!events.some((e) => e.kind === "monitor_end"), "still watching just before 6 hours");
    t.mock.timers.tick(1);
  } finally { t.mock.timers.reset(); }
  await until(() => events.some((e) => e.kind === "monitor_end"));
  assert.equal((events.find((e) => e.kind === "monitor_end") as any).reason, "timeout");
});

test("stopping kills the whole process group and sends no exit event", async () => {
  const { events, mgr } = setup();
  // Unusual durations so the check below can't match anything else; the [9] keeps pgrep from matching its own shell.
  const t = mgr.startBash("sleep 37.129 & sleep 38.129; echo done");
  await sleep(300);
  assert.notEqual(execSync(`pgrep -f "sleep 3[78]\\.12[9]" || true`).toString().trim(), "", "children are running before stop");
  assert.match(mgr.stop(t.id), /Stopped/);
  await sleep(500);
  assert.equal(execSync(`pgrep -f "sleep 3[78]\\.12[9]" || true`).toString().trim(), "", "no children left behind");
  assert.equal(events.length, 0);
  assert.equal(mgr.list()[0].status, "stopped");
});

test("a flooding monitor is stopped", async () => {
  const { events, mgr } = setup();
  mgr.startMonitor("yes line | head -5000; sleep 5", "flood");
  await until(() => events.some((e) => e.kind === "monitor_end"));
  assert.equal((events.at(-1) as any).reason, "flood");
  const reported = events.flatMap((e) => e.kind === "monitor_lines" ? e.lines : []);
  assert.ok(reported.length <= 200, `at most a window's worth of lines is reported (${reported.length})`);
});

test("workspace routes background tools and refuses them without a manager", async () => {
  const { root, mgr } = setup();
  const plain = new Workspace(root);
  const r = await plain.run("bash", { command: "echo x", run_in_background: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /foreground/);
  const ws = new Workspace(root);
  ws.background = mgr;
  const started = await ws.run("bash", { command: "echo from-bg", run_in_background: true });
  assert.match(started.text, /Started in the background as bg1/);
  const monitor = await ws.run("monitor", { command: "echo line", description: "test monitor" });
  for (const result of [started, monitor]) {
    assert.match(result.text, /Continue any work that does not depend on this result, then end your turn. Its event will wake you to continue/);
  }
  await sleep(300);
  assert.match((await ws.run("task_output", { id: "bg1" })).text, /from-bg/);
});

test("issue #72 E: dispose waits for the stopped tasks and SIGKILLs one that ignores SIGTERM", { skip: process.platform === "win32" }, async () => {
  const { mgr } = setup();
  mgr.startBash("trap '' TERM; sleep 41.731; echo done");
  await sleep(300);
  assert.notEqual(execSync(`pgrep -f "sleep 41\\.73[1]" || true`).toString().trim(), "", "running before dispose");
  const started = Date.now();
  await mgr.dispose();
  assert.ok(Date.now() - started >= 2000, "the grace was waited for");
  await sleep(100);
  assert.equal(execSync(`pgrep -f "sleep 41\\.73[1]" || true`).toString().trim(), "", "nothing left once dispose has resolved");
});

test("issue #72 E: on exit, background groups still running are killed synchronously", { skip: process.platform === "win32" }, async () => {
  const { killBackgroundNow } = await import("../src/client/background.js");
  const { mgr } = setup();
  mgr.startBash("trap '' TERM; sleep 42.731");
  await sleep(300);
  killBackgroundNow();
  await sleep(300);
  assert.equal(execSync(`pgrep -f "sleep 42\\.73[1]" || true`).toString().trim(), "");
  await mgr.dispose();
});

test("issue #72 E: a task whose spawn throws is not left running", async () => {
  const { mgr } = setup();
  assert.throws(() => mgr.startBash("echo \0"));
  assert.throws(() => mgr.startMonitor("echo \0", "bad"));
  assert.equal(mgr.running(), 0);
  assert.deepEqual(mgr.list(), []);
  await mgr.dispose();
});

test("issue #72 E: a later launch sweeps output folders whose owning process is gone, and only those", async () => {
  const { sweepStaleTaskDirs } = await import("../src/client/background.js");
  const { mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync } = await import("node:fs");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hc-sweep-"));
  try {
    const dead = new BackgroundManager(tmp, () => {}, () => {}, { tmpDir: tmp });
    const live = new BackgroundManager(tmp, () => {}, () => {}, { tmpDir: tmp });
    // Pretend the first one belonged to a process that has exited.
    writeFileSync(path.join(dead.outputDir, "owner.json"), JSON.stringify({ pid: 999_999 }));
    const old = path.join(tmp, "heyclaude-tasks-OLDxyz");
    mkdirSync(old); // an older version's folder: no owner file, never swept
    const other = path.join(tmp, "heyclaude-tasks-notOurs-1"); // does not match the name pattern
    mkdirSync(other); writeFileSync(path.join(other, "owner.json"), JSON.stringify({ pid: 999_999 }));
    symlinkSync(dead.outputDir, path.join(tmp, "heyclaude-tasks-LINKab"));
    const removed = await sweepStaleTaskDirs(tmp, (pid) => pid !== 999_999);
    assert.equal(removed, 1);
    assert.equal(existsSync(dead.outputDir), false);
    assert.equal(existsSync(live.outputDir), true, "this process's own folder stays");
    assert.equal(existsSync(old), true);
    assert.equal(existsSync(other), true);
    await live.dispose();
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
