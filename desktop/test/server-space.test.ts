import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { storedConnections } from "../src/main/connection-settings";
import { LEGACY_BACKUP, migrateSpaces } from "../src/main/space-migration";
import { ServerSpace, spacePaths, reapSpaces, UNASSIGNED } from "../src/main/server-space";
import { syncSpaceSchedulers } from "../src/main/space-schedulers";
import { writePrivateAtomic, takeStateWarnings } from "../src/main/state-files";
import { Scheduler } from "../src/main/scheduler";
import type { Connection } from "../src/shared/types";
import { ProcessRegistry } from "../../src/client/process-registry";

const profiles: Extract<Connection, { kind: "direct" }>[] = ["a", "b"].map(id => ({ kind: "direct", authMode: "api-key", id, name: id,
  apiBaseUrl: "http://localhost", serverUrl: "ws://localhost/" + id, hasToken: false, hasApiKey: false }));
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "space-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function seed(root: string, name: string, data: unknown) { writePrivateAtomic(path.join(root, name), JSON.stringify(data)); }
function json(file: string) { return JSON.parse(fs.readFileSync(file, "utf8")); }

test("private space paths reject unsafe names, the archive as a connection and directory aliases", t => {
  const root = fixture(t);
  for (const id of ["", "..", "a/b", "../a", "a\\b", "a.b", "a".repeat(81)]) assert.throws(() => spacePaths(root, id));
  for (const id of [UNASSIGNED, "_UNASSIGNED"]) assert.throws(() => storedConnections([{ ...profiles[0], id }]));
  assert.throws(() => storedConnections([profiles[0], { ...profiles[1], id: "A" }]));
  const p = spacePaths(root, "a");
  assert.equal(p.sessions, path.join(root, "servers", "a", "sessions"));
  assert.equal(fs.statSync(p.directory).mode & 0o777, 0o700);
  fs.symlinkSync(p.directory, path.join(root, "servers", "alias"));
  assert.throws(() => spacePaths(root, "alias"));
});

test("migration preserves ownership across restart, partial writes and a changed default", t => {
  const root = fixture(t);
  for (const [id, identity] of [["session-a", profiles[0].serverUrl], ["session-b", profiles[1].serverUrl], ["session-x", "ws://removed"]]) {
    seed(root, "sessions/" + id + ".json", { meta: { id, localId: id + "-local", title: id, workspace: root, createdAt: 1, updatedAt: 1 },
      items: [], resume: { serverUrl: identity } });
  }
  seed(root, "sessions/index.json", {});
  seed(root, "drafts.json", { drafts: { "session-b-local": { text: "B", at: 1 }, "session-x": { text: "X", at: 1 } } });
  seed(root, "schedules.json", { tasks: [{ id: "task-a" }, { id: "task-b", connectionId: "b" }].map(t => ({ ...t, workspace: root, schedule: { type: "once", at: 1 } })), prefs: { keepAwake: true } });
  const notes = '{"sessionId":"session-b"}\n{"unknown":true}\n';
  writePrivateAtomic(path.join(root, "app-notifications.jsonl"), notes);
  writePrivateAtomic(path.join(root, "logs/connection.log.1"), '{"connection":"b"}\n');
  writePrivateAtomic(path.join(root, "exports/old.md"), "old");
  const a = spacePaths(root, "a"), b = spacePaths(root, "b"), archive = spacePaths(root, UNASSIGNED);
  const interrupt = (file: string, data: Buffer | string) => {
    writePrivateAtomic(file, data);
    if (file === b.drafts) throw new Error("模拟写入后中断");
  };
  assert.equal(migrateSpaces(root, profiles, "a", interrupt), false);
  assert.ok(fs.existsSync(path.join(root, "drafts.json")));
  assert.ok(takeStateWarnings().some(w => w.includes("迁移未完成")));
  // A copied live record has advanced since the failed launch. A retry may not replace it.
  writePrivateAtomic(a.appNotifications, '{"unknown":true}\n{"new":true}\n');
  assert.equal(migrateSpaces(root, profiles, "b"), true);
  assert.deepEqual(json(b.drafts).drafts["session-b-local"], { text: "B", at: 1 });
  assert.ok(json(archive.drafts).drafts["session-x"]);
  assert.equal(json(a.schedules).tasks[0].id, "task-a");
  assert.equal(json(b.schedules).tasks[0].id, "task-b");
  assert.ok(fs.existsSync(path.join(archive.sessions, "session-x.json")));
  assert.equal(fs.readFileSync(a.appNotifications, "utf8").split("\n").length, 3);
  assert.equal(fs.readFileSync(b.appNotifications, "utf8"), notes.split("\n")[0] + "\n");
  assert.ok(fs.existsSync(b.log + ".1"));
  assert.equal(fs.readFileSync(path.join(a.exports, "old.md"), "utf8"), "old");
  assert.equal(fs.statSync(path.join(b.sessions, "session-b.json")).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(root, "sessions")));
  assert.equal(migrateSpaces(root, [], "b"), true);
});

