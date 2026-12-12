import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Scheduler } from "../src/main/scheduler";
import { prepareScheduleMutation, taskSummary, workspaceTasks } from "../src/main/schedule-tools";
import type { TaskDraft } from "../src/shared/types";

function fixture(t: TestContext) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-schedule-tools-")));
  const workspace = path.join(directory, "project");
  const other = path.join(directory, "other-project");
  mkdirSync(workspace); mkdirSync(other);
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(directory, "schedules.json");
  const now = { value: new Date(2026, 10, 12, 8, 0, 0).getTime() };
  let changes = 0;
  const scheduler = new Scheduler({
    file, now: () => now.value, start: async () => "session", isRunning: () => false,
    onChange: () => { changes++; },
  });
  const draft: TaskDraft = { title: "检查依赖", prompt: "检查依赖更新并报告", workspace, schedule: { type: "cron", expr: "0 9 * * *" }, mode: "auto", enabled: true };
  return { scheduler, workspace, other, directory, file, now, draft, changes: () => changes };
}

const input = { title: " 检查依赖 ", prompt: " 检查依赖更新并报告 ", schedule: { cron: "0 9 * * *" } };

test("preparing a creation validates and previews without persisting or launching it", (t) => {
  const f = fixture(t);
  const prepared = prepareScheduleMutation(f.scheduler, "schedule_task", input, f.workspace, "acceptEdits", "session-server");
  assert.equal(prepared.approval.action, "create");
  assert.equal(prepared.approval.before, undefined);
  assert.equal(prepared.approval.after?.title, "检查依赖");
  assert.equal(prepared.approval.after?.prompt, "检查依赖更新并报告");
  assert.equal(prepared.approval.after?.workspace, f.workspace);
  assert.equal(prepared.approval.after?.mode, "acceptEdits");
  assert.equal(prepared.approval.after?.nextRunAt, new Date(2026, 10, 12, 9, 0, 0).getTime());
  assert.deepEqual(f.scheduler.list(), []);
  assert.equal(f.changes(), 0);
  assert.equal(existsSync(f.file), false);
  const result = prepared.execute();
  assert.equal(f.scheduler.list().length, 1);
  assert.equal(f.scheduler.list()[0].connectionId, "session-server");
  assert.deepEqual(result, taskSummary(f.scheduler.list()[0]));
  assert.equal(JSON.parse(readFileSync(f.file, "utf8")).tasks[0].workspace, f.workspace);
  assert.equal(f.changes(), 1);
  assert.equal(prepareScheduleMutation(f.scheduler, "schedule_task", input, f.workspace, "plan").approval.after?.mode, "ask");
});

test("update and delete execute only the previewed configuration and preserve runtime reports", (t) => {
  const f = fixture(t);
  const task = f.scheduler.save(f.draft, "user", "panel-server");
  const update = prepareScheduleMutation(f.scheduler, "update_scheduled_task", { id: task.id, prompt: "只报告安全更新", mode: "ask" }, f.workspace, "auto", "other-server");
  assert.equal(update.approval.before?.prompt, task.prompt);
  assert.equal(update.approval.after?.prompt, "只报告安全更新");
  assert.equal(f.scheduler.list()[0].prompt, task.prompt);
  f.scheduler.report(task.id, "success", "完成", "last-session");
  update.execute();
  const changed = f.scheduler.list()[0];
  assert.equal(changed.id, task.id);
  assert.equal(changed.connectionId, "panel-server");
  assert.equal(changed.createdAt, task.createdAt);
  assert.equal(changed.prompt, "只报告安全更新");
  assert.equal(changed.mode, "ask");
  assert.equal(changed.lastStatus, "success");
  assert.equal(changed.lastSessionId, "last-session");
  const removal = prepareScheduleMutation(f.scheduler, "delete_scheduled_task", { id: task.id }, f.workspace, "auto");
  assert.equal(removal.approval.action, "delete");
  assert.equal(removal.approval.before?.prompt, "只报告安全更新");
  assert.equal(f.scheduler.list().length, 1);
  assert.deepEqual(removal.execute(), { id: task.id, deleted: true });
  assert.deepEqual(f.scheduler.list(), []);
});

