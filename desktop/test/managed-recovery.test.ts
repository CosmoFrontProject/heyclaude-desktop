// Issue #69 (stuck containers, stale server versions) and #72 section F (managed servers and login), offline:
// the real RemoteManager and remote scripts against fake ssh / fake podman under a temporary HOME. No real host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, truncate } from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { RemoteManager, envContent, sha256, usableInstall, type RemoteOptions } from "../src/main/remote";
import { runFailure } from "../src/main/remote/container";
import { deployScript, pruneScript, startScript, statusScript, tokenScript } from "../src/main/remote/scripts";
import { spacePaths } from "../src/main/server-space";
import type { RemoteState, SshConnection } from "../src/shared/types";
import { repo } from "./fixtures/managed-fixtures";
import { lines } from "./fixtures/tunnel-fixtures";

const fakeSsh = path.join(repo, "desktop/test/fixtures/fake-ssh.mjs");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await pause(40); }
  assert.fail(`Timed out: ${label}`);
}

/** Like the tunnel fixtures' light server, plus a memory figure that changes on every /status (as on Linux cgroup v2). */
const server = `
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';
const socket=process.env.HEYCLAUDE_SOCKET,runFile=process.env.HEYCLAUDE_RUN_FILE;
const info={pid:Number(process.env.HEYCLAUDE_RUNNER_PID)||process.pid,serverPid:process.pid,socket,
  version:process.env.HEYCLAUDE_VERSION,startedAt:new Date().toISOString(),sessions:0,authMode:process.env.HEYCLAUDE_AUTH_MODE,
  egress:process.env.HEYCLAUDE_EGRESS,isolation:process.env.HEYCLAUDE_IN_CONTAINER==='1'?'container':'none',configHash:process.env.HEYCLAUDE_CONFIG_HASH};
fs.appendFileSync(path.join(process.env.HEYCLAUDE_DATA_DIR,'starts.jsonl'),JSON.stringify(info)+'\\n');
let used=100*1024*1024;
const listener=http.createServer((req,res)=>{
  if(req.headers.authorization!=='Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401).end();return;}
  res.end(JSON.stringify(req.url==='/shutdown'?{ok:true}:{...info,memory:{available:1024*1024*1024,limit:2048*1024*1024,used:used+=4096}}));
  if(req.url==='/shutdown')stop();
});
function stop(){try{fs.unlinkSync(runFile);}catch{}listener.close(()=>process.exit(0));}
// Like the real server: a stale socket file of a killed process is cleaned up first.
try{if(fs.lstatSync(socket).isSocket())fs.unlinkSync(socket);}catch{}
listener.listen(socket,()=>{fs.chmodSync(socket,0o600);fs.mkdirSync(path.dirname(runFile),{recursive:true});fs.writeFileSync(runFile,JSON.stringify(info));});
process.on('SIGTERM',stop);process.on('SIGINT',stop);
`;

async function writeBundle(directory: string, version: string, packageJson = '{"type":"module"}') {
  await mkdir(directory, { recursive: true });
  const files: Record<string, string> = { "server.mjs": server, "package.json": packageJson, "package-lock.json": "{}" };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(directory, name), content);
  await writeFile(path.join(directory, "manifest.json"), JSON.stringify({ version, files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, sha256(content)])) }));
  return Object.fromEntries(Object.entries(files).map(([name, content]) => [name, { content: Buffer.from(content).toString("base64"), sha256: sha256(content) }]));
}

/** Remote PATH: node, nohup, loginctl, an npm that installs the fake Claude CLI (and any listed dependency), optionally podman. */
async function remoteBin(bin: string, runtime?: "podman", installs = path.join(bin, "..", "installs")) {
  await mkdir(bin, { recursive: true });
  await symlink(process.execPath, path.join(bin, "node"));
  await symlink("/usr/bin/nohup", path.join(bin, "nohup"));
  await writeFile(path.join(bin, "loginctl"), "#!/bin/sh\nprintf 'Linger=yes\\n'\n", { mode: 0o755 });
  const cli = await readFile(path.join(repo, "desktop/test/fixtures/fake-auth-cli.cjs"), "utf8");
  await writeFile(path.join(bin, "npm"), `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
for(const platform of new Set([process.platform,'linux'])){const dir=path.join('node_modules','@anthropic-ai','claude-agent-sdk-'+platform+'-'+process.arch);fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'claude'),${JSON.stringify(cli)},{mode:0o755});}
for(const dep of Object.keys(JSON.parse(fs.readFileSync('package.json','utf8')).dependencies||{})){fs.mkdirSync(path.join('node_modules',dep),{recursive:true});fs.writeFileSync(path.join('node_modules',dep,'package.json'),'{}');}
fs.appendFileSync(${JSON.stringify(installs)},'install\\n');
`, { mode: 0o755 });
  if (process.platform === "darwin") await symlink(path.join(repo, "desktop/test/fixtures/fake-linux-script.py"), path.join(bin, "script"));
  if (runtime) await symlink(path.join(repo, `desktop/test/fixtures/fake-${runtime}.mjs`), path.join(bin, runtime));
}

