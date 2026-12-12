import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskRunGuard } from "../src/main/task-run";
import type { ConnStatus } from "../src/shared/types";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function run(status: ConnStatus = "ready") {
  const state = { status, needsInput: false, wakeup: undefined as unknown };
  const ended: Array<[string, string]> = [];
  const guard = new TaskRunGuard({ get status() { return state.status; }, get needsInput() { return state.needsInput; }, aux: () => ({ wakeup: state.wakeup }) },
    { lingerMs: 30, reconnectMs: 30, end: (s, note) => ended.push([s, note]) });
  return { state, ended, guard };
}

test("issue #68: a run whose last turn left only a background command is ended after the limit, once", async () => {
  const r = run();
  r.guard.turnEnded("success", true);
  assert.equal(r.guard.lingering, true, "the next due run is not held back by it");
  await wait(60);
  assert.equal(r.ended.length, 1);
  assert.equal(r.ended[0][0], "success");
  assert.match(r.ended[0][1], /后台任务或攒着的事件.*已停止/);
  assert.equal(r.guard.lingering, false);
  r.guard.turnEnded("success", true);
  await wait(60);
  assert.equal(r.ended.length, 1, "ending happens once");
});

test("issue #68: a new turn, a pending question or its own wakeup postpone the end; finishing normally cancels it", async () => {
  const r = run();
  r.guard.turnEnded("success", true);
  r.state.status = "busy"; r.guard.status("busy");
  assert.equal(r.guard.lingering, false, "working again: a due run is skipped as before");
  await wait(60);
  assert.equal(r.ended.length, 0);
  r.state.status = "ready";
  r.guard.turnEnded("error_max_turns", true);
  r.state.wakeup = { at: 1 };
  await wait(45);
  assert.equal(r.ended.length, 0, "a wakeup it is waiting for is not cut off");
  r.state.wakeup = undefined;
  await wait(45);
  assert.deepEqual(r.ended.map((e) => e[0]), ["error"], "the last turn's result decides how the run is recorded");
  const done = run();
  done.guard.turnEnded("success", true);
  done.guard.turnEnded("success", false);
  await wait(60);
  assert.equal(done.ended.length, 0);
});

test("issue #68: the next due run ends a lingering one at once", () => {
  const r = run();
  assert.equal(r.guard.endLingering("下一次运行开始了"), false, "nothing to end while the turn runs");
  r.guard.turnEnded("success", true);
  assert.equal(r.guard.endLingering("下一次运行开始了"), true);
  assert.deepEqual(r.ended, [["success", "下一次运行开始了"]]);
});

test("issue #68: a run that cannot reconnect is given up after the limit; reconnecting in time keeps it", async () => {
  const kept = run("reconnecting");
  kept.guard.status("reconnecting");
  await wait(10);
  kept.state.status = "ready"; kept.guard.status("ready");
  await wait(50);
  assert.equal(kept.ended.length, 0);
  const lost = run("reconnecting");
  lost.guard.status("reconnecting");
  lost.guard.status("reconnecting");
  await wait(60);
  assert.equal(lost.ended.length, 1);
  assert.equal(lost.ended[0][0], "error");
  assert.match(lost.ended[0][1], /连不上服务器超过 \d+ 分钟/);
});
