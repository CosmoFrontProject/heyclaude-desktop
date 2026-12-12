// Isolated Electron startup: no server, real credentials, or network requests. The window is shown inactive.
//   Built app:     npm run build && node --import tsx test/state-startup.smoke.ts
//   Packaged app:  node --import tsx test/state-startup.smoke.ts /path/to/heyClaude.app   (or HEYCLAUDE_SMOKE_APP=...)
// Issue #23: the packaged run also asserts app.isPackaged, the Info.plist folder usage texts (packaging/info-plist.json),
// and, through the test-only self-check, the bundled server package, the inline search worker and the login shell
// environment (only loaded when packaged). Without a .app those packaged-only checks are skipped and the reason printed;
// the same self-check still runs against the built app (login environment forced on with HEYCLAUDE_LOAD_SHELL_ENV=1).
import assert from "node:assert/strict";
import { _electron as electron, type ElectronApplication } from "playwright-core";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SelfCheck } from "../src/main/self-check";
import { parseSelfCheck, SELF_CHECK_FLAG } from "../src/main/update/build-info";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
const appBundle = process.argv[2] ?? process.env.HEYCLAUDE_SMOKE_APP;
const packaged = !!appBundle;
let executablePath: string;
let launchArgs: string[];
if (appBundle) {
  assert.equal(process.platform, "darwin", "the packaged smoke test runs a macOS .app");
  assert.ok(existsSync(path.join(appBundle, "Contents/Info.plist")), `not an app bundle: ${appBundle}`);
  const executable = execFileSync("plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", path.join(appBundle, "Contents/Info.plist")], { encoding: "utf8" }).trim();
  executablePath = path.join(appBundle, "Contents/MacOS", executable);
  launchArgs = ["--use-mock-keychain"];
} else {
  console.log("SKIP packaged checks (app.isPackaged, Info.plist usage texts, packaged resources): no .app given. "
    + "Run npm run package (issue #15) and pass the .app path as the first argument or HEYCLAUDE_SMOKE_APP to run them.");
  assert.ok(existsSync(path.join(desktop, "out/main/index.js")), "run npm run build in desktop first");
  executablePath = require("electron");
  launchArgs = [desktop, "--use-mock-keychain"];
}
const root = mkdtempSync(path.join(os.tmpdir(), "hc-state-startup-"));
const home = path.join(root, "home");
const userData = path.join(root, "userData");
const space = path.join(userData, "servers", "startup-ssh");
const sessions = path.join(space, "sessions");
mkdirSync(home);
mkdirSync(sessions, { recursive: true });
const broken = '{"fixture":"unfinished';
const files = [path.join(userData, "settings.json"), path.join(space, "schedules.json"), path.join(sessions, "startup-session.json")];
for (const file of files) { writeFileSync(file, broken); chmodSync(file, 0o644); }
chmodSync(userData, 0o755); chmodSync(sessions, 0o755);
// A slow login shell: the window must not wait for it, sessions must (issue #23). It records when it is done.
const loginShell = path.join(root, "login-shell");
const loginDone = path.join(root, "login-shell-done");
const LOGIN_DELAY_S = 4;
writeFileSync(loginShell, `#!/bin/sh
if [ "$1" != "-ilc" ]; then exec /bin/sh "$@"; fi
/bin/sleep ${LOGIN_DELAY_S}
export SHELL=/bin/sh HEYCLAUDE_SMOKE_LOGIN_ENV=present
: > '${loginDone}'
exec /bin/sh -c "$2"
`, { mode: 0o700 });
const env = { ...process.env, HOME: home, HEYCLAUDE_USER_DATA: userData, SHELL: loginShell } as Record<string, string>;
// A missing secrets.bin imports from this empty test HOME, without touching safeStorage or real CLI credentials.
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HEYCLAUDE_SERVER", "HEYCLAUDE_TOKEN", "ELECTRON_RENDERER_URL", "HEYCLAUDE_LOAD_SHELL_ENV", "HEYCLAUDE_TEST_SECRETS"]) delete env[name];
// A packaged app loads the login environment by itself; the built app only when asked.
if (!packaged) env.HEYCLAUDE_LOAD_SHELL_ENV = "1";
let app: ElectronApplication | undefined;

