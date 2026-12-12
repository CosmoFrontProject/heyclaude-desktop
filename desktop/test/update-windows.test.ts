// Offline portable update flow. On macOS (and Linux with bsdtar) exercise the actual zip reader.
// Linux systems without bsdtar use a zipfile test double for its list/extract commands.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { writeWindowsBuildInfo } from "../scripts/package-app.mjs";
import { bundleOf, readBundleInfo, sidePaths, stageZip } from "../src/main/update/bundle";
import { UpdateController, type ControllerOptions } from "../src/main/update/controller";
import { PLATFORM, supportedPlatform } from "../src/main/update/manifest";
import { tarExe, windowsPlacement, WINDOWS_BUNDLE_ID } from "../src/main/update/windows-bundle";
import { jobDirectory, receiveWindowsSwap, startWindowsSwap, swapScript, type SwapJob } from "../src/main/update/windows-swap";
import { envelope, makeKey, manifest } from "./fixtures/update-fixtures";

const platform = "win32/arm64", rootName = "heyClaude-win32-arm64";
const key = makeKey();
const url = "https://offline.invalid/releases/";
const info = { bundleId: WINDOWS_BUNDLE_ID, release: 2, version: "v2" };
const bsdtar = ["bsdtar", "tar"].find(name => spawnSync(name, ["--version"], { encoding: "utf8" }).stdout?.includes("bsdtar"));
let tar: string;
let root: string, app: string, dataDir: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "hc-win-swap-"));
  tar = bsdtar ?? path.join(root, "tar-double");
  if (!bsdtar) {
    writeFileSync(tar, `#!/usr/bin/env python3
import os,stat,sys,zipfile
with zipfile.ZipFile(sys.argv[2]) as z:
 for item in z.infolist():
  mode=item.external_attr >> 16
  if sys.argv[1]=='-tf': print(item.filename)
  elif sys.argv[1]=='-tvf': print(stat.filemode(mode),item.filename)
  else: os.chmod(z.extract(item,sys.argv[4]),mode & 0o777)
`);
    chmodSync(tar, 0o755);
  }
  app = path.join(root, "便携 [A] O'Brien & $test");
  mkdirSync(app);
  dataDir = path.join(root, "数据 [test]", "update");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Entry = [name: string, contents: string, type?: "link"];
function archive(entries: Entry[]) {
  const file = path.join(root, "release.zip");
  // Build malformed names verbatim in the archive, without creating such paths in the test directory.
  execFileSync("python3", ["-c", `
import json,sys,zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
 for name,data,*kind in json.load(sys.stdin):
  i=zipfile.ZipInfo(name)
  i.create_system=3
  i.external_attr=(0o120777 if kind else 0o100755)<<16
  z.writestr(i,data)
`, file], { input: JSON.stringify(entries) });
  return file;
}

function entries(prefix = rootName, metadata = info): Entry[] {
  const line = `release=2 version=v2 source=yes url=${url} keys=${key.fingerprint}`;
  return [[prefix + "/heyClaude.exe", `#!/bin/sh\n[ "$1" = "--heyclaude-update-self-check" ] || exit 1\nprintf '%s\\r\\n' '${line}'\n`],
    [prefix + "/resources/heyclaude-build.json", JSON.stringify(metadata)]];
}

function writeInfo(dir: string, release: number) {
  mkdirSync(path.join(dir, "resources"), { recursive: true });
  writeFileSync(path.join(dir, "heyClaude.exe"), "previous");
  writeWindowsBuildInfo(dir, { release, version: "v" + release });
}

