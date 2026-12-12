import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readStoredSettings, retireDirectSettings } from "../src/main/settings-state";
import { takeStateWarnings } from "../src/main/state-files";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { connectionSecrets, connectionUrl, legacyConnection, patchConnectionSecrets, storedConnection, storedConnections } from "../src/main/connection-settings";
import { availableConnections, DEFAULT_PREINSTALLED_ROOT, NEW_SSH_SETTINGS, settingsNeedSetup, updateRemoteStates, visibleRemoteState } from "../src/shared/connections";
import { DEFAULT_RELAY, relaySettings } from "../src/shared/relay-settings";
import type { ConnectionPatch, RemoteState, Settings } from "../src/shared/types";

const old: Settings = { serverUrl: "ws://127.0.0.1:18787", apiBaseUrl: "https://api.anthropic.com", model: "", mode: "auto", hasApiKey: true, hasToken: true };
const ssh: ConnectionPatch = { id: "remote", name: "测试服务器", kind: "ssh", host: "user@example.com:2222", isolation: "container", egress: "direct", relay: { ...DEFAULT_RELAY }, authMode: "claude-login", apiBaseUrl: "https://api.anthropic.com", stripBetas: false, nativeAuto: true };

test("legacy settings migrate to a direct connection with the existing address and secret flags", () => {
  assert.deepEqual(legacyConnection(old), { id: "legacy-direct", name: "直接地址", kind: "direct", authMode: "api-key", serverUrl: old.serverUrl, apiBaseUrl: old.apiBaseUrl });
  assert.deepEqual(availableConnections(old), []);
  assert.equal(settingsNeedSetup(old), true);
});

test("profile persistence strips secret values and unknown fields, rejecting invalid hosts and duplicate ids", () => {
  const stored = storedConnection({ ...ssh, apiKey: "sample-api-secret", token: "sample-server-token", untrusted: true } as ConnectionPatch);
  assert.deepEqual(stored, ssh);
  assert.doesNotMatch(JSON.stringify(stored), /sample-api-secret|sample-server-token|untrusted/);
  for (const host of ["-oProxyCommand=bad", "host\ncommand", "user@host -p22", "$(command)", "host;command", "ProxyCommand=bad"]) {
    assert.throws(() => storedConnection({ ...ssh, host } as ConnectionPatch));
  }
  assert.throws(() => storedConnections([ssh, ssh]), /重复/);
  assert.throws(() => connectionUrl("https://user:password@example.com", "api"));
  assert.throws(() => connectionUrl("https://example.com?key=secret", "api"));
  assert.throws(() => connectionUrl("https://example.com\nINJECTED=1", "api"));
  assert.throws(() => connectionUrl("https://example.com\t", "api"));
  assert.equal(connectionUrl("https://EXAMPLE.com:443/", "api"), "https://example.com");
});

test("existing SSH profiles default to container isolation including old non-isolated profiles", () => {
  const { isolation: _isolation, ...previous } = ssh;
  assert.deepEqual(storedConnection(previous as ConnectionPatch), ssh);
  assert.deepEqual(storedConnection({ ...ssh, isolation: "none" }), ssh);
  assert.deepEqual(storedConnection({ ...ssh, isolation: "privileged" } as unknown as ConnectionPatch), ssh);
});

test("existing SSH egress migrates to direct and relay paths are validated", () => {
  const { egress: _egress, relay: _relay, ...previous } = ssh;
  assert.deepEqual(storedConnection(previous as ConnectionPatch), ssh);
  assert.deepEqual(storedConnection({ ...ssh, egress: "relay", relay: { client: "/opt/relay/client", config: "/etc/relay/custom.yaml" } }),
    ssh);
  assert.deepEqual(storedConnection({ ...ssh, egress: "proxy" } as unknown as ConnectionPatch), ssh);
  for (const value of ["relative", "~/relay-client", "/opt/a b", "/opt/a\nb", "/opt/a:b", "/opt/../relay-client", "/opt/./client", "/a\u0000b", "/"]) {
    assert.throws(() => relaySettings({ client: value, config: DEFAULT_RELAY.config }), /绝对文件路径/);
    assert.throws(() => relaySettings({ client: DEFAULT_RELAY.client, config: value }), /绝对文件路径/);
  }
  assert.throws(() => relaySettings({ client: null, config: DEFAULT_RELAY.config } as unknown as typeof DEFAULT_RELAY), /绝对文件路径/);
  assert.throws(() => relaySettings(null as unknown as typeof DEFAULT_RELAY), /设置无效/);
});

