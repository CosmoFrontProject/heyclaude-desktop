// Issue #19: process groups left by a crashed launch are stopped at the next one, after checking pid and start time.
// Every process signalled here is one this test started; cleanup goes by those pids only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectProcesses, ProcessRegistry, setProcessRegistry } from "../src/client/process-registry.js";
import { BackgroundManager } from "../src/client/background.js";
import { runCommand } from "../src/client/shell.js";

const unix = process.platform !== "win32";
const write = (file: string, data: string) => writeFileSync(file, data, { mode: 0o600 });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
async function until(what: string, cond: () => boolean | Promise<boolean>, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await cond()) return; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`timed out: ${what}`);
}

test("a launch after a crash stops only the groups it can prove are the ones it started", { skip: !unix }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyclaude-procs-"));
  const file = path.join(dir, "processes.json");
  const mine: Array<{ child: ChildProcess; detached: boolean }> = [];
  const start = (script: string, detached = true) => { const c = spawn("/bin/sh", ["-c", script], { detached, stdio: ["pipe", "pipe", "ignore"] }); mine.push({ child: c, detached }); return c; };
  const leftovers: number[] = [];
  try {
    // 1. Recorded by the crashed launch: a running background command, and one that ignores SIGTERM.
    const crashed = new ProcessRegistry({ file, write });
    const running = start("sleep 30; :");
    const stubborn = start("trap '' TERM; sleep 30; :");
    const finished = start("sleep 30; :");
    crashed.track(running.pid, "background");
    crashed.track(stubborn.pid, "lsp");
    const done = crashed.track(finished.pid, "command");
    await until("recorded", () => crashed.tracked.length === 3);
    done(); // this one's leader exited normally: it leaves the list
    assert.deepEqual(crashed.tracked.map((r) => r.pid).sort(), [running.pid, stubborn.pid].sort());
    assert.equal(statSync(file).mode & 0o777, 0o600);

    // 2. Records that must not be acted on, added the way a stale or reused entry would look.
    const reused = start("sleep 30; :"); // live, leads its group, but started at another time than recorded
    const notLeader = start("exec sleep 30", false); // one process, in this test runner's group
    const leftover = start("sleep 30 >/dev/null 2>&1 & echo $!; read _"); // `cmd &`: its shell exits, the sleep stays
    const sleeper = Number(await new Promise<string>((r) => leftover.stdout!.once("data", (d) => r(String(d)))));
    leftovers.push(sleeper);
    const info = await inspectProcesses([notLeader.pid!, leftover.pid!]);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.groups.push(
      { pid: reused.pid, kind: "background", started: "Thu Jan  1 00:00:00 1970" },
      { pid: notLeader.pid, kind: "background", started: info.get(notLeader.pid!)!.started },
      { pid: leftover.pid, kind: "command", started: info.get(leftover.pid!)!.started },
    );
    write(file, JSON.stringify(saved));
    leftover.stdin!.end();
    await until("the shell that left a background job exited", () => leftover.exitCode !== null);
    assert.ok(alive(sleeper), "the background job is still there");

    // 3. The next launch.
    const next = new ProcessRegistry({ file, write, graceMs: 300 });
    const result = await next.reapPrevious();
    assert.deepEqual(result, { stopped: 2, skipped: 3 });
    await until("the recorded groups stopped", () => running.exitCode !== null || running.signalCode !== null);
    await until("SIGKILL after the grace", () => stubborn.signalCode !== null || stubborn.exitCode !== null);
    for (const c of [reused, notLeader]) assert.equal(c.exitCode ?? c.signalCode, null, "not ours to stop");
    assert.ok(alive(sleeper), "what `cmd &` left behind stays");
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(after.groups, []);
    assert.equal(after.owner.pid, process.pid);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    // Only what this test started: its own detached groups by group, the one in the runner's group by pid.
    for (const { child, detached } of mine) { try { process.kill(detached ? -child.pid! : child.pid!, "SIGKILL"); } catch { /* gone */ } }
    for (const pid of leftovers) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a list written by a launch that is still running is left alone", { skip: !unix }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyclaude-procs-"));
  const file = path.join(dir, "processes.json");
  const owner = spawn("/bin/sh", ["-c", "sleep 30; :"], { detached: true, stdio: "ignore" });
  const group = spawn("/bin/sh", ["-c", "sleep 30; :"], { detached: true, stdio: "ignore" });
  try {
    const info = await inspectProcesses([owner.pid!, group.pid!]);
    write(file, JSON.stringify({ version: 1, owner: { pid: owner.pid, started: info.get(owner.pid!)!.started },
      groups: [{ pid: group.pid, kind: "background", started: info.get(group.pid!)!.started }] }));
    const signals: number[] = [];
    const result = await new ProcessRegistry({ file, write, graceMs: 50, kill: (pid) => signals.push(pid) }).reapPrevious();
    assert.deepEqual(signals, []);
    assert.equal(result.stopped, 0);
  } finally {
    for (const c of [owner, group]) { try { process.kill(-c.pid!, "SIGKILL"); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("background tasks and running commands are listed while their shells run", { skip: !unix }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyclaude-procs-"));
  const registry = new ProcessRegistry({ file: path.join(dir, "processes.json"), write });
  setProcessRegistry(registry);
  const bg = new BackgroundManager(dir, () => {});
  try {
    const task = bg.startBash("sleep 30");
    await until("background task listed", () => registry.tracked.some((r) => r.kind === "background"));
    const abort = new AbortController();
    const command = runCommand("sleep 30", dir, 60_000, abort.signal);
    await until("command listed", () => registry.tracked.some((r) => r.kind === "command"));
    abort.abort();
    await command;
    bg.stop(task.id);
    await until("both gone from the list", () => registry.tracked.length === 0);
  } finally {
    setProcessRegistry(undefined);
    await bg.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