function fixture(override: Partial<ControllerOptions> = {}) {
  const target = override.platform ?? platform;
  const bytes = readFileSync(archive(entries("heyClaude-" + target.replace("/", "-"))));
  const f = { name: "heyClaude-2-" + target.replace("/", "-") + ".zip", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const m = manifest({ release: 2, version: "v2", files: { [target]: f } });
  const calls: string[] = [];
  let job: SwapJob, jobDir: string;
  const controller = (running = 1) => new UpdateController({
    app, dataDir, packaged: true, allowed: true, platform, build: { release: running, version: "v" + running, keys: key.blob, url },
    updater: { tar, verifySignature: async () => assert.fail("portable package should not call codesign") },
    fetcher: { async get(request) {
      calls.push(request.pathname);
      const body = request.pathname.endsWith("/release.json") ? envelope(m, key.privateKey) : bytes;
      return { status: 200, body: (async function* () { yield body; })(), close() {} };
    } },
    startWindowsSwap(dir, request) { job = request; jobDir = dir; mkdirSync(dir); return process.pid; }, ...override,
  });
  return { controller, calls, m, receipt(ok: boolean, reason = "") { writeFileSync(path.join(jobDir, "result.json"), JSON.stringify({ ok, reason })); },
    get job() { return job; } };
}

test("portable platforms, executable paths and protected placements", () => {
  assert.equal(PLATFORM, process.platform + "/" + process.arch);
  for (const p of [platform, "win32/x64", "darwin/arm64"]) assert.ok(supportedPlatform(p));
  for (const p of ["win32/ia32", "linux/x64", "darwin/x64"]) assert.equal(supportedPlatform(p), false);
  assert.equal(bundleOf("D:\\应用\\heyClaude.exe", platform), "D:\\应用");
  assert.equal(bundleOf("D:\\应用\\other.exe", platform), undefined);
  const env = { TEMP: "D:\\临时", ProgramFiles: "D:\\保护", LOCALAPPDATA: "D:\\数据" };
  const placement = (dir: string) => windowsPlacement(dir, undefined, env, () => {});
  for (const dir of ["C:\\Program Files\\app", "c:\\program files (x86)\\app", "D:\\保护\\app", "C:\\Windows\\app"]) assert.match(placement(dir)!, /系统保护/);
  for (const dir of ["d:\\临时\\zip\\app", "D:\\数据\\Temp\\app"]) assert.match(placement(dir)!, /临时解压/);
  assert.equal(placement("D:\\临时应用\\便携"), undefined);
  assert.match(windowsPlacement(app, path.join(app, "data"), {})!, /独立/);
  for (const [bad, reason] of [[app, /便携版目录不可写/], [path.dirname(app), /上级目录不可写/]] as const) {
    assert.match(windowsPlacement(app, undefined, {}, dir => { if (dir === bad) throw Error("access denied"); })!, reason);
  }
  assert.match(tarExe, /^[A-Z]:\\.+\\System32\\tar\.exe$/i);
});

test("portable metadata and actual archive extraction reject mismatched releases and unsafe entries", async () => {
  const stage = (items: Entry[]) => stageZip(archive(items), app, info, platform, tar);
  const staged = await stage([...entries(), [rootName + "/resources/说明 O'Brien [1].txt", "ok"]]);
  assert.deepEqual(readBundleInfo(staged, platform), { ...info, executable: "heyClaude.exe" });
  rmSync(path.dirname(staged), { recursive: true });
  for (const bad of [
    entries("wrapper/" + rootName), entries(rootName + "/nested"), entries("heyClaude-win32-x64"),
    entries(rootName, { ...info, version: "v1" }), entries(rootName, { ...info, release: 1 }),
    entries(rootName, { ...info, bundleId: "other" }), [...entries(), ["extra", "x"]],
    ...["../outside", rootName + "/../outside", "/absolute", "C:/absolute", rootName + "/x:stream", rootName + "/NUL.txt"].map(name => [...entries(), [name, "x"]]),
    [...entries(), [rootName + "/link", "../outside", "link"]],
  ]) {
    await assert.rejects(stage(bad as Entry[]));
    assert.equal(readdirSync(root).some(name => sidePaths(app).stagingRe.test(name)), false);
    assert.equal(existsSync(path.join(root, "outside")), false);
  }
});

test("Windows fetches only its architecture and refuses missing platform, hash, rollout and expiry", async () => {
  const f = fixture({ platform: "win32/x64" });
  const x64 = f.m.files["win32/x64"];
  f.m.files = { [platform]: x64 };
  const x64Controller = f.controller();
  assert.equal((await x64Controller.check(true)).lastCheck?.result, "platform");
  assert.equal(f.calls.length, 1);
  f.m.files["win32/x64"] = x64;
  assert.equal((await x64Controller.check(true)).lastCheck?.result, "staged");
  x64Controller.cancelPending();
  const g = fixture();
  const c = g.controller();
  g.m.files[platform].sha256 = "0".repeat(64);
  assert.equal((await c.check(true)).lastCheck?.result, "hash");
  g.m.rollout = ["hc-0000000000"];
  assert.equal((await c.check(true)).lastCheck?.result, "rollout");
  g.m.expires = new Date(Date.now() - 1000).toISOString();
  assert.equal((await c.check(true)).lastCheck?.result, "expired");
  assert.equal(c.status().pending, undefined);
});

test("a changed offer for the same release supersedes its verified staging", async () => {
  const f = fixture();
  const c = f.controller();
  assert.equal((await c.check(true)).pending?.release, 2);
  const old = c.debugState.pending;
  assert.ok(old?.kind === "update");
  assert.equal((await c.check(true)).pending?.release, 2);
  assert.equal(f.calls.filter(name => name.endsWith(".zip")).length, 1);
  f.m.files[platform].sha256 = "0".repeat(64);
  assert.equal((await c.check(true)).lastCheck?.result, "hash");
  assert.equal(c.status().pending, undefined);
  assert.equal(existsSync(old.staged), false);
  c.applyAtQuit();
  assert.equal(f.job, undefined);
});

test("failed portable self-check cannot hand off a replacement", async () => {
  const f = fixture({ updater: { tar, async selfCheck() { return { release: 2, version: "wrong" }; } } });
  const c = f.controller();
  assert.equal((await c.check(true)).lastCheck?.result, "selfcheck");
  assert.equal(c.status().pending, undefined);
  assert.equal(readdirSync(root).some(name => sidePaths(app).stagingRe.test(name)), false);
});

test("portable update keeps its backup until the next start receives the result", async () => {
  const f = fixture();
  const c = f.controller(); // Running build without a sidecar can update normally.
  assert.equal(c.status().available, true);
  assert.equal((await c.check(true)).pending?.release, 2);
  writeInfo(app, 1);
  await c.requestRestart(true, () => false, () => assert.fail("restart cancelled"));
  await c.requestRestart(false, () => false, () => c.applyAtQuit(() => assert.fail("Windows helper owns relaunch")));
  assert.equal(f.job.restart, true);
  assert.equal(f.job.app, app);
  assert.equal(f.job.backup, sidePaths(app).prev);
  assert.equal(readBundleInfo(app, platform).release, 1);
  assert.match(f.controller().status().reason!, /替换结束/);
  assert.ok(existsSync(f.job.source));
  renameSync(app, f.job.backup);
  renameSync(f.job.source, app);
  assert.equal(readBundleInfo(f.job.backup, platform).release, 1);
  assert.match(f.controller(2).status().reason!, /替换结束/);
  assert.ok(existsSync(f.job.backup));
  f.receipt(true);
  const updated = f.controller(2);
  assert.deepEqual(updated.status().notices, ["已更新至 v2"]);
  assert.ok(existsSync(f.job.backup), "issue #72 G: kept until the window has rendered");
  updated.confirmStartup();
  assert.deepEqual(f.controller(2).status().notices, []);
  assert.equal(existsSync(f.job.backup), false);
});

test("helper failure keeps the current release, explains the error once and never records success", async () => {
  const f = fixture();
  const c = f.controller();
  await c.check(true);
  c.applyAtQuit();
  assert.equal(f.job.restart, false);
  f.receipt(false, "move");
  const after = f.controller();
  assert.match(after.status().notices.join(), /仍在用 v1.*目录改名失败/);
  assert.equal(after.debugState.installed, undefined);
  assert.deepEqual(f.controller().status().notices, []);
});

test("opening during the Windows handoff receives its result in the same window", async () => {
  const f = fixture();
  const c = f.controller();
  await c.check(true);
  c.applyAtQuit();
  const reopened = f.controller();
  try {
    reopened.start();
    assert.match(reopened.status().reason!, /等待/);
    assert.ok(existsSync(f.job.source));
    f.receipt(false, "wait");
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      function poll() {
        if (reopened.status().available) resolve();
        else if (Date.now() >= deadline) reject(new Error("receipt timeout"));
        else setTimeout(poll, 25);
      }
      poll();
    });
    assert.match(reopened.status().notices.join(), /等待原进程退出超时/);
  } finally { reopened.stop(); }
});

