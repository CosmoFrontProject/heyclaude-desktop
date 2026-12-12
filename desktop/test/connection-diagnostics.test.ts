import { spacePaths } from "../src/main/server-space";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { lstat, lutimes, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Socket } from "./session-socket";
import { LiveSession, type SessionConfig, type SessionSocket } from "../src/main/session";
import { ConnectionLog, CONNECTION_LOG_LINE_MAX, openLogFolder } from "../src/main/remote/connection-log";
import { classifySshFailure, isDefinitiveFailure, stopsRetryAtOnce } from "../src/main/remote/ssh-failures";
import { RemoteManager, connectionLogFile, sshArgs } from "../src/main/remote";
import { KEEP_SPARE_VERSIONS, pruneScript } from "../src/main/remote/scripts";
import { PROTOCOL_VERSION, type ClientMsg } from "../../src/protocol";
import type { RemoteState, SshConnection } from "../src/shared/types";
import { repo } from "./fixtures/managed-fixtures";
import { lightBundle, lines, remoteBin, stopLightServers } from "./fixtures/tunnel-fixtures";

// Issue #22: session connection records, coded refusals and protocol versions in the desktop client, SSH failures
// told apart by cause, and old server versions cleaned up after a deploy.
const exec = promisify(execFile);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const fakeSsh = path.join(repo, "desktop/test/fixtures/fake-ssh.mjs");
async function until(predicate: () => boolean | Promise<boolean>, label: string, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await pause(25); }
  assert.fail(`Timed out: ${label}`);
}

// Distinctive values that must never reach a log line.
const TOKEN = "tok-" + "a1".repeat(6), API_KEY = "sk-ant-api-4c3b2a19", SECRET = "secret-" + "b2".repeat(5), TEXT = "绝密的消息内容-71a2", COMMAND = "echo command-5b6c7d";

