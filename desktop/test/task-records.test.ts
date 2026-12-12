// Issue #87: background commands and monitors kept in a conversation's record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TASK_RECORDS_MAX, TASK_TAIL_MAX_CHARS, clipTail, restoredTasks, taskKey } from "../src/shared/task-records";

test("issue #87: saved task records come back from an earlier connection; one still running then has no known end", () => {
  const records = restoredTasks([
    { id: "bg1", kind: "bash", command: "npm test", status: "exited", code: 0, startedAt: 1, endedAt: 5, tail: "ok\n" },
    { id: "bg2", kind: "monitor", command: "tail -f log", description: "日志", status: "running", startedAt: 2, events: 3 },
    { id: "bg1", kind: "bash", command: "make", status: "stopped", startedAt: 9, key: "bg1@9" },
    { id: "x", kind: "other", command: "", status: "exited", startedAt: 1 }, "garbage", null,
  ]);
  assert.deepEqual(records.map(r => [r.key, r.status, !!r.unknown, r.previous]), [["bg1@1", "exited", false, true], ["bg2@2", "stopped", true, true], ["bg1@9", "stopped", false, true]]);
  assert.equal(records[0].tail, "ok\n");
  assert.equal(records[1].tail, undefined);
  assert.notEqual(taskKey(records[0]), taskKey(records[2]), "the same ID from a later connection is another record");
  assert.equal(restoredTasks("nope").length, 0);
  const many = Array.from({ length: TASK_RECORDS_MAX + 5 }, (_, i) => ({ id: `bg${i}`, kind: "bash", command: "c", status: "exited", startedAt: i }));
  assert.equal(restoredTasks(many).length, TASK_RECORDS_MAX);
  assert.equal(restoredTasks(many)[0].id, "bg5", "the latest are kept");
});

test("issue #87: a long output keeps its end, starting at a whole line", () => {
  const long = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
  const tail = clipTail(long);
  assert.ok(tail.length <= TASK_TAIL_MAX_CHARS + 1);
  assert.ok(tail.endsWith("line 1999"));
  assert.match(tail, /^…line \d+\n/);
  assert.equal(clipTail("short"), "short");
});
