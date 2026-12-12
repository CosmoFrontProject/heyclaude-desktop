// Windows portable packages have a fixed executable and no Info.plist or Authenticode signature.
import { execFile } from "node:child_process";
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { UpdateError, VERSION_RE } from "./manifest";
import type { BundleInfo } from "./bundle";

const exec = promisify(execFile);
export const WINDOWS_BUNDLE_ID = "com.aipipedream.heyclaude";
export const WINDOWS_EXE = "heyClaude.exe";
const candidateRoot = process.env.SystemRoot ?? "";
const systemRoot = /^[a-z]:\\/i.test(candidateRoot) ? candidateRoot : "C:\\Windows";
const system32 = path.win32.join(systemRoot, "System32");
export const powershell = path.win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
export const tarExe = path.win32.join(system32, "tar.exe");

export function readWindowsInfo(app: string): BundleInfo {
  const file = path.join(app, "resources/heyclaude-build.json");
  const metadata = lstatSync(file);
  if (!lstatSync(app).isDirectory() || !lstatSync(path.join(app, "resources")).isDirectory() ||
      !lstatSync(path.join(app, WINDOWS_EXE)).isFile() || !metadata.isFile() || metadata.size > 4096) throw new Error("incomplete portable app");
  const info = JSON.parse(readFileSync(file, "utf8"));
  if (typeof info?.bundleId !== "string" || !Number.isSafeInteger(info.release) || info.release < 0 || info.release > 9999999999 ||
      typeof info.version !== "string" || !VERSION_RE.test(info.version)) throw new Error("invalid Windows build information");
  return { bundleId: info.bundleId, release: info.release, version: info.version, executable: WINDOWS_EXE };
}

function inside(file: string, root: string) {
  const rel = path.win32.relative(root, file);
  return rel === "" || (rel !== ".." && !rel.startsWith("..\\") && !path.win32.isAbsolute(rel));
}

function writableDirectory(dir: string) {
  // access(W_OK) on Windows does not check ACLs. Exercise creation and removal in both directories.
  rmdirSync(mkdtempSync(path.join(dir, ".heyclaude-probe-")));
}

export function windowsPlacement(app: string, dataDir?: string, env = process.env, probe = writableDirectory): string | undefined {
  const protectedDirs = [env.ProgramFiles, env["ProgramFiles(x86)"], env["ProgramFiles(Arm)"], env.ProgramW6432, env.SystemRoot];
  const tempDirs = [env.TEMP, env.TMP, env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Temp")];
  let actual = app;
  if (process.platform === "win32") {
    try { actual = realpathSync.native(app); } catch { return "无法访问便携版目录。"; }
    tempDirs.push(os.tmpdir());
    if (path.win32.normalize(app).toLowerCase() !== actual.toLowerCase()) return "便携版目录经过链接或联接点，请移到普通文件夹。";
  }
  if (/^(?:[a-z]:)?[\\/](?:Program Files(?: \((?:x86|arm)\))?|Windows)(?:[\\/]|$)/i.test(actual) ||
      protectedDirs.some(dir => dir && inside(actual, dir))) return "便携版位于系统保护目录，请移到自己的可写文件夹。";
  if (tempDirs.some(dir => dir && inside(actual, dir))) return "应用位于临时解压目录，请将整个便携包解压到自己的文件夹后再打开。";
  if (path.win32.dirname(actual) === actual || (dataDir && inside(dataDir, actual))) return "请把便携版放在独立的应用文件夹中，数据目录须在其外。";
  try { probe(app); } catch { return "便携版目录不可写，请移到自己的可写文件夹。"; }
  try { probe(path.win32.dirname(app)); } catch { return "便携版的上级目录不可写，无法在旁边暂存新包和备份当前版本。"; }
  return undefined;
}

const invalidArchive = () => new UpdateError("selfcheck", "unexpected or unsafe Windows archive entry");

function checkName(name: string, root: string) {
  const parts = name.replace(/\/$/, "").split("/");
  if (parts[0] !== root || parts.some(part => part.length === 0 || /[<>:"|?*\\\x00-\x1f\x7f]/.test(part) || /~[0-9]/.test(part) || /[ .]$/.test(part) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part))) throw invalidArchive();
}

// Reject reparse points of every type, before descending into a directory. lstat alone on Windows
// distinguishes symlinks and junctions but does not expose FILE_ATTRIBUTE_REPARSE_POINT for every tag.
const inspectTree = `
$ErrorActionPreference = 'Stop'
function Inspect([string]$p) {
  $attributes = [IO.File]::GetAttributes($p)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'reparse point in archive' }
  if ($attributes -band [IO.FileAttributes]::Directory) {
    foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($p)) { Inspect $child }
  }
}
Inspect $env:HEYCLAUDE_INSPECT_DIR
`;

function inspectPosix(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) inspectPosix(path.join(dir, entry.name));
    else if (!entry.isFile()) throw invalidArchive();
  }
}

export async function unpackWindows(zip: string, staging: string, platform: string, tar = tarExe): Promise<string> {
  // bsdtar auto-detects many archive formats. The release packager emits ordinary ZIP local headers.
  const signature = Buffer.alloc(4);
  const fd = openSync(zip, "r");
  try {
    if (readSync(fd, signature, 0, 4, 0) !== 4 || signature.readUInt32LE() !== 0x04034b50) throw invalidArchive();
  } finally { closeSync(fd); }
  const root = "heyClaude-" + platform.replace("/", "-");
  // bsdtar prints non-ASCII names escaped (\NNN) outside a UTF-8 locale, which the name check would refuse.
  const options = { windowsHide: true, timeout: 300_000, maxBuffer: 4 << 20, encoding: "utf8" as const, env: { ...process.env, LC_ALL: "en_US.UTF-8" } };
  // Inspect with the very same archive reader that will extract. Only ordinary files/directories from
  // the release packager are expected. Reject links and Windows path aliases *before* writing anything.
  const lines = (output: string) => output.replace(/\r?\n$/, "").split(/\r?\n/);
  const names = lines((await exec(tar, ["-tf", zip], options)).stdout);
  const details = lines((await exec(tar, ["-tvf", zip], options)).stdout);
  if (names.length !== details.length || details.some(line => !/^[-d]/.test(line))) throw invalidArchive();
  const seen = new Set<string>();
  for (const name of names) {
    checkName(name, root);
    const key = name.replace(/\/$/, "").toLowerCase();
    if (seen.has(key)) throw invalidArchive();
    seen.add(key);
  }
  await exec(tar, ["-xf", zip, "-C", staging], options);
  if (process.platform === "win32") {
    await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", inspectTree],
      { ...options, env: { ...process.env, HEYCLAUDE_INSPECT_DIR: staging } });
  } else inspectPosix(staging);
  const entries = readdirSync(staging);
  const staged = path.join(staging, root);
  if (entries.length !== 1 || entries[0] !== root || !lstatSync(staged).isDirectory() ||
      !lstatSync(path.join(staged, WINDOWS_EXE), { throwIfNoEntry: false })?.isFile()) throw invalidArchive();
  return staged;
}

export function windowsCheckEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SystemRoot: systemRoot, PATH: system32, TEMP: os.tmpdir(), TMP: os.tmpdir() };
  for (const key of ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemDrive"]) if (process.env[key]) env[key] = process.env[key];
  return env;
}
