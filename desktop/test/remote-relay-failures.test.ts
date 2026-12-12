import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { RemoteManager, relayRetryDelay } from "../src/main/remote";
import { probeScript, sha256, shutdownScript } from "../src/main/remote/scripts";
import { relayBinaries, repo } from "./fixtures/managed-fixtures";
import type { RemoteState, SshConnection } from "../src/shared/types";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const server = `
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';
const socket=process.env.HEYCLAUDE_SOCKET,runFile=process.env.HEYCLAUDE_RUN_FILE;
const info={pid:Number(process.env.HEYCLAUDE_RUNNER_PID)||process.pid,serverPid:process.pid,socket,
  version:process.env.HEYCLAUDE_VERSION,startedAt:new Date().toISOString(),sessions:0,authMode:'api-key',
  egress:process.env.HEYCLAUDE_EGRESS,isolation:process.env.HEYCLAUDE_IN_CONTAINER==='1'?'container':'none',
  configHash:process.env.HEYCLAUDE_CONFIG_HASH,egressIp:'203.0.113.42'};
fs.appendFileSync(path.join(process.env.HEYCLAUDE_DATA_DIR,'starts.jsonl'),JSON.stringify(info)+'\\n');
const listener=http.createServer((req,res)=>{
  if(req.headers.authorization!=='Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401).end();return;}
  res.end(JSON.stringify(req.url==='/shutdown'?{ok:true}:info));
  if(req.url==='/shutdown')stop();
});
function stop(){try{fs.unlinkSync(runFile);}catch{}listener.close(()=>process.exit(0));}
listener.listen(socket,()=>{fs.chmodSync(socket,0o600);fs.mkdirSync(path.dirname(runFile),{recursive:true});fs.writeFileSync(runFile,JSON.stringify(info));});
process.on('SIGTERM',stop);process.on('SIGINT',stop);
`;

async function lines(file: string): Promise<any[]> {
  try { return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

async function fixture(pollIntervalMs = 10) {
  const directory = await mkdtemp("/tmp/hc-relay-failure-"), home = path.join(directory, "home"), bin = path.join(directory, "bin"), bundle = path.join(directory, "bundle");
  await Promise.all([mkdir(home), mkdir(bin), mkdir(bundle)]);
  const relay = await relayBinaries(bin);
  await symlink("/usr/bin/true", path.join(bin, "true"));
  await symlink("/usr/bin/nohup", path.join(bin, "nohup"));
  if (process.platform === "linux") await symlink("/usr/bin/setsid", path.join(bin, "setsid"));
  await writeFile(path.join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const files = { "server.mjs": server, "package.json": '{"type":"module"}', "package-lock.json": "{}" };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(bundle, name), content);
  await writeFile(path.join(bundle, "manifest.json"), JSON.stringify({ version: "relay-failure-v1", files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, sha256(content)])) }));
  await mkdir(path.join(home, ".fake-relay"));
  const env = { ...process.env, PATH: bin, HOME: home, FAKE_SSH_HOME: home, FAKE_SSH_RUNTIME_BIN: bin, FAKE_SSH_LOG: path.join(directory, "ssh.jsonl") };
  const states: RemoteState[] = [];
  const manager = new RemoteManager({ dataDir: path.join(directory, "data"), bundleDir: bundle, sshBinary: path.join(repo, "desktop/test/fixtures/fake-ssh.mjs"), sshEnv: env, pollIntervalMs, onState: (state) => states.push(state) });
  const profile: SshConnection = { id: "relay-failure", name: "中转故障测试", kind: "ssh", host: "fixture", isolation: "none", egress: "relay", relay,
    authMode: "api-key", apiBaseUrl: "https://api.anthropic.com", stripBetas: false, nativeAuto: false, hasApiKey: false, hasToken: false };
  const managed = path.join(home, ".heyclaude"), records = path.join(home, ".fake-relay");
  const run = (script: string) => new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile("/bin/sh", ["-c", script], { env, timeout: 25000 }, (error, stdout) => resolve({ code: error ? 1 : 0, stdout }));
  });
  const cleanup = async () => {
    await manager.dispose();
    try { await run(shutdownScript("none")); } catch {}
    // Kill only PIDs recorded by this fixture's own server if a failing assertion interrupted shutdown.
    for (const info of await lines(path.join(managed, "managed-sessions/starts.jsonl"))) {
      for (const pid of [info.pid, info.serverPid]) try { process.kill(pid, "SIGTERM"); } catch {}
    }
    await pause(100);
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return { directory, home, bin, bundle, managed, records, env, manager, profile, states, run, cleanup };
}

