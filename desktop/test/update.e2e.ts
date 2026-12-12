// Issue #15: the self-update with real packaged apps, end to end, offline:
//   cd desktop && npx tsx test/update.e2e.ts            (~2 minutes; darwin/arm64 only)
// Packages two test releases (t1, t2) with a throwaway Ed25519 key and a mock update source on 127.0.0.1 compiled in
// (HEYCLAUDE_UPDATE_TEST_LOOPBACK, test builds only), "installs" t1 into a temporary Applications folder, and drives
// it with Playwright: background check, download, hash, unpack, codesign check and the staged app's own self-check;
// quit puts t2 in place; the next start says "已更新至 t2" once and removes t1. Data folder, HOME and update state are temporary.
// Secrets stay in memory (--use-mock-keychain), and windows are shown inactive. Processes are stopped by PID; everything is deleted at the end and desktop/out is rebuilt plain.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import type { UpdateStatus } from "../src/shared/types";
import { packageApp } from "../scripts/package-app.mjs";
import { envelope, makeKey, manifest, mockSource } from "./fixtures/update-fixtures";

assert.equal(`${process.platform}/${process.arch}`, "darwin/arm64", "the update e2e test packages darwin/arm64 apps");
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), "hc-update-e2e-"));
const key = makeKey();
const source = await mockSource();
const R1 = 2026111701, R2 = 2026111702;
const apps = path.join(root, "Applications"), installed = path.join(apps, "heyClaude.app");
const userData = path.join(root, "userData"), home = path.join(root, "home");
mkdirSync(apps); mkdirSync(home);
let running: ElectronApplication | undefined;

const releaseEnv = (release: number, version: string) => ({ ...process.env, HEYCLAUDE_RELEASE: String(release), HEYCLAUDE_RELEASE_VERSION: version,
  HEYCLAUDE_UPDATE_URL: source.url, HEYCLAUDE_UPDATE_KEYS: key.blob, HEYCLAUDE_UPDATE_TEST_LOOPBACK: "1" });
const plist = (app: string) => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(app, "Contents/Info.plist")], { encoding: "utf8" })) as Record<string, string>;

async function launch(): Promise<Page> {
  const env = { ...process.env, HOME: home, HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_TEST_SECRETS: "memory", HEYCLAUDE_UPDATE_TEST: "1",
    HEYCLAUDE_UPDATE_TEST_DELAY_MS: "300" } as Record<string, string>;
  for (const name of ["ELECTRON_RENDERER_URL", "ANTHROPIC_API_KEY", "HEYCLAUDE_SERVER", "HEYCLAUDE_TOKEN"]) delete env[name];
  running = await electron.launch({ executablePath: path.join(installed, "Contents/MacOS/heyClaude"), args: ["--use-mock-keychain"], env, timeout: 60_000 });
  const page = await running.firstWindow();
  await page.waitForFunction(() => !!window.heyclaude);
  const focused = await running.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isFocused()));
  if (focused) console.warn("WARN the test window has keyboard focus (shown inactive; the system activated the app)");
  return page;
}

/** Quit through app.quit() (before-quit, will-quit: where the swap happens) and wait for the process by PID. */
async function quit() {
  const app = running!;
  running = undefined;
  const child = app.process();
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 50); }).catch(() => {});
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 20_000))]);
  if (child.exitCode === null && child.pid) { process.kill(child.pid, "SIGKILL"); await exited; }
}

