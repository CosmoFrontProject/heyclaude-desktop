// Issue #23: the UI regression starts its own scripted mock API and local server, on random loopback ports,
// in a private temporary directory, and stops exactly the process groups it started (by their PIDs).
// No real model, key or account is involved: the mock answers every model request.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const START_TIMEOUT_MS = 60_000;

export interface E2EStack {
  /** Private temporary directory: the server's HOME and data, plus whatever the caller puts under it. */
  root: string;
  mockUrl: string;
  serverUrl: string;
  /** A per-run placeholder, not a real credential. */
  token: string;
  stop(): Promise<void>;
}

function started(child: ChildProcess, pattern: RegExp, name: string, output: () => string): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    let seen = "";
    const timer = setTimeout(() => done(new Error(`${name} did not start in time:\n${output().slice(-2000)}`)), START_TIMEOUT_MS);
    const onData = (data: Buffer) => {
      seen += data.toString();
      const match = pattern.exec(seen);
      if (match) done(undefined, match);
    };
    const onExit = () => done(new Error(`${name} exited before it was ready:\n${output().slice(-2000)}`));
    const done = (error?: Error, match?: RegExpExecArray) => {
      clearTimeout(timer);
      child.stdout!.off("data", onData);
      child.off("exit", onExit);
      if (error) reject(error); else resolve(match!);
    };
    child.stdout!.on("data", onData);
    child.once("exit", onExit);
  });
}

/** SIGTERM to the group led by `child.pid`, SIGKILL after a grace period; only processes this file started. */
async function stopGroup(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name); } catch { /* group already gone */ } };
  signal("SIGTERM");
  const timer = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000));
  if (!await Promise.race([exited.then(() => true), timer])) { signal("SIGKILL"); await exited; }
  // The server's SDK children share its group; make sure none outlives it.
  signal("SIGKILL");
}

export async function startE2EStack(): Promise<E2EStack> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-e2e-")));
  const home = path.join(root, "server-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const token = `e2e-${randomBytes(12).toString("hex")}`;
  const children: ChildProcess[] = [];
  const logs = new Map<ChildProcess, string>();
  const launch = (args: string[], env: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, args, {
      cwd: repo, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env },
    });
    children.push(child);
    logs.set(child, "");
    const keep = (data: Buffer) => { logs.set(child, (logs.get(child)! + data.toString()).slice(-20_000)); };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    return child;
  };
  const stop = async () => {
    await Promise.all(children.map(stopGroup));
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    const mock = launch(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" });
    const mockPort = (await started(mock, /mock api on (\d+)/, "mock API", () => logs.get(mock)!))[1];
    const mockUrl = `http://127.0.0.1:${mockPort}`;
    const server = launch(["--import", "tsx", "src/server/server.ts"], {
      PORT: "0", HEYCLAUDE_TOKEN: token, ANTHROPIC_BASE_URL: mockUrl,
      HEYCLAUDE_DATA_DIR: path.join(root, "server-sessions"), HEYCLAUDE_EVENT_LOG: path.join(root, "server-events.log"),
    });
    const serverPort = (await started(server, /heyClaude server on ws:\/\/[^:]+:(\d+)/, "local server", () => logs.get(server)!))[1];
    return { root, mockUrl, serverUrl: `ws://127.0.0.1:${serverPort}`, token, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