async function sessionFixture(config: Partial<SessionConfig> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-diag-"));
  await mkdir(path.join(root, "work"));
  const sockets: Socket[] = [];
  const log = new ConnectionLog(connectionLogFile(path.join(root, "app")));
  const session = new LiveSession({
    serverUrl: "ws://unused.invalid", serverIdentity: "ssh:test:tester@fake:2222", token: TOKEN, apiKey: API_KEY,
    model: "test", mode: "ask", ...config,
  }, path.join(root, "work"), { item() {}, status() {}, saved() {} }, () => { const s = new Socket(); sockets.push(s); return s as unknown as SessionSocket; },
  { log });
  const records = async () => (await lines(log.file)).filter((r) => r.kind === "session");
  return { root, session, sockets, socket: () => sockets.at(-1)!, log, records,
    async cleanup() { await session.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}
const ready = (extra: Record<string, unknown> = {}) => ({ type: "ready", sessionId: "5e55104e-aaaa-4bbb-8ccc-000000000001", secret: SECRET, resumed: false,
  nativeAuto: false, model: "test", seq: 1, ...extra }) as never;

test("session connections are logged: opened, established, who closed, retries and why the session gave up, without secrets", async () => {
  const f = await sessionFixture();
  try {
    f.socket().emit("open");
    const hello = f.socket().sent[0] as Extract<ClientMsg, { type: "hello" }>;
    assert.equal(hello.protocol, PROTOCOL_VERSION, "the client declares its protocol");
    // A server before protocol 2: ready without a version still works.
    f.socket().receive(ready());
    assert.equal(f.session.status, "ready");
    f.session.sendUser(TEXT);
    f.socket().receive({ type: "tool_call", id: "cmd", name: "read_file", input: { path: COMMAND }, seq: 2 });
    // The network drops (no close frame), the client retries and gets back in.
    f.socket().terminate();
    assert.equal(f.session.status, "reconnecting");
    f.session.reconnectNow();
    assert.equal(f.sockets.length, 2);
    f.socket().emit("open");
    f.socket().receive(ready({ resumed: "live", seq: 3 }));
    assert.equal(f.session.status, "ready");
    // A heartbeat timeout: this client closes it.
    f.session.dropConnection("heartbeat");
    f.session.reconnectNow();
    f.socket().emit("open");
    // The old server refuses the resume with a bare 4001: no reason, so the old explanation, and no more retries.
    f.socket().close(4001, "unauthorized");
    assert.equal(f.session.status, "closed");
    assert.ok(f.session.items.some((i) => i.kind === "notice" && /旧版服务器不说明原因.*会话恢复凭据/s.test(i.message)));
    f.session.reconnectNow();
    assert.equal(f.sockets.length, 3);

    const records = await f.records();
    const events = records.map((r) => r.event);
    assert.deepEqual(events.filter((e) => e === "connect").length, 3);
    const established = records.filter((r) => r.event === "established");
    assert.deepEqual(established.map((r) => [r.request, r.resumed, r.protocol]), [["new", "new", 1], ["live", "live", 1]]);
    assert.equal(typeof established[1].offlineMs, "number");
    const closed = records.filter((r) => r.event === "closed");
    assert.deepEqual(closed.map((r) => [r.by, r.code, r.clientReason]), [["network", 1006, undefined], ["client", 1006, "heartbeat"], ["server", 4001, undefined]]);
    assert.ok(closed.every((r) => typeof r.ms === "number"));
    assert.equal(typeof closed[0].connectedMs, "number");
    assert.ok(records.some((r) => r.event === "retry" && r.attempt === 1 && r.delayMs === 1000));
    assert.ok(records.some((r) => r.event === "gave_up" && r.reason === "refused_4001"));
    assert.ok(records.every((r) => r.server === "ssh:test:tester@fake:2222" && /^[0-9a-f-]{8}$/.test(r.session)));
    const raw = await readFile(f.log.file, "utf8");
    for (const value of [TOKEN, API_KEY, SECRET, TEXT, COMMAND, "command-5b6c7d"]) assert.ok(!raw.includes(value), `log holds ${value}`);
    assert.ok(raw.split("\n").every((line) => Buffer.byteLength(line) <= CONNECTION_LOG_LINE_MAX));
  } finally { await f.cleanup(); }
});

test("a long run of failed retries is logged at every 20th attempt only", async () => {
  const f = await sessionFixture();
  try {
    for (let i = 0; i < 45; i++) { f.socket().close(1006); f.session.reconnectNow(); }
    const records = await f.records();
    assert.deepEqual(records.filter((r) => r.event === "connect").map((r) => r.attempt), [0, 1, 2, 3, 4, 20, 40]);
    assert.deepEqual(records.filter((r) => r.event === "retry").map((r) => r.attempt), [1, 2, 3, 4, 20, 40]);
    assert.equal(records.filter((r) => r.event === "closed").length, 7);
  } finally { await f.cleanup(); }
});

test("a coded refusal is explained in Chinese, ends the session and is not retried", async () => {
  const cases = [
    [{ code: "unauthorized" }, /服务器 token 不对/],
    [{ code: "workspace_mismatch" }, /属于另一个工作文件夹/],
    [{ code: "version_mismatch", upgrade: "client", protocol: 3, minProtocol: 3 }, /客户端版本过旧：服务器使用协议 3，至少需要客户端协议 3。\n请升级 heyClaude 客户端/],
    [{ code: "session_limit", limit: 3 }, /已达上限（3 个）/],
    [{ code: "invented_later" }, /服务器拒绝了连接：refused for a reason this client does not know/],
  ] as const;
  for (const [frame, text] of cases) {
    const f = await sessionFixture();
    try {
      f.socket().emit("open");
      f.socket().receive({ type: "error", fatal: true, message: "refused for a reason this client does not know", ...frame } as never);
      f.socket().close(4001, "unauthorized");
      assert.equal(f.session.status, "closed", frame.code);
      assert.ok(f.session.items.some((i) => i.kind === "notice" && text.test(i.message)), `${frame.code}: ${JSON.stringify(f.session.items)}`);
      assert.ok(!f.session.items.some((i) => i.kind === "notice" && /旧版服务器/.test(i.message)), "the frame, not the close code, explains it");
      f.session.reconnectNow();
      assert.equal(f.sockets.length, 1);
      const records = await f.records();
      assert.ok(records.some((r) => r.event === "closed" && r.by === "server" && r.refusal === frame.code));
      assert.ok(records.some((r) => r.event === "gave_up" && r.reason === frame.code));
    } finally { await f.cleanup(); }
  }
  // A fork the server cannot make: nothing of it is kept.
  const fork = await sessionFixture({ fork: { sessionId: "source", secret: SECRET, serverUrl: "ssh:test:tester@fake:2222", items: [], title: "原会话", sourceId: "source", kind: "branch" } });
  try {
    fork.socket().emit("open");
    fork.socket().receive({ type: "error", code: "fork_failed", fatal: true, reason: "fork point not found", message: "The session could not be forked." } as never);
    assert.equal(fork.session.status, "closed");
    assert.ok(fork.session.items.some((i) => i.kind === "notice" && /找不到这条消息/.test(i.message)));
  } finally { await fork.cleanup(); }
});

test("turn failures are told apart, malformed messages are skipped, and a bad version or ready ends the connection", async () => {
  const f = await sessionFixture();
  try {
    f.socket().emit("open");
    f.socket().receive(ready({ protocol: PROTOCOL_VERSION }));
    f.session.sendUser("hi");
    f.socket().receive({ type: "turn_end", subtype: "success", seq: 2 });
    f.socket().receive({ type: "error", code: "rate_limited", status: 429, message: "The model API rate-limited this request; the turn did not complete.", seq: 3 } as never);
    f.socket().receive({ type: "error", code: "auth_failed", message: "The model API rejected the credentials; the turn did not complete.", seq: 4 } as never);
    const errors = f.session.items.filter((i) => i.kind === "error").map((i) => i.kind === "error" ? i.message : "");
    assert.match(errors[0], /^这一轮没有完成：模型服务限速（HTTP 429）/);
    assert.match(errors[1], /^这一轮没有完成：模型服务拒绝了认证/);
    assert.equal(f.session.status, "ready", "a failed turn keeps the session");
    // A call whose input is not an object is never run; one notice per message type; unknown types are skipped silently.
    f.session.sendUser("again");
    f.socket().receive({ type: "tool_call", id: "bad-1", name: "bash", input: COMMAND, seq: 5 } as never);
    f.socket().receive({ type: "tool_call", id: "bad-2", name: "bash", input: COMMAND, seq: 6 } as never);
    f.socket().receive({ type: "a_message_from_the_future", seq: 7 } as never);
    await pause(50);
    assert.ok(!f.socket().sent.some((m) => m.type === "tool_result" || m.type === "permission_response"));
    assert.equal(f.session.items.filter((i) => i.kind === "error" && /tool_call 消息格式不对/.test(i.message)).length, 1);
    assert.equal(f.session.items.filter((i) => i.kind === "error").length, 3);
    assert.ok((await f.records()).some((r) => r.event === "bad_message" && r.problem === "bad_shape" && r.type === "tool_call"));
    // Not JSON at all: this connection cannot go on.
    f.socket().emit("message", Buffer.from("{not json"));
    assert.equal(f.session.status, "closed");
  } finally { await f.cleanup(); }

  const v = await sessionFixture();
  try {
    v.socket().emit("open");
    v.socket().receive(ready({ protocol: 0 }));
    assert.equal(v.session.status, "closed");
    assert.ok(v.session.items.some((i) => i.kind === "notice" && /协议版本无效/.test(i.message)));
    assert.ok(v.socket().sent.some((m) => m.type === "close_session"), "the session the server just created is closed again");
    assert.ok((await v.records()).some((r) => r.event === "gave_up" && r.reason === "version_mismatch"));
  } finally { await v.cleanup(); }
});

test("connection log lines are capped, and the log folder opens owner-only (tests never open Finder)", async () => {
  const root = await mkdtemp("/tmp/hc-loglines-");
  try {
    const log = new ConnectionLog(connectionLogFile(root));
    const many = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`field${i}`, "x".repeat(1900)]));
    log.write("session", { event: "closed", ...many });
    log.write("session", { event: "closed", ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, "y".repeat(1900)])) });
    const written = (await readFile(log.file, "utf8")).trim().split("\n");
    assert.equal(written.length, 2);
    for (const line of written) assert.ok(Buffer.byteLength(line) <= CONNECTION_LOG_LINE_MAX, String(Buffer.byteLength(line)));
    assert.equal(JSON.parse(written[1]).truncated, true);
    const opened: string[] = [];
    const fresh = new ConnectionLog(connectionLogFile(path.join(root, "fresh")));
    assert.equal(await openLogFolder(fresh, (dir) => { opened.push(dir); return ""; }), path.dirname(fresh.file));
    assert.deepEqual(opened, [path.dirname(fresh.file)]);
    assert.equal((await stat(path.dirname(fresh.file))).mode & 0o777, 0o700);
    await assert.rejects(openLogFolder(fresh, () => "no application"), /未能打开日志文件夹/);
    const target = path.join(root, "elsewhere"); await mkdir(target);
    await mkdir(path.join(root, "linked"));
    await symlink(target, path.join(root, "linked", "logs"));
    await assert.rejects(openLogFolder(new ConnectionLog(connectionLogFile(path.join(root, "linked"))), () => ""), /不是普通目录/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// OpenSSH's own wording (OpenSSH 9.x / 10.x on macOS and Linux).
const STDERR = {
  host_key_changed: "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nHost key for fake has changed and you have requested strict checking.\nHost key verification failed.\n",
  host_key_unknown: "No ED25519 host key is known for fake and you have requested strict checking.\nHost key verification failed.\n",
  auth_denied: "tester@fake: Permission denied (publickey).\n",
  agent_refused: "sign_and_send_pubkey: signing failed for ED25519 \"/Users/x/.ssh/id_ed25519\" from agent: agent refused operation\ntester@fake: Permission denied (publickey).\n",
  dns: "ssh: Could not resolve hostname fake: nodename nor servname provided, or not known\n",
  refused: "ssh: connect to host fake port 2222: Connection refused\n",
  timeout: "ssh: connect to host 10.255.255.1 port 2222: Operation timed out\n",
  unreachable: "ssh: connect to host fake port 2222: No route to host\n",
  closed: "kex_exchange_identification: Connection closed by remote host\nConnection closed by 203.0.113.9 port 2222\n",
  ssh_failed: "ssh: something nobody has seen before\n",
} as const;

test("SSH failures are classified by cause: the first line says what happened, the rest what to check, and whether retrying helps", () => {
  for (const [reason, stderr] of Object.entries(STDERR)) {
    const failure = classifySshFailure(stderr, "ssh -p 2222 tester@fake");
    assert.equal(failure.reason, reason, stderr);
    const [cause, ...check] = failure.message.split("\n");
    assert.ok(cause.length > 4 && check.join("").length > 4, reason);
    assert.equal(failure.retry, ["dns", "refused", "timeout", "unreachable", "closed", "ssh_failed"].includes(reason), reason);
    assert.match(failure.message, failure.retry ? /可以稍后重试/ : /处理之前重试不会成功/);
  }
  // Linux wording too.
  assert.equal(classifySshFailure("ssh: Could not resolve hostname fake: Name or service not known\n", "ssh fake").reason, "dns");
  assert.equal(classifySshFailure("ssh: connect to host fake port 22: Connection timed out\n", "ssh fake").reason, "timeout");
  assert.equal(classifySshFailure("Warning: Permanently added 'fake' (ED25519) to the list of known hosts.\nConnection reset by peer\n", "ssh fake").reason, "closed");
  const changed = classifySshFailure(STDERR.host_key_changed, "ssh -p 2222 tester@fake");
  assert.equal(changed.stop, true);
  assert.match(changed.message, /^服务器的 SSH 主机指纹和上次记录的不一致/);
  assert.match(changed.message, /ssh-keygen -R/);
  assert.ok(stopsRetryAtOnce("host_key_changed") && !stopsRetryAtOnce("auth_denied"));
  assert.ok(isDefinitiveFailure("auth_denied") && isDefinitiveFailure("forward_refused") && !isDefinitiveFailure("timeout"));
});

async function managedFixture(t: { after(fn: () => Promise<void>): void }, pollIntervalMs = 60000) {
  const root = await mkdtemp("/tmp/hc-diag-"), home = path.join(root, "home"), bin = path.join(root, "bin"), bundle = path.join(root, "bundle");
  await mkdir(home); await remoteBin(bin); await lightBundle(bundle);
  const failFile = path.join(root, "ssh-fails");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, FAKE_SSH_HOME: home, FAKE_SSH_FAIL_FILE: failFile };
  const states: RemoteState[] = [];
  const dataDir = path.join(root, "data");
  const manager = new RemoteManager({ dataDir, bundleDir: bundle, sshBinary: fakeSsh, sshEnv: env, pollIntervalMs, onState: (state) => states.push(state) });
  const profile: SshConnection = { id: "diag", name: "诊断测试", kind: "ssh", host: "tester@fake:2222", isolation: "none", egress: "direct",
    authMode: "api-key", apiBaseUrl: "https://api.anthropic.com", stripBetas: false, nativeAuto: false, hasApiKey: false, hasToken: false };
  t.after(async () => {
    await manager.dispose(); await stopLightServers(home); await pause(100);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const killMaster = async () => {
    const control = (await readdir(path.join(dataDir, "ssh")))[0];
    const checked = await exec(fakeSsh, sshArgs("fake", path.join(dataDir, "ssh", control), ["-O", "check"], "control"));
    process.kill(Number(/pid=(\d+)/.exec(checked.stdout)![1]), "SIGTERM");
  };
  return { root, home, bin, env, states, manager, profile, failFile, killMaster, log: spacePaths(dataDir, profile.id).log };
}

test("fake ssh: each kind of ssh stderr fails the connection with its own reason, logged without secrets", { timeout: 60000 }, async (t) => {
  const f = await managedFixture(t);
  for (const [reason, stderr] of Object.entries(STDERR)) {
    await writeFile(f.failFile, stderr);
    const error = await f.manager.connect(f.profile).then(() => undefined, (e: Error) => e);
    assert.ok(error, reason);
    const expected = classifySshFailure(stderr, "ssh -p 2222 tester@fake");
    assert.equal(error.message, `检查服务器失败：${expected.message}`, reason);
    assert.ok((await lines(f.log)).some((r) => r.event === "ssh_failure" && r.op === "master" && r.reason === reason && r.retry === expected.retry), reason);
  }
  await unlink(f.failFile);
  await f.manager.connect(f.profile);
  assert.equal(f.manager.getState(f.profile.id).step, "ready");
  const token = (await readFile(path.join(f.home, ".heyclaude", "token"), "utf8")).trim();
  assert.ok(!(await readFile(f.log, "utf8")).includes(token));
});

test("a changed host key stops every automatic retry at once; a refused key stops after a few; connecting again tries", { timeout: 60000 }, async (t) => {
  const f = await managedFixture(t, 100);
  await f.manager.connect(f.profile);
  await writeFile(f.failFile, STDERR.host_key_changed);
  await f.killMaster();
  await until(() => f.states.some((s) => s.problem?.retryStopped), "retries stop");
  const problems = f.states.filter((s) => s.problem);
  assert.equal(problems.length, 1, "stopped on the first failure");
  assert.match(problems[0].message, /^重新连接失败：服务器的 SSH 主机指纹和上次记录的不一致.*已停止自动重试/s);
  const attempts = async () => (await lines(f.log)).filter((r) => r.event === "ssh_failure").length;
  const before = await attempts();
  await pause(500);
  // Waking from sleep or the network coming back (reconnect) does not retry either.
  await f.manager.reconnect(f.profile.id);
  assert.equal(await attempts(), before, "nothing retries around a changed host key");
  // The user checked the key and connects again.
  await unlink(f.failFile);
  await f.manager.connect(f.profile);
  assert.equal(f.manager.getState(f.profile.id).step, "ready");

  f.states.length = 0;
  await writeFile(f.failFile, STDERR.auth_denied);
  await f.killMaster();
  await until(() => f.states.some((s) => s.problem?.retryStopped), "retries stop after refused keys");
  assert.equal(f.states.filter((s) => s.problem).length, 3);
  assert.match(f.states.find((s) => s.problem)!.message, /服务器拒绝了 SSH 登录.*第 1 次失败/s);
});

test("a connection that fails at startup is retried by health checks and comes back without a click", { timeout: 60000 }, async (t) => {
  const f = await managedFixture(t, 100);
  await writeFile(f.failFile, STDERR.timeout);
  await assert.rejects(f.manager.connect(f.profile), /检查服务器失败/);
  await unlink(f.failFile);
  await until(() => f.manager.getState(f.profile.id).step === "ready", "reconnected by itself");

  // A changed host key still stops at once: one automatic attempt finds it again, then nothing retries.
  const g = await managedFixture(t, 100);
  await writeFile(g.failFile, STDERR.host_key_changed);
  await assert.rejects(g.manager.connect(g.profile));
  await until(() => g.states.some((s) => s.problem?.retryStopped), "retries stop");
  const attempts = async () => (await lines(g.log)).filter((r) => r.event === "ssh_failure").length;
  const before = await attempts();
  await pause(600);
  assert.equal(await attempts(), before, "nothing retries around a changed host key");
});

test("one failed health check no longer leaves the error up after the next check finds the same server", { timeout: 60000 }, async (t) => {
  const f = await managedFixture(t, 100);
  await f.manager.connect(f.profile);
  const url = (f.manager.readyEndpoint(f.profile.id))!.getUrl();
  await writeFile(f.failFile, STDERR.timeout);
  await until(() => f.manager.getState(f.profile.id).step === "error", "the check failed");
  await unlink(f.failFile);
  await until(() => f.manager.getState(f.profile.id).step === "ready", "back to connected by itself");
  assert.equal(f.manager.getState(f.profile.id).message, "连接已恢复");
  assert.equal(f.manager.readyEndpoint(f.profile.id)?.getUrl(), url, "same tunnel, nothing rebuilt");
});

const remoteVersionDir = async (server: string, name: string, ageMs: number) => {
  await mkdir(path.join(server, name), { recursive: true });
  await writeFile(path.join(server, name, "server.mjs"), "// old\n");
  await mkdir(path.join(server, name, "node_modules", "pkg"), { recursive: true });
  await writeFile(path.join(server, name, "node_modules", "pkg", "index.js"), "x");
  const at = new Date(Date.now() - ageMs);
  await utimes(path.join(server, name), at, at);
};

test("after a deploy, old server versions are removed; current, running and the newest spare are kept, nothing else is touched", { timeout: 60000 }, async (t) => {
  const f = await managedFixture(t);
  const base = path.join(f.home, ".heyclaude"), server = path.join(base, "server");
  const hour = 3_600_000;
  await remoteVersionDir(server, "old-newest-c", 2 * hour);
  await remoteVersionDir(server, "old-middle", 5 * hour);
  await remoteVersionDir(server, "old-oldest-c", 50 * hour);
  await mkdir(path.join(server, ".install-" + "a".repeat(24)));
  await utimes(path.join(server, ".install-" + "a".repeat(24)), new Date(Date.now() - 2 * hour), new Date(Date.now() - 2 * hour));
  await mkdir(path.join(server, ".install-" + "b".repeat(24))); // an install that may still be running
  await mkdir(path.join(server, "notes")); // not ours: no server.mjs
  const outside = path.join(f.root, "outside"); await remoteVersionDir(outside, "v", 100 * hour);
  await symlink(path.join(outside, "v"), path.join(server, "linked-version"));
  await mkdir(path.join(base, "managed-sessions", "abc"), { recursive: true });
  await writeFile(path.join(base, "managed-sessions", "abc", "transcript.jsonl"), "keep\n");
  await mkdir(path.join(f.home, "heyclaude"), { recursive: true });
  await writeFile(path.join(f.home, "heyclaude", "server.mjs"), "hand deployed\n");

  await f.manager.connect(f.profile);
  await until(async () => (await lines(f.log)).some((r) => r.event === "prune"), "prune ran");
  const record = (await lines(f.log)).find((r) => r.event === "prune")!;
  assert.equal(record.result, "done");
  const left = (await readdir(server)).sort();
  assert.deepEqual(left, [".install-" + "b".repeat(24), "current", "linked-version", "notes", "old-newest-c", "tunnel-check-v1"].sort());
  assert.equal(KEEP_SPARE_VERSIONS, 1);
  assert.deepEqual(record.removed.split(" ").sort(), [".install-" + "a".repeat(24), "old-middle", "old-oldest-c"].sort());
  assert.ok((await lstat(path.join(server, "linked-version"))).isSymbolicLink());
  assert.ok((await stat(path.join(outside, "v", "server.mjs"))).isFile(), "a symlink is never followed");
  assert.equal(await readFile(path.join(base, "managed-sessions", "abc", "transcript.jsonl"), "utf8"), "keep\n");
  assert.equal(await readFile(path.join(f.home, "heyclaude", "server.mjs"), "utf8"), "hand deployed\n");
});

test("the prune script keeps the version run/server.json names and does nothing while the server has sessions", { timeout: 30000 }, async () => {
  const root = await mkdtemp("/tmp/hc-prune-"), home = path.join(root, "home"), bin = path.join(root, "bin");
  const base = path.join(home, ".heyclaude"), server = path.join(base, "server");
  let sessions = 1;
  const status = http.createServer((_req, res) => res.end(JSON.stringify({ pid: process.pid, version: "run-v", startedAt: "2026-11-17T00:00:00.000Z", sessions })));
  status.listen(0, "127.0.0.1"); await once(status, "listening");
  try {
    await remoteBin(bin);
    for (const [name, age] of [["run-v", 90], ["run-v-c", 80], ["current-v", 70], ["spare-v", 1], ["gone-v", 60]] as const) await remoteVersionDir(server, name, age * 3_600_000);
    await symlink("current-v", path.join(server, "current"));
    await symlink("current-v", path.join(server, "current-" + "c".repeat(16)));
    await lutimes(path.join(server, "current-" + "c".repeat(16)), new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000));
    await mkdir(path.join(base, "run"), { recursive: true });
    await writeFile(path.join(base, "token"), "f".repeat(64) + "\n", { mode: 0o600 });
    await writeFile(path.join(base, "run", "server.json"), JSON.stringify({ pid: process.pid, port: (status.address() as net.AddressInfo).port, version: "run-v", startedAt: "2026-11-17T00:00:00.000Z" }));
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_SSH_HOME: home };
    const control = path.join(root, "control");
    const prune = async () => JSON.parse((await exec(fakeSsh, [...sshArgs("fake", control, [], "exec"), pruneScript()], { env })).stdout);
    assert.deepEqual(await prune(), { skipped: "sessions_active" });
    assert.equal((await readdir(server)).length, 7, "nothing removed while a session runs");
    sessions = 0;
    const result = await prune();
    assert.deepEqual(result.removed.sort(), ["current-" + "c".repeat(16), "gone-v"]);
    assert.deepEqual(result.kept.sort(), ["current-v", "run-v", "run-v-c", "spare-v"]);
    const left = await readdir(server);
    for (const name of ["run-v", "run-v-c", "current-v", "spare-v", "current"]) assert.ok(left.includes(name), name);
    assert.ok(!left.includes("gone-v"));
    // A dead direct-mode server: its run file still protects its version.
    status.close();
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
    await writeFile(path.join(base, "run", "server.json"), JSON.stringify({ pid: Number(dead), port: 1, version: "run-v", startedAt: "2026-11-17T00:00:00.000Z" }));
    await remoteVersionDir(server, "another-v", 30 * 3_600_000);
    const again = await prune();
    assert.deepEqual(again.removed, ["another-v"]);
    assert.ok((await readdir(server)).includes("run-v"));
  } finally {
    status.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("low memory leaves the previous CLI live and disconnect rechecks current activity", async () => {
  const a = await sessionFixture(), b = await sessionFixture();
  try {
    a.socket().emit("open"); a.socket().receive(ready());
    b.socket().emit("open");
    const memory = { available: 1, needed: 512, limit: 8192 };
    b.socket().receive({ type: "error", code: "memory_low", fatal: true, message: "Low memory.", memory });
    assert.deepEqual(b.session.memoryLow, memory);
    assert.equal(a.session.status, "ready");
    assert.equal(a.socket().sent.some(m => m.type === "close_session"), false);
    a.session.sendUser("测试");
    assert.throws(() => a.session.disconnectIdle(), /只能断开空闲会话/);
    a.socket().receive({ type: "turn_end", subtype: "success", seq: 2 });
    const stopped = a.session.disconnectIdle();
    a.socket().close();
    await stopped;
    assert.equal(a.socket().sent.filter(m => m.type === "close_session").length, 1);
  } finally { await Promise.all([a.cleanup(), b.cleanup()]); }
});
