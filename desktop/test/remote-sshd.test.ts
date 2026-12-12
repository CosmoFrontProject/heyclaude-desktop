import { spacePaths } from "../src/main/server-space";
// Real OpenSSH on loopback (issue #12): an unprivileged sshd on a random 127.0.0.1 port with throwaway host and
// client keys, authorized_keys, remote HOME and agent, all under one temp directory. The client side always runs
// with `-F <temp config>` and `IdentitiesOnly`, so the user's ~/.ssh config and keys are never read.
// Skipped when sshd/ssh are missing, when running as root, or when the probe login does not land in the temp HOME.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { RemoteManager, sshArgs } from "../src/main/remote";
import { classifyTunnelFailure, probeTunnel } from "../src/main/remote/ssh-failures";
import { lightBundle, lines, remoteBin, stopLightServers } from "./fixtures/tunnel-fixtures";
import type { RemoteState, SshConnection } from "../src/shared/types";

const exec = promisify(execFile);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sshd = ["/usr/sbin/sshd", "/usr/local/sbin/sshd", "/opt/homebrew/sbin/sshd"].find((file) => existsSync(file));
const tool = (name: string) => ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"].map((dir) => path.join(dir, name)).find((file) => existsSync(file));
const ssh = tool("ssh"), keygen = tool("ssh-keygen"), agentBinary = tool("ssh-agent");
const user = os.userInfo().username;

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port; await new Promise<void>((resolve) => server.close(() => resolve())); return port;
}
async function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => { const socket = net.connect(port, "127.0.0.1"); socket.on("connect", () => { socket.destroy(); resolve(true); }); socket.on("error", () => resolve(false)); });
}
async function until(predicate: () => boolean | Promise<boolean>, label: string, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await pause(25); }
  assert.fail(`Timed out: ${label}`);
}

interface Rig { root: string; home: string; bin: string; bundle: string; agentSocket: string; defer(fn: () => unknown): void; sshd(name: string, extra?: string[]): Promise<Sshd>; client(name: string, port: number, extra?: string[]): Promise<string> }
interface Sshd { port: number; log(): string }

