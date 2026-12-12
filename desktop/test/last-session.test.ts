import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { LastSessionStore, RESUME_RETRIES, RESUME_RETRY_MS, expiredRecord, lastViewed, resumeFailure, resumeRetryDelay, shouldAutoResume } from "../src/main/last-session";
import { queryTranscriptInfo, type SessionSocket } from "../src/main/session";
import { Socket } from "./session-socket";
import { readStoredSettings } from "../src/main/settings-state";
import type { SavedSession } from "../src/shared/types";

const meta = { connectionId: "first", localId: "local-session", id: "server-session", title: "", workspace: "/project", model: "", createdAt: 1, updatedAt: 1 };
const last = { connectionId: meta.connectionId, sessionId: meta.id };
const saved: SavedSession = { meta, items: [], resume: { sessionId: meta.id, secret: "fixture", serverUrl: "ws://localhost" } };
function stateFile(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-last-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "state.json");
}

test("only a viewed interactive session with a server ID is remembered", () => {
  assert.equal(lastViewed(last, { ...meta, id: meta.localId }, true), null);
  assert.deepEqual(lastViewed(null, meta, true), last);
  assert.equal(lastViewed(last, meta, false), last);
  assert.equal(lastViewed(null, meta, false), null);
  assert.equal(lastViewed(last, { ...meta, taskId: "scheduled" }, true), null);
  assert.equal(lastViewed(last, { ...meta, id: "other-session" }, false), null);
  assert.equal(lastViewed(last, { ...meta, connectionId: "second" }, false), null);
  assert.equal(lastViewed(last, null, false), null);
});

test("remember, replace and clear survive restart with private permissions; damaged records are ignored", t => {
  const file = stateFile(t);
  const store = new LastSessionStore(file);
  assert.equal(store.value, null);
  store.update(meta, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), last);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const restarted = new LastSessionStore(file);
  assert.deepEqual(restarted.value, last);
  restarted.update(null);
  assert.equal(new LastSessionStore(file).value, null);
  t.mock.method(console, "error", () => {});
  for (const invalid of ["{", '{"connectionId":"first","sessionId":"../invalid"}']) {
    writeFileSync(file, invalid);
    assert.equal(new LastSessionStore(file).value, null);
  }
});

test("startup needs the selected server, local interactive history and matching resume credentials", () => {
  assert.ok(shouldAutoResume(undefined, "first", last, saved));
  assert.ok(!shouldAutoResume(false, "first", last, saved));
  assert.ok(!shouldAutoResume(true, "second", last, saved));
  assert.ok(!shouldAutoResume(true, "first", last, { ...saved, connectionId: "second" }));
  assert.ok(!shouldAutoResume(true, "first", null, saved));
  assert.ok(!shouldAutoResume(true, "first", last, null));
  assert.ok(!shouldAutoResume(true, "first", last, { ...saved, resume: undefined }));
  assert.ok(!shouldAutoResume(true, "first", last, { ...saved, resume: { ...saved.resume!, sessionId: "other-session" } }));
  assert.ok(!shouldAutoResume(true, "first", last, { ...saved, meta: { ...meta, taskId: "scheduled" } }));
  assert.equal(resumeFailure(new Error(expiredRecord)), "没有自动接上上次的会话：服务器已不保留这个会话的记录");
  assert.equal(resumeFailure(new Error("无法连接服务器")), "没有自动接上上次的会话：无法连接服务器");
});

test("自动接续默认开启、显示回复建议默认关闭，只有布尔值可以覆盖", t => {
  const file = stateFile(t);
  assert.equal(readStoredSettings(file).autoResume, true);
  assert.equal(readStoredSettings(file).promptSuggestions, false);
  for (const value of [undefined, false, true, "false", 0, null]) {
    writeFileSync(file, JSON.stringify({ mode: "ask", autoResume: value, promptSuggestions: value, promptSuggestionsReset: true }));
    assert.equal(readStoredSettings(file).autoResume, value !== false);
    assert.equal(readStoredSettings(file).promptSuggestions, value === true);
  }
});

