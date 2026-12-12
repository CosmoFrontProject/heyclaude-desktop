// The keychain is only opened when a secret is used or changed (Electron, no server, no network, mock keychain).
//   npm run build && node --import tsx test/secrets-lazy.smoke.ts
// secrets.bin here cannot be decrypted: any attempt to read it sets it aside as corrupt. Starting, listing the
// settings, switching and renaming connections must leave it untouched and still show what secrets-index.json says;
// saving a new key then does read it (the positive control that the detector works).
import assert from "node:assert/strict";
import { _electron as electron, type ElectronApplication } from "playwright-core";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
assert.ok(existsSync(path.join(desktop, "out/main/index.js")), "run npm run build in desktop first");
const root = mkdtempSync(path.join(os.tmpdir(), "hc-secrets-lazy-"));
const home = path.join(root, "home"), userData = path.join(root, "userData");
mkdirSync(home); mkdirSync(userData, { mode: 0o700 });
const apiProfile = { id: "api-1", name: "网关", kind: "ssh", authMode: "api-key", apiBaseUrl: "https://gateway.invalid", host: "fixture.invalid", isolation: "container" };
const loopback = { ...apiProfile, kind: "direct", testLoopback: true, serverUrl: "ws://127.0.0.1:12345" };
const login = { id: "ssh-login", name: "登录服务器", kind: "ssh", authMode: "claude-login", apiBaseUrl: "https://api.anthropic.com",
  host: "fixture.invalid", isolation: "container", egress: "direct", stripBetas: false, nativeAuto: true };
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ connections: [loopback, login], selectedConnectionId: "ssh-login",
  mode: "ask", model: "", classifierModel: "" }), { mode: 0o600 });
const secretsFile = path.join(userData, "secrets.bin");
writeFileSync(secretsFile, "not a safeStorage blob", { mode: 0o600 });
writeFileSync(path.join(userData, "secrets-index.json"), JSON.stringify({ version: 1, connections: { "api-1": { apiKey: true } } }), { mode: 0o600 });
const digest = () => createHash("sha256").update(readFileSync(secretsFile)).digest("hex");
const original = digest();
const setAside = () => readdirSync(userData).filter((name) => name.startsWith("secrets.bin."));

