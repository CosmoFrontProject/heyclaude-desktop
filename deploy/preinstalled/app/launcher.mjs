#!/usr/bin/env node
// 槽位镜像的启动器（由 /opt/app/run.sh 前台运行，见 deploy/preinstalled/README.md）。
//
// - 只以容器里的普通用户（uid 2000）运行，不需要也不使用 root。
// - 数据根目录（默认 /srv/slot/data/cruntime，平台持久化的卷）布局与 ~/.heyclaude 相同：token、server.env、
//   run/server.json、run/server.sock、sessions/、claude-config/、logs/。目录 0700、token 0600；不跟随符号链接。
//   2026-11-24 以前的镜像用 /srv/slot/data/heyclaude：启动时只有旧目录、没有新目录，就把旧目录原地改名过来（同一块盘，
//   一步完成，token、会话、登录和桌面端部署的服务端都跟着走）。两个都在就用新的，旧的不动。
// - 没有 token 时生成一个（64 位十六进制）。每次启动服务前重新读 server.env，只认固定的几个键（不 source、不 eval）。
// - 服务前台运行；它退出后（包括桌面端为换配置请它 POST /shutdown 自己退出）在这里按 1、2、4…30 秒退避重启，
//   启动器自己不退出：否则 slot-entrypoint 会让整个容器停下重建，sshd 也跟着断。
// - 日志里不写 token、key、登录凭据和消息内容。服务的标准输出和错误输出写到 logs/server.log（按大小轮换）。
// - 运行哪一份服务端：优先数据目录里桌面端部署的 <根>/server/current（指向同目录下 <版本>/ 的符号链接，布局与托管模式
//   的部署脚本一致），校验不过（链接指出 server/、任何一级是符号链接、不归本用户、文件或依赖不全）就用镜像里的
//   /opt/cruntime/server，并写一行固定文字的日志。数据目录那一份连续 3 次在 10 秒内异常退出，就退回镜像那份并记在
//   run/launcher.json（容器重建后也认）；current 换成别的版本（桌面端部署了新版本）后再试数据目录那份。
//
// HEYCLAUDE_PREINSTALLED_ROOT / HEYCLAUDE_PREINSTALLED_LEGACY_ROOT / HEYCLAUDE_PREINSTALLED_SERVER 只供本机测试改路径；
// 镜像里不设。设了 HEYCLAUDE_PREINSTALLED_ROOT 而没设旧目录时不搬家。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { parseEnv } from "node:util";

