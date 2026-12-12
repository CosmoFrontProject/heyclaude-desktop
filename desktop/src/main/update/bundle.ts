// Issue #15: the app bundle on disk. A downloaded release is unpacked next to the running app (same directory, so the
// final step is a rename on one file system), checked, and only put in place when the app quits: Electron starts its
// helper processes (renderer, GPU, ...) from paths inside the .app while it runs, so replacing the bundle under a running
// app would give it helpers of another version.
//
// Next to /path/heyClaude.app (all hidden, removed or reused by the updater):
//   .heyClaude.app.prev           temporary backup until the next normal start
//   .heyClaude.app.update-<hex>/  a staged release (heyClaude.app inside), waiting for the app to quit
//   .heyClaude.app.old-<hex>      an older .prev replaced at quit, deleted at the next start
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSelfCheck, SELF_CHECK_FLAG, type SelfCheckResult } from "./build-info";
import { readWindowsInfo, unpackWindows, windowsCheckEnvironment, WINDOWS_EXE } from "./windows-bundle";
import { PLATFORM, UpdateError, VERSION_RE } from "./manifest";

export interface BundleInfo { bundleId: string; executable: string; release: number; version: string }

const hex = () => randomBytes(6).toString("hex");

/** The .app that contains this executable (…/X.app/Contents/MacOS/<exe>), or undefined outside a bundle. */
export function bundleOf(execPath: string, platform = PLATFORM): string | undefined {
  if (platform.startsWith("win32/")) {
    return path.win32.basename(execPath).toLowerCase() === WINDOWS_EXE.toLowerCase() ? path.win32.dirname(execPath) : undefined;
  }
  const macos = path.dirname(execPath), contents = path.dirname(macos), app = path.dirname(contents);
  return path.basename(macos) === "MacOS" && path.basename(contents) === "Contents" && app.endsWith(".app") ? app : undefined;
}

/** Why this bundle cannot be replaced in place, if it cannot. */
export function placementProblem(app: string): string | undefined {
  if (app.includes("/AppTranslocation/")) return "应用正从系统的临时只读位置运行（App Translocation），不能替换；请先把 heyClaude 移到“应用程序”文件夹再打开。";
  if (app.startsWith("/Volumes/")) return "应用在外接或映像磁盘上运行，请先把 heyClaude 拷到“应用程序”文件夹。";
  return undefined;
}

export function sidePaths(app: string) {
  const dir = path.dirname(app), base = path.basename(app);
  const side = (suffix: string) => path.join(dir, `.${base}.${suffix}`);
  return { dir, base, prev: side("prev"), legacyBackup: side("rolled-back"), staging: () => side(`update-${hex()}`), old: () => side(`old-${hex()}`),
    stagingRe: new RegExp(`^\\.${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.update-[0-9a-f]{12}$`),
    oldRe: new RegExp(`^\\.${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.old-[0-9a-f]{12}$`) };
}

/** dev:inode of the bundle directory: tells whether someone put another app at the same path since startup. */
export function bundleIdentity(app: string): string {
  const st = statSync(app);
  return `${st.dev}:${st.ino}`;
}

/** Info.plist of a bundle, read without running anything in it. */
export function readBundleInfo(app: string, platform = PLATFORM): BundleInfo {
  if (platform.startsWith("win32/")) return readWindowsInfo(app);
  const out = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", path.join(app, "Contents/Info.plist")], { encoding: "utf8", timeout: 10_000, maxBuffer: 1 << 20 });
  const p = JSON.parse(out) as Record<string, unknown>;
  const release = typeof p.HeyClaudeRelease === "string" && /^\d{1,10}$/.test(p.HeyClaudeRelease) ? Number(p.HeyClaudeRelease) : 0;
  const version = typeof p.HeyClaudeReleaseVersion === "string" && VERSION_RE.test(p.HeyClaudeReleaseVersion) ? p.HeyClaudeReleaseVersion : "dev";
  if (typeof p.CFBundleIdentifier !== "string" || typeof p.CFBundleExecutable !== "string" || !/^[A-Za-z0-9._ -]{1,64}$/.test(p.CFBundleExecutable)) throw new Error("not an app bundle");
  return { bundleId: p.CFBundleIdentifier, executable: p.CFBundleExecutable, release, version };
}

export const readBundleInfoOrUndefined = (app: string, platform = PLATFORM): BundleInfo | undefined => {
  try { return existsSync(app) ? readBundleInfo(app, platform) : undefined; } catch { return undefined; }
};

