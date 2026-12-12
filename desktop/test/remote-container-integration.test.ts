import { offlineBundle, relayBinaries } from "./fixtures/managed-fixtures";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { send, type ServerMsg } from "../../src/protocol";
import { RemoteManager } from "../src/main/remote";
import type { RemoteState, SshConnection } from "../src/shared/types";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean | Promise<boolean>, label: string, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await pause(40); }
  assert.fail(`Timed out: ${label}`);
}
interface RuntimeCall { runtime: string; args: string[]; envFileModes: number[] }

for (const [runtime,egress] of [["podman","direct"], ["docker","direct"], ["podman","relay"]] as const) {
  test(`fake ${runtime} ${egress}: deploy, busy mode switch, SDK turn, container crash and transcript reconnect`, { timeout: 120000 }, async () => {
    const root = await mkdtemp("/tmp/hc-container-");
    const home = path.join(root, "home"), bin = path.join(root, "bin"), bundle = path.join(root, "bundle");
    const runFile = path.join(home, ".heyclaude/run/server.json"), runtimeDir = path.join(home, ".fake-container-runtime");
    const sockets: WebSocket[] = [], states: RemoteState[] = [];
    let manager: RemoteManager | undefined, mock: ChildProcess | undefined;
    try {
      await Promise.all([mkdir(home), mkdir(bin)]);
      const relay=egress==="relay" ? await relayBinaries(bin) : undefined;
      await symlink(path.join(repo, `desktop/test/fixtures/fake-${runtime}.mjs`), path.join(bin, runtime));
      await writeFile(path.join(bin, "loginctl"), "#!/bin/sh\nprintf 'Linger=yes\\n'\n", { mode: 0o755 });
      await writeFile(path.join(bin, "npm"), `#!/usr/bin/env node\nconst fs=require('node:fs');fs.symlinkSync(${JSON.stringify(path.join(repo, "node_modules"))},'node_modules');fs.writeFileSync('installed-args.json',JSON.stringify(process.argv.slice(2)));console.log('npm fixture registry output must stay private');\n`, { mode: 0o755 });
      await offlineBundle(bundle);
      mock = spawn(process.execPath, [path.join(repo, "desktop/test/mock-api.mjs")], {
        env: { PATH: process.env.PATH, HOME: root, MOCK_PORT: "0", MOCK_STREAM_DELAY_MS: "0" }, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = ""; mock.stdout!.on("data", (chunk) => { output += chunk; }); mock.stderr!.resume();
      await until(() => /mock api on (\d+)/.test(output), "mock API startup");
      const apiPort = /mock api on (\d+)/.exec(output)![1];
      manager = new RemoteManager({ dataDir: path.join(root, "app"), bundleDir: bundle,
        sshBinary: path.join(repo, "desktop/test/fixtures/fake-ssh.mjs"), pollIntervalMs: 300,
        sshEnv: { PATH: process.env.PATH, HOME: root, FAKE_SSH_HOME: home, FAKE_SSH_RUNTIME_BIN: bin },
        onState: (state) => states.push(state) });
      const profile: SshConnection = { egress, relay, id: "container", name: "容器测试", kind: "ssh", host: "fixture", isolation: "none",
        authMode: "api-key", apiBaseUrl: `http://127.0.0.1:${apiPort}`, stripBetas: false, nativeAuto: false, hasApiKey: true, hasToken: false };
      const direct = await manager.connect(profile);
      const messages: ServerMsg[] = [];
      async function connect(endpoint: typeof direct, resume?: { sessionId: string; secret: string }) {
        messages.length = 0;
        const socket = new WebSocket(endpoint.getUrl()); sockets.push(socket);
        socket.on("error", () => {}); socket.on("message", (raw) => messages.push(JSON.parse(String(raw))));
        await once(socket, "open");
        send(socket, { type: "hello", token: endpoint.token, apiKey: "test-placeholder", mode: "default", model: "claude-sonnet-4-6",
          workspace: { root, platform: process.platform, shell: "/bin/sh" }, ...(resume ? { resumeTranscript: resume } : {}) });
        await until(() => messages.some((message) => message.type === "ready"), "server hello");
        return socket;
      }
      async function turn(socket: WebSocket, scenario: string, result: string) {
        messages.length = 0;
        send(socket, { type: "user_message", text: scenario });
        await until(() => messages.some((message) => message.type === "tool_call"), "local tool forwarded by SDK");
        const call = messages.find((message) => message.type === "tool_call");
        assert.equal(call?.type, "tool_call");
        if (call?.type === "tool_call") send(socket, { type: "tool_result", id: call.id, text: result });
        await until(() => messages.some((message) => message.type === "turn_end"), "SDK turn complete");
        assert.ok(messages.filter((message) => message.type === "text_delta").map((message) => message.text).join("").includes(result));
      }
      const first = await connect(direct);
      await turn(first, "SCENARIO_CONTAINER_MODE_SWITCH", "busy direct session");
      const containerProfile = { ...profile, isolation: "container" as const };
      await assert.rejects(manager.connect(containerProfile), /仍有会话|关闭.*会话/);
      const directRun = JSON.parse(await readFile(runFile, "utf8"));
      send(first, { type: "close_session" }); await once(first, "close");
      const endpoint = await manager.connect(containerProfile);
      for (const step of ["probe", "image", "deploy", "token", "start", "tunnel", "ready"]) assert.ok(states.some((state) => state.step === step), step);
      const containerRun = JSON.parse(await readFile(runFile, "utf8"));
      assert.notEqual(containerRun.pid, directRun.pid);
      assert.equal(containerRun.isolation, "container");
      assert.equal((await stat(runFile)).mode & 0o777, 0o600);
      const version = JSON.parse(await readFile(path.join(bundle, "manifest.json"), "utf8")).version;
      for (const directory of [version, `${version}-c`]) assert.deepEqual(JSON.parse(await readFile(path.join(home, ".heyclaude/server", directory, "installed-args.json"), "utf8")), ["ci", "--omit=dev", "--no-audit", "--no-fund"]);
      const second = await connect(endpoint);
      const ready = messages.find((message) => message.type === "ready");
      assert.equal(ready?.type, "ready");
      const resume = ready?.type === "ready" ? { sessionId: ready.sessionId, secret: ready.secret } : undefined;
      await turn(second, "SCENARIO_CONTAINER_CONNECTION", "container mock result");
      await assert.rejects(manager.connect(profile), /仍有会话|关闭.*会话/);
      // The active connection is restored after the rejected edit so its own health loop owns recovery.
      const active = await manager.connect(containerProfile), previousUrl = active.getUrl();
      if (egress === "relay") process.kill(containerRun.pid,"SIGKILL");
      else await exec(path.join(bin, runtime), ["kill", "heyclaude-server"], { env: { PATH: process.env.PATH, HOME: home } });
      await until(() => active.getUrl() !== previousUrl, "health check restarts container and tunnel");
      const restarted = JSON.parse(await readFile(runFile, "utf8"));
      assert.notEqual(restarted.pid, containerRun.pid); assert.equal(restarted.socket, containerRun.socket); assert.equal(restarted.port, undefined);
      const third = await connect(active, resume);
      assert.equal(messages.find((message) => message.type === "ready")?.resumed, "transcript");
      await turn(third, "SCENARIO_CONTAINER_RECONNECT", "resumed container result");
      send(third, { type: "close_session" }); await once(third, "close");
      await manager.connect(profile);
      const switchedBack = JSON.parse(await readFile(runFile, "utf8"));
      assert.notEqual(switchedBack.pid, restarted.pid);
      const rawCalls = await readFile(path.join(runtimeDir, "argv.jsonl"), "utf8");
      const calls = rawCalls.trim().split("\n").map((line) => JSON.parse(line) as RuntimeCall);
      assert.ok(calls.every((call) => call.runtime === runtime));
      assert.ok(calls.some((call) => call.args[0] === "pull"));
      assert.ok(calls.some((call) => call.args[0] === "run" && call.args.includes("npm")));
      const starts = calls.filter((call) => call.args[0] === "run" && call.args.includes("--name"));
      assert.equal(starts.length, 2, "one initial container and one replacement after crash");
      for (const { args } of starts) {
        assert.equal(args.includes("--detach"),egress==="direct"); assert.equal(args.includes("--network=host"),egress==="relay");
        for (const flag of ["--init", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=512", "--memory=2g", "--restart=no"]) assert.ok(args.includes(flag), flag);
        assert.ok(!args.includes("-p")); assert.ok(args.includes(path.join(home,".heyclaude/sock")+":"+path.join(home,".heyclaude/sock")+":rw"));
        assert.ok(args.some((arg) => arg.endsWith(":/opt/heyclaude:ro")));
        assert.ok(!args.some((arg) => arg.includes(":/data/claude-config")));
        assert.ok(args.includes(runtime === "podman" ? "--userns=keep-id" : "--user"));
        assert.ok(!args.includes("-e"));
      }
      assert.ok(calls.some((call) => call.args.slice(0, 3).join(" ") === "stop -t 5" && (call.args[3] === restarted.containerId || egress === "relay" && call.args[3] === "heyclaude-server")));
      assert.ok(calls.every((call) => call.envFileModes.every((mode) => mode === 0o600)));
      assert.ok(!rawCalls.includes(endpoint.token));
      assert.ok(!JSON.stringify(states).includes(endpoint.token));
      assert.ok(!JSON.stringify(states).includes("registry output must stay private"));
    } catch (error) {
      // Fixture-only logs (no real credentials), for failures that only show up on CI or under load.
      console.error("--- states\n" + JSON.stringify(states.slice(-15)));
      for (const file of [".heyclaude/logs/relay-client.log", ".fake-relay/argv.jsonl", ".fake-relay/sudo.jsonl"])
        console.error(`--- ${file}\n` + await readFile(path.join(home, file), "utf8").then((text) => text.slice(-6000), () => "(missing)"));
      throw error;
    } finally {
      await manager?.dispose(); for (const socket of sockets) socket.terminate();
      for (const file of [runFile, path.join(runtimeDir, "heyclaude-server.json")]) {
        try { const info = JSON.parse(await readFile(file, "utf8")); process.kill(info.State?.Pid ?? info.pid, "SIGTERM"); } catch {}
      }
      if (mock && mock.exitCode === null) { mock.kill(); await once(mock, "exit"); }
      await pause(200); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}
