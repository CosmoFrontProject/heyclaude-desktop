// State recovery cases adapted from clouddev-base test/state-files.test.ts (MIT).
// Copyright (c) 2026 Waishnav and clouddev-base contributors; see ../../LICENSE.clouddev-base.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readStateFile, removeStaleTemporaries, takeStateWarnings, tightenAppStatePermissions, writePrivateAtomic } from "../src/main/state-files";
import { readStoredSettings, retireDirectSettings } from "../src/main/settings-state";
import { Scheduler } from "../src/main/scheduler";
import { TranscriptStore } from "../src/main/transcript-store";

function folder(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-state-"));
  takeStateWarnings();
  t.after(() => { takeStateWarnings(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return root;
}
const parse = (data: Buffer) => JSON.parse(data.toString("utf8"));
const mode = (file: string) => fs.statSync(file).mode & 0o777;
const scheduler = (file: string) => new Scheduler({ file, start: async () => "test-session", isRunning: () => false, onChange() {} });

for (const [label, bytes] of [["truncated", '{"private":"unfinished'], ["invalid shape", "null"]]) {
  test(`${label} settings, schedules and transcripts are backed up before empty startup state`, async (t) => {
    const root = folder(t);
    fs.mkdirSync(path.join(root, "sessions"));
    const files = [path.join(root, "settings.json"), path.join(root, "schedules.json"), path.join(root, "sessions", "test-session.json")];
    for (const file of files) fs.writeFileSync(file, bytes);
    const logs: string[] = [];
    t.mock.method(console, "error", (message: string) => logs.push(message));
    tightenAppStatePermissions(root);
    const settings = readStoredSettings(files[0]);
    assert.equal(settings.serverUrl, "ws://127.0.0.1:18787");
    assert.equal(settings.connections?.length, 0);
    const tasks = scheduler(files[1]);
    assert.deepEqual(tasks.list(), []);
    assert.deepEqual(tasks.prefs, { keepAwake: false });
    assert.deepEqual(new TranscriptStore(path.dirname(files[2])).list(), []);
    // Settings are replaced by a file that keeps the "ask every time" fallback; the rest stay absent.
    assert.deepEqual(JSON.parse(fs.readFileSync(files[0], "utf8")), { mode: "ask" });
    for (const file of files.slice(1)) assert.equal(fs.existsSync(file), false);
    for (const file of files) {
      const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));
      assert.equal(backups.length, 1);
      assert.equal(fs.readFileSync(path.join(path.dirname(file), backups[0]), "utf8"), bytes);
      assert.equal(mode(path.join(path.dirname(file), backups[0])), 0o600);
    }
    await tasks.tick(); // The scheduler's first automatic save cannot overwrite the corrupt bytes.
    assert.deepEqual(JSON.parse(fs.readFileSync(files[1], "utf8")).tasks, []);
    assert.equal(logs.length, 4);
    assert.equal(logs.filter((message) => message.includes("读不出来，已另存为")).length, 3);
    assert.equal(logs.filter((message) => message.includes("审批模式已改回“每次询问”")).length, 1);
    assert.ok(logs.every((message) => !message.includes("unfinished")));
    assert.equal(takeStateWarnings().length, 4);
    assert.deepEqual(takeStateWarnings(), []);
  });
}

test("atomic writes create a 0600 temporary inode and fsync file before rename, directory after", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  fs.writeFileSync(file, "old", { mode: 0o644 });
  const calls: string[] = [];
  const open = fs.openSync, sync = fs.fsyncSync, rename = fs.renameSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args);
    if (args[1] === "wx") {
      assert.equal(args[2], 0o600);
      assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600, "private before the first write");
      assert.equal(path.dirname(String(args[0])), root);
      calls.push("create");
    }
    return fd;
  });
  t.mock.method(fs, "fsyncSync", (fd: number) => { calls.push(fs.fstatSync(fd).isDirectory() ? "sync directory" : "sync file"); sync(fd); });
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => { calls.push("rename"); rename(...args); });
  writePrivateAtomic(file, "new");
  assert.deepEqual(calls, ["create", "sync file", "rename", "sync directory"]);
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  assert.equal(mode(file), 0o600);
  assert.equal(mode(root), 0o700);
  assert.deepEqual(fs.readdirSync(root), ["settings.json"]);
});