/** Every server the fixtures started under this remote HOME (direct runs and fake-container runs). */
async function stopServers(home: string) {
  for (const info of await lines(path.join(home, ".heyclaude", "managed-sessions", "starts.jsonl"))) {
    for (const pid of [info.pid, info.serverPid]) try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
}

function profile(isolation: "none" | "container", authMode: "api-key" | "claude-login", id = "managed"): SshConnection {
  return { id, name: "托管测试", kind: "ssh", host: "tester@fake:2222", isolation, egress: "direct", authMode, apiBaseUrl: "",
    stripBetas: false, nativeAuto: true, hasApiKey: false, hasToken: false };
}

async function fixture(t: { after(fn: () => Promise<void>): void }, runtime?: "podman") {
  const root = await mkdtemp("/tmp/hc-m69-"), home = path.join(root, "home"), bin = path.join(root, "bin");
  await mkdir(home); await remoteBin(bin, runtime);
  const managers: RemoteManager[] = [];
  t.after(async () => {
    for (const manager of managers) await manager.dispose();
    await stopServers(home); await pause(150);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  let count = 0;
  const manager = async (version: string, options: Partial<RemoteOptions> = {}, extraEnv: Record<string, string> = {}) => {
    const n = ++count, bundle = path.join(root, `bundle-${n}`), dataDir = path.join(root, `data-${n}`);
    await writeBundle(bundle, version);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, FAKE_SSH_HOME: home, ...extraEnv };
    const states: RemoteState[] = [];
    const created = new RemoteManager({ dataDir, bundleDir: bundle, sshBinary: fakeSsh, sshEnv: env, pollIntervalMs: 60000, onState: (state) => states.push(state), ...options });
    managers.push(created);
    return { manager: created, states, env, bundle, log: (id: string) => spacePaths(dataDir, id).log };
  };
  const sh = (script: string, input = "", env: Record<string, string> = {}) => new Promise<{ code: number; out: string }>((resolve) => {
    const child = execFile("/bin/sh", ["-c", script], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env }, timeout: 30000 },
      (error, out) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out }));
    child.stdin!.end(input);
  });
  return { root, home, bin, manager, sh, managed: path.join(home, ".heyclaude"), runtimeDir: path.join(home, ".fake-container-runtime") };
}
const runtimeCalls = async (dir: string) => (await lines(path.join(dir, "argv.jsonl"))).map((call: { args: string[] }) => call.args);