test("a colliding draft alias cannot rebind another server's legacy transcript", t => {
  const root = fixture(t);
  for (const [id, connectionId] of [["session-a", "a"], ["session-b", "b"]]) {
    seed(root, "sessions/" + id + ".json", { meta: { id, connectionId, localId: "session-b", title: id, workspace: root,
      createdAt: 1, updatedAt: 1 }, items: [] });
  }
  seed(root, "drafts.json", { drafts: { "session-b": { text: "ambiguous", at: 1 } } });
  assert.equal(migrateSpaces(root, profiles, "a"), true);
  const b = spacePaths(root, "b");
  assert.ok(fs.existsSync(path.join(b.sessions, "session-b.json")));
  assert.equal(fs.existsSync(path.join(spacePaths(root, "a").sessions, "session-b.json")), false);
  assert.ok(json(spacePaths(root, UNASSIGNED).drafts).drafts["session-b"]);
});

test("a damaged session goes to unassigned history and a conflicting destination keeps both copies", t => {
  const root = fixture(t);
  writePrivateAtomic(path.join(root, "sessions/session-x.json"), "{");
  const old = path.join(root, "credential-reminders.json");
  writePrivateAtomic(old, JSON.stringify({ older: 1, both: "old" }));
  const target = spacePaths(root, "a").reminders;
  writePrivateAtomic(target, JSON.stringify({ newer: 2, both: "new" }));
  const exportOld = path.join(root, "exports/note.md");
  writePrivateAtomic(exportOld, "old export");
  writePrivateAtomic(path.join(spacePaths(root, "a").exports, "note.md"), "new export");
  assert.equal(migrateSpaces(root, profiles, "a"), true);
  assert.equal(fs.readFileSync(path.join(spacePaths(root, UNASSIGNED).sessions, "session-x.json"), "utf8"), "{");
  assert.deepEqual(json(target), { older: 1, newer: 2, both: "new" });
  assert.equal(fs.readFileSync(path.join(spacePaths(root, "a").exports, "note.md"), "utf8"), "new export");
  assert.equal(fs.readFileSync(path.join(spacePaths(root, UNASSIGNED).directory, "conflicts/a/exports/note.md"), "utf8"), "old export");
  // The old layout is kept aside, not deleted.
  assert.equal(fs.existsSync(old), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, LEGACY_BACKUP, "credential-reminders.json"), "utf8")).older, 1);
  assert.equal(fs.readFileSync(path.join(root, LEGACY_BACKUP, "sessions/session-x.json"), "utf8"), "{");
});

