import { test } from "node:test";
import assert from "node:assert/strict";
import { admission, averageCliBytes, serverMemory, memoryLimitBytes, sessionLimit, SESSION_MEMORY_BYTES, SERVER_RESERVE_BYTES } from "../src/server/capacity.js";

const GiB = 1024 ** 3;
const files = (entries: Record<string, string>) => (file: string) => {
  if (file in entries) return entries[file];
  throw Object.assign(new Error("missing"), { code: "ENOENT" });
};

test("the memory limit is the smallest of physical memory and every cgroup limit that applies", () => {
  // Not Linux: no cgroup files at all.
  assert.equal(memoryLimitBytes(files({}), 16 * GiB), 16 * GiB);
  // A container on cgroup v2 (private namespace): os.totalmem() is the host's, memory.max is the container's.
  assert.equal(memoryLimitBytes(files({ "/proc/self/cgroup": "0::/\n", "/sys/fs/cgroup/memory.max": `${2 * GiB}\n` }), 64 * GiB), 2 * GiB);
  // cgroup v2 without a limit writes "max".
  assert.equal(memoryLimitBytes(files({ "/proc/self/cgroup": "0::/\n", "/sys/fs/cgroup/memory.max": "max\n" }), 8 * GiB), 8 * GiB);
  // A systemd service on the host: the limit is on an ancestor of the process's own cgroup.
  assert.equal(memoryLimitBytes(files({
    "/proc/self/cgroup": "0::/system.slice/heyclaude.service\n",
    "/sys/fs/cgroup/system.slice/heyclaude.service/memory.max": "max",
    "/sys/fs/cgroup/system.slice/memory.max": `${3 * GiB}`,
  }), 32 * GiB), 3 * GiB);
  // cgroup v1: "no limit" is a number near 2^63; a real limit is used, and the smaller of v1 and v2 wins.
  assert.equal(memoryLimitBytes(files({
    "/proc/self/cgroup": "12:memory:/docker/abc\n11:cpu,cpuacct:/docker/abc\n",
    "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
    "/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes": `${1.5 * GiB}`,
  }), 32 * GiB), 1.5 * GiB);
  assert.equal(memoryLimitBytes(files({
    "/sys/fs/cgroup/memory.max": `${4 * GiB}`, "/sys/fs/cgroup/memory/memory.limit_in_bytes": `${3 * GiB}`,
  }), 32 * GiB), 3 * GiB);
  // Garbage is ignored rather than trusted.
  assert.equal(memoryLimitBytes(files({ "/sys/fs/cgroup/memory.max": "-5", "/proc/self/cgroup": "nonsense" }), 4 * GiB), 4 * GiB);
});

test("the session limit follows memory unless HEYCLAUDE_MAX_SESSIONS overrides it", () => {
  // The managed container's 2 GiB: (2048 - 256) MiB / 400 MiB.
  assert.equal(sessionLimit({}, 2 * GiB), 4);
  assert.equal(sessionLimit({}, 2 * GiB), Math.floor((2 * GiB - SERVER_RESERVE_BYTES) / SESSION_MEMORY_BYTES));
  assert.equal(sessionLimit({}, 8 * GiB), 19);
  assert.equal(sessionLimit({}, 256 * 1024 * 1024), 1, "always at least one session");
  assert.equal(sessionLimit({ HEYCLAUDE_MAX_SESSIONS: "12" }, 2 * GiB), 12);
  assert.equal(sessionLimit({ HEYCLAUDE_MAX_SESSIONS: "" }, 2 * GiB), 4);
  for (const value of ["0", "-1", "2.5", "abc", "1e3", "01"]) {
    assert.throws(() => sessionLimit({ HEYCLAUDE_MAX_SESSIONS: value }, 2 * GiB), /HEYCLAUDE_MAX_SESSIONS/, value);
  }
});

test("v2 headroom includes host pressure, ancestor limits and an unlimited cgroup", () => {
  const data = { "/proc/self/cgroup": "0::/child", "/proc/meminfo": "MemAvailable:  1048576 kB",
    "/sys/fs/cgroup/child/memory.max": String(2 * GiB), "/sys/fs/cgroup/child/memory.current": String(GiB / 2),
    "/sys/fs/cgroup/memory.max": String(4 * GiB), "/sys/fs/cgroup/memory.current": String(4 * GiB - 100) };
  assert.deepEqual(serverMemory(files(data), 8 * GiB), { used: GiB / 2, limit: 2 * GiB, available: 100 });
  data["/sys/fs/cgroup/memory.max"] = "max";
  assert.equal(serverMemory(files(data), 8 * GiB)?.available, GiB);
  data["/sys/fs/cgroup/child/memory.max"] = "max";
  assert.deepEqual(serverMemory(files(data), 8 * GiB), { used: GiB / 2, limit: 8 * GiB, available: GiB });
  assert.equal(serverMemory(files({})), undefined);
});

