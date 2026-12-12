// Local UI on a real machine: the preview browser itself (window, screenshot scale, input, script, console, network
// rules, focus, minimise, close) and the real window capture, run by test/fixtures/preview-harness.ts in a bare
// Electron. No conversation, no server, no model, nothing of the app's data.
//   cd desktop && npx tsx test/preview-platform.live.ts                    (this computer; windows appear for a few seconds)
//   cd desktop && HC_WIN_HOST=win npx tsx test/preview-platform.live.ts    (a Windows machine over SSH; Windows on Arm VM by default)
// HC_SCALE=1.5 runs it as on a display scaled to 150%.
// The Windows run needs nothing installed there: it copies an Electron build for win32/<arch> and the bundled
// harness into %USERPROFILE%\hc-preview-test, runs it and removes the folder (HC_KEEP=1 keeps it).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const host = process.env.HC_WIN_HOST;
const arch = (process.env.HC_WIN_ARCH ?? "arm64") as "arm64" | "x64";
const scale = /^[0-9.]+$/.test(process.env.HC_SCALE ?? "") ? process.env.HC_SCALE! : "";
const root = mkdtempSync(path.join(os.tmpdir(), "hc-preview-platform-"));
const appDir = path.join(root, "app");
mkdirSync(appDir);

interface Result { info: Record<string, any>; checks: Array<{ name: string; ok: boolean; detail?: string }> }

try {
  // One file, Electron the only thing left outside it.
  const esbuild = require(path.join(here, "../../node_modules/esbuild")) as typeof import("esbuild");
  await esbuild.build({ entryPoints: [path.join(here, "fixtures/preview-harness.ts")], outfile: path.join(appDir, "main.cjs"), bundle: true, platform: "node", format: "cjs",
    target: "node22", external: ["electron"], logLevel: "warning" });
  writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ name: "hc-preview-harness", version: "0.0.0", main: "main.cjs" }));

  let result: Result;
  if (!host) {
    const out = path.join(root, "result.json");
    try { execFileSync(require("electron") as unknown as string, [appDir], { env: { ...process.env, HC_HARNESS_OUT: out, HC_HARNESS_SCALE: scale }, stdio: "ignore", timeout: 180_000 }); } catch { /* failed checks exit 1: read them below */ }
    result = JSON.parse(readFileSync(out, "utf8"));
  } else {
    const version = require("electron/package.json").version as string;
    const { downloadArtifact } = require("@electron/get") as typeof import("@electron/get");
    const zip = await downloadArtifact({ version, platform: "win32", arch, artifactName: "electron" });
    console.log(`Electron ${version} for win32/${arch}: ${Math.round(readFileSync(zip).length / 1048576)} MiB`);
    const ssh = (command: string) => execFileSync("ssh", ["-o", "BatchMode=yes", host, command], { encoding: "utf8", timeout: 600_000 });
    const scp = (from: string, to: string) => execFileSync("scp", ["-q", "-o", "BatchMode=yes", from, `${host}:${to}`], { timeout: 900_000 });
    const scenario = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$base = Join-Path $env:USERPROFILE 'hc-preview-test'
New-Item -ItemType Directory -Force (Join-Path $base 'electron'), (Join-Path $base 'app') | Out-Null
& tar.exe -xf (Join-Path $base 'electron.zip') -C (Join-Path $base 'electron')
Move-Item -Force (Join-Path $base 'main.cjs'), (Join-Path $base 'package.json') (Join-Path $base 'app')
$env:HC_HARNESS_OUT = Join-Path $base 'result.json'
$env:HC_HARNESS_SCALE = '@SCALE@'
$p = Start-Process -FilePath (Join-Path $base 'electron\electron.exe') -ArgumentList ('"' + (Join-Path $base 'app') + '"') -PassThru
if (!$p.WaitForExit(180000)) { Stop-Process -Id $p.Id -Force; Write-Output 'TIMEOUT' }
Write-Output ('EXIT ' + $p.ExitCode)
if (Test-Path $env:HC_HARNESS_OUT) { Write-Output '---RESULT---'; Get-Content -Raw -Encoding UTF8 $env:HC_HARNESS_OUT }
`;
    ssh("Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $env:USERPROFILE\\hc-preview-test; New-Item -ItemType Directory $env:USERPROFILE\\hc-preview-test | Out-Null");
    try {
      scp(zip, "hc-preview-test/electron.zip");
      scp(path.join(appDir, "main.cjs"), "hc-preview-test/main.cjs");
      scp(path.join(appDir, "package.json"), "hc-preview-test/package.json");
      const script = path.join(root, "scenario.ps1");
      writeFileSync(script, "\ufeff" + scenario.replace("@SCALE@", scale)); // PowerShell 5 reads a script without a BOM as ANSI
      scp(script, "hc-preview-test/scenario.ps1");
      const out = ssh("powershell -NoProfile -ExecutionPolicy Bypass -File $env:USERPROFILE\\hc-preview-test\\scenario.ps1");
      const at = out.indexOf("---RESULT---");
      assert.ok(at >= 0, `the harness left no result on ${host}:\n${out.slice(-2000)}`);
      result = JSON.parse(out.slice(at + "---RESULT---".length));
    } finally {
      if (!process.env.HC_KEEP) try { ssh("Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $env:USERPROFILE\\hc-preview-test"); } catch { /* best effort */ }
    }
  }

  console.log(`ran on ${result.info.platform}/${result.info.arch}, Electron ${result.info.electron}; the app's window had focus before the preview opened: ${result.info.mainFocusedBefore}`);
  console.log(`viewport: ${JSON.stringify(result.info.viewport)}; screenshot: ${JSON.stringify(result.info.screenshot)}; minimised: ${JSON.stringify(result.info.minimised)}`);
  console.log(`native window capture (recorded, not judged): ${JSON.stringify(result.info.windowCapture)}`);
  for (const c of result.checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.ok || !c.detail ? "" : `\n     ${c.detail.slice(0, 600)}`}`);
  const failed = result.checks.filter((c) => !c.ok);
  console.log(`${result.checks.length - failed.length}/${result.checks.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
} finally {
  rmSync(root, { recursive: true, force: true });
}