function run(file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 10, encoding: "utf8", ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${path.basename(file)}: ${(stderr || error.message).split("\n")[0].slice(0, 200)}`));
      else resolve(stdout);
    });
  });
}

/**
 * Issue #72 G: whether a staging directory can be made next to the app, tried before anything is downloaded (a
 * folder the user cannot write would otherwise cost a full download on every check). Leaves nothing behind.
 */
export function probeBesideApp(app: string): void {
  const dir = sidePaths(app).staging();
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { throw new UpdateError("install", `cannot write next to the app: ${(error as NodeJS.ErrnoException).code ?? "error"}`); }
  try { rmdirSync(dir); } catch {}
}

/**
 * Unpack a verified zip (made by `ditto -c -k --keepParent heyClaude.app`) into a new staging directory next to the
 * app and check it holds one app with the running app's bundle ID and the manifest's release and label. Returns the
 * staged app's path; nothing is left behind on failure.
 */
export async function stageZip(zip: string, app: string, expect: { bundleId: string; release: number; version: string }, platform = PLATFORM, tar?: string): Promise<string> {
  const side = sidePaths(app);
  const staging = side.staging();
  try { mkdirSync(staging, { mode: 0o700 }); }
  catch (error) { throw new UpdateError("install", `cannot write next to the app: ${(error as NodeJS.ErrnoException).code ?? "error"}`); }
  try {
    let staged: string;
    const windows = platform.startsWith("win32/");
    try {
      if (windows) staged = await unpackWindows(zip, staging, platform, tar);
      else {
        await run("/usr/bin/ditto", ["-x", "-k", "--noqtn", zip, staging], 5 * 60_000);
        const entries = readdirSync(staging);
        if (entries.length !== 1 || !entries[0].endsWith(".app") || !lstatSync(path.join(staging, entries[0])).isDirectory()) {
          throw new UpdateError("selfcheck", "the archive does not hold exactly one .app");
        }
        staged = path.join(staging, entries[0]);
      }
    } catch (error) {
      if (error instanceof UpdateError) throw error;
      throw new UpdateError("install", `unpacking: ${(error as Error).message}`);
    }
    let info: BundleInfo;
    try { info = readBundleInfo(staged, platform); } catch { throw new UpdateError("selfcheck", "the new app has no readable build information"); }
    if (info.bundleId !== expect.bundleId) throw new UpdateError("selfcheck", `the new app is ${info.bundleId}, not ${expect.bundleId}`);
    if (info.release !== expect.release || info.version !== expect.version) {
      throw new UpdateError("selfcheck", `the new app says release ${info.release} ${info.version}, the manifest ${expect.release} ${expect.version}`);
    }
    return staged;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** codesign's own check of the staged bundle (seal intact, nested code signed); ad-hoc signatures pass too. */
export async function verifyCodeSignature(app: string): Promise<void> {
  try { await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--", app], 120_000); }
  catch (error) { throw new UpdateError("selfcheck", `code signature: ${(error as Error).message}`); }
}

/**
 * Run the staged app's own self-check (index.ts handles SELF_CHECK_FLAG before anything else: no window, no single
 * instance lock, a temporary data folder) with a fixed environment and a time limit.
 */
export async function execSelfCheck(app: string, timeoutMs = 30_000, platform = PLATFORM): Promise<SelfCheckResult> {
  const info = readBundleInfo(app, platform);
  const windows = platform.startsWith("win32/");
  const env = windows ? windowsCheckEnvironment() : { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: "C" };
  const out = await run(path.join(app, windows ? "" : "Contents/MacOS", info.executable), [SELF_CHECK_FLAG], timeoutMs, env);
  const line = out.split(/\r?\n/).filter((l) => l.startsWith("release="));
  if (line.length !== 1) throw new Error(`unexpected self-check output (${Buffer.byteLength(out)} bytes)`);
  return parseSelfCheck(line[0]);
}

/**
 * At quit: the staged app goes in place, the replaced one becomes .prev (an older .prev is renamed away and deleted at
 * the next start). Every step is a rename in one directory; a failure undoes the earlier ones. Between the two final
 * renames there is a moment without an app at the path: if the machine dies exactly then, `.heyClaude.app.prev` is the
 * old app (docs/details.md「自动更新」).
 */
export function swapInStaged(app: string, staged: string): void {
  const side = sidePaths(app);
  const old = existsSync(side.prev) ? side.old() : undefined;
  if (old) renameSync(side.prev, old);
  try { renameSync(app, side.prev); }
  catch (error) { if (old) renameSync(old, side.prev); throw error; }
  try { renameSync(staged, app); }
  catch (error) { renameSync(side.prev, app); if (old) renameSync(old, side.prev); throw error; }
  try { rmdirSync(path.dirname(staged)); } catch {}
}

/** Clean up staging and temporary backups from this installation. */
export function cleanupBesideApp(app: string, keep?: string): string[] {
  const side = sidePaths(app);
  const removed: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(side.dir); } catch { return removed; }
  for (const name of names) {
    const full = path.join(side.dir, name);
    if (keep && (full === keep || keep.startsWith(full + path.sep))) continue;
    if (full !== side.prev && full !== side.legacyBackup && !side.stagingRe.test(name) && !side.oldRe.test(name)) continue;
    try { if (lstatSync(full).isSymbolicLink()) continue; rmSync(full, { recursive: true, force: true }); removed.push(name); } catch {}
  }
  return removed;
}

/** State files can outlive an installation or point at a different portable copy. */
export function isStagedBeside(app: string | undefined, staged: string, platform: string): boolean {
  if (!app) return false;
  const side = sidePaths(app), parent = path.dirname(staged);
  const base = path.basename(staged);
  return path.dirname(parent) === side.dir && side.stagingRe.test(path.basename(parent)) &&
    (platform.startsWith("win32/") ? base === "heyClaude-" + platform.replace("/", "-") : base.endsWith(".app"));
}

export function rmStaged(staged: string, app: string | undefined, platform: string): void {
  if (!isStagedBeside(app, staged, platform)) return;
  try { rmSync(path.dirname(staged), { recursive: true, force: true }); } catch {}
}
