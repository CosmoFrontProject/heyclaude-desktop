import type { ServerMemory } from "../protocol.js";
import { readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * How many sessions may run at once (issue #16, item 3). Each open session keeps one Claude Code CLI process; with
 * the local mock (five turns with tool calls and long answers) one measured about 220 MiB settled and 270 MiB at
 * peak, and the server itself about 150 MiB at peak. The budget leaves room for longer real conversations.
 */
export const SESSION_MEMORY_BYTES = 400 * 1024 * 1024;
export const SERVER_RESERVE_BYTES = 256 * 1024 * 1024;
/** cgroup v1 reports "no limit" as a number near 2^63. */
const UNLIMITED = 2 ** 60;

type Read = (file: string) => string;
const readText: Read = (file) => readFileSync(file, "utf8");

function limitValue(read: Read, file: string): number | undefined {
  try {
    const text = read(file).trim();
    if (!/^\d+$/.test(text)) return undefined; // cgroup v2 writes "max" when there is no limit
    const value = Number(text);
    return value > 0 && value < UNLIMITED ? value : undefined;
  } catch { return undefined; }
}

/** The process's cgroup directory and its ancestors, deepest first, under `base`. */
function ancestors(base: string, cgroupPath: string): string[] {
  const dirs: string[] = [];
  for (let dir = path.posix.normalize(`/${cgroupPath}`); ; dir = path.posix.dirname(dir)) {
    dirs.push(path.posix.join(base, dir));
    if (dir === "/") return dirs;
  }
}

/**
 * Memory this process may use: the smallest of physical memory and every cgroup limit that applies. Inside a
 * container `os.totalmem()` reports the host's memory, so the cgroup limits (v2 `memory.max`, v1
 * `memory.limit_in_bytes`) decide. Outside Linux there are no cgroup files and physical memory is used.
 */
export function memoryLimitBytes(read: Read = readText, totalmem = os.totalmem()): number {
  const files = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"];
  let membership = "";
  try { membership = read("/proc/self/cgroup"); } catch { /* not Linux */ }
  for (const line of membership.split("\n")) {
    const [, controllers, cgroupPath] = /^\d+:([^:]*):(.*)$/.exec(line.trim()) ?? [];
    if (cgroupPath === undefined) continue;
    if (controllers === "") files.push(...ancestors("/sys/fs/cgroup", cgroupPath).map((dir) => path.posix.join(dir, "memory.max")));
    else if (controllers.split(",").includes("memory")) {
      files.push(...ancestors("/sys/fs/cgroup/memory", cgroupPath).map((dir) => path.posix.join(dir, "memory.limit_in_bytes")));
    }
  }
  let limit = totalmem;
  for (const file of new Set(files)) {
    const value = limitValue(read, file);
    if (value !== undefined) limit = Math.min(limit, value);
  }
  return limit;
}

/** HEYCLAUDE_MAX_SESSIONS (a positive integer) overrides the estimate from memory. At least one session is allowed. */
export function sessionLimit(env: NodeJS.ProcessEnv, memoryBytes: number): number {
  const configured = env.HEYCLAUDE_MAX_SESSIONS;
  if (configured !== undefined && configured !== "") {
    if (!/^[1-9]\d{0,5}$/.test(configured)) throw new Error("Invalid HEYCLAUDE_MAX_SESSIONS");
    return Number(configured);
  }
  return Math.max(1, Math.floor((memoryBytes - SERVER_RESERVE_BYTES) / SESSION_MEMORY_BYTES));
}

/**
 * `inactive_file` from a cgroup's memory.stat: page cache the kernel gives back before the limit is hit. memory.current
 * counts it, so after large files were read or written (a build, a copied installer) a container looked nearly full
 * and new sessions were refused while nothing was running (reported 2026-11-27: 2 GiB limit, about 1 GiB of it
 * inactive file cache, no memory pressure). The working set is current minus inactive_file, as `docker stats` and
 * the kubelet count it; active file pages and reclaimable slab stay counted as used. A missing or odd file counts as 0.
 */
function inactiveFileBytes(read: Read, dir: string): number {
  try {
    const value = /^inactive_file (\d+)$/m.exec(read(path.posix.join(dir, "memory.stat")))?.[1];
    const n = Number(value);
    return value !== undefined && Number.isSafeInteger(n) ? n : 0;
  } catch { return 0; }
}

/**
 * Read all visible v2 limits: a parent cgroup can have less headroom than the service itself. `used` and the headroom
 * are the working set (see inactiveFileBytes), not memory.current.
 */
export function serverMemory(read: Read = readText, physical = os.totalmem()): ServerMemory | undefined {
  try {
    const membership = /^0::(.*)$/m.exec(read("/proc/self/cgroup"))?.[1];
    if (membership === undefined) return;
    const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(read("/proc/meminfo"))?.[1];
    if (!kb) return;
    let available = Number(kb) * 1024, limit = physical, used: number | undefined;
    for (const dir of ancestors("/sys/fs/cgroup", membership)) {
      let max: string;
      try { max = read(path.posix.join(dir, "memory.max")).trim(); }
      catch (err) {
        // The hierarchy root can lack a controller; container namespaces may expose only the root.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      const ceiling = max === "max" ? Infinity : decimal(max);
      const current = decimal(read(path.posix.join(dir, "memory.current")).trim());
      const working = Math.max(0, current - inactiveFileBytes(read, dir));
      used ??= working;
      limit = Math.min(limit, ceiling);
      available = Math.min(available, ceiling - working);
    }
    if (used !== undefined && Number.isSafeInteger(available)) return { used, limit, available: Math.max(0, available) };
  } catch { /* No usable v2 or proc accounting. */ }
}

function decimal(value: string) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n)) throw new Error("Invalid memory counter");
  return n;
}

