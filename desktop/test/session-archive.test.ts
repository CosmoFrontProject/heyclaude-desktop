// 归档会话：自动归档的判断、保存的会话改归档状态、侧栏把归档的收进底部一组。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SavedSession, SessionMeta } from "../src/shared/types";

Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
const { AUTO_ARCHIVE_AFTER_MS, autoArchiveDue, lastActivity, withArchived } = await import("../src/shared/session-archive");
const { TranscriptStore } = await import("../src/main/transcript-store");
const { sidebarGroups, ARCHIVED_GROUP } = await import("../src/renderer/src/presentation");
const { Sidebar } = await import("../src/renderer/src/Sidebar");
const { readStoredSettings } = await import("../src/main/settings-state");

const DAY = 86_400_000;
const now = new Date("2026-12-01T12:00:00").getTime();
const meta = (id: string, ago: number, extra: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id, title: `会话 ${id}`, workspace: "/w/alpha", model: "", createdAt: now - ago, updatedAt: now - ago, ...extra });

test("auto-archive: only sessions idle for 14 days, never pinned, open, live or already archived ones", () => {
  const none = { now, pinned: new Set<string>(), busy: new Set<string>() };
  assert.equal(AUTO_ARCHIVE_AFTER_MS, 14 * DAY);
  assert.equal(autoArchiveDue(meta("old-session", 15 * DAY), none), true);
  assert.equal(autoArchiveDue(meta("old-session", 14 * DAY), none), true, "exactly 14 days counts");
  assert.equal(autoArchiveDue(meta("new-session", 13 * DAY), none), false);
  assert.equal(autoArchiveDue(meta("old-session", 30 * DAY), { ...none, pinned: new Set(["old-session"]) }), false, "pinned");
  assert.equal(autoArchiveDue(meta("old-session", 30 * DAY), { ...none, busy: new Set(["old-session"]) }), false, "open or live");
  assert.equal(autoArchiveDue(meta("old-session", 30 * DAY, { localId: "local-id" }), { ...none, busy: new Set(["local-id"]) }), false, "live by its local id");
  for (const flag of ["online", "running", "needsInput", "background"] as const)
    assert.equal(autoArchiveDue(meta("old-session", 30 * DAY, { [flag]: true }), none), false, flag);
  assert.equal(autoArchiveDue(meta("old-session", 30 * DAY, { archivedAt: now - DAY }), none), false, "already archived");
  // Restored by the user: the 14 days start again from the restore.
  const restored = meta("old-session", 30 * DAY, { restoredAt: now - 2 * DAY });
  assert.equal(lastActivity(restored), now - 2 * DAY);
  assert.equal(autoArchiveDue(restored, none), false);
  assert.equal(autoArchiveDue(restored, { ...none, now: now + 13 * DAY }), true);
});

test("withArchived never changes updatedAt and remembers when a session was restored", () => {
  const m = meta("some-session", 20 * DAY);
  const archived = withArchived(m, true, now);
  assert.equal(archived.archivedAt, now);
  assert.equal(archived.updatedAt, m.updatedAt);
  assert.equal(withArchived(archived, true, now + 1).archivedAt, now, "archiving again keeps the first time");
  const back = withArchived(archived, false, now + 5);
  assert.equal(back.archivedAt, undefined);
  assert.equal("archivedAt" in back, false);
  assert.equal(back.restoredAt, now + 5);
  assert.equal(withArchived(m, false, now).restoredAt, undefined, "restoring a session that was not archived changes nothing");
});