for (const [mode, message] of [["unreachable", /中转不可用.*家庭 relay 无法连接/], ["policy", /中转策略拒绝连接/]] as const) {
  test(`relay ${mode} fails closed, hides raw diagnostics, and backs off health checks`, { timeout: 30000 }, async () => {
    const f = await fixture();
    try {
      await writeFile(path.join(f.records, "mode"), mode);
      await assert.rejects(f.manager.connect(f.profile), message);
      assert.equal(f.manager.getState(f.profile.id).step, "error");
      assert.doesNotMatch(JSON.stringify(f.states), /fixture private detail|inherited-fixture-must-be-removed/);
      assert.equal((await lines(path.join(f.managed, "managed-sessions/starts.jsonl"))).length, 0, "no server may start when app exec refuses");
      const calls = await lines(path.join(f.records, "argv.jsonl"));
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].slice(0, 2), ["app", "exec"]);
      assert.equal(calls[0].at(-1), path.join(f.managed, "run/relay-runner.mjs"));
      assert.ok(path.isAbsolute(calls[0][calls[0].indexOf("--") + 1]));
      const sudo = await lines(path.join(f.records, "sudo.jsonl"));
      assert.ok(sudo.some((args) => args[0] === "-n" && args[1] === f.profile.relay!.client && args[2] === "app" && args[3] === "exec"));
      assert.ok(sudo.every((args) => args[0] === "-n" && (args[1] === "true" || args[1] === f.profile.relay!.client)));
      assert.ok(!(await readdir(path.join(f.managed, "run"))).some((name) => name.startsWith("supervisor-")), "direct supervisor fallback must never be written");
      await f.manager.reconnect(f.profile.id);
      await f.manager.reconnect(f.profile.id);
      await pause(80);
      assert.equal((await lines(path.join(f.records, "argv.jsonl"))).length, 1, "health checks must respect the first retry deadline");
    } finally { await f.cleanup(); }
  });
}

test("relay backoff grows to five minutes and stays capped", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 100].map(relayRetryDelay), [30000, 60000, 120000, 300000, 300000, 300000]);
});

test("own relay leftovers are cleaned once before one successful retry over a socket", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.records, "mode"), "leftovers");
    const endpoint = await f.manager.connect(f.profile);
    assert.match(endpoint.getUrl(), /^ws:\/\/127\.0\.0\.1:\d+$/);
    const calls = await lines(path.join(f.records, "argv.jsonl"));
    assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["app", "exec"], ["app", "cleanup"], ["app", "exec"]]);
    for (const args of calls) assert.equal(args[args.indexOf("--name") + 1], "heyclaude");
    const starts = await lines(path.join(f.managed, "managed-sessions/starts.jsonl"));
    assert.equal(starts.length, 1); assert.equal(starts[0].egress, "relay"); assert.notEqual(starts[0].pid, starts[0].serverPid);
    assert.equal(f.manager.getState(f.profile.id).egressIp, "203.0.113.42");
    assert.equal((await stat(path.join(f.managed, "sock/server.sock"))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(f.managed, "run/relay-runner.mjs"))).mode & 0o777, 0o600);
  } finally { await f.cleanup(); }
});

for (const [missing, message, code] of [
  ["relay-client", /未找到可执行的 relay-client/, "relay_client_missing"],
  ["sudo", /sudo/, "relay_sudo_refused"],
  ["ip", /缺少 ip 命令/, "relay_ip_missing"],
  ["nft", /缺少 nft 命令/, "relay_nft_missing"],
] as const) {
  test(`relay probe refuses missing ${missing} before deploying or starting`, { timeout: 15000 }, async () => {
    const f = await fixture();
    try {
      await rm(path.join(f.bin, missing));
      const probe = await f.run(probeScript(f.profile));
      assert.equal(JSON.parse(probe.stdout).error, code);
      await assert.rejects(f.manager.connect(f.profile), message);
      assert.equal((await lines(path.join(f.records, "argv.jsonl"))).length, 0);
      assert.equal((await lines(path.join(f.managed, "managed-sessions/starts.jsonl"))).length, 0);
      assert.doesNotMatch(JSON.stringify(f.states), /fixture private detail/);
    } finally { await f.cleanup(); }
  });
}

test("relay container refuses Docker before any container run", { timeout: 15000 }, async () => {
  const f = await fixture();
  try {
    await symlink(path.join(repo, "desktop/test/fixtures/fake-docker.mjs"), path.join(f.bin, "docker"));
    await assert.rejects(f.manager.connect({ ...f.profile, isolation: "container" }), /需要 Podman.*Docker/);
    const calls = await lines(path.join(f.home, ".fake-container-runtime/argv.jsonl"));
    assert.ok(calls.length > 0); assert.ok(calls.every((call) => call.args[0] !== "run" && call.args[0] !== "pull"));
    assert.equal((await lines(path.join(f.records, "argv.jsonl"))).length, 0);
  } finally { await f.cleanup(); }
});

