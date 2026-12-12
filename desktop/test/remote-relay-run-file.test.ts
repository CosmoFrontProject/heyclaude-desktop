import { relayBinaries } from "./fixtures/managed-fixtures";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RemoteManager, sha256 } from "../src/main/remote";
import { statusScript } from "../src/main/remote/scripts";
import type { SshConnection } from "../src/shared/types";

// Relay + Podman: the relay runner publishes run/server.json with its start nonce, and the start waits for that nonce.
// containerStatus() (run by the start's own status polls) rewrites the same file. It used to keep the nonce only from a
// copy read before its status request, so a runner publish in between was overwritten for good and the start failed
// after 42 s ("中转启动失败", seen on CI). The runner now also puts its nonce back if it is dropped.
const repo = fileURLToPath(new URL("../../", import.meta.url));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, label: string, timeout = 10_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await pause(50); }
  assert.fail(`Timed out: ${label}`);
}
const server = `
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
const status={pid:Number(process.env.HEYCLAUDE_RUNNER_PID)||process.pid,serverPid:process.pid,egress:process.env.HEYCLAUDE_EGRESS,isolation:process.env.HEYCLAUDE_IN_CONTAINER==='1'?'container':'none',version:process.env.HEYCLAUDE_VERSION,startedAt:new Date().toISOString(),sessions:0,authMode:process.env.HEYCLAUDE_AUTH_MODE,configHash:process.env.HEYCLAUDE_CONFIG_HASH};
const server=http.createServer((req,res)=>{if(req.headers.authorization!=='Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401);res.end();return;}res.end(JSON.stringify(status));if(req.url==='/shutdown')server.close(()=>process.exit());});
server.listen(process.env.HEYCLAUDE_SOCKET,()=>{status.socket=process.env.HEYCLAUDE_SOCKET;fs.mkdirSync(path.dirname(process.env.HEYCLAUDE_RUN_FILE),{recursive:true});fs.writeFileSync(process.env.HEYCLAUDE_RUN_FILE,JSON.stringify(status),{mode:0o600});});
process.on('SIGTERM',()=>server.close(()=>process.exit()));
`;

