import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionSnapshot, SessionSummary } from "../src/shared/mobile-protocol";
import { initial, reduce } from "../src/renderer/mobile/src/state/store";
import { canSend, groupSessions, pendingInteractions } from "../src/renderer/mobile/src/state/selectors";

const snapshot: SessionSnapshot = { key: "saved", serverId: "s", status: "closed", live: false, aux: { tasks: [] },
  meta: { id: "saved", workspace: "/", model: "", title: "", updatedAt: 0, createdAt: 0 },
  items: [{ kind: "assistant", id: "a", text: "" }, { kind: "notice", id: "b", message: "" }] };
const opened = reduce(initial, { type: "opened", snapshot });
test("手机增量更新保留位置，忽略别的会话", () => {
  const item = { kind: "assistant" as const, id: "a", text: "1" };
  assert.equal(reduce(opened, { type: "session.item", key: "other", item }) === opened, true);
  let s = reduce(opened, { type: "session.item", key: "saved", item });
  assert.ok(s.view!.snapshot.items[0] === item);
  s = reduce(s, { type: "session.item", key: "saved", item: { ...item, id: "c" } });
  assert.deepEqual(s.view!.snapshot.items.map(i => i.id), ["a", "b", "c"]);
});
test("手机整张快照换键，丢弃旧增量，断线期间只读", () => {
  const live = { ...snapshot, live: true, status: "ready" as const, key: "live", meta: { ...snapshot.meta, localId: "live" }, items: [] };
  for (const type of ["opened", "resumed", "session.snapshot"] as const) {
    const s = reduce(opened, { type, snapshot: live });
    assert.ok(s.view?.snapshot === live && s.view.key === "live");
    assert.ok(reduce(s, { type: "session.item", key: "saved", item: snapshot.items[0] }) === s);
    assert.ok(reduce(s, { type: "session.snapshot", snapshot }) === s);
    const changed = reduce(s, { type: "session.item", key: "live", item: snapshot.items[0] });
    assert.equal(changed.view!.snapshot.items.length, 1);
    assert.equal(reduce(s, { type: "session.snapshot", snapshot: { ...live, key: "new" } }).view!.key, "new");
    assert.ok(reduce(s, { type: "session.snapshot", snapshot: { ...snapshot, key: "other", meta: { ...snapshot.meta, id: "other" } } }) === s);
    const lost = reduce(changed, { type: "disconnected", conn: { kind: "reconnecting", inMs: 1000 } });
    assert.ok(lost.view!.snapshot === changed.view!.snapshot && !canSend(lost.view!));
    assert.ok(reduce(lost, { type: "opened", snapshot: live }).view!.snapshot === live);
  }
});
test("手机服务器顺序、待处理优先、时间排序和列表整表替换", () => {
  const servers = [{ id: "b", name: "" }, { id: "a", name: "" }];
  const row = (key: string, updatedAt: number, needsInput = false): SessionSummary => ({ ...snapshot.meta, serverId: "a", key, updatedAt, needsInput });
  const sessions = [row("old", 1), row("new", 4), row("wait", 0, true)];
  const grouped = groupSessions(servers, sessions);
  assert.deepEqual(grouped.groups.map(g => g.server.id), ["b", "a"]);
  assert.deepEqual(grouped.groups[1].sessions.map(s => s.key), ["wait", "new", "old"]);
  assert.equal(grouped.needsInput, 1);
  const s = reduce(opened, { type: "sessions", sessions, servers });
  assert.equal(reduce(s, { type: "sessions", sessions: [], servers: [] }).sessions.length, 0);
});
test("只有在线会话的待处理工具、提问和计划进入审批栏", () => {
  const items: SessionSnapshot["items"] = (["bash", "ask_user", "exit_plan_mode"] as const).map(name => ({ kind: "tool", name, id: name, input: {}, status: "awaiting" }));
  const expired = items.map(i => ({ ...i, status: "done" as const }));
  assert.equal(pendingInteractions([...items, ...expired], true).length, 3);
  assert.equal(pendingInteractions(items, false).length, 0);
});
