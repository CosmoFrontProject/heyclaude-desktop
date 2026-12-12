// Issue #20: the app's own notifications. A fake factory stands in for Electron's Notification: nothing is shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { MAX_KEPT, NotificationCenter, dockBadge, turnEndNotice, type AppNotice } from "../src/main/notification-center";
import type { NotificationPrefs } from "../src/shared/types";
import { NOTIFICATION_CATEGORIES, normalizeNotificationPrefs, notificationEnabled } from "../src/shared/ui-prefs";

class FakeNotification extends EventEmitter {
  shown = false;
  constructor(readonly options: { title: string; body: string }) { super(); }
  show() { this.shown = true; }
}

function center(state: { prefs?: NotificationPrefs; watching?: string } = {}) {
  const created: FakeNotification[] = [];
  const clicks: Array<string | undefined> = [];
  const c = new NotificationCenter({
    create: (o) => { const n = new FakeNotification(o); created.push(n); return n; },
    prefs: () => state.prefs, watching: (id) => id !== undefined && id === state.watching,
    onClick: (id) => clicks.push(id),
  });
  return { c, created, clicks, state };
}
const done: AppNotice = { category: "done", title: "heyClaude 完成了", body: "检查项目", sessionId: "s1" };

test("each kind has its own switch; all are on until turned off", () => {
  const f = center();
  assert.equal(f.c.show(done), true);
  f.state.prefs = { done: false };
  assert.equal(f.c.show(done), false);
  assert.equal(f.c.show({ ...done, category: "failed" }), true);
  assert.equal(f.created.length, 2);
  assert.deepEqual(NOTIFICATION_CATEGORIES.map((c) => c.id), ["done", "failed", "approval", "question", "scheduled", "connection"]);
  assert.equal(notificationEnabled(undefined, "approval"), true);
  assert.deepEqual(normalizeNotificationPrefs({ done: false, approval: "no", bogus: true, question: true }), { done: false, question: true });
  assert.equal(normalizeNotificationPrefs([false]), undefined);
});

test("the conversation on screen is never notified about; others are", () => {
  const f = center({ watching: "s1" });
  assert.equal(f.c.show(done), false);
  assert.equal(f.c.show({ ...done, sessionId: "s2" }), true);
  assert.equal(f.c.show({ category: "connection", title: "连不上", body: "x" }), true, "no session: always");
});

test("a notification is kept until clicked, closed or failed; a click only switches to its session", () => {
  const f = center();
  f.c.show(done);
  f.c.show({ ...done, sessionId: "s2" });
  f.c.show({ ...done, sessionId: "s3" });
  assert.equal(f.c.keptCount, 3, "kept so the click handler cannot be collected");
  assert.ok(f.created.every((n) => n.shown));
  f.created[0].emit("click");
  assert.deepEqual(f.clicks, ["s1"]);
  f.created[1].emit("close");
  f.created[2].emit("failed");
  assert.equal(f.c.keptCount, 0);
  assert.deepEqual(f.clicks, ["s1"], "closing does not open anything");
  // No action buttons: the options carry only title and body.
  assert.deepEqual(Object.keys(f.created[0].options).sort(), ["body", "title"]);
  for (let i = 0; i < MAX_KEPT + 10; i++) f.c.show({ ...done, sessionId: `n${i}` });
  assert.equal(f.c.keptCount, MAX_KEPT);
});

test("test mode records instead of showing; unsupported systems show nothing", () => {
  const recorded: AppNotice[] = [];
  let created = 0;
  const c = new NotificationCenter({ create: () => { created++; return new FakeNotification({ title: "", body: "" }); }, prefs: () => undefined, watching: () => false, onClick() {}, record: (n) => recorded.push(n) });
  c.show(done);
  assert.equal(created, 0);
  assert.equal(recorded.length, 1);
  const off = new NotificationCenter({ create: () => { created++; return new FakeNotification({ title: "", body: "" }); }, prefs: () => undefined, watching: () => false, onClick() {}, supported: () => false });
  assert.equal(off.show(done), false);
  assert.equal(created, 0);
});

test("turn end: done only with nothing left to do, failed for errors, nothing for the user's own interrupt", () => {
  const s = { id: "s1", title: "检查项目", hasPendingWork: false, needsInput: false };
  assert.deepEqual(turnEndNotice("success", s), { category: "done", title: "heyClaude 完成了", body: "检查项目", sessionId: "s1" });
  assert.equal(turnEndNotice("success", { ...s, hasPendingWork: true }), undefined, "a background task will wake it again");
  assert.equal(turnEndNotice("success", { ...s, needsInput: true }), undefined, "the approval notification covers it");
  assert.equal(turnEndNotice("interrupted", s), undefined);
  assert.deepEqual(turnEndNotice("error_max_turns", s), { category: "failed", title: "heyClaude 没有完成", body: "检查项目：达到轮数限制", sessionId: "s1" });
  assert.equal(turnEndNotice("error_unknown", { ...s, title: "" })?.body, "本轮没有正常结束");
  assert.equal(dockBadge(0), "");
  assert.equal(dockBadge(2), "2");
});

test("click keeps the source connection when two notifications use the same server session ID", () => {
  const shown: FakeNotification[] = [];
  const clicks: unknown[] = [];
  const center = new NotificationCenter({
    create: options => { const n = new FakeNotification(options); shown.push(n); return n; },
    prefs: () => undefined, watching: () => false, onClick: (session, connection) => clicks.push([connection, session]),
  });
  center.show({ ...done, connectionId: "a" });
  center.show({ ...done, connectionId: "b" });
  shown[1].emit("click"); shown[0].emit("click");
  assert.deepEqual(clicks, [["b", done.sessionId], ["a", done.sessionId]]);
});