async function withRelayContainer(run: (ctx: { manager: RemoteManager; cfg: SshConnection; home: string }) => Promise<void>) {
  const root = await mkdtemp("/tmp/hc-relay-run-"), home = path.join(root, "home"), bundle = path.join(root, "bundle"), bin = path.join(root, "bin");
  let manager: RemoteManager | undefined;
  try {
    await Promise.all([mkdir(home), mkdir(bundle), mkdir(bin)]);
    const relay = await relayBinaries(bin);
    const files: Record<string, string> = {};
    for (const [name, content] of Object.entries({ "server.mjs": server, "package.json": '{"type":"module"}', "package-lock.json": "{}" })) { await writeFile(path.join(bundle, name), content); files[name] = sha256(content); }
    await writeFile(path.join(bundle, "manifest.json"), JSON.stringify({ version: "1.0.0", files }));
    await writeFile(path.join(bin, "npm"), "#!/usr/bin/env node\nconsole.log('ready');\n", { mode: 0o755 });
    await symlink(path.join(repo, "desktop/test/fixtures/fake-podman.mjs"), path.join(bin, "podman"));
    await writeFile(path.join(bin, "loginctl"), "#!/bin/sh\nprintf 'Linger=yes\\n'\n", { mode: 0o755 });
    manager = new RemoteManager({ dataDir: path.join(root, "app"), bundleDir: bundle, sshBinary: path.join(repo, "desktop/test/fixtures/fake-ssh.mjs"), pollIntervalMs: 30_000,
      sshEnv: { PATH: `${bin}:${process.env.PATH}`, HOME: root, FAKE_SSH_HOME: home } });
    const cfg: SshConnection = { egress: "relay", relay, id: "relay-run", kind: "ssh", isolation: "container", name: "运行文件测试", host: "fake", authMode: "claude-login",
      apiBaseUrl: "https://api.anthropic.com", stripBetas: false, nativeAuto: true, hasApiKey: false, hasToken: false };
    await run({ manager, cfg, home });
  } catch (error) {
    for (const file of [".heyclaude/logs/relay-client.log", ".heyclaude/run/server.json"])
      console.error(`--- ${file}\n` + await readFile(path.join(home, file), "utf8").then((text) => text.slice(-4000), () => "(missing)"));
    throw error;
  } finally {
    await manager?.dispose();
    try { const info = JSON.parse(await readFile(path.join(home, ".heyclaude/run/server.json"), "utf8")); process.kill(info.pid, "SIGTERM"); } catch {}
    await pause(150); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
const runFile = (home: string) => path.join(home, ".heyclaude/run/server.json");
const startNonce = async (home: string) => JSON.parse(await readFile(path.join(home, ".heyclaude/run/relay-state.json"), "utf8")).nonce as string;

test("containerStatus keeps a relay nonce published while its status request is in flight", { timeout: 20_000 }, async () => {
  const root = await mkdtemp("/tmp/hc-relay-cs-"), heyclaude = path.join(root, ".heyclaude"), bin = path.join(root, "bin");
  const runFile = path.join(heyclaude, "run/server.json"), socket = path.join(heyclaude, "sock/server.sock");
  const status = { pid: process.pid, version: "v1", startedAt: new Date().toISOString(), sessions: 0, configHash: "h1", egress: "relay" };
  let published = 0;
  // Stands in for the relay runner: it publishes its record exactly while containerStatus() waits for this answer.
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer test-token") { res.writeHead(401); res.end(); return; }
    if (!published++) {
      await writeFile(runFile + ".tmp", JSON.stringify({ pid: process.pid, socket, version: "v1", startedAt: status.startedAt, isolation: "container", egress: "relay", runtime: "podman", relayNonce: "runner-nonce" }) + "\n", { mode: 0o600 });
      await rename(runFile + ".tmp", runFile);
    }
    res.end(JSON.stringify(status));
  });
  try {
    await Promise.all([mkdir(path.join(heyclaude, "run"), { recursive: true, mode: 0o700 }), mkdir(path.join(heyclaude, "sock"), { recursive: true, mode: 0o700 }), mkdir(bin)]);
    await writeFile(path.join(heyclaude, "token"), "test-token\n", { mode: 0o600 });
    const inspect = JSON.stringify([{ Id: "cid", Config: { Labels: { "heyclaude.managed": "1", "heyclaude.version": "v1", "heyclaude.configHash": "h1", "heyclaude.egress": "relay" } }, State: { Running: true, Status: "running" } }]);
    await writeFile(path.join(bin, "podman"), `#!${process.execPath}\nconst a=process.argv[2];if(a==='info')console.log('true');else if(a==='inspect')console.log(${JSON.stringify(inspect)});else process.exit(9);\n`, { mode: 0o755 });
    await writeFile(path.join(bin, "loginctl"), "#!/bin/sh\nprintf 'Linger=yes\\n'\n", { mode: 0o755 });
    server.listen(socket); await once(server, "listening");
    const out = await new Promise<string>((resolve, reject) => {
      const child = execFile("/bin/sh", ["-c", statusScript()], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: root } }, (error, stdout) => error ? reject(error) : resolve(stdout)); child.stdin!.end();
    });
    assert.equal(published, 1, "one status request, during which the runner published");
    assert.equal(JSON.parse(out).containerId, "cid");
    const run = JSON.parse(await readFile(runFile, "utf8"));
    assert.equal(run.relayNonce, "runner-nonce", "the nonce published during the request survives");
    assert.equal(run.containerId, "cid"); assert.equal(run.socket, socket); assert.equal(run.port, undefined);
  } finally {
    server.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("relay runner puts its nonce back when a status reader drops it from run/server.json", { timeout: 40_000 }, async () => {
  await withRelayContainer(async ({ manager, cfg, home }) => {
    await manager.connect(cfg);
    const nonce = await startNonce(home), { relayNonce, ...rest } = JSON.parse(await readFile(runFile(home), "utf8"));
    assert.equal(relayNonce, nonce);
    await writeFile(runFile(home), JSON.stringify(rest) + "\n", { mode: 0o600 });
    await until(async () => JSON.parse(await readFile(runFile(home), "utf8").catch(() => "{}")).relayNonce === nonce, "runner restores its nonce", 5_000);
    const restored = JSON.parse(await readFile(runFile(home), "utf8"));
    assert.equal(restored.containerId, rest.containerId, "the other fields are kept");
  });
});
