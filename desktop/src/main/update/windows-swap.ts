// The helper runs outside the portable directory. All filesystem arguments are data passed through
// the environment. Neither the program text nor a PowerShell command line contains a user path literal.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sidePaths, type BundleInfo } from "./bundle";
import { powershell } from "./windows-bundle";
import { recordResult, type UpdateState, type WindowsHandoff } from "./state";

// Two stages. Node's spawn puts a child in a kill-on-close job, so a plain child dies with heyClaude; a detached one
// (DETACHED_PROCESS, no console) makes Windows PowerShell 5.1 exit at once without running the script (both seen on
// Windows 11 Arm64, 2026-11-20). So the plain child only starts the real helper with Start-Process, which leaves the
// job (it allows silent breakaway), inherits HEYCLAUDE_SWAP_JOB, and survives the app's exit.
export const swapScript = `
param([string]$stage = 'launch')
$ErrorActionPreference = 'Stop'
if ($stage -eq 'launch') {
  Start-Process -FilePath ([IO.Path]::Combine($PSHOME, 'powershell.exe')) -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), 'run')
  exit 0
}
[IO.File]::WriteAllText([IO.Path]::Combine($PSScriptRoot, 'helper.pid'), [string]$PID)
$j = $env:HEYCLAUDE_SWAP_JOB | ConvertFrom-Json
Remove-Item Env:HEYCLAUDE_SWAP_JOB
$dir = $PSScriptRoot
$result = [IO.Path]::Combine($dir, 'result.json')
function Report([bool]$ok, [string]$reason) {
  $json = @{ ok = $ok; reason = $reason } | ConvertTo-Json -Compress
  $tmp = [IO.Path]::Combine($dir, 'result.tmp')
  [IO.File]::WriteAllText($tmp, $json)
  if ([IO.File]::Exists($result)) { [IO.File]::Replace($tmp, $result, [IO.Path]::Combine($dir, 'result.bak')) }
  else { [IO.File]::Move($tmp, $result) }
}
function Check-Expiry([long]$expires) {
  if ($expires -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -gt $expires) {
    $script:reason = 'expired'
    throw 'expired'
  }
}
function Move-Directory([string]$from, [string]$to, [long]$expires = 0) {
  # Electron helpers or a virus scanner can briefly keep a handle open after the main process exits.
  for ($i = 0; ; $i++) {
    Check-Expiry $expires
    try { [IO.Directory]::Move($from, $to); return }
    catch { if ($i -ge 19) { throw }; Start-Sleep -Milliseconds 250 }
  }
}
$saved = $false
$moved = $false
$installed = $false
$done = $false
$reason = 'wait'
try {
  $parent = Get-Process -Id $j.pid -ErrorAction SilentlyContinue
  if ($parent -and !$parent.WaitForExit(60000)) { throw 'timeout' }
  Check-Expiry $j.expires
  $reason = 'source'
  $exe = [IO.Path]::Combine($j.source, 'heyClaude.exe')
  $file = [IO.Path]::Combine($j.source, 'resources', 'heyclaude-build.json')
  if (![IO.File]::Exists($exe)) { throw 'missing executable' }
  $info = [IO.File]::ReadAllText($file) | ConvertFrom-Json
  if ($info.bundleId -cne $j.target.bundleId -or $info.release -ne $j.target.release -or $info.version -cne $j.target.version) { throw 'source changed' }
  $reason = 'move'
  if ([IO.Directory]::Exists($j.backup)) {
    Move-Directory $j.backup $j.old
    $saved = $true
  }
  Move-Directory $j.app $j.backup
  $moved = $true
  Move-Directory $j.source $j.app $j.expires
  $installed = $true
  $reason = 'result'
  Report $true ''
  # Installed and reported: a failed relaunch must not undo it (the user opens the new version by hand).
  $done = $true
  if ($j.restart) {
    try {
      $start = New-Object System.Diagnostics.ProcessStartInfo
      $start.FileName = [IO.Path]::Combine($j.app, 'heyClaude.exe')
      $start.WorkingDirectory = $j.app
      $start.UseShellExecute = $false
      [void][Diagnostics.Process]::Start($start)
    } catch {}
  }
} catch {
  if ($done) { exit 0 }
  try {
    if ($installed) { Move-Directory $j.app $j.source }
    if ($moved) { Move-Directory $j.backup $j.app }
    if ($saved) { Move-Directory $j.old $j.backup }
  } catch { $reason = 'restore' }
  Report $false $reason
}
`;