test("pausing previews no next run and leaves the task untouched until execution", (t) => {
  const f = fixture(t);
  const task = f.scheduler.save(f.draft);
  const pause = prepareScheduleMutation(f.scheduler, "update_scheduled_task", { id: task.id, enabled: false }, f.workspace, "auto");
  assert.equal(pause.approval.after?.enabled, false);
  assert.equal(pause.approval.after?.nextRunAt, undefined);
  assert.equal(f.scheduler.list()[0].enabled, true);
  pause.execute();
  assert.equal(f.scheduler.list()[0].enabled, false);
  assert.equal(f.scheduler.list()[0].nextRunAt, undefined);
});

test("an edited or deleted task cannot be changed through a stale approval", (t) => {
  const f = fixture(t);
  for (const name of ["update_scheduled_task", "delete_scheduled_task"] as const) {
    const task = f.scheduler.save(f.draft);
    const args = name === "update_scheduled_task" ? { id: task.id, enabled: false } : { id: task.id };
    const stale = prepareScheduleMutation(f.scheduler, name, args, f.workspace, "auto");
    f.scheduler.save({ ...task, prompt: "用户已修改的任务" });
    assert.throws(() => stale.execute(), /等待确认时被修改/);
    assert.equal(f.scheduler.list().find((entry) => entry.id === task.id)?.prompt, "用户已修改的任务");
    const removed = prepareScheduleMutation(f.scheduler, name, args, f.workspace, "auto");
    f.scheduler.delete(task.id);
    assert.throws(() => removed.execute(), /找不到这个任务/);
    assert.equal(f.scheduler.list().some((entry) => entry.id === task.id), false);
  }
});

test("workspace filtering resolves stored symlinks and rejects access outside the current workspace", (t) => {
  const f = fixture(t);
  const alias = path.join(f.directory, "project-link");
  symlinkSync(f.workspace, alias, "dir");
  const own = f.scheduler.save({ ...f.draft, workspace: alias });
  const foreign = f.scheduler.save({ ...f.draft, workspace: f.other });
  assert.deepEqual(workspaceTasks(f.scheduler, f.workspace).map((task) => task.id), [own.id]);
  assert.deepEqual(workspaceTasks(f.scheduler, f.other).map((task) => task.id), [foreign.id]);
  for (const name of ["update_scheduled_task", "delete_scheduled_task"] as const) {
    assert.throws(() => prepareScheduleMutation(f.scheduler, name, { id: foreign.id, ...(name === "update_scheduled_task" ? { enabled: false } : {}) }, f.workspace, "auto"), /当前工作目录中找不到/);
  }
  const ownUpdate = prepareScheduleMutation(f.scheduler, "update_scheduled_task", { id: own.id, title: "新标题" }, f.workspace, "auto");
  assert.equal(ownUpdate.approval.after?.workspace, f.workspace);
  unlinkSync(alias); symlinkSync(f.other, alias, "dir");
  assert.throws(() => ownUpdate.execute(), /当前工作目录中找不到/);
  assert.equal(f.scheduler.list().find((task) => task.id === own.id)?.title, own.title);
});

test("wire inputs reject unknown fields, invalid patches and ambiguous schedules", (t) => {
  const f = fixture(t);
  const task = f.scheduler.save(f.draft);
  const create = (patch: Record<string, unknown>) => prepareScheduleMutation(f.scheduler, "schedule_task", { ...input, ...patch }, f.workspace, "auto");
  const update = (patch: Record<string, unknown>) => prepareScheduleMutation(f.scheduler, "update_scheduled_task", { id: task.id, ...patch }, f.workspace, "auto");
  assert.throws(() => create({ workspace: f.other }), /不支持的任务字段/);
  assert.throws(() => create({ enabled: false }), /不支持的任务字段/);
  assert.throws(() => update({ workspace: f.other }), /不支持的任务字段/);
  assert.throws(() => prepareScheduleMutation(f.scheduler, "delete_scheduled_task", { id: task.id, enabled: false }, f.workspace, "auto"), /不支持的任务字段/);
  assert.throws(() => update({}), /至少一项/);
  for (const mode of ["plan", "unknown", null, 1]) assert.throws(() => create({ mode }), /审批模式无效/);
  // Bypass (owner's decision 2026-11-24): a task may run in it; the approval card names it.
  const bypassTask = create({ mode: "bypass" });
  assert.equal(bypassTask.approval.after?.mode, "bypass");
  for (const enabled of ["false", 0, null]) assert.throws(() => update({ enabled }), /启用状态无效/);
  for (const schedule of [{ cron: "0 9 * * *", once_at: "2027-01-01T09:00:00Z" }, {}, [], null, { something: "0 9 * * *" }]) assert.throws(() => create({ schedule }));
  for (const once_at of ["2027-01-01T09:00:00", "2027-01-01", "2027-01-01T09:00:00+2400", 1]) assert.throws(() => create({ schedule: { once_at } }), /ISO-8601/);
  assert.equal(f.scheduler.list().length, 1);
});

