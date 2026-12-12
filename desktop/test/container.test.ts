import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CONTAINER_IMAGE, CONTAINER_MEMORY, containerRunArgs, parseContainerInfo, parseRuntimeInfo, type ContainerArgs } from "../src/main/remote/container";
import { imageScript, probeScript, restartDecision, shutdownScript, startScript } from "../src/main/remote/scripts";

const options: ContainerArgs = { runtime: "podman", purpose: "server", uid: 1000, gid: 1001, bundle: "/managed/server/v1-c", home: "/managed/container-home/server",
  sessions: "/managed/managed-sessions", socketDir: "/managed/sock", claudeConfig: "/managed/claude-config", envFile: "/managed/run/private.env", version: "v1", configHash: "hash", authMode: "api-key" };

test("container runtime parsing distinguishes rootless engines and unknown linger", () => {
  assert.deepEqual(parseRuntimeInfo("podman", "true\n", "Linger=yes\n"), { name: "podman", rootless: true, linger: true });
  assert.deepEqual(parseRuntimeInfo("podman", "true", "Linger=no"), { name: "podman", rootless: true, linger: false });
  assert.deepEqual(parseRuntimeInfo("podman", "true", "failure"), { name: "podman", rootless: true });
  assert.deepEqual(parseRuntimeInfo("podman", "false"), { name: "podman", rootless: false });
  assert.deepEqual(parseRuntimeInfo("docker", "[name=seccomp,profile=builtin name=rootless]"), { name: "docker", rootless: true });
  assert.deepEqual(parseRuntimeInfo("docker", "[name=seccomp name=cgroupns]"), { name: "docker", rootless: false });
  assert.throws(() => parseRuntimeInfo("podman", "not true"), /runtime_info_failed/);
});

test("server run arguments have exact hardening, explicit log driver and narrow mounts in both auth modes", () => {
  assert.equal(CONTAINER_MEMORY, "2g");
  assert.match(CONTAINER_IMAGE, /@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54$/);
  for (const runtime of ["podman", "docker"] as const) for (const authMode of ["api-key", "claude-login"] as const) {
    const actual = containerRunArgs({ ...options, runtime, authMode });
    assert.deepEqual(actual, ["run", "--detach", "--name", "heyclaude-server", "--init", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--pids-limit=512", "--memory=2g", "--tmpfs", "/tmp:rw,size=256m,mode=1777",
      ...(runtime === "podman" ? ["--userns=keep-id"] : ["--user", "1000:1001"]), "--restart=no", "--log-driver", runtime === "podman" ? "k8s-file" : "json-file",
      "--log-opt", "max-size=5mb", "--workdir", "/opt/heyclaude", "--volume", "/managed/server/v1-c:/opt/heyclaude:ro",
      "--volume", "/managed/container-home/server:/data/home:rw", "--env-file", "/managed/run/private.env",
      ...(authMode === "claude-login" ? ["--volume", "/managed/claude-config:/data/claude-config:rw"] : []),
      "--volume", "/managed/managed-sessions:/managed/managed-sessions:rw", "--label", "heyclaude.managed=1", "--label", "heyclaude.version=v1", "--label", "heyclaude.configHash=hash",
      "--label", "heyclaude.egress=direct", "--volume", "/managed/sock:/managed/sock:rw", CONTAINER_IMAGE, "node", "server.mjs"]);
    assert.ok(!actual.includes("-e") && !actual.includes("--env"));
    assert.ok(!actual.some((arg) => arg.includes("TOKEN=") || arg.includes("API_KEY=") || arg.includes("docker.sock") || arg.includes("podman.sock")));
  }
});

test("auth runs are transient hardened containers with only code, credentials and scratch HOME", () => {
  for (const runtime of ["podman", "docker"] as const) for (const action of ["status", "login", "logout"] as const) {
    const actual = containerRunArgs({ ...options, runtime, purpose: "auth", home: "/managed/container-home/auth-scratch", action, authWorker: "fixture-worker", arch: "arm64" });
    assert.deepEqual(actual, ["run", "--rm", "-i", "--init", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=512", "--memory=2g",
      "--tmpfs", "/tmp:rw,size=256m,mode=1777", ...(runtime === "podman" ? ["--userns=keep-id"] : ["--user", "1000:1001"]), "--restart=no",
      "--log-driver", runtime === "podman" ? "k8s-file" : "json-file", "--log-opt", "max-size=5mb", "--workdir", "/opt/heyclaude",
      "--volume", "/managed/server/v1-c:/opt/heyclaude:ro", "--volume", "/managed/container-home/auth-scratch:/data/home:rw", "--env-file", "/managed/run/private.env",
      "--volume", "/managed/claude-config:/data/claude-config:rw", CONTAINER_IMAGE, "node", "--input-type=commonjs", "-e", "fixture-worker", action,
      "/opt/heyclaude/node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude"]);
    assert.ok(!actual.some((arg) => arg.includes("managed-sessions") || arg.includes("TOKEN=")));
  }
});

