import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunFile, restartDecision, shutdownScript, startScript, statusScript, type RemoteStatus } from "../src/main/remote/scripts";

for (const isolation of ["none", "container"] as const) {
  test(`legacy ${isolation} port run file preserves authenticated status and busy upgrade protection`, { timeout: 15_000 }, async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "hc-legacy-"));
    const managed = path.join(home, ".heyclaude"), runFile = path.join(managed, "run/server.json"), bin = path.join(home, "bin");
    const token = randomBytes(32).toString("hex"), version = "legacy-v1", configHash = "legacy-config";
    const startedAt = new Date().toISOString();
    let sessions = 2, statusRequests = 0, acceptedShutdowns = 0;
    const server = createServer((request, response) => {
      if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
      response.setHeader("content-type", "application/json");
      if (request.method === "GET" && request.url === "/status") {
        statusRequests++;
        response.end(JSON.stringify({ pid: process.pid, version, startedAt, sessions, configHash, authMode: "api-key" }));
      } else if (request.method === "POST" && request.url === "/shutdown") {
        if (sessions) { response.writeHead(409).end('{"error":"sessions_active"}'); return; }
        acceptedShutdowns++;
        response.end('{"ok":true}');
      } else response.writeHead(404).end();
    });
    const run = (script: string) => new Promise<string>((resolve, reject) => {
      const child = execFile("/bin/sh", ["-c", script], { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` }, timeout: 10_000 },
        (error, stdout) => error ? reject(new Error("Legacy remote fixture failed")) : resolve(stdout));
      child.stdin!.end();
    });
    try {
      await mkdir(path.dirname(runFile), { recursive: true, mode: 0o700 });
      await mkdir(bin);
      await writeFile(path.join(managed, "token"), token + "\n", { mode: 0o600 });
      server.listen(0, "127.0.0.1"); await once(server, "listening");
      const port = (server.address() as AddressInfo).port;
      const legacy = { pid: process.pid, port, version, startedAt, isolation,
        ...(isolation === "container" ? { runtime: "podman", containerId: "legacy-container" } : {}) };
      await writeFile(runFile, JSON.stringify(legacy), { mode: 0o600 });
      if (isolation === "container") {
        await symlink(fileURLToPath(new URL("./fixtures/fake-podman.mjs", import.meta.url)), path.join(bin, "podman"));
        await mkdir(path.join(home, ".fake-container-runtime"));
        await writeFile(path.join(home, ".fake-container-runtime/heyclaude-server.json"), JSON.stringify({
          Id: "legacy-container", port, State: { Running: true, Status: "running", Pid: process.pid },
          Config: { Labels: { "heyclaude.managed": "1", "heyclaude.version": version, "heyclaude.configHash": configHash } },
        }));
      }

      const status = JSON.parse(await run(statusScript())) as RemoteStatus;
      assert.ok(parseRunFile(status));
      assert.equal(status.port, port);
      assert.equal(status.socket, undefined);
      assert.equal(status.pid, process.pid);
      assert.equal(status.isolation, isolation);
      assert.equal(status.egress, "direct", "old run files migrate to direct egress");
      assert.equal(status.sessions, 2);
      assert.equal(status.configHash, configHash);
      assert.equal(restartDecision(status, version, configHash), "keep");
      assert.equal(restartDecision(status, "socket-v2", configHash), "busy", "version upgrades cannot interrupt legacy sessions");
      assert.equal(restartDecision(status, version, "relay-config"), "busy", "egress or isolation changes cannot interrupt legacy sessions");
      assert.ok(statusRequests > 0, "status must come from the authenticated old TCP listener");

      const stopped = JSON.parse(await run(shutdownScript(isolation)));
      assert.ok(!stopped);
      assert.equal(acceptedShutdowns, 0);
      if (isolation === "none") {
        assert.equal(JSON.parse(await run(startScript("socket-v2", "none"))).started, false,
          "an old direct service prevents a duplicate process from starting");
        // Task 8 also wrote run files before the explicit isolation field existed.
        const { isolation: _oldIsolation, ...withoutIsolation } = legacy;
        await writeFile(runFile, JSON.stringify(withoutIsolation), { mode: 0o600 });
        assert.equal(JSON.parse(await run(statusScript())).isolation, "none");
      } else {
        const calls = (await readFile(path.join(home, ".fake-container-runtime/argv.jsonl"), "utf8")).trim().split("\n")
          .map((line) => JSON.parse(line).args as string[]);
        assert.ok(calls.some((args) => args[0] === "port"), "legacy containers must fall back to their published loopback port");
        assert.ok(calls.every((args) => !["run", "stop", "rm", "kill"].includes(args[0])), "busy legacy containers must not be changed");
        const restored = JSON.parse(await readFile(runFile, "utf8"));
        assert.equal(restored.port, port);
        assert.equal(restored.socket, undefined);
        assert.equal(restored.containerId, "legacy-container");
      }

      sessions = 0;
      const idle = JSON.parse(await run(statusScript())) as RemoteStatus;
      assert.equal(idle.sessions, 0);
      assert.equal(restartDecision(idle, "socket-v2", "relay-config"), "restart", "idle legacy service can be replaced by the socket version");
      if (isolation === "none") {
        assert.equal(JSON.parse(await run(shutdownScript("none"))).ok, true);
        assert.equal(acceptedShutdowns, 1);
      }
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}

test("relay shutdown does not signal its runner when a new session wins the idle-check race", { timeout: 15_000 }, async () => {
  const home = await mkdtemp("/tmp/hc-relay-busy-"), managed = path.join(home, ".heyclaude");
  const socket = path.join(home, "server.sock"), token = randomBytes(32).toString("hex"), startedAt = new Date().toISOString();
  const runner = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  await once(runner, "spawn");
  let checks = 0, shutdowns = 0;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
    response.setHeader("content-type", "application/json");
    if (request.method === "GET" && request.url === "/status") {
      checks++;
      response.end(JSON.stringify({ pid: runner.pid, socket, version: "relay-v1", startedAt, sessions: 0, isolation: "none", egress: "relay" }));
    } else if (request.method === "POST" && request.url === "/shutdown") {
      shutdowns++;
      // A new session attached after the GET. Only this atomic response can authorize stop.
      response.writeHead(409).end('{"error":"sessions_active"}');
    } else response.writeHead(404).end();
  });
  try {
    await mkdir(path.join(managed, "run"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(managed, "token"), token + "\n", { mode: 0o600 });
    await writeFile(path.join(managed, "run/server.json"), JSON.stringify({
      pid: runner.pid, socket, version: "relay-v1", startedAt, isolation: "none", egress: "relay",
    }), { mode: 0o600 });
    server.listen(socket); await once(server, "listening");
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile("/bin/sh", ["-c", shutdownScript("none")], { env: { HOME: home, PATH: process.env.PATH }, timeout: 10_000 },
        (error, stdout) => error ? reject(new Error("Relay busy race fixture failed")) : resolve(stdout));
      child.stdin!.end();
    });
    assert.equal(JSON.parse(output), false);
    assert.equal(checks, 1);
    assert.equal(shutdowns, 1);
    assert.equal(runner.exitCode, null);
    assert.equal(runner.signalCode, null);
    assert.doesNotThrow(() => process.kill(runner.pid!, 0));
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (runner.exitCode === null && runner.signalCode === null) { const exited = once(runner, "exit"); runner.kill(); await exited; }
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