async function rig(t: { after(fn: () => Promise<void>): void }): Promise<Rig | string> {
  if (!sshd || !ssh || !keygen || !agentBinary) return "sshd/ssh/ssh-keygen/ssh-agent not installed";
  if (process.getuid?.() === 0) return "refusing to run sshd as root";
  const root = await mkdtemp("/tmp/hc-sshd-"), home = path.join(root, "home"), bin = path.join(root, "bin"), bundle = path.join(root, "bundle");
  const children: ChildProcess[] = [], deferred: Array<() => unknown> = [];
  const cleanup = async () => {
    for (const fn of deferred.reverse()) { try { await fn(); } catch { /* keep cleaning */ } }
    await stopLightServers(home);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await Promise.race([once(child, "exit"), pause(2000)]); }
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await pause(100);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  t.after(cleanup);
  await mkdir(home); await remoteBin(bin); await lightBundle(bundle);
  await exec(keygen, ["-q", "-t", "ed25519", "-N", "", "-C", "hc-sshd-host", "-f", path.join(root, "hostkey")]);
  await exec(keygen, ["-q", "-t", "ed25519", "-N", "", "-C", "hc-sshd-client", "-f", path.join(root, "clientkey")]);
  await writeFile(path.join(root, "authorized_keys"), await readFile(path.join(root, "clientkey.pub")), { mode: 0o600 });
  const hostKey = (await readFile(path.join(root, "hostkey.pub"), "utf8")).trim().split(/\s+/).slice(0, 2).join(" ");
  await writeFile(path.join(root, "known_hosts"), `hcsshd ${hostKey}\n`);
  // An empty throwaway agent: the hostile config asks to forward it, and nothing may arrive on the server.
  const agentSocket = path.join(root, "agent.sock");
  const agent = spawn(agentBinary, ["-D", "-a", agentSocket], { stdio: "ignore", env: { PATH: "/usr/bin:/bin" } }); children.push(agent);
  await until(() => existsSync(agentSocket), "ssh-agent socket");

  const startSshd = async (name: string, extra: string[] = []): Promise<Sshd> => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const port = await freePort(), config = path.join(root, `sshd-${name}.conf`);
      await writeFile(config, [
        "ListenAddress 127.0.0.1", `Port ${port}`, `HostKey ${path.join(root, "hostkey")}`, `AuthorizedKeysFile ${path.join(root, "authorized_keys")}`,
        `PidFile ${path.join(root, `sshd-${name}.pid`)}`, "UsePAM no", "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
        "PubkeyAuthentication yes", "PermitUserEnvironment no", "LogLevel VERBOSE",
        `SetEnv HOME=${home} PATH=${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, ...extra, "",
      ].join("\n"));
      const child = spawn(sshd, ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"] }); children.push(child);
      let log = ""; child.stderr!.on("data", (chunk) => { log += chunk.toString(); });
      const end = Date.now() + 5000;
      while (Date.now() < end && child.exitCode === null && !/Server listening/.test(log)) await pause(25);
      if (/Server listening/.test(log)) return { port, log: () => log };
      child.kill();
      if (attempt === 4) throw new Error(`sshd did not start: ${log.slice(-500)}`);
    }
    throw new Error("unreachable");
  };
  const client = async (name: string, port: number, extra: string[] = []) => {
    const config = path.join(root, `ssh-${name}.conf`), wrapper = path.join(root, `ssh-${name}`);
    await writeFile(config, [
      `Host ${name}`, "  HostName 127.0.0.1", `  Port ${port}`, `  User ${user}`, "  HostKeyAlias hcsshd",
      `  IdentityFile ${path.join(root, "clientkey")}`, "  IdentitiesOnly yes", `  IdentityAgent ${agentSocket}`,
      `  UserKnownHostsFile ${path.join(root, "known_hosts")}`, "  GlobalKnownHostsFile /dev/null", "  UpdateHostKeys no", ...extra.map((line) => `  ${line}`), "",
    ].join("\n"));
    // The app appends `-F /dev/null` for control requests; the last -F wins, exactly as with ~/.ssh/config.
    await writeFile(wrapper, `#!/bin/sh\nexec ${ssh} -F ${config} "$@"\n`, { mode: 0o755 });
    return wrapper;
  };
  // Probe once: an sshd that cannot log us in, or a session whose HOME is not the temp one, means skip (never touch the real HOME).
  try {
    const probe = await startSshd("probe");
    const wrapper = await client("hcprobe", probe.port);
    const { stdout } = await exec(wrapper, ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", "hcprobe", "node -e 'process.stdout.write(require(\"node:os\").homedir())'"], { timeout: 15000 });
    if (stdout !== home) return `sshd session HOME is ${JSON.stringify(stdout)}, not the temp HOME`;
  } catch (error) { return `loopback sshd unavailable: ${String((error as Error).message).slice(0, 300)}`; }
  return { root, home, bin, bundle, agentSocket, defer: (fn) => deferred.push(fn), sshd: startSshd, client };
}

function profile(host: string): SshConnection {
  return { id: `sshd-${host}`, name: "回环 sshd", kind: "ssh", host, isolation: "none", egress: "direct",
    authMode: "api-key", apiBaseUrl: "https://api.anthropic.com", stripBetas: false, nativeAuto: false, hasApiKey: false, hasToken: false };
}

test("real OpenSSH: inherited forwarding and RemoteCommand are overridden, and the tunnel is verified end to end", { timeout: 60000 }, async (t) => {
  const r = await rig(t);
  if (typeof r === "string") { t.skip(r); return; }
  const daemon = await r.sshd("open");
  const localForward = await freePort(), remoteForward = await freePort();
  const wrapper = await r.client("hcsshd-open", daemon.port, ["ForwardAgent yes", "ForwardX11 yes", `LocalForward 127.0.0.1:${localForward} 127.0.0.1:9`,
    `RemoteForward 127.0.0.1:${remoteForward} 127.0.0.1:9`, "RemoteCommand echo hijacked", "RequestTTY force"]);
  const dataDir = path.join(r.root, "data"), states: RemoteState[] = [];
  const manager = new RemoteManager({ dataDir, bundleDir: r.bundle, sshBinary: wrapper, sshEnv: { PATH: process.env.PATH, HOME: r.root, SSH_AUTH_SOCK: r.agentSocket }, pollIntervalMs: 60000, onState: (s) => states.push(s) });
  r.defer(() => manager.dispose());

  // What OpenSSH would apply to each kind of call, without connecting.
  for (const call of ["master", "exec", "control"] as const) {
    const { stdout } = await exec(wrapper, ["-G", ...sshArgs("hcsshd-open", path.join(r.root, "unused"), call === "control" ? ["-O", "check"] : [], call)]);
    const effective = stdout.toLowerCase();
    for (const line of ["forwardagent no", "forwardx11 no", "requesttty false"]) assert.match(effective, new RegExp(`^${line}$`, "m"), `${call}: ${line}`);
    assert.doesNotMatch(effective, /^(remotecommand|localforward|remoteforward) /m, call);
  }

  const endpoint = await manager.connect(profile("hcsshd-open"));
  assert.match(endpoint.getUrl(), /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(manager.getState("sshd-hcsshd-open").step, "ready");
  assert.equal(await listening(localForward), false, "ssh_config LocalForward must not be added to the master");
  assert.equal(await listening(remoteForward), false, "ssh_config RemoteForward must not be requested");

  const control = path.join(dataDir, "ssh", (await readdir(path.join(dataDir, "ssh")))[0]);
  const probe = `printf '%s|%s|' "\${SSH_AUTH_SOCK-}" "\${DISPLAY-}"; tty || true`;
  // The app's own remote-command arguments, multiplexed over its master.
  const own = await exec(wrapper, [...sshArgs("hcsshd-open", control, [], "exec"), probe], { timeout: 15000 });
  assert.equal(own.stdout.trim(), "||not a tty");
  // Even a client that does ask for the agent (the hostile config, multiplexed) gets nothing: the master owns that decision.
  const asking = await exec(wrapper, ["-o", "BatchMode=yes", "-o", "ControlMaster=no", "-o", "RemoteCommand=none", "-o", "ClearAllForwardings=yes", "-S", control, "--", "hcsshd-open", probe], { timeout: 15000 });
  assert.match(asking.stdout, /^\|\|/);

  const token = (await readFile(path.join(r.home, ".heyclaude", "token"), "utf8")).trim();
  const run = JSON.parse(await readFile(path.join(r.home, ".heyclaude", "run", "server.json"), "utf8"));
  const forward = async (target: string) => {
    const port = await freePort(), spec = `127.0.0.1:${port}:${target}`;
    await exec(wrapper, sshArgs("hcsshd-open", control, ["-O", "forward", "-L", spec], "control"));
    return { port, cancel: () => exec(wrapper, sshArgs("hcsshd-open", control, ["-O", "cancel", "-L", spec], "control")) };
  };
  // The real server answers through a fresh forward.
  const good = await forward(run.socket);
  assert.deepEqual(await probeTunnel(good.port, token, run), { kind: "ok" });
  assert.deepEqual(await probeTunnel(good.port, "0".repeat(64), run), { kind: "unexpected", detail: "status" });
  await good.cancel();
  // Nobody listens on the remote path: -O forward still succeeds, the connection is reset, the master says why.
  const missing = await forward(path.join(r.home, "missing.sock"));
  const missingProbe = await probeTunnel(missing.port, token, run);
  assert.deepEqual(missingProbe, { kind: "closed" });
  const log = spacePaths(dataDir, profile("hcsshd-open").id).log;
  await until(async () => (await lines(log)).some((x) => x.op === "master" && /connect failed: open failed/.test(x.stderr ?? "")), "master stderr in the connection log");
  const masterStderr = (await lines(log)).filter((x) => x.op === "master" && x.stderr).map((x) => x.stderr).join("\n");
  if (missingProbe.kind === "closed") assert.equal(classifyTunnelFailure({ probe: missingProbe, stderr: masterStderr, socket: true, remoteAnswering: false }).reason, "no_listener");
  await missing.cancel();
  // Another program on the forwarded path.
  const decoyPath = path.join(r.home, "decoy.sock");
  const decoy = http.createServer((_req, res) => res.end(JSON.stringify({ pid: run.pid + 1, startedAt: run.startedAt }))); decoy.listen(decoyPath); await once(decoy, "listening");
  r.defer(() => new Promise<void>((resolve) => { decoy.closeAllConnections(); decoy.close(() => resolve()); }));
  const wrong = await forward(decoyPath);
  const wrongProbe = await probeTunnel(wrong.port, token, run);
  assert.deepEqual(wrongProbe, { kind: "unexpected", detail: "identity" });
  if (wrongProbe.kind === "unexpected") assert.equal(classifyTunnelFailure({ probe: wrongProbe, stderr: "", socket: true }).reason, "wrong_service");
  await wrong.cancel();

  const raw = await readFile(log, "utf8");
  assert.ok(!raw.includes(token), "token never logged");
  assert.ok((await lines(log)).some((x) => x.event === "verify" && x.result === "ok"));
  assert.equal((await stat(log)).mode & 0o777, 0o600);
  assert.ok(!states.some((s) => s.step === "error"), JSON.stringify(states.filter((s) => s.step === "error")));
});

test("real OpenSSH with AllowStreamLocalForwarding no: the connection fails with the sshd reason and never shows connected", { timeout: 60000 }, async (t) => {
  const r = await rig(t);
  if (typeof r === "string") { t.skip(r); return; }
  const daemon = await r.sshd("closed", ["AllowStreamLocalForwarding no"]);
  const wrapper = await r.client("hcsshd-closed", daemon.port);
  const dataDir = path.join(r.root, "data"), states: RemoteState[] = [];
  const manager = new RemoteManager({ dataDir, bundleDir: r.bundle, sshBinary: wrapper, sshEnv: { PATH: process.env.PATH, HOME: r.root }, pollIntervalMs: 60000, onState: (s) => states.push(s) });
  r.defer(() => manager.dispose());
  await assert.rejects(manager.connect(profile("hcsshd-closed")), /建立 SSH 隧道失败：服务器的 sshd 拒绝了这条转发.*AllowStreamLocalForwarding no/);
  assert.ok(!states.some((s) => s.step === "ready"), "never 'ready' on a tunnel sshd refuses");
  assert.match(daemon.log(), /refused streamlocal port forward/);
  const log = await lines(spacePaths(dataDir, profile("hcsshd-closed").id).log);
  assert.ok(log.some((x) => x.op === "master" && /channel \d+: open failed: connect failed: open failed/.test(x.stderr ?? "")));
  assert.ok(log.some((x) => x.event === "verify" && x.result === "closed" && x.remoteAnswering === true && x.reason === "forward_refused"));
  assert.ok(log.some((x) => x.op === "-O forward" && x.code === 0), "OpenSSH accepts the forward request itself");
});

test("issue #62: a ControlMaster outlives a killed app, and the next launch makes it exit through its socket", { timeout: 60000 }, async (t) => {
  const r = await rig(t);
  if (typeof r === "string") { t.skip(r); return; }
  if (process.platform === "win32") { t.skip("Windows ends child processes with the app"); return; }
  const daemon = await r.sshd("orphan");
  const wrapper = await r.client("hcsshd-orphan", daemon.port);
  const env = { PATH: process.env.PATH, HOME: r.root, SSH_AUTH_SOCK: r.agentSocket };
  const dataDir = path.join(r.root, "data"), dir = path.join(dataDir, "ssh");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const socket = path.join(dir, "0123456789ab");
  const unrelated = path.join(dir, "abcdefabcdef");
  await writeFile(unrelated, "not a socket");

  // The app's master, spawned the way ensureMaster() does it (pipes, stdin ended), by a parent that is then SIGKILLed.
  const parent = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const child = spawn(process.argv[1], JSON.parse(process.argv[2]), { stdio: "pipe" });
    child.stdin.end(); child.stdout.resume(); child.stderr.resume();
    process.stdout.write(child.pid + "\\n");
    setInterval(() => {}, 1000);
  `, wrapper, JSON.stringify(sshArgs("hcsshd-orphan", socket, ["-N"], "master"))], { env, stdio: ["ignore", "pipe", "ignore"] });
  let output = ""; parent.stdout!.on("data", (chunk) => { output += chunk; });
  await until(() => /^\d+\n/.test(output), "master pid");
  const pid = Number(output.trim());
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  r.defer(() => { if (alive()) process.kill(pid, "SIGKILL"); });
  const check = async () => { try { await exec(wrapper, sshArgs("hcsshd-orphan", socket, ["-O", "check"], "control"), { env, timeout: 5000 }); return true; } catch { return false; } };
  await until(check, "master up", 15000);
  parent.kill("SIGKILL");
  await once(parent, "exit");
  await pause(1000);
  assert.equal(alive(), true, "the master is left running after the app is killed");
  assert.equal(await check(), true, "and still answers on its socket");

  const manager = new RemoteManager({ dataDir, bundleDir: r.bundle, sshBinary: wrapper, sshEnv: env, pollIntervalMs: 60000 });
  r.defer(() => manager.dispose());
  assert.equal(await manager.reapStaleMasters(), 1);
  await until(() => !alive(), "stale master exits");
  assert.equal(existsSync(socket), false, "its socket file is removed");
  assert.equal(existsSync(unrelated), true, "a file that is not a control socket is left alone");
  assert.equal(await manager.reapStaleMasters(), 0);
});