test("install uses the pinned runtime image and only writable staging bundle and npm cache mounts", () => {
  const args = containerRunArgs({ ...options, purpose: "install", npmCache: "/managed/npm-cache" });
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--volume"), ["/managed/server/v1-c:/opt/heyclaude:rw", "/managed/npm-cache:/data/npm-cache:rw"]);
  assert.deepEqual(args.slice(-6), [CONTAINER_IMAGE, "npm", "ci", "--omit=dev", "--no-audit", "--no-fund"]);
  assert.ok(args.includes("--rm") && !args.includes("--detach"));
  assert.throws(() => containerRunArgs({ ...options, runtime: "sh" as "podman" }), /invalid_runtime/);
  assert.throws(() => containerRunArgs({ ...options, bundle: "/managed:injected" }), /unsafe_path/);
});

test("container labels are checked against authenticated status before applying restart decisions", () => {
  const info = parseContainerInfo(JSON.stringify([{ Id: "owned", Config: { Labels: { "heyclaude.managed": "1", "heyclaude.version": "v1", "heyclaude.configHash": "hash" } }, State: { Running: true, Status: "running" } }]));
  assert.equal(info.managed, true); assert.equal(info.state, "running");
  const status = { pid: 2, port: 30001, version: info.version!, startedAt: new Date().toISOString(), configHash: info.configHash, sessions: 1 };
  assert.equal(restartDecision(status, "v1", "hash"), "keep");
  assert.equal(restartDecision(status, "v2", "hash"), "busy");
  assert.equal(restartDecision({ ...status, sessions: 0 }, "v1", "changed"), "restart");
  assert.equal(parseContainerInfo(JSON.stringify([{ Id: "foreign", Config: {}, State: { Running: false, Status: "exited" } }])).managed, false);
  assert.throws(() => parseContainerInfo("[]"), /container_inspect_failed/);
});

test("remote scripts refuse foreign containers; inside the start lock a stopped managed container is replaced", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-container-unit-")), bin = path.join(root, "bin");
  const run = (source: string) => new Promise<{ error: unknown; out: string }>((resolve) => {
    const child = execFile("/bin/sh", ["-c", source], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, TEST_ROOT: root } }, (error, out) => resolve({ error, out })); child.stdin!.end();
  });
  try {
    await mkdir(bin);
    await writeFile(path.join(root, "state.json"), JSON.stringify({ Id: "fixture", Config: { Labels: {} }, State: { Running: false, Status: "exited" } }));
    await writeFile(path.join(bin, "podman"), `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');const root=process.env.TEST_ROOT,args=process.argv.slice(2);fs.appendFileSync(path.join(root,'calls'),JSON.stringify(args)+'\\n');if(args[0]==='info')console.log('true');else if(args[0]==='inspect')console.log('['+fs.readFileSync(path.join(root,'state.json'),'utf8')+']');else process.exit(9);`, { mode: 0o755 });
    for (const source of [imageScript(), startScript("v1", "container"), shutdownScript("container")]) {
      const result = await run(source); assert.ok(result.error); assert.equal(JSON.parse(result.out).error, "foreign_container");
    }
    await writeFile(path.join(root, "state.json"), JSON.stringify({ Id: "fixture", Config: { Labels: { "heyclaude.managed": "1" } }, State: { Running: false, Status: "created" } }));
    // Issue #69 item 1: starts are serialized by the start lock, so "created" is no start in progress but a container
    // that never started (a failed run, Podman < 5 after a host crash). The start removes it (this fixture refuses rm).
    const stuck = await run(startScript("v1", "container")); assert.ok(stuck.error); assert.equal(JSON.parse(stuck.out).error, "container_remove_failed");
    const calls: string[][] = (await readFile(path.join(root, "calls"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(calls.some((args) => args[0] === "rm" && args[1] === "fixture"));
    assert.ok(!calls.some((args) => ["stop", "run", "pull"].includes(args[0])));
    // Without the lock (shutdown), a created container that is not old is still left alone.
    const shutdown = await run(shutdownScript("container")); assert.ifError(shutdown.error); assert.equal(JSON.parse(shutdown.out), false);
    const probe = await run(probeScript()); assert.ifError(probe.error); assert.equal(JSON.parse(probe.out).runtime.name, "podman");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