test("#69 item 1: the start script replaces a managed container stuck in created / configured / initialized / stopped", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, "podman");
  const hash = "a".repeat(64);
  await writeBundle(path.join(f.managed, "server", "v1-c"), "v1");
  await writeFile(path.join(f.managed, "server.env"), envContent(profile("container", "api-key")) + `HEYCLAUDE_CONFIG_HASH=${hash}\n`, { mode: 0o600 });
  await writeFile(path.join(f.managed, "token"), "b".repeat(64) + "\n", { mode: 0o600 });
  await mkdir(f.runtimeDir, { recursive: true });
  const record = path.join(f.runtimeDir, "heyclaude-server.json");
  const stopContainer = () => new Promise<void>((resolve) => execFile(path.join(f.bin, "podman"), ["rm", "-f", "heyclaude-server"], { env: { PATH: process.env.PATH, HOME: f.home } }, () => resolve()));
  for (const state of ["created", "configured", "initialized", "stopped"]) {
    await writeFile(record, JSON.stringify({ Id: `stuck-${state}`, Created: new Date().toISOString(), Config: { Labels: { "heyclaude.managed": "1" } }, State: { Running: false, Status: state, Pid: 0 } }));
    const result = await f.sh(startScript("v1", "container", hash));
    assert.equal(result.code, 0, state);
    assert.deepEqual(JSON.parse(result.out), { started: true }, `${state}: replaced and started`);
    assert.ok((await runtimeCalls(f.runtimeDir)).some((args) => args[0] === "rm" && args[1] === `stuck-${state}`), `${state}: removed`);
    await stopContainer();
  }
  // A failed run leaves its container in created: it is removed, the reason is a fixed code, the next start works.
  for (const [stderr, code] of [["Error: write /var/lib/containers: no space left on device\nfixture-private-detail", "container_no_space"], ["fixture-private-detail", "container_run_failed"]]) {
    await writeFile(path.join(f.runtimeDir, "fail-run"), stderr);
    const failed = await f.sh(startScript("v1", "container", hash));
    assert.notEqual(failed.code, 0);
    assert.deepEqual(JSON.parse(failed.out), { error: code });
    assert.ok(!failed.out.includes("fixture-private-detail"), "runtime stderr stays on the server");
    assert.ok(!existsSync(record), "the created container a failed run left is removed");
  }
  await rm(path.join(f.runtimeDir, "fail-run"));
  // #72 F: env files (with the server token) of earlier starts killed before their cleanup are deleted inside the lock.
  const stale = path.join(f.managed, "run", `container-${"c".repeat(24)}.env`), relayFile = path.join(f.managed, "run", "relay-container-x.env");
  await writeFile(stale, "HEYCLAUDE_TOKEN=fixture\n", { mode: 0o600 }); await writeFile(relayFile, "kept\n", { mode: 0o600 });
  assert.deepEqual(JSON.parse((await f.sh(startScript("v1", "container", hash))).out), { started: true });
  assert.ok(!existsSync(stale), "stale container env file removed");
  assert.ok(existsSync(relayFile), "relay runner files are not touched");
  // #72 F: status checks no longer rewrite run/server.json when nothing changed.
  const runFile = path.join(f.managed, "run", "server.json");
  assert.ok(JSON.parse((await f.sh(statusScript())).out).pid);
  const first = await stat(runFile);
  assert.ok(JSON.parse((await f.sh(statusScript())).out).pid);
  assert.equal((await stat(runFile)).ino, first.ino, "an unchanged run file is not replaced");
  await stopContainer();
  // A foreign container under the name is still never touched.
  await writeFile(record, JSON.stringify({ Id: "foreign", Config: { Labels: {} }, State: { Running: false, Status: "created", Pid: 0 } }));
  assert.deepEqual(JSON.parse((await f.sh(startScript("v1", "container", hash))).out), { error: "foreign_container" });
  assert.ok(existsSync(record));
});

test("#69 item 1: a container reset to created after a host crash is replaced by the next health check", { timeout: 60000 }, async (t) => {
  const f = await fixture(t, "podman");
  const m = await f.manager("v1", { pollIntervalMs: 200 });
  const config = profile("container", "api-key");
  const endpoint = await m.manager.connect(config);
  const before = endpoint.getUrl();
  const record = path.join(f.runtimeDir, "heyclaude-server.json");
  const value = JSON.parse(await readFile(record, "utf8"));
  process.kill(value.State.Pid, "SIGKILL");
  await until(() => { try { process.kill(value.State.Pid, 0); return false; } catch { return true; } }, "server process gone");
  // What Podman < 5 does to a container that did not exit cleanly before a reboot.
  await writeFile(record, JSON.stringify({ ...value, State: { Running: false, Status: "created", Pid: 0 } }));
  await until(() => endpoint.getUrl() !== before && endpoint.getUrl() !== "" && m.manager.getState(config.id).step === "ready", "recovered by itself");
  const calls = await runtimeCalls(f.runtimeDir);
  assert.ok(calls.some((args) => args[0] === "rm" && args[1] === value.Id), "the stuck container was removed");
  assert.equal(calls.filter((args) => args[0] === "run" && args.includes("--name")).length, 2, "and replaced once");
});