export interface SwapJob {
  target: Pick<BundleInfo, "bundleId" | "release" | "version">;
  app: string; source: string; backup: string; old: string; pid: number; expires: number; restart: boolean;
}

export const jobDirectory = (dataDir: string, id: string) => path.join(dataDir, "swap-" + id);
export const newSwapId = () => randomBytes(6).toString("hex");

/**
 * Writes the helper and runs its first stage to completion (about a second, during will-quit): that stage only starts
 * the real helper outside Node's kill-on-close job and exits. Returning before it finished would let the app's exit
 * kill it before PowerShell even started (seen on Windows 11 Arm64). The real helper then waits for this process.
 */
export function startWindowsSwap(dir: string, job: SwapJob, launch: typeof spawnSync = spawnSync): number {
  mkdirSync(dir, { mode: 0o700 });
  const script = path.join(dir, "swap.ps1");
  writeFileSync(script, swapScript, { flag: "wx", mode: 0o600 });
  const r = launch(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
    windowsHide: true, stdio: "ignore", cwd: path.dirname(dir), timeout: 20_000,
    env: { ...process.env, HEYCLAUDE_SWAP_JOB: JSON.stringify(job) },
  });
  if (r.error || r.status !== 0 || !r.pid) throw new Error("cannot start Windows update helper");
  return r.pid;
}

export function makeSwapJob(app: string, staged: string, target: SwapJob["target"], restart: boolean, expires: number): SwapJob {
  const side = sidePaths(app);
  return { pid: process.pid, app, target, source: staged, backup: side.prev, old: side.old(), restart, expires };
}

const reasons = ["wait", "expired", "source", "move", "result", "restart", "restore"];

// Keep the staged tree while a detached helper still owns it (e.g. an immediate manual second launch).
export function receiveWindowsSwap(dir: string, state: UpdateState, h: WindowsHandoff, app: string | undefined, running: number, version: string, now: number): "busy" | "done" {
  let ok = false;
  let error = "win-no-result";
  try {
    const r = JSON.parse(readFileSync(path.join(jobDirectory(dir, h.id), "result.json"), "utf8"));
    const sameInstallation = app && path.win32.relative(h.app, app) === "";
    ok = r.ok === true && (!sameInstallation || (h.change.toRelease === running && h.change.toVersion === version));
    error = r.ok === true ? "win-version" : reasons.includes(r.reason) ? "win-" + r.reason : error;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && Math.abs(now - h.change.at) < 180_000) {
      // The real helper writes its PID first; until then (or while it runs) the swap is still in progress.
      let pid: number;
      try { pid = Number(readFileSync(path.join(jobDirectory(dir, h.id), "helper.pid"), "utf8").trim()); } catch { return "busy"; }
      if (!Number.isSafeInteger(pid) || pid <= 0) return "busy";
      try { process.kill(pid, 0); return "busy"; } catch (err) { if ((err as NodeJS.ErrnoException).code === "EPERM") return "busy"; }
    }
  }
  if (!ok) {
    recordResult(state, now, "install", error);
    state.showInstallError = true;
  } else {
    state.installed = { ...h.change, app: h.app };
    recordResult(state, now, "installed");
  }
  delete state.windowsHandoff;
  return "done";
}

export function removeSwapFiles(dir: string, id: string) {
  try { rmSync(jobDirectory(dir, id), { recursive: true, force: true }); } catch {}
}