const env = { ...process.env, HOME: home, HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_TEST_LOOPBACK: "1" } as Record<string, string>;
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HEYCLAUDE_SERVER", "HEYCLAUDE_TOKEN", "ELECTRON_RENDERER_URL", "HEYCLAUDE_TEST_SECRETS"]) delete env[name];
let app: ElectronApplication | undefined;
try {
  app = await electron.launch({ executablePath: require("electron"), args: [desktop, "--use-mock-keychain"], env, timeout: 30_000 });
  await app.context().route(/^https?:\/\//, (route) => route.abort());
  const page = await app.firstWindow();
  await page.waitForFunction(() => !!window.heyclaude);
  const settings = await page.evaluate(() => window.heyclaude.getSettings());
  const flags = Object.fromEntries(settings.connections!.map((c) => [c.id, [c.hasApiKey, c.hasToken]]));
  assert.deepEqual(flags, { "api-1": [true, false], "ssh-login": [false, false] }, "flags come from the index");
  await page.evaluate(() => window.heyclaude.saveSettings({ selectedConnectionId: "api-1" }));
  await page.evaluate(() => window.heyclaude.saveSettings({ selectedConnectionId: "ssh-login" }));
  const renamed = settings.connections!.map(({ hasApiKey: _k, hasToken: _t, ...c }) => c.id === "ssh-login" ? { ...c, name: "改过名的服务器" } : c);
  await page.evaluate((connections) => window.heyclaude.saveSettings({ connections } as never), renamed);
  await page.waitForTimeout(500);
  assert.equal(digest(), original, "secrets.bin was not touched");
  assert.deepEqual(setAside(), [], "nothing tried to decrypt secrets.bin");
  console.log("PASS start, settings, switching and renaming never read secrets.bin");

  // Positive control: a new key has to be merged into the stored secrets, so the file is read (and found corrupt).
  await page.evaluate((connections) => window.heyclaude.saveSettings({ connections: connections.map((c) => c.id === "api-1" ? { ...c, apiKey: "fixture-key" } : c) } as never), renamed).catch(() => {});
  await page.waitForTimeout(500);
  assert.ok(setAside().length > 0 || digest() !== original, "saving a key reads secrets.bin");
  console.log("PASS saving a key does read secrets.bin (the check above would have seen a read)");

  // All entries and encrypted bytes here belong only to the temporary mock keychain.
  const blob = await app.evaluate(({ safeStorage }) => Array.from(safeStorage.encryptString(JSON.stringify({
    apiKey: "fixture", token: "fixture", connections: { "api-1": { apiKey: "fixture", token: "keep" }, "old-direct": { apiKey: "fixture", token: "fixture" }, unrelated: { apiKey: "keep" } },
  }))));
  await app.close();
  writeFileSync(secretsFile, Buffer.from(blob), { mode: 0o600 });
  writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ mode: "ask", connections: [apiProfile, login] }));
  app = await electron.launch({ executablePath: require("electron"), args: [desktop, "--use-mock-keychain"], env });
  const normalized = await app.firstWindow();
  await normalized.getByText(/服务器连接已统一/).waitFor();
  assert.ok(await normalized.evaluate(async () => (await window.heyclaude.getSettings()).connections!.every(c => c.authMode === "claude-login" && !c.hasApiKey)));
  const cleanedKey = await app.evaluate(({ safeStorage }, bytes) => {
    const vault = JSON.parse(safeStorage.decryptString(Buffer.from(bytes)));
    return !vault.connections["api-1"].apiKey && vault.connections["api-1"].token === "keep"
      && vault.connections.unrelated.apiKey === "keep" && vault.apiKey === "fixture" && vault.token === "fixture";
  }, [...readFileSync(secretsFile)]);
  assert.ok(cleanedKey);
  console.log("PASS SSH migration removes only the former API credential");
  await app.close();
  const retired = ["legacy-direct", "old-direct"].map(id => ({ id, kind: "direct", name: "旧服务器", authMode: "api-key",
    apiBaseUrl: "https://gateway.invalid", serverUrl: "ws://127.0.0.1:9" }));
  writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ mode: "ask", connections: retired }));
  const sessions = path.join(userData, "servers", "legacy-direct", "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(path.join(sessions, "archived-test.json"), JSON.stringify({
    meta: { id: "archived-test", title: "例子", createdAt: 1, updatedAt: 1, workspace: home }, items: [],
  }));
  app = await electron.launch({ executablePath: require("electron"), args: [desktop, "--use-mock-keychain"], env });
  const migrated = await app.firstWindow();
  await migrated.getByText(/直接地址连接已停用/).waitFor();
  assert.equal(await migrated.getByRole("button", { name: "添加服务器" }).isVisible(), true);
  const archive = await migrated.evaluate(async () => {
    const settings = await window.heyclaude.getSettings();
    const records = await window.heyclaude.archivedSessions();
    await window.heyclaude.openArchive("legacy-direct", "archived-test");
    const view = await window.heyclaude.getView();
    return { connections: settings.connections?.length, records: records.length, readonly: view.archive && !view.live };
  });
  assert.deepEqual(archive, { connections: 0, records: 1, readonly: true });
  const clean = await app.evaluate(({ safeStorage }, data) => {
    const vault = JSON.parse(safeStorage.decryptString(Buffer.from(data)));
    return !vault.apiKey && !vault.token && !vault.connections["old-direct"] && vault.connections.unrelated?.apiKey === "keep";
  }, [...readFileSync(secretsFile)]);
  assert.ok(clean);
  console.log("PASS retired profiles leave a read-only archive, zero servers and no retired keys in the encrypted vault");
} finally {
  await app?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
