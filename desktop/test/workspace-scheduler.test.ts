import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assertWorkspaceAllowed } from "../../src/client/workspace-safety";
import { Scheduler } from "../src/main/scheduler";
import type { ScheduledTask } from "../src/shared/types";

function fixture(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "hc-workspace-schedule-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = path.join(directory, "home");
  const userData = path.join(directory, "state", "desktop");
  const project = path.join(home, "project");
  for (const folder of [home, userData, project]) mkdirSync(folder, { recursive: true });
  const file = path.join(userData, "schedules.json");
  return { directory, home, userData, project, file };
}

test("a restored broad workspace is visible before it runs and its due run fails with the reason", async (t) => {
  const { home, userData, file } = fixture(t);
  const task: ScheduledTask = {
    id: "old-broad", title: "已有任务", prompt: "检查项目", workspace: home,
    schedule: { type: "once", at: 2000 }, mode: "auto", enabled: true, createdAt: 1000, nextRunAt: 2000,
  };
  writeFileSync(file, JSON.stringify({ tasks: [task] }));
  let now = 1000;
  let starts = 0;
  const changes: ScheduledTask[][] = [];
  const scheduler = new Scheduler({
    file, now: () => now,
    validateWorkspace: (workspace) => assertWorkspaceAllowed(workspace, { home, userData }),
    start: async () => { starts++; return "unexpected"; }, isRunning: () => false,
    onChange: (tasks) => changes.push(tasks),
  });
  assert.match(scheduler.list()[0].workspaceError!, /范围过宽/);
  await scheduler.tick();
  assert.equal(starts, 0);
  assert.equal(scheduler.list()[0].lastStatus, undefined);
  now = 2000;
  await scheduler.tick();
  const failed = scheduler.list()[0];
  assert.equal(starts, 0, "rejected before the session or connection starts");
  assert.equal(failed.lastStatus, "error");
  assert.equal(failed.lastRunAt, 2000);
  assert.match(failed.lastNote!, /没能启动.*范围过宽/);
  assert.equal(failed.enabled, false);
  assert.equal(failed.lastSessionId, undefined);
  assert.ok(changes.some((tasks) => tasks[0].lastStatus === "error" && /配置目录/.test(tasks[0].lastNote!)));
  const persisted = JSON.parse(readFileSync(file, "utf8")).tasks[0];
  assert.equal(persisted.lastStatus, "error");
  assert.equal(persisted.lastNote, failed.lastNote);
});

test("manual scheduled runs cannot open application data even with broad workspaces enabled", async (t) => {
  const { home, userData, file } = fixture(t);
  let starts = 0;
  const scheduler = new Scheduler({
    file, now: () => 1000,
    validateWorkspace: (workspace) => assertWorkspaceAllowed(workspace, { home, userData, allowBroadWorkspace: true }),
    start: async () => { starts++; return "unexpected"; }, isRunning: () => false, onChange() {},
  });
  for (const workspace of [path.dirname(userData), userData, path.join(userData, "sessions")]) {
    const task = scheduler.save({ title: "配置保护", prompt: "检查项目", workspace, mode: "auto", enabled: true, schedule: { type: "once", at: 2000 } });
    await scheduler.runNow(task.id);
    const failed = scheduler.list().find((entry) => entry.id === task.id)!;
    assert.equal(failed.lastStatus, "error");
    assert.match(failed.lastNote!, /应用数据目录/);
    assert.match(failed.workspaceError!, /不能开放/);
  }
  assert.equal(starts, 0);
});

test("scheduled runs recheck the current setting and ordinary projects still launch", async (t) => {
  const { directory, home, userData, project, file } = fixture(t);
  // Only the broad check can be relaxed: move the fixture's configuration outside its home first.
  const config = path.join(directory, "cli-config");
  mkdirSync(config);
  mkdirSync(path.join(home, ".config"));
  symlinkSync(config, path.join(home, ".config", "heyclaude"));
  let allowBroadWorkspace = false;
  const started: string[] = [];
  const scheduler = new Scheduler({
    file, now: () => 1000,
    validateWorkspace: (workspace) => assertWorkspaceAllowed(workspace, { home, userData, allowBroadWorkspace }),
    start: async (task) => { started.push(task.workspace); return `run-${started.length}`; }, isRunning: () => false, onChange() {},
  });
  const make = (workspace: string) => scheduler.save({ title: "检查", prompt: "检查项目", workspace, mode: "auto", enabled: true, schedule: { type: "once", at: 2000 } });
  const normal = make(project);
  await scheduler.runNow(normal.id);
  assert.deepEqual(started, [project]);
  const broad = make(home);
  await scheduler.runNow(broad.id);
  assert.equal(scheduler.list().find((entry) => entry.id === broad.id)!.lastStatus, "error");
  allowBroadWorkspace = true;
  assert.equal(scheduler.list().find((entry) => entry.id === broad.id)!.workspaceError, undefined);
  await scheduler.runNow(broad.id);
  assert.deepEqual(started, [project, home]);
  allowBroadWorkspace = false;
  await scheduler.runNow(broad.id);
  assert.deepEqual(started, [project, home]);
});
