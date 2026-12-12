import * as fs from "node:fs";
import { readOAuthToken } from "./oauth-token.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { writeStateAtomic } from "./atomic-write.js";

export type AuthMode = "api-key" | "claude-login";
export interface RunInfo {
  pid: number; port?: number; socket?: string; version: string; startedAt: string;
  isolation?: "none" | "container"; egress?: "direct" | "relay";
}

declare const __HEYCLAUDE_VERSION__: string;
export const SERVER_VERSION = typeof __HEYCLAUDE_VERSION__ === "string" ? __HEYCLAUDE_VERSION__ : "1.0.0";

export function authMode(env: NodeJS.ProcessEnv): AuthMode {
  const value = env.HEYCLAUDE_AUTH_MODE ?? "api-key";
  if (value !== "api-key" && value !== "claude-login") throw new Error("Invalid HEYCLAUDE_AUTH_MODE");
  return value;
}

export function validPort(value: string | undefined): number {
  const port = Number(value ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
  return port;
}

export function serverHost(env: NodeJS.ProcessEnv, port: number): string {
  if (env.HEYCLAUDE_IN_CONTAINER !== "1" && (env.HEYCLAUDE_MANAGED === "1" || port === 0)) return "127.0.0.1";
  return env.HOST ?? "127.0.0.1";
}

export function parseRunInfo(value: unknown): RunInfo | undefined {
  const r = value as Partial<RunInfo> | null;
  if (!r || !Number.isSafeInteger(r.pid) || r.pid! <= 0
    || typeof r.version !== "string" || !r.version || typeof r.startedAt !== "string" || !Number.isFinite(Date.parse(r.startedAt))) return;
  if (r.socket !== undefined) { try { validateSocketPath(r.socket); } catch { return; } }
  else if (!Number.isInteger(r.port) || r.port! < 1 || r.port! > 65535) return;
  if (r.isolation !== undefined && r.isolation !== "none" && r.isolation !== "container") return;
  if (r.egress !== undefined && r.egress !== "direct" && r.egress !== "relay") return;
  return { pid: r.pid!, ...(r.socket ? { socket: r.socket } : { port: r.port! }), version: r.version, startedAt: r.startedAt,
    ...(r.isolation ? { isolation: r.isolation } : {}), ...(r.egress ? { egress: r.egress } : {}) };
}

export function validateSocketPath(value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || /[\s:\x00-\x1f\x7f]/.test(value)
    || path.normalize(value) !== value || value.endsWith("/")) throw new Error("Invalid HEYCLAUDE_SOCKET");
  return value;
}

/** An existing live listener must never be unlinked, even when it is ours. */
export async function prepareSocketPath(value: string): Promise<void> {
  const socket = validateSocketPath(value), directory = path.dirname(socket), uid = process.getuid?.();
  // Check before creating children or chmod: otherwise an ancestor symlink can
  // redirect these operations outside the private managed directory. macOS has
  // trusted root-owned /var and /tmp symlinks, which must remain usable in tests.
  let currentDirectory = path.parse(directory).root;
  for (const piece of path.relative(currentDirectory, directory).split(path.sep).filter(Boolean)) {
    const parentDirectory = currentDirectory;
    currentDirectory = path.join(currentDirectory, piece);
    let entry;
    try { entry = lstatSync(currentDirectory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try { mkdirSync(currentDirectory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      entry = lstatSync(currentDirectory);
    }
    if (entry.isSymbolicLink()) {
      const parentEntry = statSync(parentDirectory);
      if (entry.uid !== 0 || parentEntry.uid !== 0 || parentEntry.mode & 0o022 || currentDirectory === directory) throw new Error("Unsafe socket directory");
      if (!statSync(currentDirectory).isDirectory()) throw new Error("Unsafe socket directory");
    } else if (!entry.isDirectory()) throw new Error("Unsafe socket directory");
  }
  const parent = lstatSync(directory);
  if (directory === path.parse(directory).root || !parent.isDirectory() || parent.isSymbolicLink() || uid !== undefined && parent.uid !== uid) throw new Error("Unsafe socket directory");
  chmodSync(directory, 0o700);
  let before;
  try { before = lstatSync(socket); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!before.isSocket() || uid !== undefined && before.uid !== uid) throw new Error("Unsafe existing socket path");
  await new Promise<void>((resolve, reject) => {
    const probe = net.createConnection(socket);
    probe.once("connect", () => { probe.destroy(); reject(new Error("Socket is already in use")); });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(); else reject(new Error("Cannot verify stale socket"));
    });
    probe.setTimeout(1000, () => { probe.destroy(); reject(new Error("Cannot verify stale socket")); });
  });
  let current;
  try { current = lstatSync(socket); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!current.isSocket() || current.ino !== before.ino || current.dev !== before.dev || current.uid !== before.uid) throw new Error("Socket path changed");
  unlinkSync(socket);
}

export async function measuredEgressIp(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await fetcher("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) return null;
    const value = await response.json() as { ip?: unknown };
    return typeof value.ip === "string" && net.isIP(value.ip) ? value.ip : null;
  } catch { return null; }
}

export function writeRunInfo(file: string, info: RunInfo) {
  if (!parseRunInfo(info)) throw new Error("Invalid server run information");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(file), 0o700);
  writeStateAtomic(file, JSON.stringify(info) + "\n");
}

export function removeRunInfo(file: string, info: RunInfo) {
  try {
    const current = parseRunInfo(JSON.parse(readFileSync(file, "utf8")));
    if (current?.pid === info.pid && current.startedAt === info.startedAt) rmSync(file);
  } catch { /* A newer process or manual cleanup owns this path now. */ }
}

/**
 * The one comparison for every presented secret (HTTP bearer header, WebSocket hello token). Both sides are hashed
 * first, so the comparison time depends on neither the secret's content nor its length.
 */
export function secretEquals(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function authorized(header: string | undefined, token: string) {
  return secretEquals(header ?? "", `Bearer ${token}`);
}

export function sessionEnvironment(env: NodeJS.ProcessEnv, home: string, apiKey: string, baseUrl: string | undefined): NodeJS.ProcessEnv {
  const login = authMode(env) === "claude-login";
  if (login && !env.CLAUDE_CONFIG_DIR) throw new Error("CLAUDE_CONFIG_DIR is required for Claude login");
  // This pinned CLI separates its secure store from its transcript/settings directory.
  // No credential copy or link is created in a session HOME; logout affects every new query.
  return {
    PATH: env.PATH, HOME: home, LANG: "C.UTF-8",
    TMPDIR: path.join(home, "tmp"),
    // Claude Code keeps its own scratch files, including a copy of each image a user message carries (issue #21), in a
    // per-uid directory under /tmp unless told otherwise; keep them in this session's private directory instead.
    CLAUDE_CODE_TMPDIR: path.join(home, "tmp"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CLAUDE_SECURESTORAGE_CONFIG_DIR: login ? env.CLAUDE_CONFIG_DIR : path.join(home, ".claude"),
    ANTHROPIC_API_KEY: login ? undefined : apiKey,
    ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: login ? readOAuthToken(fs, env.CLAUDE_CONFIG_DIR!) : undefined,
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_AGENT_SDK_CLIENT_APP: `heyclaude/${SERVER_VERSION}`,
    CLAUDE_CODE_ENABLE_TASKS: "false",
    // SDK options.env replaces the inherited environment. Preserve this
    // explicit opt-out without inheriting arbitrary server variables.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
  };
}