async function launch() {
  app = await electron.launch({ executablePath, args: launchArgs, env, timeout: 30_000 });
  await app.context().route(/^https?:\/\//, (route) => route.abort());
  const page = await app.firstWindow();
  await page.waitForFunction(() => !!window.heyclaude);
  return page;
}

try {
  if (appBundle) {
    const info = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", path.join(appBundle, "Contents/Info.plist")], { encoding: "utf8" })) as Record<string, unknown>;
    const wanted = JSON.parse(readFileSync(path.join(desktop, "packaging/info-plist.json"), "utf8")) as Record<string, string>;
    for (const [key, text] of Object.entries(wanted)) assert.equal(info[key], text, `Info.plist ${key} comes from packaging/info-plist.json`);
    // Issue #15: the switch the updater runs a staged app with prints one line and exits, without a window or state.
    const selfCheck = execFileSync(executablePath, [SELF_CHECK_FLAG], { encoding: "utf8", timeout: 60_000, env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: os.tmpdir() } });
    const line = parseSelfCheck(selfCheck.split("\n").find((l) => l.startsWith("release=")) ?? "");
    assert.equal(String(line.release), info.HeyClaudeRelease, "self-check release matches Info.plist");
    assert.equal(line.version, info.HeyClaudeReleaseVersion, "self-check label matches Info.plist");
    assert.deepEqual(readdirSync(userData).sort(), ["servers", "settings.json"], "the self-check run wrote nothing to the data folder");
    console.log(`PASS update self-check switch: release=${line.release} version=${line.version} source=${line.source ? "yes" : "no"}`);
  }
  const page = await launch();
  assert.equal(existsSync(loginDone), false, `the window appeared before the ${LOGIN_DELAY_S}s login shell finished`);
  const windowState = await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })));
  assert.deepEqual(windowState.map((w) => w.visible), [true], "one window, shown (inactive)");
  // Testing mode shows the window with showInactive and never focuses it. macOS can still make it key when it hands
  // activation to the next app (seen once right after another Electron test process quit), so this is a warning.
  if (windowState[0].focused) console.warn("WARN the test window has keyboard focus (showInactive was used; the system activated the app)");
  assert.equal(await app!.evaluate(({ app }) => app.isPackaged), packaged);
  await page.locator(".toast").waitFor({ state: "visible" });
  const settingsWarning = await page.locator(".toast").innerText();
  assert.equal(await page.getByRole("button", { name: "添加服务器" }).count(), 1);
  assert.equal(await page.getByTestId("composer-input").isDisabled(), true);
  await page.evaluate(() => {
    const warnings: string[] = [];
    Object.assign(window, { fixtureStateWarnings: warnings });
    window.heyclaude.onEvent(e => { if (e.type === "state_warning") warnings.push(e.message); });
  });
  // Damaged settings now leave zero connections. Re-register the fixture space to load its files.
  await page.evaluate(() => window.heyclaude.saveSettings({ connections: [{ id: "startup-ssh", name: "启动测试", kind: "ssh",
    host: "fixture.invalid", authMode: "claude-login", isolation: "container", stripBetas: false, nativeAuto: false, apiBaseUrl: "" }] }));
  await page.evaluate(() => window.heyclaude.listSessions());
  const toast = settingsWarning + await page.evaluate(() => (window as unknown as { fixtureStateWarnings: string[] }).fixtureStateWarnings.join("\n"));
  assert.equal(await page.locator(".toast").count(), 1, "startup failures share the existing toast");
  for (const file of files) {
    assert.ok(toast.includes(file), "the warning identifies each damaged file when its space is opened");
    const backupNames = readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));
    assert.equal(backupNames.length, 1);
    const backup = path.join(path.dirname(file), backupNames[0]);
    assert.equal(readFileSync(backup, "utf8"), broken);
    assert.equal(statSync(backup).mode & 0o777, 0o600);
  }
  assert.match(toast, /读不出来，已另存为/);
  assert.equal(statSync(userData).mode & 0o777, 0o700);
  assert.equal(statSync(sessions).mode & 0o777, 0o700);
  const state = await page.evaluate(async () => ({
    settings: await window.heyclaude.getSettings(),
    sessions: await window.heyclaude.listSessions(),
    tasks: await window.heyclaude.listTasks(),
    warnings: await window.heyclaude.takeStateWarnings(),
  }));
  assert.equal(state.settings.serverUrl, "ws://127.0.0.1:18787");
  assert.equal(state.settings.hasApiKey, false);
  assert.equal(state.settings.hasToken, false);
  assert.deepEqual(state.sessions, []);
  assert.deepEqual(state.tasks.tasks, []);
  assert.deepEqual(state.warnings, []);
  assert.equal(existsSync(path.join(userData, "secrets.bin")), false, "no real credential migration");
  await page.locator(".toast").click();
  // After the toast: the self-check waits for the slow login shell, longer than a toast stays.
  const check = await app!.evaluate(() => (globalThis as unknown as { __heyclaudeSelfCheck: () => Promise<SelfCheck> }).__heyclaudeSelfCheck());
  assert.equal(check.isPackaged, packaged);
  assert.ok(check.serverBundle.ok, `bundled server package (${check.serverBundle.location}): ${check.serverBundle.error}`);
  assert.ok(check.search.ok, `inline search worker: ${check.search.error}`);
  assert.ok(check.loginEnvironment.ok, `login environment: ${check.loginEnvironment.error}`);
  assert.ok(existsSync(loginDone), "commands waited for the login shell");
  console.log(`PASS self-check (${packaged ? "packaged" : "built"} app): server bundle from ${check.serverBundle.location === "app" ? "inside the app (out/server)" : "Contents/Resources/server"}, inline search worker, login environment reaches commands`);
  await app!.close();
  app = undefined;

  const reopened = await launch();
  await reopened.waitForFunction(async () => (await window.heyclaude.listTasks()).tasks.length === 0);
  // Await renderer startup reads before checking that the old notification did not replay.
  await reopened.waitForFunction(() => !!document.querySelector(".welcome .environment-trigger"));
  await reopened.waitForTimeout(300);
  assert.equal(await reopened.locator(".toast").count(), 0);
  assert.deepEqual(await reopened.evaluate(() => window.heyclaude.takeStateWarnings()), []);
  for (const file of files) {
    assert.equal(readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`)).length, 1);
  }
  console.log("PASS Electron startup: three corrupt backups, empty state, private permissions, one toast, and no replay after restart");
} finally {
  await app?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