test("credentials migrate only into the old direct profile and never cross to a new SSH host", () => {
  const original = { apiKey: "old-key", token: "old-token" };
  const legacy = legacyConnection(old);
  assert.deepEqual(connectionSecrets(original, "remote"), {});
  assert.deepEqual(connectionSecrets({ connections: Object.create({ remote: { apiKey: "inherited-secret" } }) }, "remote"), {});
  const migrated = patchConnectionSecrets(original, [legacy, storedConnection(ssh)], [{ id: "remote", apiKey: "classifier-key" }]);
  assert.deepEqual(migrated, { connections: { "legacy-direct": original, remote: {} } });
  assert.deepEqual(connectionSecrets(migrated, "legacy-direct"), original);
  const apiProfile = { ...ssh, authMode: "api-key" as const };
  const oldLogin = { connections: { remote: { apiKey: "obsolete-fixture" } } };
  const previous = [storedConnection(ssh)];
  assert.deepEqual(patchConnectionSecrets(oldLogin, [apiProfile], [], previous).connections?.remote, {});
  assert.ok(patchConnectionSecrets(oldLogin, [apiProfile], [{ id: "remote", apiKey: "replacement" }], previous).connections?.remote.apiKey === "replacement");
  const cleared = patchConnectionSecrets(migrated, [storedConnection(ssh)], [{ id: "remote", apiKey: "" }]);
  assert.deepEqual(cleared, { connections: { remote: {} } });
  assert.deepEqual(connectionSecrets(cleared, "legacy-direct"), { apiKey: undefined, token: undefined });
  assert.deepEqual(original, { apiKey: "old-key", token: "old-token" });
});

test("server login can start without a local key or manual token, while API mode needs its own key", () => {
  const login = { ...ssh, hasApiKey: false, hasToken: false } as const;
  const settings: Settings = { ...old, connections: [login], selectedConnectionId: "remote" };
  assert.equal(settingsNeedSetup(settings), false);
  assert.equal(settingsNeedSetup({ ...settings, connections: [{ ...login, authMode: "api-key" }] }), true);
  assert.equal(settingsNeedSetup({ ...settings, connections: [{ ...login, authMode: "api-key", hasApiKey: true }] }), false);
});

test("server settings show subscription scope and no-key escalation without exposing saved credentials", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { SettingsDialog } = await import("../src/renderer/src/SettingsDialog");
  const html = renderToStaticMarkup(createElement(SettingsDialog, { initialConnectionId: "remote", settings: { ...old, connections: [{ ...ssh, hasApiKey: false, hasToken: false }], selectedConnectionId: "remote" }, onClose: () => {}, onSave: async () => {} }));
  assert.match(html, /服务器上的 Claude 登录/);
  assert.match(html, /订阅额度只供本人使用/);
  assert.doesNotMatch(html, /分类器|API \/ 网关地址|type="password"/);
  assert.match(html, /登录 Claude/);
  assert.match(html, /<details><summary>高级<\/summary>/);
  assert.match(html, /退出登录/);
  assert.doesNotMatch(html, /检查登录|出口|认证方式|API key|网关|relay-client|autofocus/i);
  // 2026-11-23: the run mode and the running limit are owner options, hidden until the version is tapped 5 times.
  assert.doesNotMatch(html, /运行方式|isolation-select|同时运行的对话/);
  const owner = renderToStaticMarkup(createElement(SettingsDialog, { initialConnectionId: "remote", settings: { ...old, ownerOptions: true, connections: [{ ...ssh, hasApiKey: false, hasToken: false }], selectedConnectionId: "remote" }, onClose: () => {}, onSave: async () => {} }));
  const general = (ownerOptions: boolean) => renderToStaticMarkup(createElement(SettingsDialog, { settings: { ...old, ownerOptions }, onClose: () => {}, onSave: async () => {} }));
  assert.doesNotMatch(general(false), /同时运行的对话/);
  assert.match(general(true), /同时运行的对话/);
  // 2026-11-22: the one run-mode choice is the managed container or a preinstalled (platform-managed) server.
  assert.match(owner, /运行方式<select data-testid="isolation-select"><option value="container" selected="">容器（应用部署和启动）<\/option><option value="preinstalled">预装服务器（平台管理）<\/option><\/select>/);
  assert.doesNotMatch(html, /preinstalled-root/, "the data root only shows for a preinstalled server");
  const hiddenPreinstalled = renderToStaticMarkup(createElement(SettingsDialog, { initialConnectionId: "remote", settings: { ...old, connections: [{ ...ssh, isolation: "preinstalled", hasApiKey: false, hasToken: false }], selectedConnectionId: "remote" }, onClose: () => {}, onSave: async () => {} }));
  assert.doesNotMatch(hiddenPreinstalled, /preinstalled-root|运行方式/);
  const preinstalled = renderToStaticMarkup(createElement(SettingsDialog, { initialConnectionId: "remote", settings: { ...old, ownerOptions: true, connections: [{ ...ssh, isolation: "preinstalled", hasApiKey: false, hasToken: false }], selectedConnectionId: "remote" }, onClose: () => {}, onSave: async () => {} }));
  assert.match(preinstalled, /<option value="preinstalled" selected="">/);
  assert.match(preinstalled, /数据目录<input data-testid="preinstalled-root"[^>]*value="\/srv\/slot\/data\/cruntime"/);
  assert.match(preinstalled, /应用不启动、不停止它，也不碰容器/);
  assert.match(preinstalled, /应用把新版本装进数据目录，由镜像里的启动器换用/);
  const fields = html.match(/<fieldset[^>]*class="connection-fields"[^>]*>(.*?)<\/fieldset>/s)![1];
  assert.equal(fields.match(/<input /g)?.length, 2);
  assert.match(fields, /名称<input/);
  assert.match(fields, /SSH 主机<input/);
  assert.equal(fields.match(/<select/g), null, "no select until the owner options are shown");
  assert.equal(owner.match(/<fieldset[^>]*class="connection-fields"[^>]*>(.*?)<\/fieldset>/s)![1].match(/<select/g)?.length, 1, "then the run-mode select only");
  assert.doesNotMatch(fields, /<textarea/);
});