test("cron and past-once validation is shared with Scheduler and repeated on execution", (t) => {
  const f = fixture(t);
  const invalidCron = "99 9 * * *";
  assert.throws(() => f.scheduler.preview({ ...f.draft, schedule: { type: "cron", expr: invalidCron } }), /超出范围/);
  assert.throws(() => prepareScheduleMutation(f.scheduler, "schedule_task", { ...input, schedule: { cron: invalidCron } }, f.workspace, "auto"), /超出范围/);
  const past = f.now.value - 1;
  assert.throws(() => f.scheduler.preview({ ...f.draft, schedule: { type: "once", at: past } }), /已经过去/);
  assert.throws(() => prepareScheduleMutation(f.scheduler, "schedule_task", { ...input, schedule: { once_at: new Date(past).toISOString() } }, f.workspace, "auto"), /已经过去/);
  const at = f.now.value + 60_000;
  const pending = prepareScheduleMutation(f.scheduler, "schedule_task", { ...input, schedule: { once_at: new Date(at).toISOString() } }, f.workspace, "auto");
  assert.equal(pending.approval.after?.nextRunAt, at);
  f.now.value = at;
  assert.throws(() => pending.execute(), /已经过去/);
  assert.deepEqual(f.scheduler.list(), []);
});

test("once timestamps accept explicit offsets and optional seconds but reject normalized invalid dates", (t) => {
  const f = fixture(t);
  for (const once_at of ["2027-01-01T09:30+08:00", "2027-01-01T09:30:00+08:00", "2027-01-01T01:30:00Z", "2028-02-29T01:30:00.125Z"]) {
    const prepared = prepareScheduleMutation(f.scheduler, "schedule_task", { ...input, schedule: { once_at } }, f.workspace, "auto");
    assert.equal(prepared.approval.after?.nextRunAt, Date.parse(once_at));
  }
  for (const once_at of ["2027-02-29T09:00:00+08:00", "2027-04-31T09:00:00Z", "2027-01-01T24:00:00Z", "2027-01-01T09:60:00Z", "2027-01-01T09:00:61Z", "2027-01-01T09:00:00+24:00"]) {
    assert.throws(() => prepareScheduleMutation(f.scheduler, "schedule_task", { ...input, schedule: { once_at } }, f.workspace, "auto"), once_at);
  }
  assert.deepEqual(f.scheduler.list(), []);
});

test("task summaries expose schedule and run metadata without task prompts", (t) => {
  const f = fixture(t);
  const task = f.scheduler.save(f.draft);
  const summary = taskSummary(task);
  assert.equal(summary.description, "每天 09:00");
  assert.equal(summary.enabled, true);
  assert.equal(summary.next_run, new Date(task.nextRunAt!).toISOString());
  assert.equal(summary.last_run, null);
  assert.equal(summary.last_status, null);
  assert.deepEqual(Object.keys(summary).sort(), ["description", "enabled", "id", "last_run", "last_status", "next_run", "schedule", "title"]);
  assert.deepEqual(taskSummary({ ...task, lastRunAt: f.now.value, lastStatus: "success" }), { ...summary, last_run: new Date(f.now.value).toISOString(), last_status: "success" });
});