// Reported 2026-11-27: a 2 GiB container with about 1 GiB of inactive file cache and nothing running refused a new
// session ("可用 636 MB，开新会话约需 656 MB"). The kernel reclaims that cache before the limit is hit.
test("v2 headroom does not count reclaimable file cache as used", () => {
  const MiB = 1024 ** 2;
  const stat = (inactive: number) => `anon ${300 * MiB}\nfile ${1100 * MiB}\ninactive_anon 0\nactive_file ${124 * MiB}\ninactive_file ${inactive}\nslab_reclaimable ${20 * MiB}\n`;
  const data: Record<string, string> = { "/proc/self/cgroup": "0::/", "/proc/meminfo": "MemAvailable:  16777216 kB",
    "/sys/fs/cgroup/memory.max": String(2 * GiB), "/sys/fs/cgroup/memory.current": String(1444 * MiB), "/sys/fs/cgroup/memory.stat": stat(976 * MiB) };
  const memory = serverMemory(files(data), 64 * GiB)!;
  assert.deepEqual(memory, { used: 468 * MiB, limit: 2 * GiB, available: 1580 * MiB });
  const needed = SESSION_MEMORY_BYTES + SERVER_RESERVE_BYTES;
  assert.equal(admission(0, undefined, 4, () => memory, () => SESSION_MEMORY_BYTES), undefined, "a session fits");
  // Without the stat file (or with a line it cannot read) the old, stricter figure is used.
  delete data["/sys/fs/cgroup/memory.stat"];
  assert.equal(serverMemory(files(data), 64 * GiB)?.available, 604 * MiB);
  assert.ok(604 * MiB < needed, "this is the refusal that was reported");
  data["/sys/fs/cgroup/memory.stat"] = "inactive_file lots\n";
  assert.equal(serverMemory(files(data), 64 * GiB)?.available, 604 * MiB);
  // More cache than usage (counters are read at different moments) never goes below zero used.
  data["/sys/fs/cgroup/memory.stat"] = stat(3 * GiB);
  assert.deepEqual(serverMemory(files(data), 64 * GiB), { used: 0, limit: 2 * GiB, available: 2 * GiB });
  // An ancestor's own cache is taken off the ancestor's usage, and the tightest headroom still wins.
  const nested: Record<string, string> = { "/proc/self/cgroup": "0::/slot", "/proc/meminfo": "MemAvailable:  16777216 kB",
    "/sys/fs/cgroup/slot/memory.max": String(2 * GiB), "/sys/fs/cgroup/slot/memory.current": String(1444 * MiB), "/sys/fs/cgroup/slot/memory.stat": stat(976 * MiB),
    "/sys/fs/cgroup/memory.max": String(3 * GiB), "/sys/fs/cgroup/memory.current": String(3 * GiB - 100 * MiB), "/sys/fs/cgroup/memory.stat": stat(500 * MiB) };
  assert.deepEqual(serverMemory(files(nested), 64 * GiB), { used: 468 * MiB, limit: 2 * GiB, available: 600 * MiB });
});

test("admission uses mean process-tree RSS plus reserve and emits only byte counts", () => {
  const data = files({ "/proc/2/status": "VmRSS: 1024 kB", "/proc/3/status": "VmRSS: 512 kB", "/proc/4/status": "VmRSS: 512 kB",
    "/proc/2/task/20/children": "3 ", "/proc/3/task/30/children": "", "/proc/4/task/40/children": "" });
  const avg = () => averageCliBytes([2, 4], data, dir => [dir.split("/")[2] + "0"]);
  const memory = () => ({ available: 12345, used: GiB, limit: 2 * GiB });
  assert.equal(avg(), 1024 ** 2);
  assert.equal(averageCliBytes([], files({})), SESSION_MEMORY_BYTES);
  assert.deepEqual(admission(2, undefined, 2, memory, avg), { code: "memory_low", memory: {
    available: 12345, needed: 1024 ** 2 + SERVER_RESERVE_BYTES, limit: 2 * GiB } });
  assert.equal(admission(9, undefined, 2, () => ({ ...memory(), available: GiB }), avg), undefined);
  for (const result of [admission(2, 2, 4, memory, avg), admission(2, undefined, 2, () => undefined, avg),
    admission(2, undefined, 2, memory, () => averageCliBytes([1], files({})))]) {
    assert.deepEqual(result, { code: "session_limit", limit: 2 });
  }
});

test("issue #72 B: a session without a CLI process ID (starting or ending) is left out of the mean, not a reason to fall back", () => {
  const data = files({ "/proc/2/status": "VmRSS: 1024 kB", "/proc/4/status": "VmRSS: 3072 kB", "/proc/2/task/20/children": "", "/proc/4/task/40/children": "" });
  const list = (dir: string) => [dir.split("/")[2] + "0"];
  assert.equal(averageCliBytes([2, undefined, 4], data, list), 2 * 1024 ** 2);
  assert.equal(averageCliBytes([undefined], data, list), SESSION_MEMORY_BYTES, "none measurable: the estimate");
  const memory = () => ({ available: GiB, used: GiB, limit: 2 * GiB });
  assert.equal(admission(4, undefined, 2, memory, () => averageCliBytes([2, undefined, 4], data, list)), undefined,
    "memory decides, not the fallback count");
});
