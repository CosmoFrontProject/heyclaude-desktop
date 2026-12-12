import { offlineBundle } from "./fixtures/managed-fixtures";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RemoteManager } from "../src/main/remote";
import type { RemoteState, SshConnection } from "../src/shared/types";

// Issue #62 item 4: the managed container keeps running but its server stops answering /status (stuck, not exited).
// The fake podman's container record is pointed at a process that serves nothing, the way a hung server looks.
const repo = fileURLToPath(new URL("../../", import.meta.url));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean | Promise<boolean>, label: string, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await pause(40); }
  assert.fail(`Timed out: ${label}`);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("issue #62: a running container whose server does not answer is reported, retries stop, and only the user's restart replaces it", { timeout: 120000 }, async () => {
  const root = await mkdtemp("/tmp/hc-unresponsive-");
  const home = path.join(root, "home"), bin = path.join(root, "bin"), bundle = path.join(root, "bundle");
  const runtimeDir = path.join(home, ".fake-container-runtime"), record = path.join(runtimeDir, "heyclaude-server.json");
  const states: RemoteState[] = [];
  let manager: RemoteManager | undefined, hung: ChildProcess | undefined;
  try {
    await Promise.all([mkdir(home), mkdir(bin)]);
    await symlink(path.join(repo, "desktop/test/fixtures/fake-podman.mjs"), path.join(bin, "podman"));
    await writeFile(path.join(bin, "loginctl"), "#!/bin/sh\nprintf 'Linger=yes\\n'\n", { mode: 0o755 });
    await writeFile(path.join(bin, "npm"), `#!/usr/bin/env node\nrequire('node:fs').symlinkSync(${JSON.stringify(path.join(repo, "node_modules"))},'node_modules');\n`, { mode: 0o755 });
    await offlineBundle(bundle);
    manager = new RemoteManager({ dataDir: path.join(root, "app"), bundleDir: bundle, pollIntervalMs: 200, unresponsiveStopMs: 1500,
      sshBinary: path.join(repo, "desktop/test/fixtures/fake-ssh.mjs"),
      sshEnv: { PATH: process.env.PATH, HOME: root, FAKE_SSH_HOME: home, FAKE_SSH_RUNTIME_BIN: bin },
      onState: (state) => states.push(state) });
    const profile: SshConnection = { id: "stuck", name: "无应答", kind: "ssh", host: "fixture", isolation: "container", egress: "direct",
      authMode: "api-key", apiBaseUrl: "http://127.0.0.1:9", stripBetas: false, nativeAuto: false, hasApiKey: true, hasToken: false };
    const endpoint = await manager.connect(profile);
    const before = JSON.parse(await readFile(record, "utf8"));
    assert.equal(before.State.Running, true);

    // The server hangs: its process no longer serves, the container still says running.
    hung = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
    process.kill(before.State.Pid, "SIGKILL");
    await until(() => !alive(before.State.Pid), "server process gone");
    await writeFile(record, JSON.stringify({ ...before, State: { Running: true, Status: "running", Pid: hung.pid } }));

    const startsBefore = (await readFile(path.join(runtimeDir, "argv.jsonl"), "utf8")).split("\n").filter((line) => line.includes('"run"') && line.includes("--name")).length;
    await until(() => manager!.getState("stuck").serviceUnresponsive === true, "reported as not answering");
    const reported = manager.getState("stuck");
    assert.equal(reported.step, "error");
    assert.match(reported.message, /^服务无应答/);
    // Not fixed behind the user's back: the container stays, nothing was stopped or started.
    assert.equal(alive(hung.pid!), true);
    const calls = () => readFile(path.join(runtimeDir, "argv.jsonl"), "utf8").then((text) => text.trim().split("\n").map((line) => JSON.parse(line).args as string[]));
    assert.equal((await calls()).some((args) => args[0] === "stop" || args[0] === "rm" || args[0] === "kill"), false);

    // After unresponsiveStopMs of this, automatic retries stop (each one is a whole connect attempt).
    await until(() => manager!.getState("stuck").problem?.retryStopped === true, "automatic retries stop", 30000);
    assert.equal(manager.getState("stuck").serviceUnresponsive, true);
    const quiet = (await calls()).length;
    await pause(1000);
    assert.equal((await calls()).length, quiet, "no more remote work until the user acts");

    // The user's restart: the stuck container is stopped and removed, a fresh one starts and answers.
    const restarted = await manager.restartService("stuck");
    assert.equal(manager.getState("stuck").step, "ready");
    assert.equal(manager.getState("stuck").serviceUnresponsive, undefined);
    assert.equal(alive(hung.pid!), false, "the hung process was stopped with its container");
    const after = JSON.parse(await readFile(record, "utf8"));
    assert.notEqual(after.Id, before.Id);
    assert.equal(after.State.Running, true);
    assert.ok((await calls()).some((args) => args.slice(0, 4).join(" ") === `stop -t 5 ${before.Id}`));
    assert.equal((await calls()).filter((args) => args[0] === "run" && args.includes("--name")).length, startsBefore + 1);
    assert.match(restarted.getUrl(), /^ws:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(endpoint.token && !JSON.stringify(states).includes(endpoint.token), "the token never reaches a state");

    // A server that answers is never restarted, even when asked (the script checks again).
    const id = after.Id;
    await manager.restartService("stuck");
    assert.equal(JSON.parse(await readFile(record, "utf8")).Id, id);
  } finally {
    await manager?.dispose();
    if (hung && hung.exitCode === null) hung.kill("SIGKILL");
    try { const info = JSON.parse(await readFile(record, "utf8")); process.kill(info.State?.Pid, "SIGTERM"); } catch {}
    await pause(200); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