const status = (page: Page) => page.evaluate(() => window.heyclaude.updateStatus()) as Promise<UpdateStatus>;
async function waitFor(page: Page, what: string, ok: (s: UpdateStatus) => boolean, ms = 120_000): Promise<UpdateStatus> {
  const until = Date.now() + ms;
  for (;;) {
    const s = await status(page);
    if (ok(s)) return s;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(s)}`);
    await page.waitForTimeout(300);
  }
}

try {
  const t1 = await packageApp({ out: path.join(root, "build-t1"), env: releaseEnv(R1, "t1-e2e") });
  const t2 = await packageApp({ out: path.join(root, "build-t2"), env: releaseEnv(R2, "t2-e2e") });
  execFileSync("/usr/bin/ditto", [t1.app, installed]);
  const zip = path.join(root, `heyClaude-${R2}-darwin-arm64.zip`);
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", t2.app, zip]);
  const bytes = readFileSync(zip);
  source.serve(`files/${path.basename(zip)}`, bytes);
  source.serve("release.json", envelope(manifest({ release: R2, version: "t2-e2e", file: { name: path.basename(zip), size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } }), key.privateKey));
  console.log(`packaged t1 and t2 (${Math.round(t2.sizeKiB / 1024)} MiB each, update zip ${Math.round(bytes.length / 1048576)} MiB)`);

  let page = await launch();
  const staged = await waitFor(page, "the background check to stage t2", (s) => !!s.pending || (!!s.lastCheck && s.lastCheck.result !== "staged" && !s.checking));
  assert.deepEqual(staged.pending, { kind: "update", release: R2, version: "t2-e2e" }, JSON.stringify(staged.lastCheck));
  // Downloaded silently; the only sign is the update icon at the bottom left, which does nothing until clicked.
  const sidebarButton = page.getByTestId("update-button");
  await sidebarButton.waitFor();
  assert.match(await sidebarButton.getAttribute("aria-label") ?? "", /新版本 t2-e2e 已准备好/);
  assert.equal(await page.locator('[data-testid="update-line"]').count(), 0, "no text line for a ready update");
  const restart = { name: "立即重启更新", exact: true };
  assert.equal(await sidebarButton.evaluate(el => el === document.activeElement), false);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "关于" }).click();
  const section = page.getByTestId("update-section");
  await section.waitFor();
  assert.match(await section.innerText(), /新版本 t2-e2e 已准备好/);
  const settingsButton = section.getByRole("button", restart);
  assert.ok(await settingsButton.isVisible());
  assert.equal(await settingsButton.evaluate(el => el === document.activeElement), false);
  assert.equal(plist(installed).HeyClaudeRelease, String(R1), "nothing replaced while running");
  assert.deepEqual(source.requests.filter((r) => r.startsWith("/hc/files/")).length, 1);
  console.log("PASS background check staged t2 (signature, size, sha256, unpack, codesign, self-check of the staged app)");
  await quit();
  assert.equal(plist(installed).HeyClaudeRelease, String(R2), "t2 is in place after quit");
  assert.equal(plist(path.join(apps, ".heyClaude.app.prev")).HeyClaudeRelease, String(R1));
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", installed]);
  console.log("PASS quit put t2 in place and kept t1 as .heyClaude.app.prev");

  page = await launch();
  const s = await status(page);
  assert.equal(s.release, R2);
  assert.ok(s.notices.includes("已更新至 t2-e2e"), JSON.stringify(s.notices));
  assert.match(await page.locator('[data-testid="update-line"]').innerText(), /已更新至 t2-e2e/);
  assert.deepEqual(readdirSync(apps), ["heyClaude.app"], "the normal t2 startup removed .prev");
  await page.evaluate(() => window.heyclaude.dismissUpdateNotices());
  await page.getByTestId("update-line").waitFor({ state: "hidden" });
  await quit();
  page = await launch();
  assert.deepEqual((await status(page)).notices, [], "the update is announced only once");
  console.log("PASS next start displayed 已更新至 t2-e2e and removed the backup, with no notice on another launch");
  await quit();
} finally {
  if (running) await quit().catch(() => {});
  await source.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  // packageApp built desktop/out with the test values; leave a plain build behind.
  execFileSync(path.join(desktop, "node_modules/.bin/electron-vite"), ["build"], { cwd: desktop, stdio: "ignore",
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HEYCLAUDE_"))) });
}