test("旧设置文件里的回复建议（旧默认 true）升级后关一次，之后用户再打开的保留", t => {
  const file = stateFile(t);
  writeFileSync(file, JSON.stringify({ mode: "ask", promptSuggestions: true }));
  const upgraded = readStoredSettings(file);
  assert.equal(upgraded.promptSuggestions, false);
  assert.equal(upgraded.promptSuggestionsReset, true); // written back with the next save
  writeFileSync(file, JSON.stringify({ ...upgraded, promptSuggestions: true }));
  assert.equal(readStoredSettings(file).promptSuggestions, true);
});

test("外观只认 light 和 dark，其余（包括 system）都是跟随系统", t => {
  const file = stateFile(t);
  assert.equal(readStoredSettings(file).theme, undefined);
  for (const [value, expected] of [["light", "light"], ["dark", "dark"], ["system", undefined], ["Dark", undefined], [1, undefined], [null, undefined]] as const) {
    writeFileSync(file, JSON.stringify({ mode: "ask", theme: value }));
    assert.equal(readStoredSettings(file).theme, expected, String(value));
  }
});

test("同时运行上限兼容旧设置，读取时检查整数和范围", t => {
  const file = stateFile(t);
  assert.equal(readStoredSettings(file).maxRunning, 4);
  for (const value of [undefined, null, "1", 0, 17, 2.5, 1, 9, 16]) {
    writeFileSync(file, JSON.stringify({ mode: "ask", maxRunning: value }));
    assert.equal(readStoredSettings(file).maxRunning, [1, 9, 16].includes(value as number) ? value : 4);
  }
});

test("a failed or cancelled retention probe is distinguishable from an expired transcript", async () => {
  function probe() {
    const socket = new Socket();
    const controller = new AbortController();
    const result = queryTranscriptInfo({ serverUrl: "ws://unused.invalid", token: "fixture", signal: controller.signal },
      saved.resume!, () => socket as unknown as SessionSocket);
    return { socket, controller, result };
  }
  const offline = probe();
  offline.socket.emit("error", new Error("offline"));
  await assert.rejects(offline.result, /无法连接服务器/);
  const cancelled = probe();
  cancelled.controller.abort();
  await assert.rejects(cancelled.result, /已取消接续/);
  assert.equal(cancelled.socket.online, false);
  const expired = probe();
  expired.socket.receive({ type: "transcript_info", sessionId: meta.id, available: false });
  assert.equal((await expired.result).available, false);
});

test("a failed continuation is retried for about 4.5 minutes, except failures retrying cannot fix", () => {
  const network = new Error("建立 SSH 隧道失败：连接超时");
  const delays = Array.from({ length: RESUME_RETRIES + 1 }, (_, i) => resumeRetryDelay(network, i + 1));
  assert.deepEqual(delays.slice(0, 6), RESUME_RETRY_MS);
  assert.equal(delays[RESUME_RETRIES - 1], 30_000);
  assert.equal(delays[RESUME_RETRIES], undefined, "then the failure shows");
  const total = delays.reduce<number>((a, b) => a + (b ?? 0), 0);
  assert.ok(total > 240_000 && total < 300_000, String(total));
  assert.equal(resumeRetryDelay(new Error("未能建立会话，请重试"), 1, "session_active"), 3000, "an old connection the server has not dropped yet");
  for (const reason of ["version_mismatch", "session_limit", "transcript_gone", "refused_4001", "replaced"]) assert.equal(resumeRetryDelay(new Error("x"), 1, reason), undefined, reason);
  for (const message of [expiredRecord, "本机没有这份会话的恢复凭据", "原服务器标识已更改，只能查看历史记录。", "这个会话的保存记录已更改，请重新打开",
    "本机记录与恢复凭据的会话编号不符", "会话不属于当前服务器", "当前服务器已切换", "「测试」所在服务器已删除", "「测试」的主机、端口或服务器地址已更改，请重新打开。",
    "「测试」的连接配置已更改，请重试。", "工作目录不存在：/tmp/x", "测试服务器尚未配置凭据", "直接地址连接已停用"]) {
    assert.equal(resumeRetryDelay(new Error(message), 1), undefined, message);
  }
  assert.equal(resumeRetryDelay(Object.assign(new Error("aborted"), { name: "AbortError" }), 1), undefined);
});