test("a retry merges what the app wrote into the new spaces after a failed attempt", t => {
  const root = fixture(t);
  seed(root, "drafts.json", { drafts: { "old-session": { text: "old", at: 1 } } });
  seed(root, "schedules.json", { tasks: [{ id: "legacy-task", workspace: root, prompt: "p", mode: "ask", enabled: true, schedule: { type: "once", at: 1 } }] });
  writePrivateAtomic(path.join(root, "notifications.jsonl"), JSON.stringify({ title: "old" }) + "\n");
  // The app ran on the new layout meanwhile.
  const a = spacePaths(root, "a");
  seed(root, path.relative(root, a.drafts), { drafts: { "new-session": { text: "new", at: 2 } } });
  seed(root, path.relative(root, a.schedules), { tasks: [{ id: "new-task", workspace: root, prompt: "q", mode: "ask", enabled: true, schedule: { type: "once", at: 2 } }] });
  writePrivateAtomic(a.notifications, JSON.stringify({ title: "new" }) + "\n");
  assert.equal(migrateSpaces(root, profiles, "a"), true);
  // A draft whose session is unknown is unassigned; the one the app wrote stays where it was.
  assert.deepEqual(Object.keys(json(a.drafts).drafts), ["new-session"]);
  assert.ok(json(spacePaths(root, UNASSIGNED).drafts).drafts["old-session"]);
  assert.deepEqual(json(a.schedules).tasks.map((task: { id: string }) => task.id).sort(), ["legacy-task", "new-task"]);
  assert.deepEqual(fs.readFileSync(a.notifications, "utf8").trim().split("\n").map(l => JSON.parse(l).title), ["old", "new"]);
  assert.equal(migrateSpaces(root, profiles, "a"), true);
});

test("startup checks orphan groups in configured, deleted and unassigned spaces", async t => {
  const root = fixture(t);
  const owners = ["a", "b", "deleted", UNASSIGNED];
  const stopped: number[] = [];
  for (const [i, id] of owners.entries()) seed(root, path.relative(root, spacePaths(root, id).processes),
    { version: 1, groups: [{ pid: 100 + i, started: "fixture", kind: "command" }] });
  await reapSpaces(root, id => new ProcessRegistry({ file: spacePaths(root, id).processes, write: writePrivateAtomic,
    inspect: async pids => new Map(pids.map(pid => [pid, { pgid: pid, started: "fixture" }])),
    graceMs: 1, kill: (pid, signal) => { if (signal === "SIGTERM") stopped.push(pid); } }));
  assert.deepEqual(stopped.sort(), [100, 101, 102, 103]);
});

test("two scheduler timers run same-ID tasks and save same-ID transcripts in their own spaces", async t => {
  const root = fixture(t);
  const schedulers = new Map<string, Scheduler>();
  const fired: string[] = [];
  const create = (id: string) => {
    const s = new ServerSpace(root, id);
    seed(root, path.relative(root, s.paths.schedules), { tasks: [{ id: "same", workspace: root, connectionId: id,
      prompt: id, mode: "ask", enabled: true, schedule: { type: "once", at: 1 }, nextRunAt: 1 }] });
    return new Scheduler({ file: s.paths.schedules, isRunning: () => false, onChange() {}, start: async task => {
      fired.push(task.connectionId!);
      s.transcripts.save({ meta: { id: "same-session", title: id, workspace: root, createdAt: 1, updatedAt: 1, model: "" }, items: [] });
      s.transcripts.flushIndex();
      return "same-session";
    } });
  };
  t.after(() => schedulers.forEach(s => s.stopTimer()));
  syncSpaceSchedulers(schedulers, profiles, create, 60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fired.sort(), ["a", "b"]);
  for (const { id } of profiles) {
    const s = new ServerSpace(root, id);
    assert.equal(s.transcripts.load("same-session")?.meta.title, id);
    assert.equal(json(s.paths.schedules).tasks[0].lastSessionId, "same-session");
  }
});

test("with one connection, sessions that name no server belong to it; with several they stay unassigned", t => {
  for (const [list, owner] of [[profiles.slice(0, 1), "a"], [profiles, UNASSIGNED]] as const) {
    const root = fixture(t);
    seed(root, "sessions/plain-old-1.json", { meta: { id: "plain-old-1", title: "old", workspace: root, createdAt: 1, updatedAt: 1, model: "" }, items: [] });
    assert.equal(migrateSpaces(root, [...list], "a"), true);
    assert.ok(fs.existsSync(path.join(spacePaths(root, owner).sessions, "plain-old-1.json")));
  }
});