test("TranscriptStore.setArchived keeps the conversation and reports whether it changed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-archive-"));
  const store = new TranscriptStore(path.join(root, "sessions"));
  const session: SavedSession = { meta: meta("saved-session", 20 * DAY), items: [{ kind: "user", id: "message", text: "原始消息" }] };
  try {
    store.save(session);
    assert.equal(store.setArchived("saved-session", true, now), true);
    assert.equal(store.setArchived("saved-session", true, now + 1), false);
    const loaded = store.load("saved-session")!;
    assert.deepEqual(loaded.items, session.items);
    assert.equal(loaded.meta.archivedAt, now);
    assert.equal(loaded.meta.updatedAt, session.meta.updatedAt);
    assert.equal(store.list()[0].archivedAt, now, "the list shows it");
    assert.equal(store.setArchived("saved-session", false, now + 2), true);
    assert.equal(store.list()[0].archivedAt, undefined);
    assert.equal(store.list()[0].restoredAt, now + 2);
    assert.throws(() => store.setArchived("missing-session", true), /找不到/);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("sidebar: archived sessions go to one collapsed group at the bottom, live ones stay where they are", () => {
  const list = [meta("a-session", 1000), meta("b-session", 20 * DAY, { archivedAt: now }), meta("c-session", 30 * DAY, { archivedAt: now, needsInput: true }),
    meta("d-session", 25 * DAY, { archivedAt: now, workspace: "/w/beta" })];
  const prefs = { groupBy: "project" as const, pinnedSessions: ["b-session"], pinnedProjects: [] };
  const groups = sidebarGroups(list, prefs, "", now);
  assert.deepEqual(groups.map(g => [g.key, g.sessions.map(s => s.id).join()]),
    [["project:/w/alpha", "c-session,a-session"], [ARCHIVED_GROUP, "b-session,d-session"]], "archived (even pinned) at the bottom; one waiting for you stays (first: issue #92)");
  assert.equal(groups.at(-1)!.label, "已归档 · 2");
  assert.equal(groups.at(-1)!.archived, true);
  const searched = sidebarGroups(list, prefs, "beta", now);
  assert.deepEqual(searched.map(g => g.key), [ARCHIVED_GROUP], "search finds archived ones too");
  assert.equal(sidebarGroups([meta("a-session", 1000)], prefs, "", now).some(g => g.archived), false, "no empty archived group");

  const html = renderToStaticMarkup(createElement(Sidebar, { sessions: list, prefs, onPrefs: () => {}, ready: true, searchRef: { current: null },
    onStart: () => {}, onSettings: () => {}, onTasks: () => {}, onError: () => {} }));
  assert.match(html, /data-testid="archived-group"[^>]*>已归档 · 2/);
  assert.match(html, /aria-expanded="false" data-testid="archived-group"/, "collapsed by default");
  assert.equal(html.includes("会话 b-session"), false, "its rows are hidden until opened");
  assert.match(html, /aria-label="归档本组：alpha"/);
  assert.match(html, /data-testid="select-sessions"/);
});

test("settings: auto-archive is on unless turned off", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-archive-settings-"));
  try {
    const file = path.join(root, "settings.json");
    await writeFile(file, JSON.stringify({ mode: "ask" }));
    assert.equal(readStoredSettings(file).autoArchive, undefined);
    await writeFile(file, JSON.stringify({ mode: "ask", autoArchive: false }));
    assert.equal(readStoredSettings(file).autoArchive, false);
    await writeFile(file, JSON.stringify({ mode: "ask", autoArchive: "no" }));
    assert.equal(readStoredSettings(file).autoArchive, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("issue #84: a new conversation still starting, or one that did not start, is listed without the session menu's actions", () => {
  const list = [meta("a-session", 1000), { ...meta("start:1", 10), title: "修 #84", starting: true }, { ...meta("start:2", 20), title: "没开成", startError: "连不上服务器" }];
  const html = renderToStaticMarkup(createElement(Sidebar, { sessions: list, ready: true, searchRef: { current: null },
    onStart: () => {}, onSettings: () => {}, onTasks: () => {}, onError: () => {} }));
  assert.match(html, /aria-label="正在启动"/);
  assert.match(html, /aria-label="没能开始"/);
  assert.match(html, /没能开始：连不上服务器/);
  assert.doesNotMatch(html, /管理会话：修 #84/, "nothing to manage while it starts");
  assert.match(html, /管理会话：没开成/, "a failed one can be discarded");
  assert.ok(html.indexOf("没开成") < html.indexOf("会话 a-session") && html.indexOf("修 #84") < html.indexOf("会话 a-session"), "listed before idle ones");
});
