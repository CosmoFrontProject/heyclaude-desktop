// Login-shell startup design follows clouddev-base TODO.md (MIT; see LICENSE.clouddev-base).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { setCommandEnvironment } from "../../../src/client/command-environment";

export const LOGIN_ENV_TIMEOUT_MS = 10_000;
export const LOGIN_ENV_MAX_BYTES = 1024 * 1024;
/** After adopting the environment at exit, how long pipes may take to close before their holders are ended. */
export const LOGIN_ENV_EXIT_GRACE_MS = 250;

/** NUL framing tolerates banners, newlines and '=' inside exported values. */
export function parseLoginEnvironment(output: Buffer, marker: string): NodeJS.ProcessEnv | undefined {
  const start = Buffer.from(`\0${marker}:start\0`);
  const end = Buffer.from(`\0${marker}:end\0`);
  const from = output.indexOf(start);
  if (from < 0) return undefined;
  const to = output.indexOf(end, from + start.length);
  if (to < 0) return undefined;
  const payload = output.subarray(from + start.length, to);
  if (!payload.length || payload.at(-1) !== 0) return undefined;
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const entry of payload.toString("utf8").split("\0").slice(0, -1)) {
    const equals = entry.indexOf("=");
    if (equals <= 0) return undefined;
    env[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  return Object.keys(env).length ? env : undefined;
}

interface LoginEnvironmentOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
  log?: (message: string) => void;
}

/** No shell output, environment values or raw errors may enter the application log. */
export async function loadLoginEnvironment(options: LoginEnvironmentOptions = {}): Promise<NodeJS.ProcessEnv> {
  const fallback = { ...(options.env ?? process.env) };
  const log = options.log ?? console.warn;
  const timeoutMs = options.timeoutMs ?? LOGIN_ENV_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? LOGIN_ENV_MAX_BYTES;
  let shell = fallback.SHELL;
  if (!shell) {
    try { shell = userInfo().shell || undefined; } catch { /* use the system shell */ }
  }
  const marker = `heyclaude-${randomBytes(24).toString("hex")}`;
  // The generated marker contains only ASCII letters, digits and '-'. Startup
  // output stays outside the frames; /usr/bin/env cannot be shadowed by an alias.
  const command = `printf '\\0%s:start\\0' '${marker}'; /usr/bin/env -0; printf '\\0%s:end\\0' '${marker}'`;
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let exited = false;
    let closed = false;
    let grace: NodeJS.Timeout | undefined;
    // A startup script can leave descendants (`cmd &`) holding the pipes open, so `close` may never come.
    // Whatever still holds them at the end is part of the probe's process group and is ended with it.
    const endGroup = () => {
      if (!closed && child?.pid) {
        try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL"); } catch { /* already exited */ }
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    const finish = (env: NodeJS.ProcessEnv | undefined, reason?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (env && exited && !closed) {
        // Adopted at exit: give pipes that are about to close a moment, so a well-behaved startup
        // (background jobs with their own output) loses nothing; only pipe holders are ended.
        grace = setTimeout(endGroup, LOGIN_ENV_EXIT_GRACE_MS);
        grace.unref();
      } else endGroup();
      if (!env) {
        log(`登录 shell 环境${reason ?? "读取失败"}，沿用应用启动环境。`);
        resolve(fallback);
      } else {
        // These hooks belong to shell startup, not every later tool process.
        delete env.BASH_ENV;
        delete env.ENV;
        resolve(env);
      }
    };
    // After a clean exit, complete start and end frames are the whole answer: adopt them without waiting for
    // `close`. Output can still be in flight when `exit` fires, so each later chunk is tried again.
    const tryParsed = () => {
      const env = parseLoginEnvironment(Buffer.concat(chunks), marker);
      if (env) finish(env);
      return !!env;
    };
    try {
      child = spawn(shell || "/bin/sh", ["-ilc", command], {
        env: fallback, stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32", windowsHide: true,
      });
      const collect = (chunk: Buffer, keep: boolean) => {
        if (done) return;
        bytes += chunk.length;
        if (bytes > maxBytes) { finish(undefined, "输出超出上限"); return; }
        if (keep) { chunks.push(chunk); if (exited) tryParsed(); }
      };
      child.stdout!.on("data", (chunk: Buffer) => collect(chunk, true));
      child.stderr!.on("data", (chunk: Buffer) => collect(chunk, false));
      child.on("error", () => finish(undefined));
      child.on("exit", (code) => {
        exited = true;
        if (code !== 0) finish(undefined);
        else tryParsed();
      });
      child.on("close", (code) => {
        closed = true;
        clearTimeout(grace);
        finish(code === 0 ? parseLoginEnvironment(Buffer.concat(chunks), marker) : undefined);
      });
      timer = setTimeout(() => finish(undefined, "读取超时"), timeoutMs);
    } catch { finish(undefined); }
  });
}

/** Loads the login environment once; awaited (through commandEnvironmentReady) before sessions, background tasks or LSP can start. */
export async function initializeCommandEnvironment(isPackaged: boolean, options: LoginEnvironmentOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  if (process.platform === "win32") { setCommandEnvironment(env); return; }
  if (!isPackaged && env.HEYCLAUDE_LOAD_SHELL_ENV !== "1") return;
  setCommandEnvironment(await loadLoginEnvironment(options));
}

let ready: Promise<void> = Promise.resolve();

/**
 * Starts loading without blocking the window (issue #23): startup opens the window at once and only
 * work that runs commands for the AI waits for the result, through commandEnvironmentReady().
 */
export function startCommandEnvironment(isPackaged: boolean, options: LoginEnvironmentOptions = {}): Promise<void> {
  ready = initializeCommandEnvironment(isPackaged, options).catch(() => { /* loadLoginEnvironment never rejects */ });
  return ready;
}

/** Resolves once the environment commands inherit is final (at once when nothing is loading). */
export function commandEnvironmentReady(): Promise<void> {
  return ready;
}