test("a receipt cannot announce success on the wrong running release", async () => {
  const f = fixture();
  const c = f.controller();
  await c.check(true);
  c.applyAtQuit();
  f.receipt(true); // The old build is still running from this location.
  const old = f.controller();
  assert.equal(old.debugState.installed, undefined);
  assert.match(old.status().notices.join(), /运行版本与替换目标不一致/);
  assert.deepEqual(f.controller().status().notices, []);
});

test("an expired staged update or failed helper launch keeps the current directory", async () => {
  let clock = Date.now(), starts = 0;
  const f = fixture({ now: () => clock, startWindowsSwap() { starts++; throw Error("cannot start"); } });
  const c = f.controller();
  await c.check(true);
  clock = Date.parse(f.m.expires) + 1;
  c.applyAtQuit();
  assert.equal(starts, 0);
  assert.equal(c.lastCode, "install");
  clock = Date.now();
  await c.check(true);
  c.applyAtQuit();
  assert.equal(starts, 1);
  assert.match(f.controller().status().notices.join(), /无法启动替换进程/);
  assert.ok(existsSync(app));
});

test("PowerShell launch passes paths as JSON data, with bounded wait, compensating renames and an atomic receipt", () => {
  const dir = path.join(root, "作业 O'Brien [1]");
  const job: SwapJob = { target: info, pid: 123, app, source: "D:\\测试\\A & B ' $x", backup: app + ".prev", old: app + ".old", expires: Date.now() + 60_000, restart: false };
  function launch(file: string, args: string[], opts: Parameters<typeof spawnSync>[2]) {
    assert.match(file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    assert.deepEqual(args, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(dir, "swap.ps1")]);
    assert.ok(opts?.windowsHide && !(opts as { detached?: boolean }).detached && !opts.shell, "a detached PowerShell 5.1 has no console and exits without running the script");
    assert.deepEqual(JSON.parse(opts.env!.HEYCLAUDE_SWAP_JOB!), job);
    assert.equal(opts.cwd, root);
    assert.ok(opts.timeout! > 0, "the first stage is waited for, with a limit");
    return { pid: 1234, status: 0 };
  }
  assert.equal(startWindowsSwap(dir, job, launch as unknown as typeof spawnSync), 1234);
  assert.match(swapScript, /Start-Process -FilePath .*-WindowStyle Hidden/s, "the first stage starts the real helper outside the job");
  assert.throws(() => startWindowsSwap(dir + "-failed", job, (() => ({ pid: 1, status: 1 })) as unknown as typeof spawnSync), /cannot start/);
  assert.equal(readFileSync(path.join(dir, "swap.ps1"), "utf8"), swapScript);
  assert.ok(!swapScript.includes(app) && !swapScript.includes(job.source));
  assert.match(swapScript, /Get-Process -Id \$j.pid/);
  assert.match(swapScript, /WaitForExit\(60000\)/);
  assert.match(swapScript, /Check-Expiry \$expires\s+try \{ \[IO.Directory\]::Move/);
  assert.match(swapScript, /Move-Directory \$j.source \$j.app \$j.expires/);
  assert.match(swapScript, /if \(\$installed\).*Move-Directory \$j.app \$j.source/);
  assert.match(swapScript, /if \(\$moved\).*Move-Directory \$j.backup \$j.app/);
  assert.match(swapScript, /if \(\$saved\).*Move-Directory \$j.old \$j.backup/);
  assert.match(swapScript, /Report \$false \$reason/);
  assert.match(swapScript, /\[IO.File\]::Move\(\$tmp, \$result\)/);
});

test("a swap still in progress is waited for: no receipt yet, or the helper that wrote helper.pid still runs", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-receive-"));
  try {
    const now = Date.now();
    const handoff = (id: string) => ({ id, app: "D:\\应用", pid: 1, kind: "update" as const, change: { fromRelease: 1, fromVersion: "v1", toRelease: 2, toVersion: "v2", at: now - 5_000, shown: false } });
    const state = () => ({ deviceId: "hc-test" }) as Parameters<typeof receiveWindowsSwap>[1];
    mkdirSync(jobDirectory(dir, "a"));
    assert.equal(receiveWindowsSwap(dir, state(), handoff("a"), undefined, 1, "v1", now), "busy", "the first stage's own PID no longer counts");
    writeFileSync(path.join(jobDirectory(dir, "a"), "helper.pid"), String(process.pid));
    assert.equal(receiveWindowsSwap(dir, state(), handoff("a"), undefined, 1, "v1", now), "busy", "the real helper is alive");
    writeFileSync(path.join(jobDirectory(dir, "a"), "helper.pid"), "999999");
    const failed = state();
    assert.equal(receiveWindowsSwap(dir, failed, handoff("a"), undefined, 1, "v1", now), "done");
    assert.equal(failed.lastError, "win-no-result", "a helper gone without a receipt is a failure");
    writeFileSync(path.join(jobDirectory(dir, "a"), "result.json"), JSON.stringify({ ok: true, reason: "" }));
    const ok = state();
    assert.equal(receiveWindowsSwap(dir, ok, handoff("a"), "D:\\应用", 2, "v2", now), "done");
    assert.equal(ok.installed?.toVersion, "v2");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