test("#69 item 2: a client that stays connected follows the server another client upgraded twice", { timeout: 120000 }, async (t) => {
  const f = await fixture(t, "podman");
  const config = profile("container", "claude-login");
  const [v1, v2, v3] = ["r2026112001-1.0.0-aaaaaaaaaaaa", "r2026112002-1.0.0-bbbbbbbbbbbb", "r2026112003-1.0.0-cccccccccccc"];
  const a = await f.manager(v1), d = await f.manager(v1);
  const wLog = path.join(f.root, "w-ssh.jsonl");
  const w = await f.manager(v1, { statusViaTunnel: true }, { FAKE_SSH_LOG: wLog });
  assert.equal(await a.manager.authStatus(config), "logged-out");
  await d.manager.connect(config); await w.manager.connect(config);
  const remoteScripts = async () => (await lines(wLog)).filter((args: string[]) => !args.includes("-O") && !args.includes("ControlMaster=yes")).length;
  const pruned = async (m: Awaited<ReturnType<typeof f.manager>>) => until(async () => (await lines(m.log(config.id))).some((r) => r.event === "prune" && r.result === "done"), "prune done");
  const b = await f.manager(v2);
  await b.manager.connect(config); await pruned(b);
  // The health check (here: the explicit reconnect it also serves) sees another server process and rebuilds the tunnel.
  await a.manager.reconnect(config.id); await w.manager.reconnect(config.id);
  assert.equal(a.manager.knownVersion(config), v2);
  // statusViaTunnel (the Windows default): the rebuilt tunnel answers as the verified server, no SSH status script.
  const settled = await remoteScripts();
  await w.manager.reconnect(config.id);
  assert.equal(await remoteScripts(), settled, "the next health check still reads /status through the tunnel");
  const c = await f.manager(v3);
  await c.manager.connect(config); await pruned(c);
  assert.ok(!existsSync(path.join(f.managed, "server", `${v1}-c`)), "the oldest version was cleaned up");
  await a.manager.reconnect(config.id);
  assert.equal(await a.manager.authStatus(config), "logged-out", "the followed version answers");
  // d never ran a health check: its auth script finds its version gone (bundle_missing), it runs the connect flow once.
  assert.equal(d.manager.knownVersion(config), v1);
  assert.equal(await d.manager.authStatus(config), "logged-out", "bundle_missing makes it reconnect and ask again");
  assert.equal(d.manager.knownVersion(config), v3);
  assert.ok(!existsSync(path.join(f.managed, "server", `${v1}-c`)), "no auth lookup created an empty version directory");
  for (const item of await readdir(path.join(f.managed, "server"))) {
    if (/^r\d+-/.test(item)) assert.ok((await readdir(path.join(f.managed, "server", item))).length > 0, `${item} is not empty`);
  }
});

