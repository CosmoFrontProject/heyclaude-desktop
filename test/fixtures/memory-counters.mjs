// Preloaded only in the local lifecycle test's server. The parent controls the cgroup current counter.
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
const list = fs.readdirSync;
fs.readFileSync = function (file, ...args) {
  if (file === "/proc/self/cgroup") return "0::/";
  if (file === "/proc/meminfo") return "MemAvailable: 4194304 kB";
  if (file === "/sys/fs/cgroup/memory.max") return String(2 * 1024 ** 3);
  if (file === "/sys/fs/cgroup/memory.current") return read(path.join(process.env.HOME, "memory-current"), "utf8");
  // On a Linux runner the real memory.stat exists; its page cache would be subtracted from the fake counter above.
  if (file === "/sys/fs/cgroup/memory.stat") return "inactive_file 0\n";
  if (/^\/proc\/\d+\/status$/.test(file)) return "VmRSS: 204800 kB";
  if (/^\/proc\/\d+\/task\/1\/children$/.test(file)) return "";
  return read.call(this, file, ...args);
};
fs.readdirSync = function (dir, ...args) {
  return /^\/proc\/\d+\/task$/.test(dir) ? ["1"] : list.call(this, dir, ...args);
};
syncBuiltinESMExports();