test("only confirmed logout offers login, unknown offers retry and success needs no action", async () => {
  const { RemoteProgress } = await import("../src/renderer/src/RemoteProgress");
  const { AUTH_MESSAGE } = await import("../src/shared/connections");
  for (const status of ["unknown", "logged-out", "logged-in"] as const) {
    const html = renderToStaticMarkup(createElement(RemoteProgress, { state: { connectionId: "remote", step: "ready", message: AUTH_MESSAGE[status], authStatus: status },
      onLogin() {}, onRetry() {} }));
    assert.ok(html.includes(AUTH_MESSAGE[status]));
    assert.equal(html.includes(">登录 Claude</button>"), status === "logged-out");
    assert.equal(html.includes(">重试</button>"), status === "unknown");
    assert.doesNotMatch(html, /autofocus/i);
  }
});

test("SSH migration persists once, retries only legacy key cleanup and leaves approval mode intact", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const isolation of ["none", "container"]) for (const egress of ["direct", "relay"]) for (const authMode of ["api-key", "claude-login"]) {
    const file = path.join(dir, [isolation, egress, authMode].join("-"));
    writeFileSync(file, JSON.stringify({ mode: "ask", connections: [{ ...ssh, isolation, egress, authMode }] }));
    const expectedChange = isolation === "none" || egress === "relay" || authMode === "api-key";
    const before = readFileSync(file, "utf8");
    const settings = readStoredSettings(file);
    assert.deepEqual(settings.connections, [ssh]);
    assert.equal(settings.mode, "ask");
    const after = readFileSync(file, "utf8");
    assert.equal(before !== after, expectedChange);
    assert.deepEqual(JSON.parse(after).connections, [ssh]);
    const warnings = takeStateWarnings();
    assert.equal(warnings.filter(w => w.includes("服务器连接已统一")).length, Number(expectedChange));
    assert.equal(warnings.some(w => w.includes("没有会话时按新配置重启")), isolation === "none" || egress === "relay");
    let decrypts = 0;
    retireDirectSettings(file, () => { decrypts++; throw Error("locked"); });
    retireDirectSettings(file, (retired, keys) => { decrypts++; assert.deepEqual(retired, []); assert.deepEqual(keys, [ssh.id]); });
    retireDirectSettings(file, () => { decrypts++; });
    assert.equal(decrypts, authMode === "api-key" ? 2 : 0);
    assert.equal(readStoredSettings(file).pendingApiKeyCleanup, undefined);
    assert.ok(!takeStateWarnings().some(w => w.includes("服务器连接已统一")));
  }
});

