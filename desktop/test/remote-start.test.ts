import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configureScript, envContent, sha256, startScript, tokenScript } from "../src/main/remote/scripts";
import type { SshConnection } from "../src/shared/types";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const profile: SshConnection = { id: "fake", name: "测试", kind: "ssh", isolation: "none", host: "fake", authMode: "api-key", apiBaseUrl: "https://api.anthropic.com", stripBetas: false, nativeAuto: false, hasApiKey: false, hasToken: false };
const fixture = `
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
const root=path.join(process.env.HOME,'.heyclaude');
fs.appendFileSync(path.join(root,'starts.txt'),String(process.pid)+'\\n');
const server=http.createServer((req,res)=>{
  if(req.headers.authorization !== 'Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401).end();return;}
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({pid:process.pid,socket:process.env.HEYCLAUDE_SOCKET,version:'test-v1',startedAt:new Date().toISOString(),sessions:0,configHash:process.env.HEYCLAUDE_CONFIG_HASH}));
});
setTimeout(()=>server.listen(process.env.HEYCLAUDE_SOCKET,()=>fs.writeFileSync(process.env.HEYCLAUDE_RUN_FILE,JSON.stringify({pid:process.pid,socket:process.env.HEYCLAUDE_SOCKET,version:'test-v1',startedAt:new Date().toISOString(),dataDir:process.env.HEYCLAUDE_DATA_DIR,hostEnv:process.env.HOST,portEnv:process.env.PORT,containerEnv:process.env.HEYCLAUDE_IN_CONTAINER}))),250);
process.on('SIGTERM',()=>server.close(()=>process.exit(0)));
`;

test("concurrent managed starts share one daemon, reclaim stale owners, and leave manual sessions separate", { timeout: 20_000 }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hc-start-"));
  const root = path.join(home, ".heyclaude");
  const run = (script: string, input?: string) => new Promise<string>((resolve, reject) => {
    const child = execFile("/bin/sh", ["-c", script], { env: { PATH: process.env.PATH, HOME: home } }, (error, stdout, stderr) => error ? reject(new Error(`Remote fixture failed: ${stdout} ${stderr.slice(0, 1000)}`)) : resolve(stdout));
    child.stdin!.end(input);
  });
  let serverPid: number | undefined;
  const stop = async () => {
    if (serverPid) { try { process.kill(serverPid); } catch {} }
    for (let i = 0; i < 200; i++) {
      try { await readFile(path.join(root, "run", "server.lock")); await pause(10); }
      catch { break; }
    }
    serverPid = undefined;
  };
  try {
    await mkdir(path.join(root, "server", "test-v1"), { recursive: true });
    await mkdir(path.join(root, "run"));
    await mkdir(path.join(root, "sessions"));
    await writeFile(path.join(root, "sessions", "manual-fixture"), "unchanged");
    await writeFile(path.join(root, "server", "test-v1", "server.mjs"), fixture);
    await run(tokenScript());
    // A concurrent container configuration must never make a host process bind publicly.
    const env = envContent({ ...profile, isolation: "container" }); await run(configureScript(), JSON.stringify({ env, hash: sha256(env) }));
    await assert.rejects(run(startScript("test-v1", "none", sha256("other configuration"))), /config_changed/);
    // An impossible PID models a claim left by a killed process, without killing unrelated processes.
    await writeFile(path.join(root, "run", "server.lock"), JSON.stringify({ pid: 2_147_483_647, nonce: "stale" }));
    const starts = await Promise.allSettled(Array.from({ length: 8 }, () => run(startScript("test-v1"))));
    for (const result of starts) if (result.status === "rejected") throw result.reason;
    let state: { pid: number; port: number; dataDir: string; hostEnv: string; portEnv: string; containerEnv: string } | undefined;
    for (let i = 0; i < 300; i++) {
      try { state = JSON.parse(await readFile(path.join(root, "run", "server.json"), "utf8")); break; } catch { await pause(10); }
    }
    assert.ok(state); serverPid = state.pid;
    assert.equal((await readFile(path.join(root, "starts.txt"), "utf8")).trim().split("\n").length, 1);
    assert.equal(state.dataDir, path.join(root, "managed-sessions"));
    assert.equal(state.hostEnv, "127.0.0.1"); assert.equal(state.portEnv, "0"); assert.equal(state.containerEnv, "0");
    assert.equal(await readFile(path.join(root, "sessions", "manual-fixture"), "utf8"), "unchanged");
    const repeat = JSON.parse(await run(startScript("test-v1")));
    assert.equal(repeat.started, false);
    await stop();
    await run(startScript("test-v1"));
    for (let i = 0; i < 300; i++) {
      const next = JSON.parse(await readFile(path.join(root, "run", "server.json"), "utf8"));
      if (next.pid !== state.pid) { serverPid = next.pid; break; }
      await pause(10);
    }
    assert.ok(serverPid && serverPid !== state.pid);
    assert.equal((await readFile(path.join(root, "starts.txt"), "utf8")).trim().split("\n").length, 2);
  } finally {
    await stop();
    try { const owner = JSON.parse(await readFile(path.join(root, "run", "server.lock"), "utf8")); process.kill(owner.pid); } catch {}
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
