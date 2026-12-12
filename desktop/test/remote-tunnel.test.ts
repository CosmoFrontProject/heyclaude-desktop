import { spacePaths } from "../src/main/server-space";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { ConnectionLog, RemoteManager, checkRetryDelay, connectionLogFile, sshArgs, type RemoteOptions } from "../src/main/remote";
import { redactLogText } from "../src/main/remote/connection-log";
import { classifyTunnelFailure, probeTunnel, tunnelNeedsRemoteCheck } from "../src/main/remote/ssh-failures";
import { repo } from "./fixtures/managed-fixtures";
import { lightBundle, lines, remoteBin, stopLightServers } from "./fixtures/tunnel-fixtures";
import type { RemoteState, SshConnection } from "../src/shared/types";

const exec = promisify(execFile);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const fakeSsh = path.join(repo, "desktop/test/fixtures/fake-ssh.mjs");
async function until(predicate: () => boolean | Promise<boolean>, label: string, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await pause(25); }
  assert.fail(`Timed out: ${label}`);
}
async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}
const close = (server: net.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

test("every ssh call overrides inherited forwarding; only the master and remote commands clear config forwards", () => {
  const always = ["ForwardAgent=no", "ForwardX11=no", "RemoteCommand=none", "RequestTTY=no", "BatchMode=yes", "StrictHostKeyChecking=yes"];
  for (const call of ["master", "exec", "control"] as const) {
    const args = sshArgs("alice@example.test:2222", "/tmp/control", call === "control" ? ["-O", "forward", "-L", "127.0.0.1:1:/tmp/s"] : [], call);
    for (const option of always) assert.ok(args.includes(option), `${call} ${option}`);
    assert.equal(args.includes("ClearAllForwardings=yes"), call !== "control", call);
    // Control requests talk to our own master only; ssh_config there would add its LocalForward/RemoteForward to the master.
    assert.deepEqual(args.slice(0, 2), call === "control" ? ["-F", "/dev/null"] : ["-o", "BatchMode=yes"]);
    assert.equal(args.includes(`ControlMaster=yes`), call === "master");
    assert.deepEqual(args.slice(-2), ["--", "alice@example.test"]);
    assert.equal(args[args.indexOf("-p") + 1], "2222");
  }
});

test("tunnel failures are classified from the probe, OpenSSH master stderr and the server-side check", () => {
  const closed = { kind: "closed" } as const;
  // Strings as printed by OpenSSH 10.2p1 (remote-sshd.test.ts reproduces them against a real sshd).
  const prohibited = "channel 1: open failed: administratively prohibited: open failed\n";
  const openFailed = "channel 1: open failed: connect failed: open failed\n";
  const refusedTcp = "channel 3: open failed: connect failed: Connection refused\n";
  assert.equal(classifyTunnelFailure({ probe: closed, stderr: prohibited, socket: false }).reason, "forward_refused");
  assert.equal(classifyTunnelFailure({ probe: closed, stderr: refusedTcp, socket: false }).reason, "no_listener");
  assert.equal(tunnelNeedsRemoteCheck({ probe: closed, stderr: prohibited }), false);
  assert.equal(tunnelNeedsRemoteCheck({ probe: closed, stderr: openFailed }), true);
  assert.equal(tunnelNeedsRemoteCheck({ probe: closed, stderr: "" }), true);
  // sshd says the same thing for AllowStreamLocalForwarding no and for a socket nobody listens on.
  const refused = classifyTunnelFailure({ probe: closed, stderr: openFailed, socket: true, remoteAnswering: true });
  assert.equal(refused.reason, "forward_refused"); assert.match(refused.message, /AllowStreamLocalForwarding no/);
  assert.equal(classifyTunnelFailure({ probe: closed, stderr: openFailed, socket: true, remoteAnswering: false }).reason, "no_listener");
  assert.equal(classifyTunnelFailure({ probe: closed, stderr: openFailed, socket: true }).reason, "tunnel_closed");
  for (const detail of ["status", "body", "identity"] as const) {
    const wrong = classifyTunnelFailure({ probe: { kind: "unexpected", detail }, stderr: "", socket: true });
    assert.equal(wrong.reason, "wrong_service"); assert.match(wrong.message, /不是本服务/);
  }
  assert.equal(classifyTunnelFailure({ probe: { kind: "timeout" }, stderr: "", socket: true }).reason, "tunnel_timeout");
  assert.equal(classifyTunnelFailure({ probe: { kind: "timeout" }, stderr: prohibited, socket: true }).reason, "forward_refused");
});

test("tunnel probe needs the token-checked status of the expected server instance", async () => {
  const token = "a".repeat(64), expected = { pid: 4242, startedAt: "2026-11-17T00:00:00.000Z" };
  let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void = () => {};
  const server = http.createServer((req, res) => reply(req, res));
  const port = await listen(server);
  try {
    reply = (req, res) => {
      if (req.url !== "/status" || req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
      res.end(JSON.stringify({ ...expected, version: "v", sessions: 0 }));
    };
    assert.deepEqual(await probeTunnel(port, token, expected), { kind: "ok" });
    assert.deepEqual(await probeTunnel(port, "b".repeat(64), expected), { kind: "unexpected", detail: "status" });
    assert.deepEqual(await probeTunnel(port, token, { ...expected, pid: 1 }), { kind: "unexpected", detail: "identity" });
    assert.deepEqual(await probeTunnel(port, token, { ...expected, startedAt: "2026-11-16T00:00:00.000Z" }), { kind: "unexpected", detail: "identity" });
    reply = (_req, res) => res.end("<html>another service</html>");
    assert.deepEqual(await probeTunnel(port, token, expected), { kind: "unexpected", detail: "body" });
    reply = () => { /* never answers */ };
    assert.deepEqual(await probeTunnel(port, token, expected, 300), { kind: "timeout" });
  } finally { server.closeAllConnections(); await close(server); }
  const accepted = new Set<net.Socket>();
  const garbage = net.createServer((socket) => { accepted.add(socket); socket.on("error", () => {}); socket.end("SSH-2.0-not-http\r\n\r\n"); });
  const reset = net.createServer((socket) => { accepted.add(socket); socket.on("error", () => {}); socket.resetAndDestroy(); });
  try {
    assert.deepEqual(await probeTunnel(await listen(garbage), token, expected), { kind: "unexpected", detail: "body" });
    assert.deepEqual(await probeTunnel(await listen(reset), token, expected), { kind: "closed" });
  } finally { for (const socket of accepted) socket.destroy(); await close(garbage); await close(reset); }
  assert.deepEqual(await probeTunnel(port, token, expected), { kind: "refused" });
});

test("connection log is owner-only, size-capped, redacted and never throws", async () => {
  const root = await mkdtemp("/tmp/hc-connlog-");
  try {
    const file = connectionLogFile(root);
    assert.equal(file, path.join(root, "logs", "connection.log"));
    const log = new ConnectionLog(file, 2048);
    const token = "ab12".repeat(16);
    log.write("ssh", { connection: "c1", event: "ssh", op: "-O forward", code: 255, stderr: `Bearer ${token}\nchannel 1: open failed\x1b[31m\x07 https://claude.ai/oauth?code=xyz&state=abc token=${token}`, ignored: undefined });
    const [first] = await lines(file);
    assert.equal(first.kind, "ssh"); assert.equal(first.op, "-O forward"); assert.equal(first.code, 255); assert.ok(Date.parse(first.time));
    assert.ok(!("ignored" in first));
    const raw = await readFile(file, "utf8");
    assert.ok(!raw.includes(token)); assert.ok(!raw.includes("xyz")); assert.ok(!raw.includes("state=abc")); assert.ok(!/\\u001b|\\u0007/.test(raw));
    assert.match(first.stderr, /channel 1: open failed/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
    // #22 adds session records to the same file.
    log.write("session", { connection: "c1", event: "closed", code: 1006 });
    for (let i = 0; i < 100; i++) log.write("ssh", { event: "state", step: "tunnel", message: "x".repeat(100) });
    const sizes = [(await stat(file)).size, (await stat(`${file}.1`)).size];
    assert.ok(sizes.every((size) => size <= 2048), String(sizes));
    assert.equal((await stat(`${file}.1`)).mode & 0o777, 0o600);
    assert.ok(redactLogText("y".repeat(5000)).length < 2100);
    // A symlinked log directory or file is never followed.
    const other = path.join(root, "elsewhere"); await mkdir(other);
    const linked = path.join(root, "linked"); await symlink(other, linked);
    new ConnectionLog(path.join(linked, "connection.log")).write("ssh", { event: "x" });
    assert.deepEqual(await readdir(other), []);
    const target = path.join(root, "target.txt"); await writeFile(target, "keep\n");
    await mkdir(path.join(root, "logs2"), { mode: 0o700 }); await symlink(target, path.join(root, "logs2", "connection.log"));
    new ConnectionLog(path.join(root, "logs2", "connection.log")).write("ssh", { event: "x" });
    assert.equal(await readFile(target, "utf8"), "keep\n");
    assert.ok((await lstat(path.join(root, "logs2", "connection.log"))).isSymbolicLink());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("health-check backoff grows from one poll to five minutes", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 50].map((n) => checkRetryDelay(n)), [5000, 15000, 30000, 60000, 120000, 300000, 300000]);
  assert.equal(checkRetryDelay(2, 100), 300);
  // While conversations use the connection: never more than 15 s between automatic retries.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 50].map((n) => checkRetryDelay(n, 5000, true)), [5000, 15000, 15000, 15000, 15000, 15000, 15000]);
  assert.equal(checkRetryDelay(3, 100, true), 600, "a short test poll stays short");
  assert.equal(checkRetryDelay(1, 30_000, true), 30_000, "never faster than the poll itself");
});

async function fakeFixture(t: { after(fn: () => Promise<void>): void }, extraEnv: Record<string, string> = {}, pollIntervalMs = 60000,
  options: Pick<RemoteOptions, "statusViaTunnel" | "fullStatusMs"> = { statusViaTunnel: false }) {
  const root = await mkdtemp("/tmp/hc-tunnel-"), home = path.join(root, "home"), bin = path.join(root, "bin"), bundle = path.join(root, "bundle");
  await mkdir(home); await remoteBin(bin); await lightBundle(bundle);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, FAKE_SSH_HOME: home, ...extraEnv };
  const states: RemoteState[] = [];
  const dataDir = path.join(root, "data");
  const manager = new RemoteManager({ dataDir, bundleDir: bundle, sshBinary: fakeSsh, sshEnv: env, pollIntervalMs, onState: (state) => states.push(state), ...options });
  const profile: SshConnection = { id: "tunnel", name: "隧道测试", kind: "ssh", host: "tester@fake:2222", isolation: "none", egress: "direct",
    authMode: "api-key", apiBaseUrl: "https://api.anthropic.com", stripBetas: false, nativeAuto: false, hasApiKey: false, hasToken: false };
  t.after(async () => {
    await manager.dispose(); await stopLightServers(home); await pause(100);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const token = async () => (await readFile(path.join(home, ".heyclaude", "token"), "utf8")).trim();
  return { root, home, env, states, manager, profile, log: spacePaths(dataDir, profile.id).log, token };
}

test("fake ssh like OpenSSH: a refused socket forward fails the connection with the sshd reason, never 'ready'", { timeout: 30000 }, async (t) => {
  const f = await fakeFixture(t, { FAKE_SSH_REFUSE_STREAMLOCAL: "1" });
  await assert.rejects(f.manager.connect(f.profile), /建立 SSH 隧道失败：服务器的 sshd 拒绝了这条转发.*AllowStreamLocalForwarding no/);
  assert.ok(!f.states.some((s) => s.step === "ready"), "a tunnel that answers nothing must not show as connected");
  assert.equal(f.manager.getState(f.profile.id).step, "error");
  const log = await lines(f.log), raw = await readFile(f.log, "utf8"), token = await f.token();
  assert.ok(log.some((r) => r.op === "master" && /channel \d+: open failed: connect failed: open failed/.test(r.stderr ?? "")), "master stderr is kept");
  assert.ok(log.some((r) => r.event === "verify" && r.result === "closed" && r.reason === "forward_refused" && r.remoteAnswering === true));
  assert.ok(log.some((r) => r.op === "-O forward" && r.code === 0));
  for (const op of ["probe", "token", "configure", "start"]) assert.ok(log.some((r) => r.op === op && r.code === 0), op);
  assert.ok(log.some((r) => r.event === "state" && r.step === "error"));
  assert.ok(!raw.includes(token), "the token never reaches the log");
  assert.ok(!raw.includes('\\"token\\"'), "remote stdout is not logged");
  assert.ok(!JSON.stringify(f.states).includes(token));
  assert.equal((await stat(f.log)).mode & 0o777, 0o600);
});

test("fake ssh: a forwarded path answered by another program is reported as not this service", { timeout: 30000 }, async (t) => {
  const decoyDir = await mkdtemp("/tmp/hc-decoy-"), decoyPath = path.join(decoyDir, "s.sock");
  const decoy = http.createServer((_req, res) => res.end(JSON.stringify({ pid: 1, startedAt: "2020-01-01T00:00:00.000Z" })));
  decoy.listen(decoyPath); await once(decoy, "listening");
  t.after(async () => { decoy.closeAllConnections(); await close(decoy); await rm(decoyDir, { recursive: true, force: true }); });
  const f = await fakeFixture(t, { FAKE_SSH_DECOY_SOCKET: decoyPath });
  await assert.rejects(f.manager.connect(f.profile), /回答的不是本服务（进程编号或启动时间与服务器记录不符）/);
  assert.ok(!f.states.some((s) => s.step === "ready"));
  assert.ok((await lines(f.log)).some((r) => r.event === "verify" && r.detail === "identity" && r.reason === "wrong_service"));
});

test("health checks back off on tunnel failures, stop after definitive ones, and an explicit reconnect still tries", { timeout: 30000 }, async (t) => {
  const f = await fakeFixture(t, {}, 100);
  const endpoint = await f.manager.connect(f.profile);
  assert.match(endpoint.getUrl(), /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(f.manager.getState(f.profile.id).step, "ready");
  assert.ok((await lines(f.log)).some((r) => r.event === "verify" && r.result === "ok"));
  // The next master the manager spawns runs under an sshd that refuses socket forwarding.
  f.env.FAKE_SSH_REFUSE_STREAMLOCAL = "1";
  const control = (await readdir(path.join(f.root, "data", "ssh")))[0];
  const checked = await exec(fakeSsh, sshArgs("fake", path.join(f.root, "data", "ssh", control), ["-O", "check"], "control"));
  process.kill(Number(/pid=(\d+)/.exec(checked.stdout)![1]), "SIGTERM");
  await until(() => f.states.some((s) => s.problem?.retryStopped), "automatic retries stop");
  const problems = f.states.filter((s) => s.problem);
  assert.equal(problems.length, 3);
  assert.match(problems[0].message, /拒绝了这条转发.*（第 1 次失败，1 秒后自动重试）$/);
  assert.match(problems[2].message, /已停止自动重试/);
  assert.ok(problems.every((s) => s.problem!.reason === problems[0].problem!.reason), "the reason stays stable across retries");
  const refusals = async () => (await lines(f.log)).filter((r) => r.event === "verify" && r.reason === "forward_refused").length;
  assert.equal(await refusals(), 3);
  await pause(500);
  assert.equal(await refusals(), 3, "no automatic retry after stopping");
  await f.manager.reconnect(f.profile.id);
  assert.equal(await refusals(), 4, "an explicit reconnect bypasses the stop");
  // Fixing the server and reconnecting restores the tunnel and resets the counters.
  delete f.env.FAKE_SSH_REFUSE_STREAMLOCAL;
  const again = await exec(fakeSsh, sshArgs("fake", path.join(f.root, "data", "ssh", control), ["-O", "check"], "control"));
  process.kill(Number(/pid=(\d+)/.exec(again.stdout)![1]), "SIGTERM");
  await pause(200);
  await f.manager.reconnect(f.profile.id);
  await until(() => f.manager.getState(f.profile.id).step === "ready", "recovered");
});

// FAKE_SSH_LOG gets one line per ssh run: remote scripts are the runs without -O and without ControlMaster=yes.
const remoteScripts = async (file: string) => (await lines(file)).filter((args: string[]) => !args.includes("-O") && !args.includes("ControlMaster=yes")).length;

test("statusViaTunnel: health checks read /status through the verified tunnel instead of logging in again", { timeout: 30000 }, async (t) => {
  const f = await fakeFixture(t, {}, 50, { statusViaTunnel: true });
  f.env.FAKE_SSH_LOG = path.join(f.root, "ssh-args.jsonl");
  await f.manager.connect(f.profile);
  // The first deploy's one-off cleanup of older versions is a remote script of its own; count from after it.
  await until(async () => (await lines(f.log)).some((r) => r.event === "prune"), "post-deploy cleanup ran");
  await pause(100);
  const before = await remoteScripts(f.env.FAKE_SSH_LOG);
  await pause(800);
  assert.equal(await remoteScripts(f.env.FAKE_SSH_LOG), before, "no remote script while the tunnel answers as the verified server");
  assert.equal(f.manager.getState(f.profile.id).step, "ready");
  // The server goes away: the tunnel no longer answers as it, so the SSH status script runs and the server is started again.
  const starts = (await lines(path.join(f.home, ".heyclaude", "managed-sessions", "starts.jsonl"))).length;
  await stopLightServers(f.home);
  await until(async () => (await lines(path.join(f.home, ".heyclaude", "managed-sessions", "starts.jsonl"))).length > starts, "restarted after the tunnel check failed");
  await until(() => f.manager.getState(f.profile.id).step === "ready", "ready again");
  assert.ok(await remoteScripts(f.env.FAKE_SSH_LOG) > before, "the fallback ran the SSH status script");
  const settled = await remoteScripts(f.env.FAKE_SSH_LOG);
  await pause(500);
  assert.equal(await remoteScripts(f.env.FAKE_SSH_LOG), settled, "the new server is read through the new tunnel");
});

test("statusViaTunnel still runs the SSH status script after fullStatusMs; without it every check does", { timeout: 30000 }, async (t) => {
  const f = await fakeFixture(t, {}, 50, { statusViaTunnel: true, fullStatusMs: 300 });
  f.env.FAKE_SSH_LOG = path.join(f.root, "ssh-args.jsonl");
  await f.manager.connect(f.profile);
  await until(async () => (await lines(f.log)).some((r) => r.event === "prune"), "post-deploy cleanup ran");
  await pause(100);
  const before = await remoteScripts(f.env.FAKE_SSH_LOG);
  await pause(1000);
  const periodic = await remoteScripts(f.env.FAKE_SSH_LOG) - before;
  assert.ok(periodic >= 2 && periodic <= 5, `about one full check per 300 ms, got ${periodic}`);
  const g = await fakeFixture(t, {}, 50, { statusViaTunnel: false });
  g.env.FAKE_SSH_LOG = path.join(g.root, "ssh-args.jsonl");
  await g.manager.connect(g.profile);
  const start = await remoteScripts(g.env.FAKE_SSH_LOG);
  await pause(600);
  assert.ok(await remoteScripts(g.env.FAKE_SSH_LOG) - start >= 6, "the macOS default checks over SSH every poll");
});
