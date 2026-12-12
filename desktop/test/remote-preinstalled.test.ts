// Preinstalled servers (platform-managed containers, docs/preinstalled-server.md), offline: the real RemoteManager,
// remote scripts and the image's real launcher (deploy/preinstalled/app/launcher.mjs) against fake ssh under
// temporary directories. Fake podman / docker / npm / nohup log every call: the preinstalled mode must never run them.
// No real host is contacted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { PREINSTALLED_DOWN_MESSAGE, RemoteManager, envContent, sha256, type RemoteOptions } from "../src/main/remote";
import { authScript, bridgeCommand, preinstalledRoot } from "../src/main/remote/scripts";
import { storedConnection } from "../src/main/connection-settings";
import { DEFAULT_PREINSTALLED_ROOT, IMAGE_PREINSTALLED_ROOTS, LEGACY_PREINSTALLED_ROOT, validPreinstalledRoot } from "../src/shared/connections";
import type { RemoteState, SshConnection } from "../src/shared/types";
import { offlineBundle, repo } from "./fixtures/managed-fixtures";
import WebSocket from "ws";
import { once } from "node:events";
import { send, type ServerMsg } from "../../src/protocol";
import { lines } from "./fixtures/tunnel-fixtures";

const fakeSsh = path.join(repo, "desktop/test/fixtures/fake-ssh.mjs");
const launcher = path.join(repo, "deploy/preinstalled/app/launcher.mjs");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await pause(50); }
  assert.fail(`Timed out: ${label}`);
}

/**
 * A light HeyClaude server for the image's launcher: answers /status like the real one (pid, socket, its built-in version,
 * configHash and auth mode from its environment, sessions from a file), /shutdown like a managed server (409 with
 * sessions) and /echo for the bridge test. Each start is recorded in <root>/sessions/starts.jsonl, with the file it ran from.
 */
const serverSource = (version: string) => `
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';import {fileURLToPath} from 'node:url';
const socket=process.env.HEYCLAUDE_SOCKET,runFile=process.env.HEYCLAUDE_RUN_FILE,dataDir=process.env.HEYCLAUDE_DATA_DIR;
const version=${JSON.stringify(version)};
const sessions=()=>{try{return Number(fs.readFileSync(path.join(dataDir,'..','test-sessions'),'utf8'))||0;}catch{return 0;}};
const info={pid:process.pid,socket,version,entry:fileURLToPath(import.meta.url),startedAt:new Date().toISOString(),authMode:process.env.HEYCLAUDE_AUTH_MODE,
  egress:process.env.HEYCLAUDE_EGRESS,isolation:process.env.HEYCLAUDE_IN_CONTAINER==='1'?'container':'none',configHash:process.env.HEYCLAUDE_CONFIG_HASH??'',
  managed:process.env.HEYCLAUDE_MANAGED,eventLog:process.env.HEYCLAUDE_EVENT_LOG,claudeConfig:process.env.CLAUDE_CONFIG_DIR,home:process.env.HOME,egressIp:'203.0.113.7'};
fs.mkdirSync(dataDir,{recursive:true});fs.appendFileSync(path.join(dataDir,'starts.jsonl'),JSON.stringify(info)+'\\n');
const listener=http.createServer((req,res)=>{
  if(req.headers.authorization!=='Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401).end();return;}
  if(req.url==='/echo'){res.writeHead(200);req.pipe(res);return;}
  if(req.url==='/shutdown'){if(sessions()){res.writeHead(409).end('{"error":"sessions_active"}');return;}res.end('{"ok":true}',stop);return;}
  res.end(JSON.stringify({...info,sessions:sessions()}));
});
function stop(){try{fs.unlinkSync(runFile);}catch{}listener.close(()=>process.exit(0));listener.closeAllConnections();}
try{if(fs.lstatSync(socket).isSocket())fs.unlinkSync(socket);}catch{}
listener.listen(socket,()=>{fs.chmodSync(socket,0o600);fs.writeFileSync(runFile,JSON.stringify(info));});
process.on('SIGTERM',stop);process.on('SIGINT',stop);
`;

const CONTAINER_TOOLS = ["podman", "docker", "npm", "nohup", "sudo", "relay-client", "loginctl"];
/** The image's server version, and newer releases the app may carry (scripts/build-server.mjs: r<release>-...). */
const IMAGE_VERSION = "r2026112201-1.0.0-aaaaaaaaaaaa";
const NEW_VERSION = "r2026112301-1.0.0-bbbbbbbbbbbb";
const BAD_VERSION = "r2026112302-1.0.0-cccccccccccc";
const cliName = `claude-agent-sdk-${process.platform}-${process.arch}`;
/** The fake Claude CLI, which also records which file ran (the image's or a deployed one). */
const markedCli = async () => "#!/usr/bin/env node\nrequire('node:fs').writeFileSync(require('node:path').join(process.env.CLAUDE_CONFIG_DIR,'cli-path'),__filename);\n"
  + (await readFile(path.join(repo, "desktop/test/fixtures/fake-auth-cli.cjs"), "utf8")).replace(/^#!.*\n/, "");

/** A bundle the app carries (manifest with hashes, like scripts/build-server.mjs), whose server.mjs is `source`. */
async function writeBundle(dir: string, version: string, source: string) {
  await mkdir(dir, { recursive: true });
  // One scoped dependency: the launcher checks node_modules has every dependency package.json names.
  const files: Record<string, string> = { "server.mjs": source, "package.json": JSON.stringify({ type: "module", dependencies: { "@anthropic-ai/claude-agent-sdk": "0.0.0" } }), "package-lock.json": "{}" };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content);
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify({ version, files: Object.fromEntries(Object.entries(files).map(([n, c]) => [n, sha256(c)])) }));
  return dir;
}

/**
 * npm: "forbidden" (the default: any call is logged as forbidden and fails) or "fake" (installs the marked CLI and every
 * dependency package.json names, and logs "install" to <root>/installs).
 */
