// The Windows self-update on a real Windows machine, end to end (no model, no Claude service):
//   cd desktop && HC_WIN_HOST=win npx tsx test/update-windows.live.ts      (~5 minutes; Windows on Arm VM by default)
// Packages two test releases (t1, t2) for win32/<arch> with a throwaway key and a mock update source on this Mac's
// 127.0.0.1, which an SSH reverse tunnel makes the Windows machine's 127.0.0.1 too (HEYCLAUDE_UPDATE_TEST_LOOPBACK,
// test builds only). On the Windows machine it unzips t1 into %USERPROFILE%\hc-update-test, starts it with a
// temporary data folder, waits for the background check to stage t2, closes it the normal way (the window), and
// checks that the swap helper put t2 in place, kept t1 as .prev and left a result; then starts t2 once and checks
// the backup was removed and the update was recorded (the "已更新至 t2" notice). Everything under hc-update-test is removed at the end.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { packageApp } from "../scripts/package-app.mjs";
import { envelope, makeKey, manifest, mockSource } from "./fixtures/update-fixtures";

const host = process.env.HC_WIN_HOST;
if (!host) throw new Error("Set HC_WIN_HOST to the SSH alias of a disposable Windows test VM");
const arch = (process.env.HC_WIN_ARCH ?? "arm64") as "arm64" | "x64";
const root = mkdtempSync(path.join(os.tmpdir(), "hc-update-win-"));
const key = makeKey();
const source = await mockSource();
const port = Number(new URL(source.url).port);
const R1 = 2026112091, R2 = 2026112092;
const debugPort = 9339;
const releaseEnv = (release: number, version: string) => ({ ...process.env, HEYCLAUDE_RELEASE: String(release), HEYCLAUDE_RELEASE_VERSION: version,
  HEYCLAUDE_UPDATE_URL: source.url, HEYCLAUDE_UPDATE_KEYS: key.blob, HEYCLAUDE_UPDATE_TEST_LOOPBACK: "1" });
const ssh = (args: string[], input?: string) => execFileSync("ssh", ["-o", "BatchMode=yes", host, ...args], { encoding: "utf8", input, timeout: 600_000 });