test("a failed temporary write preserves the original bytes and removes the temporary file", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  fs.writeFileSync(file, "original");
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    if (typeof args[0] === "number") { write(args[0], "partial"); throw new Error("injected disk failure"); }
    write(...args);
  });
  assert.throws(() => writePrivateAtomic(file, "replacement"), /injected disk failure/);
  assert.equal(fs.readFileSync(file, "utf8"), "original");
  assert.deepEqual(fs.readdirSync(root), ["settings.json"]);
});

test("startup restores 700 directories and 600 state files, transcripts and backups", (t) => {
  const root = folder(t), sessions = path.join(root, "sessions");
  fs.mkdirSync(sessions);
  const files = ["settings.json", "secrets.bin", "schedules.json", "settings.json.corrupt-previous", "sessions/test-session.json"].map((name) => path.join(root, name));
  for (const file of files) { fs.writeFileSync(file, "{}"); fs.chmodSync(file, 0o000); }
  fs.chmodSync(root, 0o755); fs.chmodSync(sessions, 0o755);
  tightenAppStatePermissions(root);
  assert.equal(mode(root), 0o700); assert.equal(mode(sessions), 0o700);
  for (const file of files) assert.equal(mode(file), 0o600);
});

test("an unreadable file is retained as unreadable and never invokes missing-state migration", (t) => {
  const root = folder(t), file = path.join(root, "secrets.bin");
  fs.writeFileSync(file, "encrypted fixture", { mode: 0o600 });
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) throw Object.assign(new Error("injected ACL denial"), { code: "EACCES" });
    return read(...args);
  });
  t.mock.method(console, "error", () => {});
  assert.equal(readStateFile(file, parse, () => assert.fail("must not import credentials")), undefined);
  const backup = fs.readdirSync(root).find((name) => name.startsWith("secrets.bin.unreadable-"))!;
  assert.ok(backup);
  assert.equal(read(path.join(root, backup), "utf8"), "encrypted fixture");
  assert.match(takeStateWarnings()[0], /读不出来，已另存为/);
});

test("failed backup keeps the original and prevents later scheduler persistence from replacing it", async (t) => {
  const root = folder(t), file = path.join(root, "schedules.json");
  fs.writeFileSync(file, "half JSON");
  t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("injected denial"), { code: "EACCES" }); });
  t.mock.method(console, "error", () => {});
  const tasks = scheduler(file);
  assert.deepEqual(tasks.list(), []);
  await assert.rejects(tasks.tick(), /未能备份/);
  assert.equal(fs.readFileSync(file, "utf8"), "half JSON");
  assert.match(takeStateWarnings()[0], /已保留原文件并暂停写入/);
});

test("startup warnings drain once and later failures go to the renderer sink once", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(file, "half JSON");
  readStateFile(file, parse);
  const live: string[] = [];
  assert.equal(takeStateWarnings((message) => live.push(message)).length, 1);
  readStateFile(file, parse);
  assert.equal(live.length, 0);
  const second = path.join(root, "schedules.json");
  fs.writeFileSync(second, "half JSON");
  readStateFile(second, parse);
  readStateFile(second, parse);
  assert.equal(live.length, 1);
  assert.match(live[0], /schedules.json.*已另存为/);
});

test("settings shape errors preserve their original bytes instead of silently losing connections", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(file, JSON.stringify({ connections: [{ kind: "unknown" }] }));
  assert.equal(readStoredSettings(file).connections?.length, 0);
  assert.ok(fs.readdirSync(root).some((name) => name.startsWith("settings.json.corrupt-")));
});