test("#69 item 2 / #72 F: deploys reinstall empty, incomplete or changed version directories; prune removes the leftovers", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const installs = path.join(f.root, "installs");
  const files = await writeBundle(path.join(f.root, "bundle"), "v1", '{"type":"module","dependencies":{"ws":"*"}}');
  const deploy = () => f.sh(deployScript("none"), JSON.stringify({ version: "v1", files }));
  const count = async () => (await readFile(installs, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const dir = path.join(f.managed, "server", "v1");
  assert.equal((await deploy()).code, 0); assert.equal(await count(), 1);
  assert.equal((await deploy()).code, 0); assert.equal(await count(), 1, "an intact install is reused");
  await rm(path.join(dir, "node_modules", "ws"), { recursive: true });
  assert.equal((await deploy()).code, 0); assert.equal(await count(), 2, "a missing dependency reinstalls");
  await truncate(path.join(dir, "server.mjs"), 10);
  assert.equal((await deploy()).code, 0); assert.equal(await count(), 3, "a truncated server.mjs reinstalls");
  assert.equal(await readFile(path.join(dir, "server.mjs"), "utf8"), server);
  await rm(dir, { recursive: true }); await mkdir(dir);
  assert.equal((await deploy()).code, 0); assert.equal(await count(), 4, "an empty directory reinstalls");
  // Never the directory a server runs from right now.
  await truncate(path.join(dir, "server.mjs"), 10);
  await mkdir(path.join(f.managed, "run"), { recursive: true });
  const runFile = path.join(f.managed, "run", "server.json");
  await writeFile(runFile, JSON.stringify({ pid: process.pid, port: 1, version: "v1", startedAt: new Date().toISOString() }));
  assert.deepEqual(JSON.parse((await deploy()).out.trim().split("\n").at(-1)!), { error: "checksum_failed" });
  await rm(runFile);
  const broken = (await readdir(path.join(f.managed, "server"))).filter((item) => item.startsWith(".broken-"));
  assert.equal(broken.length, 3, "each reinstall moved its broken directory aside");
  await mkdir(path.join(f.managed, "server", "r2026112001-1.0.0-0123456789ab-c")); await mkdir(path.join(f.managed, "server", "notes"));
  const pruned = JSON.parse((await f.sh(pruneScript())).out);
  assert.ok(pruned.removed.includes("r2026112001-1.0.0-0123456789ab-c"), "an empty directory named like a build version is removed");
  assert.ok(existsSync(path.join(f.managed, "server", "notes")), "other empty directories are not ours");
  assert.deepEqual((await readdir(path.join(f.managed, "server"))).filter((item) => item.startsWith(".broken-")), []);
  assert.ok(existsSync(path.join(dir, "server.mjs")), "current is kept");
});

test("#72 F: the probe's view of the installed version decides whether to reinstall", () => {
  const bundle = { version: "v1", files: { "server.mjs": { content: "", sha256: "1" }, "package.json": { content: "", sha256: "2" }, "package-lock.json": { content: "", sha256: "3" } } };
  const hashes = { "server.mjs": "1", "package.json": "2", "package-lock.json": "3" };
  assert.equal(usableInstall({ installedVersion: "v1-c", installed: { intact: true, hashes } }, bundle, "container"), "v1-c");
  assert.equal(usableInstall({ installedVersion: "v1-c", installed: { intact: true, hashes: { ...hashes, "server.mjs": "x" } } }, bundle, "container"), null);
  assert.equal(usableInstall({ installedVersion: "v2-c", installed: { intact: true, hashes: { ...hashes, "server.mjs": "x" } } }, bundle, "container"), "v2-c", "another version is only checked for completeness");
  assert.equal(usableInstall({ installedVersion: "v2-c", installed: { intact: false, hashes: null } }, bundle, "container"), null);
  assert.equal(usableInstall({ installedVersion: "v2-c", installed: { intact: false, hashes: null, running: true } }, bundle, "container"), "v2-c", "never under a running server");
  assert.equal(usableInstall({ installedVersion: "v1", installed: null }, bundle, "none"), "v1");
  assert.equal(usableInstall({ installedVersion: null }, bundle, "none"), null);
});

test("#72 F: the token script never leaves an empty token behind and replaces one it finds", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const token = path.join(f.managed, "token");
  const first = JSON.parse((await f.sh(tokenScript())).out).token;
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal((await stat(token)).mode & 0o777, 0o600);
  assert.equal(JSON.parse((await f.sh(tokenScript())).out).token, first, "an existing token is kept");
  await writeFile(token, "", { mode: 0o600 });
  const replaced = JSON.parse((await f.sh(tokenScript())).out).token;
  assert.match(replaced, /^[a-f0-9]{64}$/); assert.notEqual(replaced, first);
  assert.deepEqual((await readdir(f.managed)).filter((item) => item.startsWith("token.tmp-")), [], "no temp files left");
});

test("#72 F: runtime failures map to fixed codes; the desktop env content stays pinned", () => {
  assert.equal(runFailure("Error: no space left on device"), "container_no_space");
  assert.equal(runFailure("Error: disk quota exceeded"), "container_no_space");
  assert.equal(runFailure("crun: cannot allocate memory"), "container_no_memory");
  assert.equal(runFailure("anything else"), "container_run_failed");
  // The configuration digest is computed by each client from its own envContent(). Changing this output makes clients
  // of different versions reconfigure (restart) the shared server back and forth; plan for mixed versions first.
  assert.equal(envContent(profile("container", "claude-login")), [
    'HEYCLAUDE_MANAGED="1"', 'PORT="0"', 'HOST="127.0.0.1"', 'HEYCLAUDE_AUTH_MODE="claude-login"', 'HEYCLAUDE_EGRESS="direct"',
    'HEYCLAUDE_NATIVE_AUTO="1"', 'HEYCLAUDE_IN_CONTAINER="1"'].join("\n") + "\n");
});

test("#72 F: a health check's memory refresh no longer drops a slow login check's answer", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const m = await f.manager("v1", { pollIntervalMs: 100 });
  const config = profile("none", "claude-login");
  assert.equal((await m.manager.connectWithAuth(config)).authStatus, "logged-out");
  await writeFile(path.join(f.managed, "claude-config", ".credentials.json"), "fixture", { mode: 0o600 });
  await writeFile(path.join(f.managed, "claude-config", "slow-status"), "1200");
  const changes = m.states.length;
  assert.equal(await m.manager.authStatus(config), "logged-in");
  assert.ok(m.states.slice(changes).some((s) => s.memory), "memory refreshes happened while the check ran");
  assert.equal(m.manager.getState(config.id).authStatus, "logged-in");
});