// Runs on the Windows machine. Prints one JSON object per step; paths come from the user profile, not from here.
const scenario = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$base = Join-Path $env:USERPROFILE 'hc-update-test'
$apps = Join-Path $base 'apps'; $data = Join-Path $base 'data'
$app = Join-Path $apps 'heyClaude-win32-ARCH'
function Say($o) { $o | ConvertTo-Json -Compress -Depth 5 | Write-Output }
function Build($dir) { try { (Get-Content -Raw (Join-Path $dir 'resources\heyclaude-build.json')) | ConvertFrom-Json } catch { $null } }
function State() { try { (Get-Content -Raw (Join-Path $data 'update\state.json')) | ConvertFrom-Json } catch { $null } }
function Start-App([bool]$debug = $false) {
  $env:HEYCLAUDE_USER_DATA = $data; $env:HEYCLAUDE_UPDATE_TEST = '1'; $env:HEYCLAUDE_UPDATE_TEST_DELAY_MS = '300'; $env:HEYCLAUDE_TEST_SECRETS = 'memory'
  $args = @(); if ($debug) { $args = @('--remote-debugging-port=DEBUGPORT') }
  if ($args.Count) { Start-Process -FilePath (Join-Path $app 'heyClaude.exe') -WorkingDirectory $app -ArgumentList $args -PassThru }
  else { Start-Process -FilePath (Join-Path $app 'heyClaude.exe') -WorkingDirectory $app -PassThru }
}
New-Item -ItemType Directory -Force $apps, $data | Out-Null
& tar.exe -xf (Join-Path $base 't1.zip') -C $apps
Say @{ step = 'installed t1'; build = (Build $app) }
$p = Start-App $true
$deadline = (Get-Date).AddMinutes(4)
do { Start-Sleep -Seconds 2; $s = State } until (($s.pending -and $s.pending.kind -eq 'update') -or (Get-Date) -gt $deadline -or $p.HasExited)
Say @{ step = 'background check'; exited = $p.HasExited; lastResult = $s.lastResult; lastError = $s.lastError; pending = $s.pending.release; latestSeen = $s.latestSeen; staged = @(Get-ChildItem -Force $apps | ForEach-Object { [string]$_.Name }) }
if (!($s.pending)) { if (!$p.HasExited) { Stop-Process -Id $p.Id -Force }; exit 1 }
# The Mac side now closes the window from inside the page (window.close(), as a user closing it; the last window
# closing quits on Windows). An SSH session has no desktop, so WM_CLOSE from here would not reach it.
$closed = 'page'
$exited = $p.WaitForExit(180000)
$deadline = (Get-Date).AddSeconds(120)
do { Start-Sleep -Seconds 1; $result = Get-ChildItem -Force -Recurse -Filter result.json (Join-Path $data 'update') -ErrorAction SilentlyContinue | Select-Object -First 1 } until ($result -or (Get-Date) -gt $deadline)
Start-Sleep -Seconds 2
$updateFiles = @(Get-ChildItem -Force -Recurse (Join-Path $data 'update') | ForEach-Object { [string]$_.FullName.Substring($data.Length) + ' ' + [string]$_.Length })
$helpers = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | ForEach-Object { [string]$_.ProcessId + ' ' + [string]$_.CommandLine })
Say @{ step = 'swap at quit'; updateFiles = $updateFiles; helpers = $helpers; closedByWindow = $closed; exited = $exited; result = $(if ($result) { Get-Content -Raw $result.FullName | ConvertFrom-Json }); now = (Build $app); prev = (Build "$apps\.heyClaude-win32-ARCH.prev"); beside = @(Get-ChildItem -Force $apps | ForEach-Object { [string]$_.Name }) }
$p = Start-App
Start-Sleep -Seconds 12
$s = State
Say @{ step = 'next start'; running = (Build $app); prevExists = (Test-Path -LiteralPath "$apps\.heyClaude-win32-ARCH.prev"); installed = $s.installed; lastResult = $s.lastResult; lastError = $s.lastError; exited = $p.HasExited }
if (!$p.HasExited) { Stop-Process -Id $p.Id -Force }
Start-Sleep -Seconds 2
`.replaceAll("ARCH", arch).replaceAll("DEBUGPORT", String(debugPort));

let tunnel: ReturnType<typeof spawn> | undefined;
try {
  const t1 = await packageApp({ out: path.join(root, "build-t1"), platform: "win32", arch, env: releaseEnv(R1, "t1-win") });
  const t2 = await packageApp({ out: path.join(root, "build-t2"), platform: "win32", arch, env: releaseEnv(R2, "t2-win") });
  const zip = (dir: string, name: string) => { const out = path.join(root, name); execFileSync("/usr/bin/ditto", ["-c", "-k", "--norsrc", "--noextattr", "--noacl", "--keepParent", path.dirname(dir), out]); return out; };
  const t1zip = zip(t1.app, "t1.zip"), t2zip = zip(t2.app, `heyClaude-${R2}-win32-${arch}.zip`);
  const bytes = readFileSync(t2zip);
  source.serve(`files/${path.basename(t2zip)}`, bytes);
  source.serve("release.json", envelope(manifest({ release: R2, version: "t2-win",
    files: { [`win32/${arch}`]: { name: path.basename(t2zip), size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } } }), key.privateKey));
  console.log(`packaged t1 and t2 for win32/${arch} (update zip ${Math.round(bytes.length / 1048576)} MiB); mock source on ${source.url}`);

  ssh(["Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $env:USERPROFILE\\hc-update-test; New-Item -ItemType Directory $env:USERPROFILE\\hc-update-test | Out-Null"]);
  execFileSync("scp", ["-q", "-o", "BatchMode=yes", t1zip, `${host}:hc-update-test/t1.zip`], { timeout: 600_000 });
  const script = path.join(root, "scenario.ps1");
  writeFileSync(script, "﻿" + scenario);
  execFileSync("scp", ["-q", "-o", "BatchMode=yes", script, `${host}:hc-update-test/scenario.ps1`], { timeout: 60_000 });
  // The Windows machine reaches the mock source through its own 127.0.0.1.
  tunnel = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-N", "-R", `127.0.0.1:${port}:127.0.0.1:${port}`,
    "-L", `127.0.0.1:${debugPort}:127.0.0.1:${debugPort}`, host], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  // Asynchronously: the mock source lives in this process and must keep answering while the scenario runs.
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn("ssh", ["-o", "BatchMode=yes", host, "powershell -NoProfile -ExecutionPolicy Bypass -File $env:USERPROFILE\\hc-update-test\\scenario.ps1"], { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    let closing = false;
    child.stdout.on("data", (d) => {
      text += d;
      // Staged: close the window from the page, as a user would.
      if (!closing && /"step":"background check"[^\n]*"pending":\d/.test(text)) {
        closing = true;
        void (async () => {
          const browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
          const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools:"));
          await page?.evaluate(() => setTimeout(() => window.close(), 100)).catch(() => {});
          await browser.close().catch(() => {});
          console.log("closed the window from the page");
        })().catch((e) => console.log(`could not close through the page: ${(e as Error).message}`));
      }
    });
    child.stderr.on("data", (d) => process.stderr.write(d));
    const timer = setTimeout(() => child.kill(), 900_000);
    child.on("error", reject);
    child.on("close", () => { clearTimeout(timer); resolve(text); });
  });
  const steps = out.split(/\r?\n/).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  for (const s of steps) console.log(JSON.stringify(s));
  const step = (name: string) => steps.find((s) => s.step === name);
  assert.equal(step("installed t1")?.build?.release, R1);
  assert.equal(step("background check")?.pending, R2, "t2 staged in the background");
  const swap = step("swap at quit");
  assert.equal(swap?.result?.ok, true, `swap result: ${JSON.stringify(swap?.result)}`);
  assert.equal(swap?.now?.release, R2, "t2 in place");
  assert.equal(swap?.prev?.release, R1, "t1 kept as .prev");
  const next = step("next start");
  assert.equal(next?.running?.release, R2);
  assert.equal(next?.prevExists, false, "t2 startup removed the temporary backup");
  assert.equal(next?.installed?.toVersion, "t2-win", "the update is recorded for the 已更新至 notice");
  console.log("PASS Windows: background check staged t2, closing the window swapped it in, next start recorded the update and removed t1");
} finally {
  tunnel?.kill();
  await source.close();
  if (!process.env.HC_KEEP) try { ssh(["Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $env:USERPROFILE\\hc-update-test"]); } catch {}
  rmSync(root, { recursive: true, force: true });
}