const DEFAULT_ROOT = "/srv/slot/data/cruntime";
/** Where images before 2026-11-24 kept the data; moved to DEFAULT_ROOT on the first start (see migrateLegacyRoot). */
const DEFAULT_LEGACY_ROOT = "/srv/slot/data/heyclaude";
const DEFAULT_SERVER = "/opt/cruntime/server";
const MIN_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
/** A server that ran this long, or exited cleanly after at least CLEAN_EXIT_MS, starts the backoff over at 1 s. */
const STABLE_MS = 60_000;
const CLEAN_EXIT_MS = 5000;
const STOP_GRACE_MS = 8000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
/** A data-directory server that exits abnormally this soon after starting, QUICK_EXIT_LIMIT times in a row, is set aside. */
const QUICK_EXIT_MS = 10_000;
const QUICK_EXIT_LIMIT = 3;
/** Version directory names the desktop deploys (desktop/src/main/remote/scripts.ts deployScript): no slash, no leading dot. */
const VERSION_NAME = /^[A-Za-z0-9][\w.+-]{0,127}$/;
const DEPENDENCY_NAME = /^(@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;

// The same rules as the desktop's validPreinstalledRoot: absolute, normalized, no whitespace, colon or control characters.
function checkedPath(value, what) {
  if (typeof value !== "string" || !value.startsWith("/") || value === "/" || value.length > 80 || value.endsWith("/")
    || /[\s:\\\x00-\x1f\x7f]/.test(value) || value.includes("//") || value.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(`invalid ${what}`);
  }
  return value;
}

const ROOT = checkedPath(process.env.HEYCLAUDE_PREINSTALLED_ROOT || DEFAULT_ROOT, "data root");
const LEGACY_ROOT = process.env.HEYCLAUDE_PREINSTALLED_LEGACY_ROOT ? checkedPath(process.env.HEYCLAUDE_PREINSTALLED_LEGACY_ROOT, "legacy data root")
  : process.env.HEYCLAUDE_PREINSTALLED_ROOT ? undefined : DEFAULT_LEGACY_ROOT;
const SERVER_DIR = checkedPath(process.env.HEYCLAUDE_PREINSTALLED_SERVER || DEFAULT_SERVER, "server directory");
const at = (rel) => path.join(ROOT, rel);
const SOCKET = at("run/server.sock");
process.umask(0o077);

/** Launcher status lines go to stderr (the container's log) and server.log. Fixed texts and codes only. */
function log(message) {
  const line = `${new Date().toISOString()} cruntime: ${message}\n`;
  try { process.stderr.write(line); } catch { /* the container log is gone */ }
  appendServerLog(Buffer.from(line));
}

/** A 0700 directory owned by this user under the root (or the root itself); a symlink or anything else is refused. */
function privateDir(rel) {
  const target = rel ? at(rel) : ROOT;
  let st;
  try { st = fs.lstatSync(target); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    try { fs.mkdirSync(target, { mode: 0o700 }); } catch (mkdirError) { if (mkdirError.code !== "EEXIST") throw mkdirError; }
    st = fs.lstatSync(target);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`unsafe directory: ${rel || "data root"}`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`directory owned by another user: ${rel || "data root"}`);
  fs.chmodSync(target, 0o700);
  return target;
}

/**
 * Once, before the first start: an image before 2026-11-24 kept the data in LEGACY_ROOT. When only that one exists (a real
 * directory of this user, not a link), rename it to ROOT: the same volume, so it is one step and every file keeps its inode
 * (a version the launcher set aside stays recognised). When both exist, ROOT is used and the old one is left alone.
 * Anything unexpected is logged and the start goes on with ROOT (prepare() then creates or checks it as before).
 */
function migrateLegacyRoot() {
  if (!LEGACY_ROOT || LEGACY_ROOT === ROOT) return;
  let old;
  try { old = fs.lstatSync(LEGACY_ROOT); } catch (error) { if (error.code !== "ENOENT") log(`could not check the old data directory (${error.code})`); return; }
  if (old.isSymbolicLink() || !old.isDirectory() || !ownedByMe(old)) { log("the old data directory is not a plain directory of this user; left alone"); return; }
  try { fs.lstatSync(ROOT); log("both the old and the new data directory exist; using the new one, the old one is left alone"); return; }
  catch (error) { if (error.code !== "ENOENT") { log(`could not check the data directory (${error.code})`); return; } }
  try { fs.renameSync(LEGACY_ROOT, ROOT); } catch (error) { log(`could not move the old data directory (${error.code}); starting with a new one`); return; }
  log(`moved the data directory from ${LEGACY_ROOT} to ${ROOT}`);
}

function prepare() {
  privateDir("");
  for (const rel of ["run", "logs", "sessions", "claude-config", "home"]) privateDir(rel);
}

function imageEntry() {
  const entry = path.join(SERVER_DIR, "server.mjs");
  if (!fs.statSync(entry).isFile()) throw new Error("server package missing");
  return entry;
}

const ownedByMe = (st) => typeof process.getuid !== "function" || st.uid === process.getuid();
class Refused extends Error { constructor(reason) { super(reason); this.reason = reason; } }
/** lstat without following a link; a link, the wrong type or another owner is "unsafe", a missing piece "incomplete". */
function checked(file, type) {
  let st;
  try { st = fs.lstatSync(file); } catch (error) { throw new Refused(error.code === "ENOENT" || error.code === "ENOTDIR" ? "incomplete" : "unreadable"); }
  if (st.isSymbolicLink() || (type === "dir" ? !st.isDirectory() : !st.isFile()) || !ownedByMe(st)) throw new Refused("unsafe");
  return st;
}
/**
 * The server package the desktop deployed into the data root: `<root>/server/current`, a symbolic link owned by this user
 * whose target is a bare version name, so it can only name `<root>/server/<version>/`. That directory, its server.mjs,
 * package.json and node_modules (and every dependency package.json names) must be real files and directories owned by
 * this user; nothing on the way may be a symbolic link. Returns undefined when nothing was deployed, { reason } when
 * something is there but refused, or the package with `key` (version name, device and inode: a redeploy is another key).
 */
function dataPackage() {
  const parent = at("server"), link = path.join(parent, "current");
  try { fs.lstatSync(link); } catch (error) { return error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : { reason: "unreadable" }; }
  try {
    checked(parent, "dir");
    const st = fs.lstatSync(link);
    if (!st.isSymbolicLink() || !ownedByMe(st)) throw new Refused("unsafe");
    const version = fs.readlinkSync(link);
    if (!VERSION_NAME.test(version)) throw new Refused("unsafe");
    const dir = path.join(parent, version);
    const dirSt = checked(dir, "dir");
    const entry = path.join(dir, "server.mjs");
    checked(entry, "file"); checked(path.join(dir, "package.json"), "file"); checked(path.join(dir, "node_modules"), "dir");
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch { throw new Refused("incomplete"); }
    for (const name of Object.keys(pkg?.dependencies ?? {})) {
      if (!DEPENDENCY_NAME.test(name)) throw new Refused("unsafe");
      const parts = name.split("/");
      if (parts.length === 2) checked(path.join(dir, "node_modules", parts[0]), "dir");
      checked(path.join(dir, "node_modules", name), "dir");
      checked(path.join(dir, "node_modules", name, "package.json"), "file");
    }
    return { version, entry, key: `${version}:${dirSt.dev}:${dirSt.ino}` };
  } catch (error) {
    if (error instanceof Refused) return { reason: error.reason };
    return { reason: "unreadable" };
  }
}

/**
 * run/launcher.json: which package runs and what was set aside, for the desktop (it does not deploy a version again that
 * the launcher refused) and for people looking at the data root. Fixed fields only: no token, no configuration.
 */
function writeState(state) {
  const file = at("run/launcher.json"), temp = at(`run/launcher.json.tmp-${crypto.randomBytes(8).toString("hex")}`);
  try {
    fs.writeFileSync(temp, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } catch { try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ } }
}
/** A package set aside for exiting quickly, remembered across container rebuilds (the data root survives them). */
function rememberedBadKey() {
  try {
    const file = at("run/launcher.json"), st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    return state?.rejected?.reason === "quick_exits" && typeof state.rejected.key === "string" ? state.rejected.key : undefined;
  } catch { return undefined; }
}

/** The server token: created once (written in full to a private temp file, then linked into place), never printed. */
function ensureToken() {
  const file = at("token");
  let st;
  try { st = fs.lstatSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error("token is not a regular file");
  let value = st ? fs.readFileSync(file, "utf8").trim() : "";
  if (!value) {
    // An empty file (a full disk at creation) is no token any server could have used: replace it.
    const temp = at(`token.tmp-${crypto.randomBytes(8).toString("hex")}`);
    try {
      fs.writeFileSync(temp, crypto.randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
      if (st) fs.renameSync(temp, file);
      else try { fs.linkSync(temp, file); } catch (error) { if (error.code !== "EEXIST") throw error; }
    } finally { fs.rmSync(temp, { force: true }); }
    value = fs.readFileSync(file, "utf8").trim();
    log("created a new server token");
  }
  fs.chmodSync(file, 0o600);
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("token file has an invalid format");
  return value;
}

/** The keys the desktop writes to server.env that the server may get; anything else in the file is ignored. */
const CONFIG_KEYS = {
  HEYCLAUDE_AUTH_MODE: (value) => value === "api-key" || value === "claude-login",
  ANTHROPIC_BASE_URL: (value) => {
    try { const url = new URL(value); return /^https?:$/.test(url.protocol) && !url.username && !url.password && !/[\r\n\x00]/.test(value); }
    catch { return false; }
  },
  HEYCLAUDE_STRIP_BETAS: (value) => value === "1",
  HEYCLAUDE_NATIVE_AUTO: (value) => value === "0" || value === "1",
  HEYCLAUDE_CONFIG_HASH: (value) => /^[a-f0-9]{64}$/.test(value),
};
function readConfig() {
  const config = {};
  const file = at("server.env");
  let text;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) log("server.env is not a regular file; ignored");
    else text = fs.readFileSync(file, "utf8");
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (text !== undefined) {
    let parsed;
    try { parsed = parseEnv(text); } catch { parsed = {}; log("server.env could not be parsed; defaults used"); }
    if (parsed.HEYCLAUDE_EGRESS !== undefined && parsed.HEYCLAUDE_EGRESS !== "direct") log("server.env asks for another egress; ignored (direct only)");
    for (const [key, valid] of Object.entries(CONFIG_KEYS)) {
      if (parsed[key] === undefined) continue;
      if (valid(parsed[key])) config[key] = parsed[key];
      else log(`server.env has an invalid ${key}; ignored`);
    }
  }
  // Until a desktop client writes its configuration: the server's Claude login (the desktop's default).
  config.HEYCLAUDE_AUTH_MODE ??= "claude-login";
  return config;
}

function appendServerLog(chunk) {
  try {
    const logs = at("logs"), dest = path.join(logs, "server.log");
    const dir = fs.lstatSync(logs);
    if (dir.isSymbolicLink() || !dir.isDirectory()) return;
    for (const name of ["server.log", "server.log.1", "server.log.2", "server.log.3"]) {
      try { const st = fs.lstatSync(path.join(logs, name)); if (st.isSymbolicLink() || !st.isFile()) return; } catch (error) { if (error.code !== "ENOENT") return; }
    }
    if (fs.existsSync(dest) && fs.statSync(dest).size + chunk.length > LOG_MAX_BYTES) {
      fs.rmSync(path.join(logs, "server.log.3"), { force: true });
      for (let i = 2; i >= 0; i--) {
        const from = path.join(logs, i ? `server.log.${i}` : "server.log");
        if (fs.existsSync(from)) fs.renameSync(from, path.join(logs, `server.log.${i + 1}`));
      }
    }
    fs.appendFileSync(dest, chunk, { mode: 0o600 });
  } catch { /* A full disk must not stop the server. */ }
}

let child;
let stopping = false;
let wake;

let spawned = false;
function runServer(entry, token, config) {
  spawned = false;
  const home = at("home");
  const env = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", HOME: home,
    XDG_CACHE_HOME: path.join(home, ".cache"), XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    ...config,
    HEYCLAUDE_MANAGED: "1", HEYCLAUDE_IN_CONTAINER: "1", HEYCLAUDE_EGRESS: "direct",
    HEYCLAUDE_SOCKET: SOCKET, HEYCLAUDE_RUN_FILE: at("run/server.json"), HEYCLAUDE_DATA_DIR: at("sessions"),
    HEYCLAUDE_EVENT_LOG: at("logs/server-events.log"), CLAUDE_CONFIG_DIR: at("claude-config"), HEYCLAUDE_TOKEN: token,
  };
  // Kept for offline tests of the image (the server forwards it to the CLI); never set in the image itself.
  if (process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  return new Promise((resolve) => {
    child = spawn(process.execPath, [entry], { env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    child.on("spawn", () => { spawned = true; });
    child.stdout.on("data", appendServerLog);
    child.stderr.on("data", appendServerLog);
    child.on("error", () => { child = undefined; resolve("spawn_failed"); });
    child.on("exit", (code, signal) => { child = undefined; resolve(code ?? signal ?? "unknown"); });
  });
}

function stop() {
  if (stopping) return;
  stopping = true;
  wake?.();
  if (!child) process.exit(0);
  const current = child;
  current.kill("SIGTERM");
  setTimeout(() => { current.kill("SIGKILL"); process.exit(0); }, STOP_GRACE_MS).unref();
}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, stop);
// The launcher must outlive anything that goes wrong with the server (see the top of this file).
process.on("uncaughtException", (error) => { log(`unexpected launcher error (${error?.code ?? error?.name ?? "error"})`); });

let delay = MIN_DELAY_MS;
/** The data-directory package set aside after QUICK_EXIT_LIMIT quick exits, and the run of quick exits so far. */
let badKey;
let quickKey, quickExits = 0;
let rejectedState = null;
migrateLegacyRoot();
while (!stopping) {
  const started = Date.now();
  let result, using;
  spawned = false;
  try {
    prepare();
    badKey ??= rememberedBadKey();
    const found = dataPackage();
    if (found?.key && found.key !== badKey) {
      using = found;
      rejectedState = null;
    } else if (found?.key) {
      log("the data directory's server package exited quickly 3 times in a row; using the image's server until the desktop deploys another version");
      rejectedState = { current: found.version, key: found.key, reason: "quick_exits" };
    } else if (found) {
      log(`the data directory's server package failed the safety check (${found.reason}); using the image's server`);
      rejectedState = { current: null, reason: found.reason };
    } else rejectedState = null;
    const entry = using ? using.entry : imageEntry();
    writeState({ using: using ? "data" : "image", version: using ? using.version : null, rejected: rejectedState, at: new Date().toISOString() });
    const token = ensureToken();
    const config = readConfig();
    log(`starting the server from ${using ? `the data directory (${using.version})` : "the image"} (auth ${config.HEYCLAUDE_AUTH_MODE}${config.HEYCLAUDE_CONFIG_HASH ? `, config ${config.HEYCLAUDE_CONFIG_HASH.slice(0, 12)}` : ", no desktop config yet"})`);
    result = await runServer(entry, token, config);
  } catch (error) {
    result = `not_started: ${String(error?.message ?? error).replace(/[^\x20-\x7e]/g, "?").slice(0, 200)}`;
  }
  if (stopping) break;
  const ran = Date.now() - started;
  if (ran >= STABLE_MS || (result === 0 && ran >= CLEAN_EXIT_MS)) delay = MIN_DELAY_MS;
  // Only a data-directory server that really started counts; a clean exit (/shutdown) never does.
  if (using && spawned) {
    if (ran < QUICK_EXIT_MS && result !== 0) {
      quickExits = quickKey === using.key ? quickExits + 1 : 1;
      quickKey = using.key;
    } else { quickExits = 0; quickKey = undefined; }
    if (quickExits >= QUICK_EXIT_LIMIT) {
      badKey = using.key; quickExits = 0; quickKey = undefined;
      rejectedState = { current: using.version, key: using.key, reason: "quick_exits" };
      writeState({ using: "image", version: null, rejected: rejectedState, at: new Date().toISOString() });
      log("the data directory's server package exited quickly 3 times in a row; falling back to the image's server");
      delay = MIN_DELAY_MS;
    }
  }
  log(`server exited (${result}) after ${Math.round(ran / 1000)} s; starting again in ${delay / 1000} s`);
  // Not unref'd: this timer is what keeps the launcher alive between two servers.
  await new Promise((resolve) => { wake = resolve; setTimeout(resolve, delay); });
  wake = undefined;
  delay = Math.min(delay * 2, MAX_DELAY_MS);
}
// Stopping: wait for the server to exit (stop() force-exits after STOP_GRACE_MS).
if (child) await new Promise((resolve) => child.once("exit", resolve));
process.exit(0);