test("switching another profile to direct retires the old relay endpoint until an explicit reconnect", { timeout: 30000 }, async () => {
  const f = await fixture(60000);
  try {
    const relay = await f.manager.connect(f.profile);
    assert.match(relay.getUrl(), /^ws:\/\//);
    const directProfile: SshConnection = { ...f.profile, id: "same-host-direct", egress: "direct" };
    const direct = await f.manager.connect(directProfile);
    assert.match(direct.getUrl(), /^ws:\/\//);
    assert.equal(relay.getUrl(), "", "an old relay endpoint must not reach the replacement direct server through the stable socket path");
    assert.notEqual(f.manager.getState(f.profile.id).step, "ready");
    await f.manager.reconnect(f.profile.id);
    assert.equal(relay.getUrl(), "", "automatic health checks must not silently reattach the retired relay profile");
    assert.deepEqual((await lines(path.join(f.managed, "managed-sessions/starts.jsonl"))).map((info) => info.egress), ["relay", "direct"]);
    const restored = await f.manager.connect(f.profile);
    assert.match(restored.getUrl(), /^ws:\/\//);
    assert.equal(f.manager.getState(f.profile.id).egress, "relay");
    assert.equal(direct.getUrl(), "");
    assert.deepEqual((await lines(path.join(f.managed, "managed-sessions/starts.jsonl"))).map((info) => info.egress), ["relay", "direct", "relay"]);
  } finally { await f.cleanup(); }
});

test("a foreign manager changing egress makes the old health check close its tunnel and stop polling", { timeout: 30000 }, async () => {
  const f = await fixture(60000);
  const second = new RemoteManager({ dataDir: path.join(f.directory, "other-data"), bundleDir: f.bundle,
    sshBinary: path.join(repo, "desktop/test/fixtures/fake-ssh.mjs"), sshEnv: f.env, pollIntervalMs: 60000 });
  try {
    const original = await f.manager.connect(f.profile);
    await second.connect({ ...f.profile, id: "external-direct", egress: "direct" });
    const internals = f.manager as unknown as { entries: Map<string, { stopped?: boolean; url: string }>; check(entry: unknown): Promise<void> };
    const entry = internals.entries.get(f.profile.id)!;
    await internals.check(entry);
    assert.equal(original.getUrl(), "");
    assert.equal(entry.stopped, true);
    assert.equal(f.manager.getState(f.profile.id).step, "error");
    assert.match(f.manager.getState(f.profile.id).message, /另一个连接更改/);
    const requests = (await lines(f.env.FAKE_SSH_LOG)).length;
    await internals.check(entry);
    await f.manager.reconnect(f.profile.id);
    assert.equal((await lines(f.env.FAKE_SSH_LOG)).length, requests, "a mismatched profile must not keep issuing remote checks or starts");
    assert.deepEqual((await lines(path.join(f.managed, "managed-sessions/starts.jsonl"))).map((info) => info.egress), ["relay", "direct"]);
  } finally { await second.dispose(); await f.cleanup(); }
});

for (const [mode, message] of [["unreachable", /中转不可用.*家庭 relay 无法连接/], ["policy", /中转策略拒绝连接/]] as const) {
  test(`relay auth ${mode} is classified for status, login and logout without raw diagnostics`, { timeout: 30000 }, async () => {
    const f = await fixture(60000);
    try {
      await f.manager.connect(f.profile);
      await writeFile(path.join(f.records, "mode"), mode);
      await assert.rejects(f.manager.authStatus(f.profile), message);
      assert.match(f.manager.getState(f.profile.id).message, message);
      await f.manager.authLogin(f.profile);
      for (let i = 0; i < 150 && f.manager.getState(f.profile.id).step !== "error"; i++) await pause(20);
      assert.equal(f.manager.getState(f.profile.id).step, "error");
      assert.match(f.manager.getState(f.profile.id).message, /中转出口不支持/);
      await assert.rejects(f.manager.authLogout(f.profile), message);
      assert.doesNotMatch(JSON.stringify(f.states), /fixture private detail|inherited-fixture-must-be-removed/);
      const calls = await lines(path.join(f.records, "argv.jsonl"));
      const auth = calls.filter((args) => args[args.indexOf("--name") + 1] === "heyclaude-auth");
      assert.equal(auth.length, 2);
      assert.ok(auth.every((args) => args[0] === "app" && args[1] === "exec"));
      assert.equal((await lines(path.join(f.managed, "managed-sessions/starts.jsonl"))).length, 1, "auth failure must not launch any fallback server");
    } finally { await f.cleanup(); }
  });
}