import { readStoredSettings, retireDirectSettings } from "../src/main/settings-state";
import { removeRetiredSecrets, storedConnection, testLoopback } from "../src/main/connection-settings";
import { spaceIds } from "../src/main/server-space";

test("retiring the last legacy connection preserves its archive and retries keychain cleanup after a locked startup", t => {
  const root = fixture(t);
  const settings = path.join(root, "settings.json");
  seed(root, "settings.json", { mode: "ask", serverUrl: profiles[0].serverUrl });
  const [legacy] = readStoredSettings(settings).connections!;
  const meta = { id: "archived-session", title: "旧记录", workspace: root, createdAt: 1, updatedAt: 1 };
  seed(root, "sessions/archived-session.json", { meta, items: [] });
  assert.ok(migrateSpaces(root, [{ ...legacy, hasToken: false, hasApiKey: false }], legacy.id));
  let calls = 0;
  retireDirectSettings(settings, () => { calls++; throw Error("locked"); });
  assert.deepEqual(readStoredSettings(settings).connections, []);
  assert.equal(readStoredSettings(settings).selectedConnectionId, undefined);
  assert.deepEqual(spaceIds(root), [legacy.id]);
  assert.equal(new ServerSpace(root, legacy.id).transcripts.load(meta.id)?.meta.title, meta.title);
  retireDirectSettings(settings, ids => {
    calls++;
    assert.deepEqual(ids, [legacy.id]);
    const clean = removeRetiredSecrets({ token: "old", apiKey: "old", connections: {
      [legacy.id]: { token: "old", apiKey: "old" }, "other-ssh": { apiKey: "keep" } } }, ids);
    assert.deepEqual(clean, { connections: { "other-ssh": { apiKey: "keep" } } });
  });
  retireDirectSettings(settings, () => { calls++; });
  assert.equal(calls, 2);
  assert.equal(takeStateWarnings().filter(m => m.includes("直接地址连接已停用")).length, 1);
});

test("regular settings patches reject direct URLs and internal transports require both process switches and loopback", () => {
  const c = { ...profiles[0], testLoopback: true as const, serverUrl: "ws://127.0.0.1:12123" };
  const both = { HEYCLAUDE_USER_DATA: "/fixture", HEYCLAUDE_TEST_LOOPBACK: "1" };
  for (const env of [{}, { HEYCLAUDE_USER_DATA: "/fixture" }, { HEYCLAUDE_TEST_LOOPBACK: "1" }]) assert.equal(testLoopback(c, env), false);
  assert.equal(testLoopback(c, both), true);
  assert.equal(testLoopback(c, both, true), false);
  assert.equal(testLoopback(c, { ...both, ELECTRON_RENDERER_URL: "http://localhost:5173" }), false);
  assert.equal(testLoopback({ ...c, testLoopback: undefined }, both), false);
  for (const serverUrl of ["wss://example.invalid", "ws://127.0.0.1:80/else", "ws://127.0.0.1:80@example.invalid"]) assert.equal(testLoopback({ ...c, serverUrl }, both), false);
  assert.throws(() => storedConnection(c), /SSH/);
});

test("issue #72 D: a damaged migration marker with no old files left is marked complete instead of warning at every launch", (t) => {
  const root = fixture(t);
  takeStateWarnings();
  fs.writeFileSync(path.join(root, "server-migration.json"), '{"complete": tr');
  assert.equal(migrateSpaces(root, profiles, "a"), true);
  assert.deepEqual(json(path.join(root, "server-migration.json")), { complete: true });
  assert.deepEqual(takeStateWarnings(), []);
  // With old files still in place nothing is assumed: the warning stays and the files are kept.
  const other = fixture(t);
  fs.writeFileSync(path.join(other, "server-migration.json"), "null");
  seed(other, "drafts.json", { drafts: { s: "草稿" } });
  assert.equal(migrateSpaces(other, profiles, "a"), false);
  assert.equal(fs.existsSync(path.join(other, "drafts.json")), true);
  assert.equal(fs.readFileSync(path.join(other, "server-migration.json"), "utf8"), "null");
  assert.ok(takeStateWarnings().some((message) => /迁移未完成/.test(message)));
});