async function fixture(t: { after(fn: () => Promise<void>): void }, options: { npm?: "forbidden" | "fake" } = {}) {
  // Canonical (macOS /tmp is a link): the files a server or CLI ran from are compared with paths built from it.
  const root = await realpath(await mkdtemp("/tmp/hc-pre-"));
  const home = path.join(root, "home"), bin = path.join(root, "bin"), serverDir = path.join(root, "image", "server");
  const dataRoot = path.join(root, "data", "heyclaude"), forbidden = path.join(root, "forbidden.jsonl");
  await mkdir(home); await mkdir(bin); await mkdir(path.join(root, "data"), { mode: 0o700 });
  await symlink(process.execPath, path.join(bin, "node"));
  // Anything container- or deploy-related that a remote script might run: logged, then fails.
  for (const name of CONTAINER_TOOLS) {
    if (name === "npm" && options.npm === "fake") continue;
    await writeFile(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> ${JSON.stringify(forbidden)}\nexit 1\n`, { mode: 0o755 });
  }
  const installs = path.join(root, "installs");
  if (options.npm === "fake") {
    await writeFile(path.join(bin, "npm"), `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
if(process.argv.slice(2).join(' ')!=='ci --omit=dev --no-audit --no-fund')process.exit(3);
const dir=path.join('node_modules','@anthropic-ai',${JSON.stringify(cliName)});fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'claude'),${JSON.stringify(await markedCli())},{mode:0o755});
for(const dep of Object.keys(JSON.parse(fs.readFileSync('package.json','utf8')).dependencies||{})){fs.mkdirSync(path.join('node_modules',dep),{recursive:true});fs.writeFileSync(path.join('node_modules',dep,'package.json'),'{}');}
fs.appendFileSync(${JSON.stringify(installs)},'install\\n');
`, { mode: 0o755 });
  }
  if (process.platform === "darwin") await symlink(path.join(repo, "desktop/test/fixtures/fake-linux-script.py"), path.join(bin, "script"));
  // The image's server package: the light server, its manifest and the SDK's native CLI (the fake one).
  await mkdir(serverDir, { recursive: true });
  await writeFile(path.join(serverDir, "server.mjs"), serverSource(IMAGE_VERSION));
  await writeFile(path.join(serverDir, "manifest.json"), JSON.stringify({ version: IMAGE_VERSION }));
  const cliDir = path.join(serverDir, "node_modules", "@anthropic-ai", cliName);
  await mkdir(cliDir, { recursive: true });
  await writeFile(path.join(cliDir, "claude"), await markedCli(), { mode: 0o755 });
  // The app's own bundles: by default the image's version (nothing to upgrade); a newer one; a newer one that crashes.
  const bundle = await writeBundle(path.join(root, "bundle"), IMAGE_VERSION, serverSource(IMAGE_VERSION));
  const newBundle = await writeBundle(path.join(root, "bundle-new"), NEW_VERSION, serverSource(NEW_VERSION));
  const badBundle = await writeBundle(path.join(root, "bundle-bad"), BAD_VERSION, "process.exit(1);\n");

  const launchers: ChildProcess[] = [], managers: RemoteManager[] = [];
  const startLauncher = (env: Record<string, string> = {}) => {
    // The platform's side: the image's launcher, as slot-entrypoint.sh runs it (here under a temporary data root).
    const child = spawn(process.execPath, [launcher], { env: { PATH: process.env.PATH, HEYCLAUDE_PREINSTALLED_ROOT: dataRoot, HEYCLAUDE_PREINSTALLED_SERVER: serverDir, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = ""; child.stderr!.on("data", (chunk) => { stderr += chunk; });
    launchers.push(child);
    return { child, stderr: () => stderr };
  };
  const stopLauncher = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM"); await exited;
  };
  t.after(async () => {
    for (const manager of managers) await manager.dispose();
    for (const child of launchers) await stopLauncher(child);
    for (const dir of [dataRoot, path.join(root, "data", "cruntime")]) {
      for (const info of await lines(path.join(dir, "sessions", "starts.jsonl"))) try { process.kill(info.pid, "SIGTERM"); } catch { /* gone */ }
    }
    await pause(100);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const manager = (options: Partial<RemoteOptions> = {}) => {
    const states: RemoteState[] = [];
    const sshLog = path.join(root, `ssh-${managers.length}.jsonl`);
    const created = new RemoteManager({ dataDir: path.join(root, `app-${managers.length}`), bundleDir: bundle, sshBinary: fakeSsh,
      sshEnv: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, FAKE_SSH_HOME: home, FAKE_SSH_LOG: sshLog, FAKE_SSH_REFUSE_MUX_FILE: path.join(root, "refuse-mux"), HEYCLAUDE_PREINSTALLED_SERVER: serverDir },
      pollIntervalMs: 60000, onState: (state) => states.push(state), ...options });
    managers.push(created);
    return { manager: created, states, sshLog };
  };
  const profile = (authMode: "claude-login" | "api-key" = "claude-login", id = "pre"): SshConnection => ({ id, name: "预装测试", kind: "ssh", host: "slot@demo1-fake:22",
    isolation: "preinstalled", preinstalledRoot: dataRoot, egress: "direct", authMode, apiBaseUrl: "", stripBetas: false, nativeAuto: true, hasApiKey: false, hasToken: false });
  const starts = () => lines(path.join(dataRoot, "sessions", "starts.jsonl"));
  const forbiddenCalls = async () => existsSync(forbidden) ? (await readFile(forbidden, "utf8")).trim().split("\n") : [];
  const installCount = async () => existsSync(installs) ? (await readFile(installs, "utf8")).trim().split("\n").length : 0;
  return { root, home, bin, serverDir, dataRoot, startLauncher, stopLauncher, manager, profile, starts, forbiddenCalls, installCount, bundle, newBundle, badBundle, cliDir };
}

function request(url: string, token: string, method = "GET", pathname = "/status", body?: Buffer): Promise<{ status: number; body: Buffer }> {
  const port = Number(/^ws:\/\/127\.0\.0\.1:(\d+)$/.exec(url)![1]);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, agent: false, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject); req.end(body);
  });
}

test("preinstalled: connects without containers, deploys or forwards; applies its configuration by /shutdown; the bridge carries bytes both ways", { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  const platform = f.startLauncher();
  await until(() => existsSync(path.join(f.dataRoot, "run", "server.json")), "launcher started the server");
  const first = (await f.starts())[0];
  assert.equal(first.configHash, "", "no desktop configuration yet");
  assert.equal(first.isolation, "container"); assert.equal(first.managed, "1");
  assert.equal(first.socket, path.join(f.dataRoot, "run", "server.sock"));
  assert.equal(first.eventLog, path.join(f.dataRoot, "logs", "server-events.log"));
  assert.equal(first.claudeConfig, path.join(f.dataRoot, "claude-config"));

  const m = f.manager({ pollIntervalMs: 200 });
  const config = f.profile();
  const endpoint = await m.manager.connect(config);
  assert.match(endpoint.getUrl(), /^ws:\/\/127\.0\.0\.1:\d+$/);
  const steps = new Set(m.states.map((s) => s.step));
  for (const step of ["probe", "token", "start", "tunnel", "ready"]) assert.ok(steps.has(step as RemoteState["step"]), step);
  for (const step of ["image", "deploy"]) assert.ok(!steps.has(step as RemoteState["step"]), `no ${step} step`);
  assert.equal(m.manager.getState(config.id).isolation, "preinstalled");
  assert.equal(m.manager.getState(config.id).egressIp, "203.0.113.7");
  // The image runs the app's own version: nothing to upgrade, nothing deployed into the data root.
  assert.equal(m.manager.getState(config.id).message, "服务器已连接");
  assert.ok(!existsSync(path.join(f.dataRoot, "server")));

  // The configuration went through server.env and an idle /shutdown; the launcher started the server again with it.
  const hash = sha256(envContent(config));
  const env = await readFile(path.join(f.dataRoot, "server.env"), "utf8");
  assert.ok(env.endsWith(`HEYCLAUDE_CONFIG_HASH=${hash}\n`));
  const afterConfig = await f.starts();
  assert.equal(afterConfig.length, 2);
  assert.equal(afterConfig[1].configHash, hash);
  assert.equal(afterConfig[1].authMode, "claude-login");
  assert.equal(afterConfig[1].egress, "direct");
  assert.equal(platform.child.exitCode, null, "the launcher itself never exits (the container would be rebuilt)");

  // Through the bridge: the server's own /status, and bytes both ways (a large body echoed back, several at once).
  const status = await request(endpoint.getUrl(), endpoint.token);
  assert.equal(status.status, 200);
  assert.equal(JSON.parse(status.body.toString()).pid, afterConfig[1].pid);
  const payloads = [randomBytes(300 * 1024), randomBytes(1024), randomBytes(64 * 1024)];
  const echoes = await Promise.all(payloads.map((body) => request(endpoint.getUrl(), endpoint.token, "POST", "/echo", body)));
  echoes.forEach((echo, i) => { assert.equal(echo.status, 200); assert.ok(echo.body.equals(payloads[i]), `echo ${i}`); });
  assert.equal((await request(endpoint.getUrl(), "0".repeat(64))).status, 401, "the bridge passes the server's own token check through");
  // The master refuses another session (sshd MaxSessions): the connection opens over its own SSH login instead.
  await writeFile(path.join(f.root, "refuse-mux"), "");
  const viaOwnLogin = randomBytes(8 * 1024);
  assert.ok((await request(endpoint.getUrl(), endpoint.token, "POST", "/echo", viaOwnLogin)).body.equals(viaOwnLogin));
  await rm(path.join(f.root, "refuse-mux"));
  assert.ok((await readFile(m.sshLog, "utf8")).trim().split("\n").some((line) => { const args = JSON.parse(line) as string[]; return args[args.indexOf("-S") + 1] === "none"; }));

  // Never a container command, an install, a forward, or the SSH user's ~/.heyclaude.
  assert.deepEqual(await f.forbiddenCalls(), []);
  assert.ok(!existsSync(path.join(f.home, ".heyclaude")));
  const sshCalls = (await readFile(m.sshLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.ok(!sshCalls.some((args) => args.includes("-L") || (args.includes("-O") && args[args.indexOf("-O") + 1] === "forward")), "no port forwarding");
  const appLog = await readFile(path.join(f.root, "app-0", "servers", config.id, "logs", "connection.log"), "utf8").catch(() => "");
  const token = (await readFile(path.join(f.dataRoot, "token"), "utf8")).trim();
  assert.equal(endpoint.token, token);
  for (const text of [appLog, JSON.stringify(m.states), await readFile(m.sshLog, "utf8"), platform.stderr()]) assert.ok(!text.includes(token), "token never logged");

  // The platform's launcher restarts a server that exits; the health check follows with a new bridge, never starting anything.
  const before = endpoint.getUrl();
  process.kill(afterConfig[1].pid, "SIGTERM");
  await until(async () => (await f.starts()).length === 3, "launcher restarted the server");
  await until(() => endpoint.getUrl() !== before && m.manager.getState(config.id).step === "ready", "health check rebuilt the bridge");
  assert.equal(JSON.parse((await request(endpoint.getUrl(), endpoint.token)).body.toString()).pid, (await f.starts())[2].pid);
  assert.deepEqual(await f.forbiddenCalls(), []);
  // The restart button's entry point refuses: the platform owns the service.
  await assert.rejects(m.manager.restartService(config.id), /平台管理/);

  // Quitting the app closes the bridge listener and its SSH processes.
  const url = endpoint.getUrl();
  await m.manager.dispose();
  await assert.rejects(request(url, endpoint.token), /ECONNREFUSED/);
});

test("preinstalled: a missing data root or token, or a server that is not running, is reported and waited for; nothing is created or started", { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  const m = f.manager({ pollIntervalMs: 150 });
  const config = f.profile();
  await assert.rejects(m.manager.connect(config), /没有 HeyClaude 的数据目录/);
  assert.ok(!existsSync(f.dataRoot), "the data root is not created by the client");
  await mkdir(f.dataRoot, { mode: 0o700 });
  await assert.rejects(m.manager.connect(config), /没有 HeyClaude 的连接令牌/);
  assert.ok(!existsSync(path.join(f.dataRoot, "token")), "the token is not created by the client");
  await writeFile(path.join(f.dataRoot, "token"), randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  await assert.rejects(m.manager.connect(config), (error: Error) => error.message === PREINSTALLED_DOWN_MESSAGE);
  assert.equal(m.manager.getState(config.id).step, "error");
  assert.equal(m.manager.getState(config.id).serviceUnresponsive, undefined, "no restart button: the platform restarts it");
  // The health check keeps retrying with its backoff, saying so; it never starts the server itself.
  await until(() => /等待平台重启（第 \d+ 次失败，.+后自动重试）/.test(m.manager.getState(config.id).message), "retry with backoff");
  assert.deepEqual(await f.starts(), [], "no server was started by the client");
  assert.ok(!existsSync(path.join(f.dataRoot, "server.env")), "nothing configured while no server runs");
  // The platform brings the service up: the next retry connects without anyone clicking.
  f.startLauncher();
  await until(() => m.manager.getState(config.id).step === "ready", "connected once the platform started the service", 60000);
  assert.ok(m.manager.readyEndpoint(config.id));
  assert.deepEqual(await f.forbiddenCalls(), []);
  assert.ok(!existsSync(path.join(f.home, ".heyclaude")));
});

test("preinstalled: a configuration change waits for sessions to end, then restarts the idle server through the launcher", { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  f.startLauncher();
  await until(() => existsSync(path.join(f.dataRoot, "run", "server.json")), "launcher started the server");
  const m = f.manager();
  await m.manager.connect(f.profile("claude-login"));
  assert.equal((await f.starts()).length, 2);
  await writeFile(path.join(f.dataRoot, "test-sessions"), "1");
  const changed = { ...f.profile("api-key"), apiBaseUrl: "https://gateway.example.test" };
  await assert.rejects(m.manager.connect(changed), /仍有会话/);
  assert.equal((await f.starts()).length, 2, "a server with sessions is not restarted");
  assert.equal((await f.starts())[1].authMode, "claude-login");
  await writeFile(path.join(f.dataRoot, "test-sessions"), "0");
  await m.manager.connect(changed);
  const all = await f.starts();
  assert.equal(all.length, 3);
  assert.equal(all[2].authMode, "api-key");
  assert.equal(all[2].configHash, sha256(envContent(changed)));
  assert.deepEqual(await f.forbiddenCalls(), []);
});

test("preinstalled bridge: only the fixed socket under the data root, never a path from the server or a link", { timeout: 60000 }, async (t) => {
  const root = await mkdtemp("/tmp/hc-bridge-");
  const decoys: net.Server[] = [];
  t.after(async () => { for (const s of decoys) s.close(); await rm(root, { recursive: true, force: true }); });
  // Desktop side: a data root must be absolute and normalized.
  for (const bad of ["relative/path", "/srv/slot/../etc", "/srv//x", "/srv/x/", "/", "/srv/a b", "/srv/a:b", `/${"x".repeat(90)}`]) {
    assert.throws(() => bridgeCommand(bad), /数据目录/, bad);
    assert.throws(() => validPreinstalledRoot(bad));
  }
  assert.equal(preinstalledRoot({}), DEFAULT_PREINSTALLED_ROOT);
  assert.equal(DEFAULT_PREINSTALLED_ROOT, "/srv/slot/data/cruntime");
  assert.equal(LEGACY_PREINSTALLED_ROOT, "/srv/slot/data/heyclaude");
  assert.deepEqual(IMAGE_PREINSTALLED_ROOTS, [DEFAULT_PREINSTALLED_ROOT, LEGACY_PREINSTALLED_ROOT]);
  const decoy = async (socket: string) => {
    let contacted = 0;
    const s = net.createServer((c) => { contacted++; c.end("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\ndecoy"); });
    await new Promise<void>((resolve) => s.listen(socket, resolve)); decoys.push(s);
    return () => contacted;
  };
  const run = (command: string) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = execFile("/bin/sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: root }, timeout: 15000 }, (error, out, err) =>
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out, err }));
    child.stdin!.end("GET /status HTTP/1.1\r\nHost: x\r\n\r\n");
  });
  // 1. run/ is a link to a directory with a live socket: refused, the socket behind it never contacted.
  const linked = path.join(root, "a", "heyclaude"), elsewhere = path.join(root, "elsewhere");
  await mkdir(linked, { recursive: true, mode: 0o700 }); await mkdir(elsewhere, { mode: 0o700 });
  const behindLink = await decoy(path.join(elsewhere, "server.sock"));
  await symlink(elsewhere, path.join(linked, "run"));
  let result = await run(bridgeCommand(linked));
  assert.equal(result.code, 3); assert.equal(result.out, ""); assert.match(result.err, /HEYCLAUDE_BRIDGE unsafe_path/); assert.equal(behindLink(), 0);
  // 2. The data root itself is a link: refused.
  const rootLink = path.join(root, "b", "heyclaude");
  await mkdir(path.dirname(rootLink)); await symlink(linked, rootLink);
  result = await run(bridgeCommand(rootLink));
  assert.equal(result.code, 3); assert.equal(result.out, "");
  // 3. run/server.sock is a regular file: refused.
  const plain = path.join(root, "c", "heyclaude");
  await mkdir(path.join(plain, "run"), { recursive: true, mode: 0o700 }); await writeFile(path.join(plain, "run", "server.sock"), "not a socket");
  result = await run(bridgeCommand(plain));
  assert.equal(result.code, 3); assert.match(result.err, /unsafe_socket/);
  // 4. run/server.json names another socket and the fixed one is missing: nothing listens (exit 4), the other is not tried.
  const named = path.join(root, "d", "heyclaude");
  await mkdir(path.join(named, "run"), { recursive: true, mode: 0o700 });
  const other = await decoy(path.join(root, "other.sock"));
  await writeFile(path.join(named, "run", "server.json"), JSON.stringify({ pid: 1, socket: path.join(root, "other.sock"), version: "v1", startedAt: new Date().toISOString() }));
  result = await run(bridgeCommand(named));
  assert.equal(result.code, 4); assert.equal(result.out, ""); assert.match(result.err, /no_listener/); assert.equal(other(), 0);
  // 5. The fixed socket: bytes go through both ways.
  const good = path.join(root, "e", "heyclaude");
  await mkdir(path.join(good, "run"), { recursive: true, mode: 0o700 });
  const served = await decoy(path.join(good, "run", "server.sock"));
  result = await run(bridgeCommand(good));
  assert.equal(result.code, 0); assert.match(result.out, /decoy$/); assert.equal(served(), 1);
  // The program takes no arguments: the socket is in its text, derived from the root, and nothing else.
  const command = bridgeCommand(good);
  assert.ok(command.includes(JSON.stringify(good)));
  assert.ok(!/process\.argv/.test(command), "no address from the command line");
});

test("preinstalled: Claude login, status and logout run the image's CLI in the container with credentials and HOME under the data root", { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  f.startLauncher();
  await until(() => existsSync(path.join(f.dataRoot, "run", "server.json")), "launcher started the server");
  const m = f.manager();
  const config = f.profile("claude-login");
  assert.equal((await m.manager.connectWithAuth(config)).authStatus, "logged-out");
  const recorded = JSON.parse(await readFile(path.join(f.dataRoot, "claude-config", "auth-env.json"), "utf8"));
  assert.equal(recorded.config, path.join(f.dataRoot, "claude-config"));
  assert.equal(recorded.home, path.join(f.dataRoot, "auth-home"), "the login HOME survives a container rebuild");
  assert.equal(await readFile(path.join(f.dataRoot, "claude-config", "cli-path"), "utf8"), path.join(f.cliDir, "claude"), "nothing deployed: the image's CLI");
  await m.manager.authLogin(config);
  await until(() => !!m.manager.getState(config.id).needsCode, "login code prompt");
  assert.match(m.manager.getState(config.id).loginUrl ?? "", /^https:\/\/claude\.com\//);
  await m.manager.authCode(config.id, "test-code#test-state");
  await until(() => m.manager.getState(config.id).authStatus === "logged-in", "logged in");
  assert.ok(existsSync(path.join(f.dataRoot, "claude-config", "heyclaude-oauth-token")));
  await m.manager.authLogout(config);
  assert.equal(m.manager.getState(config.id).authStatus, "logged-out");
  assert.ok(!existsSync(path.join(f.dataRoot, "claude-config", "heyclaude-oauth-token")));
  assert.deepEqual(await f.forbiddenCalls(), []);
  assert.ok(!existsSync(path.join(f.home, ".heyclaude")));
  // The scripts name the image's CLI and the data root, not a version directory under ~/.heyclaude.
  const script = authScript("status", "preinstalled", "v1", { ...config, preinstalledRoot: "/srv/slot/data/heyclaude" });
  assert.ok(script.includes("/opt/cruntime/server") && script.includes("/opt/heyclaude/server") && script.includes('fixedRoot("/srv/slot/data/heyclaude")'),
    "the image's own server package: the new place first, the one of images before 2026-11-24 second");
  assert.ok(!script.includes("'.heyclaude'"), "no ~/.heyclaude root");
});

test("preinstalled settings: the run mode and data root are kept and validated; the egress is always direct", () => {
  const base = { id: "p1", name: "平台", kind: "ssh" as const, host: "demo1", authMode: "claude-login" as const, apiBaseUrl: "", stripBetas: false, nativeAuto: true };
  const kept = storedConnection({ ...base, isolation: "preinstalled", preinstalledRoot: "/srv/slot/data/hc", egress: "relay" });
  assert.equal(kept.kind === "ssh" && kept.isolation, "preinstalled");
  assert.equal(kept.kind === "ssh" && kept.preinstalledRoot, "/srv/slot/data/hc");
  assert.equal(kept.kind === "ssh" && kept.egress, "direct");
  const defaulted = storedConnection({ ...base, isolation: "preinstalled" });
  assert.equal(defaulted.kind === "ssh" && defaulted.preinstalledRoot, DEFAULT_PREINSTALLED_ROOT);
  assert.throws(() => storedConnection({ ...base, isolation: "preinstalled", preinstalledRoot: "data/heyclaude" }), /绝对路径/);
  // Read from disk: a broken root falls back to the default instead of making the settings file unreadable.
  const legacy = storedConnection({ ...base, isolation: "preinstalled", preinstalledRoot: "../x" }, true);
  assert.equal(legacy.kind === "ssh" && legacy.preinstalledRoot, DEFAULT_PREINSTALLED_ROOT);
  const managed = storedConnection({ ...base, isolation: "none", preinstalledRoot: "/srv/x" });
  assert.equal(managed.kind === "ssh" && managed.isolation, "container");
  assert.equal(managed.kind === "ssh" && managed.preinstalledRoot, undefined);
  // The data root is part of the configuration hash, so two roots (or a container profile) on one host never look alike.
  const a = envContent({ ...base, isolation: "preinstalled", preinstalledRoot: "/srv/a", hasApiKey: false, hasToken: false });
  const b = envContent({ ...base, isolation: "preinstalled", preinstalledRoot: "/srv/b", hasApiKey: false, hasToken: false });
  const c = envContent({ ...base, isolation: "container", hasApiKey: false, hasToken: false });
  assert.notEqual(a, b); assert.notEqual(a, c);
  assert.match(a, /HEYCLAUDE_IN_CONTAINER="1"/); assert.match(a, /HEYCLAUDE_EGRESS="direct"/);
  assert.match(envContent({ ...base, isolation: "preinstalled", egress: "relay", hasApiKey: false, hasToken: false }), /HEYCLAUDE_EGRESS="direct"/);
});


test("preinstalled: the real server behind the image's launcher answers a WebSocket session and a forwarded tool call through the bridge", { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  // The real server bundle (fetch to ipify stubbed, SDK traffic to the local mock API only) in place of the light one.
  await rm(f.serverDir, { recursive: true, force: true });
  await offlineBundle(f.serverDir);
  await symlink(path.join(repo, "node_modules"), path.join(f.serverDir, "node_modules"));
  const mock = spawn(process.execPath, [path.join(repo, "desktop/test/mock-api.mjs")], { env: { PATH: process.env.PATH, HOME: f.root, MOCK_PORT: "0" }, stdio: ["ignore", "pipe", "ignore"] });
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); if (mock.exitCode === null) { mock.kill(); await once(mock, "exit"); } });
  let mockOutput = ""; mock.stdout!.on("data", (d) => { mockOutput += d; });
  await until(() => /mock api on (\d+)/.test(mockOutput), "mock startup");
  const mockPort = /mock api on (\d+)/.exec(mockOutput)![1];
  f.startLauncher();
  await until(() => existsSync(path.join(f.dataRoot, "run", "server.json")), "launcher started the real server", 60000);
  // The app carries the very bundle the image runs: no upgrade.
  const m = f.manager({ bundleDir: f.serverDir });
  const config = { ...f.profile("api-key"), apiBaseUrl: `http://127.0.0.1:${mockPort}`, nativeAuto: false };
  const endpoint = await m.manager.connect(config);
  const run = JSON.parse(await readFile(path.join(f.dataRoot, "run", "server.json"), "utf8"));
  assert.equal(run.socket, path.join(f.dataRoot, "run", "server.sock")); assert.equal(run.isolation, "container"); assert.equal(run.port, undefined);
  const messages: ServerMsg[] = [];
  const ws = new WebSocket(endpoint.getUrl()); sockets.push(ws); ws.on("error", () => {});
  ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  await once(ws, "open");
  send(ws, { type: "hello", token: endpoint.token, apiKey: "test-placeholder", mode: "default", model: "claude-sonnet-4-6", workspace: { root: f.root, platform: process.platform, shell: "/bin/sh" } });
  await until(() => messages.some((msg) => msg.type === "ready"), "ready through the bridge", 60000);
  send(ws, { type: "user_message", text: "SCENARIO_SSH_CONNECTION" });
  await until(() => messages.some((msg) => msg.type === "tool_call"), "tool call through the bridge", 60000);
  const call = messages.find((msg) => msg.type === "tool_call");
  if (call?.type === "tool_call") send(ws, { type: "tool_result", id: call.id, text: "bridged preinstalled README" });
  await until(() => messages.some((msg) => msg.type === "turn_end"), "turn completed", 60000);
  assert.match(messages.filter((msg) => msg.type === "text_delta").map((msg) => msg.type === "text_delta" ? msg.text : "").join(""), /bridged preinstalled README/);
  send(ws, { type: "close_session" }); await once(ws, "close");
  // The server's own files are where the platform keeps them: the data root.
  assert.ok(existsSync(path.join(f.dataRoot, "logs", "server-events.log")));
  assert.ok((await readdir(path.join(f.dataRoot, "sessions"))).length > 0);
  assert.deepEqual(await f.forbiddenCalls(), []);
});