test("settings that cannot be read or hold an invalid mode fall back to asking every time", (t) => {
  const root = folder(t);
  const logs: string[] = [];
  t.mock.method(console, "error", (message: string) => logs.push(message));
  const valid = JSON.stringify({ mode: "ask", serverUrl: "ws://127.0.0.1:18787", allowBroadWorkspace: false });
  const cases: [string, string | null, string, RegExp | null][] = [
    ["missing", null, "auto", null], // a new install keeps the Auto default
    ["valid", valid, "ask", null],
    ["truncated", valid.slice(0, 20), "ask", /设置文件读不出来，审批模式已改回“每次询问”/],
    ["unknown mode", JSON.stringify({ mode: "ask-always" }), "ask", /审批模式无效，已改回“每次询问”/],
    ["no mode", JSON.stringify({ serverUrl: "ws://127.0.0.1:18787" }), "ask", /审批模式无效，已改回“每次询问”/],
    ["valid auto", JSON.stringify({ mode: "auto" }), "auto", null],
  ];
  for (const [label, bytes, expected, warning] of cases) {
    const file = path.join(root, `${label.replace(/ /g, "-")}.json`);
    if (bytes !== null) fs.writeFileSync(file, bytes);
    takeStateWarnings();
    logs.length = 0;
    assert.equal(readStoredSettings(file).mode, expected, label);
    const warnings = takeStateWarnings();
    if (warning) assert.ok(warnings.some((message) => warning.test(message)), label);
    else assert.deepEqual(warnings, [], label);
    // A second read (as on every later getSettings or after a restart) must not return to Auto.
    assert.equal(readStoredSettings(file).mode, expected, `${label} again`);
  }
  assert.ok(fs.readdirSync(root).some((name) => name.startsWith("truncated.json.corrupt-")));
});

test("a corrupt settings file whose backup failed still reads as ask", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(file, '{"mode":"auto"');
  t.mock.method(fs, "renameSync", () => { throw new Error("injected backup failure"); });
  assert.equal(readStoredSettings(file).mode, "ask");
  assert.equal(readStoredSettings(file).mode, "ask");
  assert.equal(fs.readFileSync(file, "utf8"), '{"mode":"auto"', "the original bytes are kept");
  t.mock.restoreAll();
  readStateFile(file, parse); // clear the write block for later tests
});

test("background scheduler catches persistence failure and continues with empty state", async (t) => {
  const root = folder(t), file = path.join(root, "schedules.json");
  fs.writeFileSync(file, "half JSON");
  t.mock.method(fs, "renameSync", () => { throw new Error("injected backup failure"); });
  const logs: string[] = [];
  t.mock.method(console, "error", (message: string) => logs.push(message));
  const tasks = scheduler(file);
  tasks.startTimer(10);
  try {
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.deepEqual(tasks.list(), []);
    assert.equal(fs.readFileSync(file, "utf8"), "half JSON");
    assert.ok(logs.some((message) => message.includes("定时任务自动保存失败")));
  } finally { tasks.stopTimer(); }
});

test("obsolete approval settings are silently ignored and old tool decisions display as local rules", t => {
  const root = folder(t);
  const file = path.join(root, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ mode: "auto", classifierModel: {}, classifierApiKey: false, classifierApiUrl: "unused",
    connections: [{ id: "login", kind: "ssh", host: "example.invalid", name: "登录", authMode: "claude-login", apiBaseUrl: "obsolete address" }] }));
  const settings = readStoredSettings(file);
  assert.equal(settings.mode, "auto");
  assert.equal(settings.connections?.[0].id, "login");
  assert.equal(Object.keys(settings).some(k => k.startsWith("classifier")), false);
  const id = "old-decision";
  fs.writeFileSync(path.join(root, id + ".json"), JSON.stringify({ meta: { id },
    items: [{ kind: "tool", status: "pending", decidedBy: "classifier", reason: "本机判断中…" }] }));
  const item = new TranscriptStore(root).load(id)?.items[0];
  assert.ok(item?.kind === "tool" && item.decidedBy === "rule" && item.reason === undefined);
  assert.deepEqual(takeStateWarnings(), ["服务器连接已统一为容器隔离、服务器直连、服务器上的 Claude 登录。"]);
  readStoredSettings(file);
  assert.deepEqual(takeStateWarnings(), []);
});

test("issue #72 D: a passing read failure never moves a good file aside; settings keep the last good value", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(file, JSON.stringify({ mode: "acceptEdits", connections: [{ id: "srv", kind: "ssh", host: "example.invalid", name: "服务器" }] }));
  assert.equal(readStoredSettings(file).connections?.[0]?.id, "srv");
  takeStateWarnings();
  const read = fs.readFileSync;
  const exhausted = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    return read(...args);
  });
  const during = readStoredSettings(file);
  assert.equal(during.connections?.[0]?.id, "srv", "the servers do not disappear");
  assert.equal(during.mode, "acceptEdits");
  exhausted.mock.restore();
  assert.deepEqual(fs.readdirSync(root), ["settings.json"], "nothing was set aside");
  assert.deepEqual(takeStateWarnings(), []);
});

