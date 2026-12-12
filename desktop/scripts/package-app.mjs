#!/usr/bin/env node
// Package the desktop client for macOS arm64 or Windows arm64/x64.
//
//   cd desktop && npm run package [-- --out <dir>] [-- --force] [-- --skip-build]
//
// Output: <out>/heyClaude-darwin-arm64/heyClaude.app (default <out> is desktop/dist-app/, ignored by git).
// Environment:
//   HEYCLAUDE_CODESIGN_IDENTITY  codesign identity (a certificate name or its SHA-1); default "-" = ad-hoc.
//                                Ad-hoc signatures differ on every build, so macOS (the Keychain, the Screen Recording
//                                permission) does not recognise an updated app as the same one; releases are signed with
//                                a fixed self-signed certificate instead (docs/details.md「打包」). This script never
//                                creates certificates and never touches a keychain; it only passes the name to codesign.
//   HEYCLAUDE_RELEASE, HEYCLAUDE_RELEASE_VERSION, HEYCLAUDE_UPDATE_URL, HEYCLAUDE_UPDATE_KEYS (+ _TEST_LOOPBACK):
//                                release values written into the app (scripts/update-build-env.mjs). Without them the
//                                app is a numbered-0 build that never updates itself.
// Electron itself comes from the @electron/get cache that `npm install electron` filled, checked against
// node_modules/electron/checksums.json; only when it is not there does packager download it (same checksum).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager, defaultSanitizePackageJson } from "@electron/packager";
import { updateBuildFromEnv } from "./update-build-env.mjs";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
export const APP_NAME = "heyClaude";
export const BUNDLE_ID = "com.aipipedream.heyclaude";

function die(message) { console.error(`package-app: error: ${message}`); process.exit(1); }

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** The Electron zip in @electron/get's cache (~/Library/Caches/electron/<hash>/<name>), if its checksum matches. */
async function cachedElectronZip(name, expected) {
  const roots = [process.env.electron_config_cache, path.join(os.homedir(), "Library/Caches/electron")].filter(Boolean);
  for (const root of roots) {
    let entries = [];
    try { entries = readdirSync(root); } catch { continue; }
    for (const entry of [".", ...entries]) {
      const file = path.join(root, entry, name);
      if (existsSync(file) && await sha256File(file) === expected) return path.dirname(file);
    }
  }
  return undefined;
}

export function writeWindowsBuildInfo(dir, build) {
  writeFileSync(path.join(dir, "resources/heyclaude-build.json"), JSON.stringify({
    bundleId: BUNDLE_ID, release: build?.release ?? 0, version: build?.version ?? "dev",
  }) + "\n");
}

/**
 * How the app is signed, when it is packaged and when a release signs it again with the certificate (signApp).
 * No lookup among the keychain's "valid" identities: a self-signed certificate (what releases are signed with since
 * 2026-12-09) is not trusted, so it is never listed there, while codesign itself finds it by its SHA-1.
 */
function signOptions(identity) {
  const entitlements = path.join(desktop, "packaging/entitlements.plist");
  return { identity, identityValidation: false, optionsForFile: () => ({ hardenedRuntime: false, entitlements, timestamp: "none" }) };
}

/**
 * Sign a packaged .app again, with a named identity, replacing the ad-hoc signatures it was packaged with.
 * release-app.sh does this to one of its two builds after they compared equal: a certificate's signature carries the
 * time of signing, so two builds signed with it can never be compared byte for byte (measured 2026-12-09: executables
 * the framework seals as resources differ, and every seal above them with them), while two ad-hoc builds can.
 * Prints the app's designated requirement, which is what macOS keeps its permissions by.
 */