/**
 * Read only descendants of the CLI roots, including children started by a non-leader thread. Issue #72 B: a session
 * whose CLI has no process ID yet (starting) or any more (ending) is left out of the mean instead of making it
 * unknown, which used to switch admission back to the count limit; with none measurable the estimate is used.
 */
export function averageCliBytes(allRoots: readonly (number | undefined)[], read: Read = readText, list: (dir: string) => string[] = readdirSync): number | undefined {
  const roots = allRoots.filter((root): root is number => !!root);
  if (!roots.length) return SESSION_MEMORY_BYTES;
  let total = 0;
  const seen = new Set<number>();
  try {
    for (const root of roots) {
      const pending = [root];
      while (pending.length) {
        const pid = pending.pop()!;
        if (seen.has(pid)) continue;
        seen.add(pid);
        const base = `/proc/${pid}`;
        const kb = /^VmRSS:\s+(\d+) kB$/m.exec(read(base + "/status"))?.[1];
        if (!kb) return;
        total += Number(kb) * 1024;
        for (const tid of list(base + "/task")) {
          const children = read(`${base}/task/${tid}/children`).trim();
          if (children) pending.push(...children.split(/\s+/).map(decimal));
        }
      }
    }
  } catch { return; }
  if (total > 0 && Number.isSafeInteger(total)) return Math.ceil(total / roots.length);
}

export function admission(running: number, hardLimit: number | undefined, fallback: number,
  readMemory: () => ServerMemory | undefined, average: () => number | undefined) {
  if (hardLimit !== undefined && running >= hardLimit) return { code: "session_limit", limit: hardLimit } as const;
  const memory = readMemory();
  const rss = memory && average();
  if (!memory || rss === undefined) {
    if (running >= fallback) return { code: "session_limit", limit: fallback } as const;
    return;
  }
  const needed = rss + SERVER_RESERVE_BYTES;
  if (memory.available < needed) return { code: "memory_low", memory: { available: memory.available, needed, limit: memory.limit } } as const;
}