test("issue #72 D: a read failure before any good read keeps the file in place and pauses writes until a read succeeds", (t) => {
  const root = folder(t), file = path.join(root, "schedules.json");
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(file, JSON.stringify({ tasks: [] }));
  const read = fs.readFileSync;
  const failing = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return read(...args);
  });
  assert.equal(readStateFile(file, parse), undefined);
  assert.throws(() => writePrivateAtomic(file, "{}"), /暂停写入/);
  assert.equal(read(file, "utf8"), JSON.stringify({ tasks: [] }));
  assert.deepEqual(fs.readdirSync(root), ["schedules.json"]);
  assert.match(takeStateWarnings()[0], /暂时读不出来（EIO）/);
  failing.mock.restore();
  assert.deepEqual(readStateFile(file, parse), { tasks: [] });
  assert.doesNotThrow(() => writePrivateAtomic(file, JSON.stringify({ tasks: [] })));
});

test("issue #72 D: settings set aside earlier never read as a new install, even when the fallback was not written", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(`${file}.corrupt-2026-11-20T08-00-00-000Z`, '{"mode":"auto"');
  assert.equal(readStoredSettings(file).mode, "ask");
  assert.equal(readStoredSettings(path.join(root, "other.json")).mode, "auto", "a real new install still starts in Auto");
});

test("issue #72 D: writes that fail while reading or retiring old settings do not stop startup", (t) => {
  const root = folder(t), file = path.join(root, "settings.json");
  const logs: string[] = [];
  t.mock.method(console, "error", (message: string) => logs.push(message));
  fs.writeFileSync(file, JSON.stringify({ mode: "ask", connections: [{ id: "old", kind: "ssh", host: "example.invalid", name: "旧", isolation: "none", authMode: "claude-login" }] }));
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[1] === "wx") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return open(...args);
  });
  const settings = readStoredSettings(file);
  assert.equal(settings.connections?.[0]?.id, "old");
  assert.ok(takeStateWarnings().some((message) => /没能写回设置文件/.test(message)));
  fs.writeFileSync(file, JSON.stringify({ mode: "ask", connections: [{ id: "direct", kind: "direct", name: "直连", serverUrl: "ws://192.0.2.1:8787", apiBaseUrl: "https://api.example.invalid", authMode: "api-key" }] }));
  let cleaned = false;
  assert.doesNotThrow(() => retireDirectSettings(file, () => { cleaned = true; }));
  assert.equal(cleaned, false, "the vault is not opened without the saved list");
  assert.ok(takeStateWarnings().some((message) => /停用直接地址连接的设置没能写入磁盘/.test(message)));
});

test("issue #72 D: temporaries left by a crash are removed at startup, nothing else", (t) => {
  const root = folder(t), sessions = path.join(root, "sessions");
  fs.mkdirSync(sessions);
  const uuid = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const stale = [path.join(root, `settings.json.123.${uuid}.tmp`), path.join(sessions, `abc.json.123.${uuid}.tmp`)];
  const kept = [path.join(root, "settings.json"), path.join(root, "notes.tmp"), path.join(sessions, `abc.json.124.${uuid}.tmp`)];
  for (const file of [...stale, ...kept]) fs.writeFileSync(file, "{}");
  const old = new Date(Date.now() - 3600_000);
  for (const file of [...stale, kept[1]]) fs.utimesSync(file, old, old);
  fs.symlinkSync(stale[0], path.join(root, `link.json.1.${uuid}.tmp`));
  fs.lutimesSync(path.join(root, `link.json.1.${uuid}.tmp`), old, old);
  assert.equal(removeStaleTemporaries([root, sessions, path.join(root, "missing")], Date.now() - 60_000), 2);
  for (const file of stale) assert.equal(fs.existsSync(file), false);
  for (const file of kept) assert.equal(fs.existsSync(file), true);
  assert.ok(fs.lstatSync(path.join(root, `link.json.1.${uuid}.tmp`)).isSymbolicLink(), "links are left alone");
});