export async function signApp(app, identity) {
  if (process.platform !== "darwin") die("signing needs macOS");
  if (!identity || identity === "-" || !/^([0-9A-Fa-f]{40}|[^\n\r\0]{1,200})$/.test(identity)) die("HEYCLAUDE_CODESIGN_IDENTITY must name a certificate to sign with");
  if (!existsSync(path.join(app, "Contents/Info.plist"))) die(`${app} is not an app bundle`);
  const { sign } = await import("@electron/osx-sign");
  await sign({ app, ...signOptions(identity) });
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  const requirement = spawnSync("/usr/bin/codesign", ["-d", "-r-", app], { encoding: "utf8" });
  const designated = /^(?:# )?designated => (.+)$/m.exec(`${requirement.stdout}\n${requirement.stderr}`)?.[1];
  if (!designated || /\bcdhash\b/.test(designated)) die(`the signed app's designated requirement is not a certificate: ${designated ?? "(none)"}`);
  console.log(`designated ${designated}`);
  return designated;
}

export async function packageApp({ out = path.join(desktop, "dist-app"), force = false, skipBuild = false, platform = process.platform, arch = process.arch, env = process.env } = {}) {
  const windows = platform === "win32";
  if (windows ? !["x64", "arm64"].includes(arch) : platform !== "darwin" || arch !== "arm64" || process.platform !== "darwin") die("supported targets: darwin/arm64, win32/x64 and win32/arm64");
  const build = updateBuildFromEnv(env);
  const identity = env.HEYCLAUDE_CODESIGN_IDENTITY || "-";
  if (!/^(-|[0-9A-Fa-f]{40}|[^\n\r\0]{1,200})$/.test(identity)) die("HEYCLAUDE_CODESIGN_IDENTITY is not a codesign identity");
  const target = path.join(out, `${APP_NAME}-${platform}-${arch}`);
  if (existsSync(target)) {
    if (!force) die(`${target} exists (pass --force to replace it)`);
    rmSync(target, { recursive: true, force: true });
  }
  if (!skipBuild) execFileSync(process.execPath, [path.join(desktop, "node_modules/electron-vite/bin/electron-vite.js"), "build"], { cwd: desktop, stdio: "inherit", env });
  for (const f of ["out/main/index.js", "out/preload/index.cjs", "out/renderer/index.html", "out/server/manifest.json"]) {
    if (!existsSync(path.join(desktop, f))) die(`${f} missing: the build did not finish`);
  }
  const electronVersion = require("electron/package.json").version;
  const zipName = `electron-v${electronVersion}-${platform}-${arch}.zip`;
  const checksums = require("electron/checksums.json");
  const electronZipDir = await cachedElectronZip(zipName, checksums[zipName]);
  const pkg = JSON.parse(readFileSync(path.join(desktop, "package.json"), "utf8"));
  const extendInfo = {
    ...JSON.parse(readFileSync(path.join(desktop, "packaging/info-plist.json"), "utf8")),
    // Read by the updater from a staged or previous app without running it (src/main/update/bundle.ts).
    HeyClaudeRelease: String(build?.release ?? 0),
    HeyClaudeReleaseVersion: build?.version ?? "dev",
  };
  const platformOptions = windows ? { icon: path.join(desktop, "packaging/icon.ico") } : {
    appBundleId: BUNDLE_ID, appCategoryType: "public.app-category.developer-tools",
    buildVersion: String(build?.release ?? 0), extendInfo, icon: path.join(desktop, "packaging/icon.icns"),
    osxSign: signOptions(identity),
  };
  const keep = /^\/(?:package\.json|out(?:\/.*)?|node_modules(?:\/.*)?)$/;
  // node-pty (embedded terminal): its JavaScript, licence and only this platform's prebuilt addon (no debug symbols,
  // no sources). The rest of the package is 60 MB of other platforms and build inputs.
  const ptyKeep = new RegExp(`^/node_modules/node-pty(?:/(?:package\\.json|LICENSE|lib(?:/.*)?|prebuilds|prebuilds/${platform}-${arch}(?:/(?!.*\\.pdb$).*)?))?$`);
  // pdf.js (read_file on PDFs, src/client/documents.ts): only the two files text extraction loads and the packed
  // character maps, 3.5 MB of a 37 MB package. Its optional native canvas package (@napi-rs/canvas, about 30 MB per
  // platform) is for rendering, is never loaded, and is left out.
  const pdfKeep = /^\/node_modules\/pdfjs-dist(?:\/(?:package\.json|LICENSE|legacy|legacy\/build|legacy\/build\/pdf(?:\.worker)?\.min\.mjs|cmaps(?:\/.*)?))?$/;
  const included = (file) => {
    if (/^\/node_modules\/@napi-rs(?:\/|$)/.test(file)) return false;
    if (file.startsWith("/node_modules/pdfjs-dist")) return pdfKeep.test(file);
    return !file.startsWith("/node_modules/node-pty") || ptyKeep.test(file);
  };
  const [dir] = await packager({
    dir: desktop, out, name: APP_NAME, executableName: APP_NAME, platform, arch, appVersion: pkg.version,
    electronVersion, ...(electronZipDir ? { electronZipDir } : { download: { checksums } }), ...platformOptions,
    // The native addon and spawn-helper cannot be loaded from inside the asar: node-pty stays unpacked next to it.
    // pdf.js is unpacked too: the document worker thread imports it and reads its character maps as plain files.
    asar: { unpackDir: "node_modules/{node-pty,pdfjs-dist}" }, prune: true, junk: true, overwrite: false, quiet: true,
    ignore: (file) => { if (!file) return false; const f = file.split(path.sep).join("/"); return !keep.test(f) || !included(f); },
    // A packaged app gets its own name, so its data folder (~/Library/Application Support/heyClaude) and its Keychain
    // item ("heyClaude Safe Storage") are not the ones `npm run dev` uses (heyclaude-desktop).
    sanitizePackageJson: [defaultSanitizePackageJson, (p) => ({ ...p, productName: APP_NAME })],
  });
  const app = path.join(dir, windows ? `${APP_NAME}.exe` : `${APP_NAME}.app`);
  if (!windows) execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  const asar = windows ? path.join(dir, "resources/app.asar") : path.join(app, "Contents/Resources/app.asar");
  checkTerminalAddon(`${asar}.unpacked`, platform, arch);
  checkPdfFiles(`${asar}.unpacked`);
  let sizeKiB;
  if (windows) {
    writeWindowsBuildInfo(dir, build);
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(item => item.isFile());
    const bytes = files.reduce((sum, item) => sum + statSync(path.join(item.parentPath, item.name)).size, 0);
    sizeKiB = Math.ceil(bytes / 1024);
  } else {
    sizeKiB = Number(execFileSync("/usr/bin/du", ["-sk", app], { encoding: "utf8" }).split(/\s/)[0]);
  }
  const summary = {
    app, identity: windows ? "unsigned" : identity === "-" ? "ad-hoc" : "named", release: build?.release ?? 0, version: build?.version ?? "dev",
    updateSource: !!build?.url, electron: electronVersion, electronZip: electronZipDir ? "cache (checksum ok)" : "downloaded (checksum ok)",
    sizeKiB, asarBytes: statSync(asar).size, asarSha256: await sha256File(asar),
  };
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

/**
 * The embedded terminal needs node-pty's prebuilt addon for this platform outside the asar, and on macOS an executable
 * spawn-helper (node-pty 1.1.0 ships it without the bit; scripts/fix-node-pty.mjs restores it at install). A package
 * without them would open no terminal, so packaging stops here instead.
 */
export function checkTerminalAddon(unpacked, platform, arch) {
  const prebuilt = path.join(unpacked, "node_modules/node-pty/prebuilds", `${platform}-${arch}`);
  const addon = path.join(prebuilt, platform === "win32" ? "conpty.node" : "pty.node");
  if (!existsSync(addon)) die(`node-pty addon missing from the package: ${addon}`);
  if (platform === "darwin") {
    const helper = path.join(prebuilt, "spawn-helper");
    if (!existsSync(helper) || (statSync(helper).mode & 0o111) === 0) die(`node-pty spawn-helper missing or not executable: ${helper} (run npm ci in desktop/)`);
  }
  const stray = readdirSync(path.join(unpacked, "node_modules/node-pty/prebuilds")).filter((name) => name !== `${platform}-${arch}`);
  if (stray.length) die(`node-pty prebuilds for other platforms in the package: ${stray.join(", ")}`);
}

/**
 * read_file on a PDF needs pdf.js's two files and its character maps outside the asar (src/client/documents.ts looks
 * for them there). Without them every PDF would be refused, so packaging stops here instead; nothing else of the
 * package, and no native canvas addon, may come along.
 */
export function checkPdfFiles(unpacked) {
  const pdf = path.join(unpacked, "node_modules/pdfjs-dist");
  for (const file of ["package.json", "legacy/build/pdf.min.mjs", "legacy/build/pdf.worker.min.mjs", "cmaps/GBK-EUC-H.bcmap", "cmaps/Adobe-GB1-UCS2.bcmap"]) {
    if (!existsSync(path.join(pdf, file))) die(`pdf.js file missing from the package: ${path.join(pdf, file)} (run npm ci in desktop/)`);
  }
  const stray = readdirSync(pdf).filter((name) => !["package.json", "LICENSE", "legacy", "cmaps"].includes(name));
  if (stray.length) die(`unexpected pdf.js files in the package: ${stray.join(", ")}`);
  if (existsSync(path.join(unpacked, "node_modules/@napi-rs"))) die("the native canvas package (@napi-rs) must not be in the package");
}

// realpath on both sides: /tmp is a symbolic link on macOS, and a silent no-op here would look like success.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  // --sign-app <app>: sign an already packaged app with HEYCLAUDE_CODESIGN_IDENTITY, and nothing else.
  const signIndex = args.indexOf("--sign-app");
  if (signIndex >= 0) {
    if (args.length !== 2 || signIndex !== 0) die("usage: package-app.mjs --sign-app <heyClaude.app>");
    await signApp(path.resolve(args[1]), process.env.HEYCLAUDE_CODESIGN_IDENTITY ?? "");
    process.exit(0);
  }
  const opt = { force: args.includes("--force"), skipBuild: args.includes("--skip-build") };
  for (const name of ["platform", "arch"]) {
    const index = args.indexOf("--" + name);
    if (index >= 0) { if (!args[index + 1] || args[index + 1].startsWith("--")) die("--" + name + " needs a value"); opt[name] = args[index + 1]; }
  }
  const outIndex = args.indexOf("--out");
  if (outIndex >= 0) { if (!args[outIndex + 1]) die("--out needs a directory"); opt.out = path.resolve(args[outIndex + 1]); }
  for (const a of args) if (a.startsWith("--") && !["--force", "--skip-build", "--out", "--platform", "--arch"].includes(a)) die(`unknown option ${a}`);
  await packageApp(opt);
}