/** Every file under `dir` with its contents' hash: to show the image's package is never changed. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const item of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (item.isFile()) { const file = path.join(item.parentPath, item.name); out[path.relative(dir, file)] = sha256(await readFile(file)); }
  }
  return out;
}
/** A complete server package as the desktop's deploy leaves it (server.mjs, package.json, installed dependencies). */
async function writePackage(dir: string, version: string, options: { nodeModules?: string; missingDependency?: boolean } = {}) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, "server.mjs"), serverSource(version));
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module", dependencies: { "@anthropic-ai/claude-agent-sdk": "0.0.0" } }));
  const modules = options.nodeModules ?? path.join(dir, "node_modules");
  if (!options.missingDependency) {
    await mkdir(path.join(modules, "@anthropic-ai", "claude-agent-sdk"), { recursive: true });
    await writeFile(path.join(modules, "@anthropic-ai", "claude-agent-sdk", "package.json"), "{}");
  } else await mkdir(modules, { recursive: true });
  if (options.nodeModules) await symlink(options.nodeModules, path.join(dir, "node_modules"));
}
const launcherState = async (dataRoot: string) => JSON.parse(await readFile(path.join(dataRoot, "run", "launcher.json"), "utf8"));

test("preinstalled upgrade: an older server gets the app's bundle in the data root, the launcher switches to it after /shutdown; login uses its CLI; old versions are pruned, the image's package never touched", { timeout: 120000 }, async (t) => {
  const f = await fixture(t, { npm: "fake" });
  // Two older deployments from earlier upgrades: only the newest of them stays as a spare.
  const oldest = "r2026111001-1.0.0-111111111111", spare = "r2026111501-1.0.0-222222222222";
  for (const [name, days] of [[oldest, 3], [spare, 2]] as const) {
    const dir = path.join(f.dataRoot, "server", name);
    await mkdir(dir, { recursive: true, mode: 0o700 }); await writeFile(path.join(dir, "server.mjs"), "// an earlier version\n");
    const when = new Date(Date.now() - days * 86400_000); await utimes(dir, when, when);
  }
  const platform = f.startLauncher();
  await until(() => existsSync(path.join(f.dataRoot, "run", "server.json")), "launcher started the image's server");
  assert.equal((await launcherState(f.dataRoot)).using, "image", "no current yet: the image's package");
  const imageFiles = await snapshot(f.serverDir);

  const m = f.manager({ bundleDir: f.newBundle, pollIntervalMs: 200 });
  const config = f.profile();
  const endpoint = await m.manager.connect(config);
  assert.ok(m.states.some((s) => s.step === "deploy" && s.message.includes(NEW_VERSION)), "deploy step");
  const all = await f.starts();
  assert.equal(all.length, 2, "one restart for both the configuration and the upgrade");
  assert.equal(all[0].version, IMAGE_VERSION); assert.equal(all[0].entry, path.join(f.serverDir, "server.mjs"));
  assert.equal(all[1].version, NEW_VERSION); assert.equal(all[1].entry, path.join(f.dataRoot, "server", NEW_VERSION, "server.mjs"));
  assert.equal(all[1].configHash, sha256(envContent(config)));
  assert.equal(await readlink(path.join(f.dataRoot, "server", "current")), NEW_VERSION);
  assert.equal(await f.installCount(), 1, "npm ci ran once, in the data root");
  assert.deepEqual(await launcherState(f.dataRoot), { ...(await launcherState(f.dataRoot)), using: "data", version: NEW_VERSION, rejected: null });
  assert.equal(m.manager.getState(config.id).message, "服务器已连接");
  assert.equal(JSON.parse((await request(endpoint.getUrl(), endpoint.token)).body.toString()).version, NEW_VERSION);
  assert.match(platform.stderr(), new RegExp(`starting the server from the data directory \\(${NEW_VERSION}\\)`));
  assert.equal(platform.child.exitCode, null);

  // Pruned once idle: current (the running one) and the newest older version stay, the oldest goes; /opt is not looked at.
  await until(() => !existsSync(path.join(f.dataRoot, "server", oldest)), "oldest version pruned");
  assert.ok(existsSync(path.join(f.dataRoot, "server", spare, "server.mjs")));
  assert.ok(existsSync(path.join(f.dataRoot, "server", NEW_VERSION, "server.mjs")));
  assert.deepEqual(await snapshot(f.serverDir), imageFiles, "the image's package is never changed");

  // A second app with the same bundle: already running, nothing deployed or restarted.
  const second = f.manager({ bundleDir: f.newBundle });
  await second.manager.connect(f.profile("claude-login", "pre2"));
  assert.equal(await f.installCount(), 1); assert.equal((await f.starts()).length, 2);
  assert.ok(!second.states.some((s) => s.step === "deploy"));

  // Claude login status: the deployed version's CLI ...
  const cliPath = path.join(f.dataRoot, "claude-config", "cli-path");
  assert.equal((await m.manager.connectWithAuth(config)).authStatus, "logged-out");
  const deployedCli = path.join(f.dataRoot, "server", NEW_VERSION, "node_modules", "@anthropic-ai", cliName, "claude");
  assert.equal(await readFile(cliPath, "utf8"), deployedCli);
  // ... the image's when current has none, or names something outside <root>/server/ (never run).
  await rm(deployedCli);
  await m.manager.authStatus(config);
  assert.equal(await readFile(cliPath, "utf8"), path.join(f.cliDir, "claude"));
  const outside = path.join(f.root, "outside");
  await mkdir(path.join(outside, "node_modules", "@anthropic-ai", cliName), { recursive: true });
  await writeFile(path.join(outside, "node_modules", "@anthropic-ai", cliName, "claude"), await markedCli(), { mode: 0o755 });
  await rm(cliPath);
  await symlink(outside, path.join(f.dataRoot, "server", "current.tmp")); await rename(path.join(f.dataRoot, "server", "current.tmp"), path.join(f.dataRoot, "server", "current"));
  await m.manager.authStatus(config);
  assert.equal(await readFile(cliPath, "utf8"), path.join(f.cliDir, "claude"));

  assert.deepEqual(await f.forbiddenCalls(), []);
  assert.ok(!existsSync(path.join(f.home, ".heyclaude")));
  const token = (await readFile(path.join(f.dataRoot, "token"), "utf8")).trim();
  const appLog = await readFile(path.join(f.root, "app-0", "servers", config.id, "logs", "connection.log"), "utf8").catch(() => "");
  for (const text of [appLog, JSON.stringify(m.states), platform.stderr(), await readFile(path.join(f.dataRoot, "run", "launcher.json"), "utf8")]) assert.ok(!text.includes(token), "token never logged");
});

