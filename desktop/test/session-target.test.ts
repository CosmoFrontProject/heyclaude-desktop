import { test } from "node:test";
import assert from "node:assert/strict";
import { selectConversation, targetSession } from "../src/main/session-target";

test("delayed pane actions target their original session, never the newly selected one", () => {
  const first = { meta: { id: "first" }, status: "busy" };
  const second = { meta: { id: "second" }, status: "ready" };
  const sessions = new Set([first, second]);
  assert.equal(targetSession(sessions, second, "first"), first);
  assert.equal(targetSession(sessions, second), second);
  sessions.delete(first);
  assert.throws(() => targetSession(sessions, second, "first"), /会话已结束/);
  assert.equal(targetSession(sessions, first), null);
  second.status = "closed";
  assert.throws(() => targetSession(sessions, second, "second"), /会话已结束/);
  assert.equal(targetSession(sessions, second), null);
});

test("switching preserves both live sessions, selecting a saved row starts its recovery", () => {
  const sessions = ["a", "b"].map(id => ({ meta: { id }, status: "ready" }));
  const shown: string[] = [], recovered: string[] = [], probed: string[] = [];
  for (const id of ["a", "b", "a", "c"]) {
    selectConversation(id, sessions, key => { probed.push(key); return { id: key }; },
      live => shown.push(live.meta.id), saved => recovered.push(saved.id));
  }
  assert.deepEqual(shown, ["a", "b", "a"]);
  assert.deepEqual(probed, ["c"]);
  assert.deepEqual(recovered, ["c"]);
  assert.deepEqual(sessions.map(s => s.status), ["ready", "ready"]);
});
