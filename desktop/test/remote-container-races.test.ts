import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configureScript, deployScript, envContent, imageScript, sha256, shutdownScript, startScript, statusScript, tokenScript } from "../src/main/remote/scripts";
import type { SshConnection } from "../src/shared/types";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const server = `
import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http';
const data=process.env.HEYCLAUDE_DATA_DIR;
fs.appendFileSync(path.join(data,'starts.jsonl'),JSON.stringify({pid:process.pid,container:process.env.HEYCLAUDE_IN_CONTAINER==='1'})+'\\n');
const status={pid:Number(process.env.HEYCLAUDE_RUNNER_PID)||process.pid,serverPid:process.pid,egress:process.env.HEYCLAUDE_EGRESS,isolation:process.env.HEYCLAUDE_IN_CONTAINER==='1'?'container':'none',version:process.env.HEYCLAUDE_VERSION,startedAt:new Date().toISOString(),sessions:0,authMode:'api-key',configHash:process.env.HEYCLAUDE_CONFIG_HASH};
const listener=http.createServer((req,res)=>{if(req.headers.authorization!=='Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401).end();return;}res.end(JSON.stringify(status));if(req.url==='/shutdown')listener.close(()=>process.exit());});
setTimeout(()=>listener.listen(process.env.HEYCLAUDE_SOCKET,()=>{status.socket=process.env.HEYCLAUDE_SOCKET;fs.mkdirSync(path.dirname(process.env.HEYCLAUDE_RUN_FILE),{recursive:true});fs.writeFileSync(process.env.HEYCLAUDE_RUN_FILE,JSON.stringify(status));}),350);
process.on('SIGTERM',()=>listener.close(()=>process.exit()));
`;

test("cross-mode starts share one claim and stale direct state still discovers the live container", { timeout: 45000 }, async () => {
  const home = await mkdtemp("/tmp/hc-container-race-"), bin = path.join(home, "bin");
  const managed = path.join(home, ".heyclaude"), runFile = path.join(managed, "run/server.json");
  const run = (script: string, input?: string) => new Promise<string>((resolve, reject) => {
    const child = execFile("/bin/sh", ["-c", script], { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` } },
      (error, stdout) => error ? reject(new Error(stdout || "remote fixture failed")) : resolve(stdout));
    child.stdin!.end(input);
  });
  const pids = new Set<number>();
  try {
    await mkdir(bin);
    await symlink(path.join(repo, "desktop/test/fixtures/fake-podman.mjs"), path.join(bin, "podman"));
    await writeFile(path.join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(path.join(bin, "loginctl"), "#!/bin/sh\nprintf 'Linger=yes\\n'\n", { mode: 0o755 });
    const bundle = { version: "race-v1", files: Object.fromEntries(Object.entries({ "server.mjs": server, "package.json": '{"type":"module"}', "package-lock.json": "{}" })
      .map(([name, content]) => [name, { content: Buffer.from(content).toString("base64"), sha256: sha256(content) }])) };
    await run(tokenScript()); await run(imageScript());
    for (const isolation of ["none", "container"] as const) await run(deployScript(isolation), JSON.stringify(bundle));
    const profile: SshConnection = { id: "race", name: "并发", host: "fixture", kind: "ssh", isolation: "container", authMode: "api-key",
      apiBaseUrl: "http://127.0.0.1:1", stripBetas: false, nativeAuto: false, hasApiKey: false, hasToken: false };
    const env = envContent(profile); await run(configureScript(), JSON.stringify({ env, hash: sha256(env) }));
    const results = await Promise.allSettled([run(startScript(bundle.version, "none")), run(startScript(bundle.version, "container"))]);
    assert.equal(results.filter((result) => result.status === "fulfilled" && JSON.parse(result.value).started).length, 1);
    for (const result of results) if (result.status === "rejected") assert.match(String(result.reason), /other_mode_running/);
    const initial = JSON.parse(await run(statusScript())); pids.add(initial.pid);
    const starts = (await readFile(path.join(managed, "managed-sessions/starts.jsonl"), "utf8")).trim().split("\n");
    assert.equal(starts.length, 1, "competing modes must never spawn two server processes");
    await assert.rejects(readFile(path.join(managed, "run/start.lock")), { code: "ENOENT" });
    if (initial.isolation === "none") {
      await run(shutdownScript("none"));
      for (let i = 0; i < 100 && JSON.parse(await run(statusScript())); i++) await pause(20);
      await run(startScript(bundle.version, "container"));
    }
    const live = JSON.parse(await run(statusScript())); pids.add(live.pid);
    assert.equal(live.isolation, "container");
    await writeFile(runFile, JSON.stringify({ pid: 2147483647, port: 1, version: "stale-direct", startedAt: new Date(0).toISOString(), isolation: "none" }));
    const recovered = JSON.parse(await run(statusScript()));
    assert.equal(recovered.isolation, "container"); assert.equal(recovered.pid, live.pid); assert.equal(recovered.socket, live.socket);
    assert.equal(JSON.parse(await readFile(runFile, "utf8")).containerId, recovered.containerId);
    assert.equal(JSON.parse(await run(startScript(bundle.version, "none"))).started, false, "stale direct state cannot hide a live container from a direct start");
    assert.equal(JSON.parse(await run(statusScript())).pid, live.pid);
    const containerFile=path.join(home,'.fake-container-runtime/heyclaude-server.json');
    const original=await readFile(containerFile,'utf8'), mismatched=JSON.parse(original);
    mismatched.Config.Labels['heyclaude.configHash']='0'.repeat(64);
    const callsFile=path.join(home,'.fake-container-runtime/argv.jsonl');
    const countStops=async()=> (await readFile(callsFile,'utf8')).trim().split('\n').map(line=>JSON.parse(line).args)
      .filter(args=>args[0]==='stop'||args[0]==='rm').length;
    const before=await countStops();
    await writeFile(containerFile,JSON.stringify(mismatched));
    try {
      assert.equal(JSON.parse(await run(statusScript())),null,'authenticated status must match container labels');
      assert.equal(JSON.parse(await run(shutdownScript('container'))),false,'unmatched status must not authorize removal');
      assert.equal(await countStops(),before,'neither stop nor rm is issued for mismatched status');
    } finally {await writeFile(containerFile,original);}
    await run(shutdownScript("container"));
  } finally {
    for (const file of [runFile, path.join(home, ".fake-container-runtime/heyclaude-server.json")]) {
      try { const info = JSON.parse(await readFile(file, "utf8")); pids.add(info.State?.Pid ?? info.pid); } catch {}
    }
    for (const pid of pids) { try { process.kill(pid, "SIGTERM"); } catch {} }
    await pause(200); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