test("preinstalled upgrade: waits while the server has sessions, then upgrades once it is idle", { timeout: 120000 }, async (t) => {
  const f = await fixture(t, { npm: "fake" });
  f.startLauncher();
  await until(() => existsSync(path.join(f.dataRoot, "run", "server.json")), "launcher started the server");
  // Configured by an app that carries the image's version.
  const first = f.manager();
  await first.manager.connect(f.profile());
  assert.equal((await f.starts()).length, 2);
  await writeFile(path.join(f.dataRoot, "test-sessions"), "1");
  const m = f.manager({ bundleDir: f.newBundle, pollIntervalMs: 200 });
  const config = f.profile("claude-login", "pre-new");
  await m.manager.connect(config);
  assert.match(m.manager.getState(config.id).message, new RegExp(`仍在使用 ${IMAGE_VERSION}（有 1 个会话）；会话结束后自动升级到 ${NEW_VERSION}`));
  assert.equal(await f.installCount(), 0, "nothing deployed while sessions are open");
  assert.equal((await f.starts()).length, 2, "the server with sessions is not restarted");
  assert.ok(!existsSync(path.join(f.dataRoot, "server")));
  // The sessions end: the health check upgrades by itself.
  await writeFile(path.join(f.dataRoot, "test-sessions"), "0");
  await until(async () => (await f.starts()).at(-1)?.version === NEW_VERSION && m.manager.getState(config.id).step === "ready"
    && !/会话结束后/.test(m.manager.getState(config.id).message), "upgraded once idle", 60000);
  assert.equal(await f.installCount(), 1);
  assert.equal((await f.starts()).length, 3);
  assert.deepEqual(await f.forbiddenCalls(), []);
});