test("connection progress names each deployment step and escapes remote messages", async () => {
  const { RemoteProgress } = await import("../src/renderer/src/RemoteProgress");
  const html = renderToStaticMarkup(createElement(RemoteProgress, { state: { connectionId: "remote", isolation: "container", step: "deploy", message: "部署 <script>text</script>" } }));
  for (const label of ["检查环境", "准备容器镜像", "部署服务", "配置连接", "启动服务", "建立隧道"]) assert.ok(html.includes(label));
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test("connection status displays the active runtime and its applicable warnings", async () => {
  const { RemoteProgress } = await import("../src/renderer/src/RemoteProgress");
  const render = (state: Partial<RemoteState>) => renderToStaticMarkup(createElement(RemoteProgress, { state: { connectionId: "remote", step: "ready", message: "已连接", isolation: "container", ...state } }));
  assert.match(render({ runtime: { name: "podman", rootless: true, linger: true } }), /Podman 无 root/);
  assert.doesNotMatch(render({ runtime: { name: "podman", rootless: true } }), /服务会停止/);
  assert.match(render({ runtime: { name: "podman", rootless: true, linger: false } }), /完全退出服务器登录后，服务会停止/);
  assert.match(render({ runtime: { name: "docker", rootless: false } }), /Docker 以 root 运行守护进程，docker 组成员等同 root/);
  assert.doesNotMatch(render({ runtime: { name: "docker", rootless: true } }), /docker 组成员等同 root/);
  const direct = render({ isolation: "none", runtime: { name: "docker", rootless: false } });
  assert.match(direct, /直接运行/);
  assert.doesNotMatch(direct, /准备容器镜像|Docker|docker 组成员等同 root/);
  assert.match(direct, /直连 · 出口 IP：未知/);
  assert.match(render({ egress: "relay", egressIp: "203.0.113.7" }), /中转 · 出口 IP：203.0.113.7/);
  assert.match(render({ egress: "relay" }), /出口 IP 未能测得/);
  assert.doesNotMatch(render({ egress: "relay", egressIp: "203.0.113.7" }), /出口 IP 未能测得/);
});

test("the visible server alone determines the banner, including its idle or ready state", () => {
  const login: RemoteState = { connectionId: "login", step: "login", needsCode: true, loginUrl: "https://claude.ai/oauth/authorize", message: "等待授权码" };
  let states = updateRemoteStates([], login);
  for (const step of ["probe", "ready", "error"] as const) {
    states = updateRemoteStates(states, { connectionId: "other", step, message: step });
    assert.equal(visibleRemoteState(states, "login"), login);
  }
  states = updateRemoteStates(states, { connectionId: "login", step: "ready", authStatus: "logged-in", message: "已登录" });
  assert.equal(visibleRemoteState(states, "other")?.step, "error");
  states = updateRemoteStates(states, { connectionId: "other", step: "ready", message: "已连接" });
  assert.equal(visibleRemoteState(states, "other")?.step, "ready");
  assert.equal(visibleRemoteState(states, "new")?.step, "idle");
  assert.equal(visibleRemoteState(states), undefined);
  assert.equal(states.length, 2);
});

test("the connection banner can reopen login settings for a different connection than the default", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { SettingsDialog } = await import("../src/renderer/src/SettingsDialog");
  const settings: Settings = { ...old, connections: [{ ...ssh, id: "other", host: "second.invalid", hasApiKey: false, hasToken: false }, { ...ssh, hasApiKey: false, hasToken: false }], selectedConnectionId: "other" };
  const render = (initialConnectionId?: string, initialAdvanced = false) => renderToStaticMarkup(createElement(SettingsDialog, { settings, initialConnectionId, initialAdvanced, onClose: () => {}, onSave: async () => {} }));
  assert.match(render("remote"), /value="user@example.com:2222"/);
  assert.match(render(undefined, true), /value="second.invalid"/);
  assert.match(render(undefined, true), /<details open=""/);
  assert.match(render("removed"), /value="second.invalid"/);
});

test("owner options: a new server starts preinstalled; the hidden switch is read only as true", t => {
  assert.equal(NEW_SSH_SETTINGS.isolation, "preinstalled");
  assert.equal(NEW_SSH_SETTINGS.preinstalledRoot, DEFAULT_PREINSTALLED_ROOT);
  const profile = storedConnection({ id: "n1", name: "新服务器", kind: "ssh", host: "demo1", ...NEW_SSH_SETTINGS }, false);
  assert.equal(profile.kind === "ssh" && profile.isolation, "preinstalled");
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-owner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [value, expected] of [[true, true], [false, undefined], ["yes", undefined], [1, undefined]] as const) {
    const file = path.join(dir, String(value));
    writeFileSync(file, JSON.stringify({ mode: "ask", ownerOptions: value, connections: [ssh] }));
    assert.equal(readStoredSettings(file).ownerOptions, expected);
  }
});