test("#72 F: during a login the status still comes from the server's credentials, and the login can be cancelled", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const m = await f.manager("v1");
  const config = profile("none", "claude-login");
  assert.equal((await m.manager.connectWithAuth(config)).authStatus, "logged-out");
  await m.manager.authLogin(config);
  await until(() => !!m.manager.getState(config.id).needsCode, "login code prompt");
  assert.equal(await m.manager.authStatus(config), "logged-out", "not 'unknown' while the login waits");
  await writeFile(path.join(f.managed, "claude-config", ".credentials.json"), "fixture", { mode: 0o600 });
  assert.equal(await m.manager.authStatus(config), "logged-in");
  assert.equal(m.manager.getState(config.id).needsCode, true, "the login prompt stays");
  const loginPid = Number(await readFile(path.join(f.managed, "claude-config", "auth-pid"), "utf8"));
  await m.manager.authCancel(config.id);
  const state = m.manager.getState(config.id);
  assert.notEqual(state.step, "login"); assert.ok(!state.needsCode && !state.loginUrl);
  assert.equal(state.authStatus, "logged-in");
  await until(() => { try { process.kill(loginPid, 0); return false; } catch { return true; } }, "remote login CLI stopped");
});

test("#72 F: logout is refused while the server's status cannot be read", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const m = await f.manager("v1");
  const config = profile("none", "claude-login");
  await m.manager.connect(config);
  const credentials = path.join(f.managed, "claude-config", ".credentials.json");
  await writeFile(credentials, "fixture", { mode: 0o600 });
  await stopServers(f.home);
  await until(() => !existsSync(path.join(f.managed, "sock", "server.sock")), "server gone");
  await assert.rejects(m.manager.authLogout(config), /读不到服务器状态.*未退出 Claude 登录/);
  assert.ok(existsSync(credentials), "credentials kept");
});

test("#72 F: a removed connection stops polling and gives up its forward", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const log = path.join(f.root, "ssh.jsonl");
  const m = await f.manager("v1", { pollIntervalMs: 100 }, { FAKE_SSH_LOG: log });
  const config = profile("none", "api-key");
  const endpoint = await m.manager.connect(config);
  const port = Number(/:(\d+)$/.exec(endpoint.getUrl())![1]);
  await until(async () => (await lines(m.log(config.id))).some((r) => r.event === "prune"), "post-deploy cleanup ran");
  const scripts = async () => (await lines(log)).filter((args: string[]) => !args.includes("-O") && !args.includes("ControlMaster=yes")).length;
  m.manager.forgetProfile(config.id);
  await pause(300);
  const after = await scripts();
  await pause(600);
  assert.equal(await scripts(), after, "no more health checks");
  const refused = await new Promise<boolean>((resolve) => { const socket = net.connect(port, "127.0.0.1"); socket.on("connect", () => { socket.destroy(); resolve(false); }); socket.on("error", () => resolve(true)); });
  assert.ok(refused, "the local forward is closed");
});

test("#72 F: the app deploys the server bundle it started with, not one rebuilt on disk later", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const m = await f.manager("dev-v1");
  await m.manager.connect(profile("none", "api-key", "first"));
  await writeBundle(m.bundle, "dev-v2");
  await m.manager.connect(profile("none", "api-key", "second"));
  assert.ok(!existsSync(path.join(f.managed, "server", "dev-v2")), "the rebuilt bundle was not deployed");
  assert.equal(m.manager.knownVersion(profile("none", "api-key", "second")), "dev-v1");
});

test("#72 F: tunnel builds of one connection take turns", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const m = await f.manager("v1");
  const config = profile("none", "api-key");
  await m.manager.connect(config);
  // White-box: the overlap the issue describes is a health check and an explicit connect both inside tunnel().
  const inner = m.manager as unknown as { entries: Map<string, unknown>; remoteStatus(entry: unknown): Promise<unknown>; tunnel(entry: unknown, running: unknown): Promise<void>; buildTunnel(entry: unknown, running: unknown): Promise<void> };
  const entry = inner.entries.get(config.id);
  const running = await inner.remoteStatus(entry);
  const original = inner.buildTunnel.bind(m.manager);
  let active = 0, most = 0;
  inner.buildTunnel = async (e, r) => { active++; most = Math.max(most, active); try { await original(e, r); } finally { active--; } };
  await Promise.all([inner.tunnel(entry, running), inner.tunnel(entry, running)]);
  assert.equal(most, 1);
  assert.equal(m.manager.getState(config.id).step, "ready");
});