test("preinstalled upgrade: a deployed version that keeps exiting is set aside by the launcher, which runs the image's again; it is not deployed again; another current is tried", { timeout: 120000 }, async (t) => {
  const f = await fixture(t, { npm: "fake" });
  const platform = f.startLauncher();
  await until(() => existsSync(path.join(f.dataRoot, "run", "server.json")), "launcher started the server");
  const m = f.manager({ bundleDir: f.badBundle });
  const config = f.profile();
  await m.manager.connect(config);
  assert.match(m.manager.getState(config.id).message, new RegExp(`本机附带的 ${BAD_VERSION} 已装到服务器的数据目录，但镜像里的启动器没有采用它.*仍在使用 ${IMAGE_VERSION}`));
  assert.equal(m.manager.getState(config.id).step, "ready", "still connected, to the image's server");
  const state = await launcherState(f.dataRoot);
  assert.equal(state.using, "image");
  assert.equal(state.rejected.reason, "quick_exits"); assert.equal(state.rejected.current, BAD_VERSION);
  assert.equal((platform.stderr().match(/starting the server from the data directory/g) ?? []).length, 3, "three tries, not a loop");
  assert.match(platform.stderr(), /exited quickly 3 times in a row; falling back to the image's server/);
  const all = await f.starts();
  assert.ok(all.every((s) => s.version === IMAGE_VERSION));
  assert.equal(all.at(-1).configHash, sha256(envContent(config)));
  // Connecting again (another app with the same bundle) does not deploy the refused version again.
  const again = f.manager({ bundleDir: f.badBundle });
  await again.manager.connect(f.profile("claude-login", "pre2"));
  assert.equal(await f.installCount(), 1);
  assert.match(again.manager.getState("pre2").message, /启动器没有采用它/);
  // The platform rebuilds the container (a new launcher): the refusal is remembered, the bad version is not tried again.
  await f.stopLauncher(platform.child);
  const count = (await f.starts()).length;
  const rebuilt = f.startLauncher();
  await until(async () => (await f.starts()).length > count, "the new launcher started a server");
  assert.equal((await f.starts()).at(-1).version, IMAGE_VERSION);
  assert.doesNotMatch(rebuilt.stderr(), /starting the server from the data directory/);
  // Another version in current (as a new deploy leaves it): the launcher tries the data directory again.
  await writePackage(path.join(f.dataRoot, "server", NEW_VERSION), NEW_VERSION);
  await symlink(NEW_VERSION, path.join(f.dataRoot, "server", "current.tmp")); await rename(path.join(f.dataRoot, "server", "current.tmp"), path.join(f.dataRoot, "server", "current"));
  process.kill((await f.starts()).at(-1).pid, "SIGTERM");
  await until(async () => (await f.starts()).at(-1)?.version === NEW_VERSION, "the new current runs");
  assert.equal((await launcherState(f.dataRoot)).using, "data");
  assert.deepEqual(await f.forbiddenCalls(), []);
});

test("preinstalled launcher: current must name a version directory under <root>/server/ owned by this user, with no symbolic link on the way; otherwise the image's package runs", { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  const serverRoot = path.join(f.dataRoot, "server"), current = path.join(serverRoot, "current");
  // A complete, otherwise good package outside the data root: it must never run.
  const outside = path.join(f.root, "outside", NEW_VERSION);
  await writePackage(outside, NEW_VERSION);
  const cases: Array<[string, () => Promise<void>, string]> = [
    ["absolute link out of server/", async () => { await mkdir(serverRoot, { recursive: true, mode: 0o700 }); await symlink(outside, current); }, "unsafe"],
    ["relative link with ..", async () => { await mkdir(serverRoot, { recursive: true, mode: 0o700 }); await symlink(path.relative(serverRoot, outside), current); }, "unsafe"],
    ["the version directory is a link", async () => { await mkdir(serverRoot, { recursive: true, mode: 0o700 }); await symlink(outside, path.join(serverRoot, NEW_VERSION)); await symlink(NEW_VERSION, current); }, "unsafe"],
    ["server/ is a link", async () => {
      const elsewhere = path.join(f.root, "elsewhere");
      await writePackage(path.join(elsewhere, NEW_VERSION), NEW_VERSION); await symlink(NEW_VERSION, path.join(elsewhere, "current"));
      await mkdir(f.dataRoot, { recursive: true, mode: 0o700 }); await symlink(elsewhere, serverRoot);
    }, "unsafe"],
    ["node_modules is a link", async () => { await writePackage(path.join(serverRoot, NEW_VERSION), NEW_VERSION, { nodeModules: path.join(f.root, "modules-elsewhere") }); await symlink(NEW_VERSION, current); }, "unsafe"],
    ["current is not a link", async () => { await mkdir(path.join(serverRoot, "current"), { recursive: true, mode: 0o700 }); }, "unsafe"],
    ["a dependency is missing", async () => { await writePackage(path.join(serverRoot, NEW_VERSION), NEW_VERSION, { missingDependency: true }); await symlink(NEW_VERSION, current); }, "incomplete"],
  ];
  for (const [name, setup, reason] of cases) {
    await rm(serverRoot, { recursive: true, force: true });
    await setup();
    const count = (await f.starts()).length;
    const platform = f.startLauncher();
    await until(async () => (await f.starts()).length > count, `${name}: a server started`);
    const started = (await f.starts()).at(-1);
    assert.equal(started.version, IMAGE_VERSION, name); assert.equal(started.entry, path.join(f.serverDir, "server.mjs"), name);
    assert.match(platform.stderr(), new RegExp(`failed the safety check \\(${reason}\\); using the image's server`), name);
    assert.deepEqual((await launcherState(f.dataRoot)).rejected, { current: null, reason }, name);
    await f.stopLauncher(platform.child);
  }
  assert.ok((await f.starts()).every((s) => s.version === IMAGE_VERSION), "nothing outside <root>/server/ ever ran");
  // Control: the same package in place under server/ runs.
  await rm(serverRoot, { recursive: true, force: true });
  await writePackage(path.join(serverRoot, NEW_VERSION), NEW_VERSION); await symlink(NEW_VERSION, current);
  const count = (await f.starts()).length;
  f.startLauncher();
  await until(async () => (await f.starts()).length > count, "control: a server started");
  assert.equal((await f.starts()).at(-1).entry, path.join(serverRoot, NEW_VERSION, "server.mjs"));
});

test("preinstalled data root move (2026-11-24): an old-layout slot still connects; the new image's launcher moves the data; both and a link are left alone", { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  // The two image defaults, newest first, here under the fixture: <root>/data/cruntime and the old <root>/data/heyclaude.
  const oldRoot = f.dataRoot, newRoot = path.join(f.root, "data", "cruntime");
  const imageRoots = [newRoot, oldRoot];

  // 1. A slot on an old image: its launcher only knows the old root. A new connection (the new default) follows the data there.
  let platform = f.startLauncher({ HEYCLAUDE_PREINSTALLED_ROOT: oldRoot });
  await until(() => existsSync(path.join(oldRoot, "run", "server.json")), "old image started");
  const m = f.manager({ imageRoots });
  const fresh = { ...f.profile(), preinstalledRoot: newRoot };
  await m.manager.connect(fresh);
  assert.equal(m.manager.getState(fresh.id).message, "服务器已连接");
  assert.ok(existsSync(path.join(oldRoot, "server.env")), "configured in the root the server uses");
  assert.ok(!existsSync(newRoot), "nothing created at the new place");
  const token = await readFile(path.join(oldRoot, "token"), "utf8");
  const sessionsBefore = (await f.starts()).length;
  await m.manager.dispose();

  // 2. The platform swaps in the new image: on its first start the launcher renames the old root, and every file goes along.
  await f.stopLauncher(platform.child);
  for (const info of await f.starts()) try { process.kill(info.pid, "SIGTERM"); } catch { /* gone */ }
  platform = f.startLauncher({ HEYCLAUDE_PREINSTALLED_ROOT: newRoot, HEYCLAUDE_PREINSTALLED_LEGACY_ROOT: oldRoot });
  await until(() => existsSync(path.join(newRoot, "run", "server.json")), "new image started");
  assert.ok(!existsSync(oldRoot), "the old root was moved, not copied");
  assert.equal(await readFile(path.join(newRoot, "token"), "utf8"), token, "same token");
  assert.ok((await lines(path.join(newRoot, "sessions", "starts.jsonl"))).length > sessionsBefore, "the session records came along");
  assert.match(platform.stderr(), / cruntime: moved the data directory from /);
  assert.doesNotMatch(platform.stderr(), /heyclaude-launcher/);
  // Both a new connection and one still set to the old default find the data at the new place; the configuration is kept.
  const m2 = f.manager({ imageRoots });
  const stale = { ...f.profile("claude-login", "pre-old"), preinstalledRoot: oldRoot };
  for (const config of [fresh, stale]) {
    await m2.manager.connect(config);
    assert.equal(m2.manager.getState(config.id).message, "服务器已连接", config.id);
  }
  // The bridge only reaches <resolved root>/run/server.sock and the old place is gone: connected means the new root was used.
  assert.ok(!existsSync(oldRoot), "connecting with the old setting creates nothing at the old place");
  await m2.manager.dispose();

  // 3. Both roots exist (an old directory came back): the new one is used, the old one is not touched.
  await f.stopLauncher(platform.child);
  for (const info of await lines(path.join(newRoot, "sessions", "starts.jsonl"))) try { process.kill(info.pid, "SIGTERM"); } catch { /* gone */ }
  await mkdir(oldRoot, { mode: 0o700 }); await writeFile(path.join(oldRoot, "marker"), "old");
  platform = f.startLauncher({ HEYCLAUDE_PREINSTALLED_ROOT: newRoot, HEYCLAUDE_PREINSTALLED_LEGACY_ROOT: oldRoot });
  await until(() => / cruntime: starting the server/.test(platform.stderr()), "started with both present");
  assert.match(platform.stderr(), /both the old and the new data directory exist; using the new one/);
  assert.equal(await readFile(path.join(oldRoot, "marker"), "utf8"), "old");
  assert.deepEqual((await readdir(oldRoot)).sort(), ["marker"]);

  // 4. The old root is a symbolic link: never followed, never moved.
  await f.stopLauncher(platform.child);
  for (const info of await lines(path.join(newRoot, "sessions", "starts.jsonl"))) try { process.kill(info.pid, "SIGTERM"); } catch { /* gone */ }
  await rm(oldRoot, { recursive: true });
  const elsewhere = path.join(f.root, "elsewhere"); await mkdir(elsewhere, { mode: 0o700 });
  await rename(newRoot, path.join(elsewhere, "data"));
  await symlink(path.join(elsewhere, "data"), oldRoot);
  platform = f.startLauncher({ HEYCLAUDE_PREINSTALLED_ROOT: newRoot, HEYCLAUDE_PREINSTALLED_LEGACY_ROOT: oldRoot });
  await until(() => / cruntime: starting the server/.test(platform.stderr()), "started next to a linked old root");
  assert.match(platform.stderr(), /the old data directory is not a plain directory of this user; left alone/);
  assert.equal(await readlink(oldRoot), path.join(elsewhere, "data"), "the link is untouched");
  assert.ok(existsSync(path.join(newRoot, "token")), "a fresh root was made instead");
  assert.deepEqual(await f.forbiddenCalls(), []);
});
