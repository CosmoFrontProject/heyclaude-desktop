// Settings, secrets (macOS Keychain via safeStorage) under the app's userData folder.
import { connectionIdentity } from "./session-connection";
import { validRunLimit } from "../shared/run-limit";
import { app, safeStorage } from "electron";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Connection, Mode, Settings, SettingsPatch, SessionMeta } from "../shared/types";
import { EFFORT_LEVELS, MODEL_ID } from "../../../src/protocol";
import { testLoopback, removeRetiredSecrets, connectionSecrets, connectionUrl, patchConnectionSecrets, storedConnections } from "./connection-settings";
import { readStoredSettings, retireDirectSettings, type StoredSettings } from "./settings-state";
import { isObject, readStateFile, reportStateWarning, writePrivateAtomic } from "./state-files";
import { normalizeNotificationPrefs, normalizeSidebarPrefs } from "../shared/ui-prefs";
import { memorySecrets } from "./test-secrets";

export interface Secrets { apiKey?: string; token?: string }
interface SecretStore extends Secrets { connections?: Record<string, Secrets> }

const dir = () => app.getPath("userData");
const settingsFile = () => path.join(dir(), "settings.json");
const secretsFile = () => path.join(dir(), "secrets.bin");
// Which connections hold a saved key or token, never the values: lets settings show “已保存” without decrypting
// secrets.bin, so the keychain is only opened when a secret is actually used or changed.
const secretsIndexFile = () => path.join(dir(), "secrets-index.json");

const writePrivate = writePrivateAtomic;
const readStored = () => readStoredSettings(settingsFile());

let secretsCache: SecretStore | null = null;
function readSecrets(): SecretStore {
  if (secretsCache) return secretsCache;
  if (memorySecrets()) {
    // A relaunched offline fixture can seed its loopback server in RAM again, without a keychain.
    const url = process.env.HEYCLAUDE_TEST_RESUME_URL;
    const token = process.env.HEYCLAUDE_TEST_RESUME_TOKEN;
    const profile = url && /^ws:\/\/127\.0\.0\.1:\d+$/.test(url)
      && readStored().connections?.find(c => c.kind === "direct" && testLoopback(c) && c.serverUrl === url);
    return (secretsCache = profile && token ? { connections: { [profile.id]: { token, apiKey: "mock-api-key" } } } : {});
  }
  const s = readStateFile<SecretStore>(secretsFile(), (data) => {
    const value: unknown = JSON.parse(safeStorage.decryptString(data));
    if (!isObject(value) || (value.connections !== undefined && !isObject(value.connections))) throw new Error("密钥结构无效");
    const entries = [value, ...Object.values(value.connections ?? {})];
    if (entries.some((entry) => !isObject(entry) || [entry.apiKey, entry.token].some((v) => v !== undefined && typeof v !== "string"))) throw new Error("密钥结构无效");
    return value as SecretStore;
  }, () => ({})) ?? {};
  secretsCache = s;
  writeIndex(s);
  return s;
}

type Flags = { apiKey?: boolean; token?: boolean };
let indexCache: Record<string, Flags> | null | undefined;

function writeIndex(store: SecretStore) {
  if (memorySecrets()) return;
  const ids = new Set([...Object.keys(store.connections ?? {}), ...(store.apiKey || store.token ? ["legacy-direct"] : [])]);
  const connections: Record<string, Flags> = {};
  for (const id of ids) {
    const sec = connectionSecrets(store, id);
    if (sec.apiKey || sec.token) connections[id] = { ...(sec.apiKey ? { apiKey: true } : {}), ...(sec.token ? { token: true } : {}) };
  }
  try { writePrivate(secretsIndexFile(), JSON.stringify({ version: 1, connections })); indexCache = connections; }
  catch { indexCache = null; } // Only a convenience: without it the flags are guessed until the next real read.
}

function readIndex(): Record<string, Flags> | null {
  if (indexCache !== undefined) return indexCache;
  try {
    const value: unknown = JSON.parse(readFileSync(secretsIndexFile(), "utf8"));
    const ok = isObject(value) && value.version === 1 && isObject(value.connections)
      && Object.values(value.connections).every((f) => isObject(f) && [f.apiKey, f.token].every((v) => v === undefined || typeof v === "boolean"));
    return (indexCache = ok ? (value as { connections: Record<string, Flags> }).connections : null);
  } catch { return (indexCache = null); }
}

/** Whether a connection has a saved key or token, read without the keychain whenever possible. */
function savedFlags(c: Pick<Connection, "id" | "kind" | "authMode">): Flags {
  if (memorySecrets() || secretsCache) return (({ apiKey, token }) => ({ apiKey: !!apiKey, token: !!token }))(connectionSecrets(readSecrets(), c.id));
  const index = readIndex();
  if (index) return Object.hasOwn(index, c.id) ? index[c.id] : {};
  // No index yet (first run of this version): nothing saved if there is no secrets file and nothing to import.
  if (!existsSync(secretsFile())) return {};
  // Otherwise assume what this connection could hold. The real check happens when it is used, and fills the index.
  return { apiKey: c.authMode === "api-key", token: c.kind === "direct" };
}

/** Only connections that send a key (API key auth) or a token (direct address) need the secrets file. */
export function needsSecrets(c: Pick<Connection, "kind" | "authMode">): boolean {
  return c.kind === "direct" || c.authMode === "api-key";
}

export function secrets(id = readStored().selectedConnectionId!): Secrets {
  return connectionSecrets(readSecrets(), id);
}

function saveSecrets(s: SecretStore) {
  if (memorySecrets()) { secretsCache = s; return; }
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统钥匙串不可用，无法安全保存密钥");
  writePrivate(secretsFile(), safeStorage.encryptString(JSON.stringify(s)));
  secretsCache = s;
  writeIndex(s);
}

/** Distribute existing sidebar pins once, after the session files have acquired their spaces. */
export function migrateSidebar(list: (id: string) => SessionMeta[]) {
  const cur = readStored();
  const prefs = cur.sidebar;
  if (!prefs || cur.sidebarByConnection) return;
  try {
    cur.sidebarByConnection = Object.fromEntries(cur.connections!.map(({ id }) => {
      const sessions = list(id);
      const sessionIds = new Set(sessions.map(s => s.id));
      const projects = new Set(sessions.map(s => s.workspace));
      return [id, { groupBy: prefs.groupBy, pinnedSessions: prefs.pinnedSessions.filter(s => sessionIds.has(s)),
        pinnedProjects: prefs.pinnedProjects.filter(p => projects.has(p)) }];
    }));
    delete cur.sidebar;
    writePrivate(settingsFile(), JSON.stringify(cur, null, 2));
  } catch {
    reportStateWarning("sidebar-migration", "未能分配旧的侧栏置顶，原设置已保留。");
  }
}

// Only the migration sees retired addresses, to route the pre-space transcripts to their original owners.
export function migrationSettings() {
  const settings = readStored();
  return { selected: settings.selectedConnectionId, profiles: settings.connections!.map(c => ({ ...c, hasApiKey: false, hasToken: false })) };
}

export function retireDirectConnections() {
  retireDirectSettings(settingsFile(), (ids, apiKeyIds) => {
    // Do not use readStateFile's corrupt-state fallback here: a decryption failure may be temporary.
    if (!memorySecrets() && existsSync(secretsFile())) {
      const previous: unknown = JSON.parse(safeStorage.decryptString(readFileSync(secretsFile())));
      if (!isObject(previous) || (previous.connections !== undefined && !isObject(previous.connections))) throw new Error("密钥结构无效");
      saveSecrets(removeRetiredSecrets(previous, ids, apiKeyIds));
    } else if (memorySecrets()) {
      saveSecrets(removeRetiredSecrets(readSecrets(), ids, apiKeyIds));
    } else writeIndex({});
  });
}

export function getSettings(): Settings {
  const s = readStored();
  const connections = s.connections!.filter(c => c.kind === "ssh" || testLoopback(c)).map((c) => { const f = savedFlags(c); return { ...c, hasApiKey: c.authMode === "api-key" && !!f.apiKey, hasToken: !!f.token }; });
  const selected = connections.find((c) => c.id === s.selectedConnectionId)!;
  const { sidebarByConnection, pendingDirectCleanup: _pendingCleanup, pendingApiKeyCleanup: _pendingKeys, ...globalSettings } = s;
  const sidebar = sidebarByConnection && selected ? new Map(Object.entries(sidebarByConnection)).get(selected.id) : s.sidebar;
  return { ...globalSettings, sidebar, connections, apiBaseUrl: selected?.apiBaseUrl ?? s.apiBaseUrl,
    serverUrl: selected?.kind === "direct" ? selected.serverUrl : s.serverUrl,
    hasApiKey: !!selected?.hasApiKey, hasToken: !!selected?.hasToken };
}

/** 某台服务器侧栏里置顶的会话（自动归档跳过它们）。 */
export function pinnedSessions(owner: string): string[] {
  const s = readStored();
  const prefs = s.sidebarByConnection ? new Map(Object.entries(s.sidebarByConnection)).get(owner) : owner === s.selectedConnectionId ? s.sidebar : undefined;
  return prefs?.pinnedSessions ?? [];
}

export function selectedConnection(): Connection {
  const s = getSettings();
  return s.connections!.find((c) => c.id === s.selectedConnectionId)!;
}

const MODES: Mode[] = ["ask", "acceptEdits", "auto"];

export function saveSettings(patch: SettingsPatch & { lastWorkspace?: string }): Settings {
  const cur = readStored();
  const next: StoredSettings = { ...cur };
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : undefined);
  if (patch.connections !== undefined) {
    next.connections = storedConnections(patch.connections);
    if (cur.lastWorkspaceConnectionId) {
      const old = cur.connections?.find(c => c.id === cur.lastWorkspaceConnectionId);
      const current = next.connections.find(c => c.id === cur.lastWorkspaceConnectionId);
      if (!old || !current || connectionIdentity(old) !== connectionIdentity(current)
        || (old.kind === "ssh" && current.kind === "ssh" && (old.isolation !== current.isolation || old.preinstalledRoot !== current.preinstalledRoot)))
        delete next.lastWorkspaceConnectionId;
    }
    if (next.connections.some(c => cur.pendingDirectCleanup?.includes(c.id))) throw new Error("旧连接的密钥尚待清理，请重新添加服务器");
  }
  if (patch.selectedConnectionId !== undefined) {
    if (!next.connections!.some((c) => c.id === patch.selectedConnectionId)) throw new Error("请选择有效的服务器");
    next.selectedConnectionId = patch.selectedConnectionId;
  }
  if (!next.connections!.some((c) => c.id === next.selectedConnectionId)) next.selectedConnectionId = next.connections![0]?.id;
  const selected = next.connections!.find((c) => c.id === next.selectedConnectionId)!;
  if (patch.serverUrl !== undefined || patch.token !== undefined) throw new Error("请通过 SSH 添加服务器");
  if (selected?.authMode === "api-key" && str(patch.apiBaseUrl)) {
    next.apiBaseUrl = selected.apiBaseUrl = connectionUrl(patch.apiBaseUrl, "api");
  }
  if (typeof patch.model === "string") {
    if (patch.model.trim() && !MODEL_ID.test(patch.model.trim())) throw new Error("型号无效");
    next.model = patch.model.trim();
  }
  if (patch.effort !== undefined) {
    if (!EFFORT_LEVELS.includes(patch.effort)) throw new Error("推理强度无效");
    next.effort = patch.effort;
  }
  if (patch.mode && MODES.includes(patch.mode)) next.mode = patch.mode;
  if (patch.maxRunning !== undefined) {
    if (!validRunLimit(patch.maxRunning)) throw new Error("同时运行的对话须为 1 到 16 的整数");
    next.maxRunning = patch.maxRunning;
  }
  if (typeof patch.promptSuggestions === "boolean") next.promptSuggestions = patch.promptSuggestions;
  if (patch.theme !== undefined) {
    if (patch.theme !== "system" && patch.theme !== "light" && patch.theme !== "dark") throw new Error("外观选项无效");
    if (patch.theme === "system") delete next.theme; else next.theme = patch.theme;
  }
  if (typeof patch.autoResume === "boolean") next.autoResume = patch.autoResume;
  if (typeof patch.autoArchive === "boolean") { if (patch.autoArchive) delete next.autoArchive; else next.autoArchive = false; }
  if (typeof patch.allowBroadWorkspace === "boolean") next.allowBroadWorkspace = patch.allowBroadWorkspace;
  if (typeof patch.localSkills === "boolean") next.localSkills = patch.localSkills;
  if (typeof patch.localUi === "boolean") next.localUi = patch.localUi;
  if (typeof patch.localUiAutoVerify === "boolean") next.localUiAutoVerify = patch.localUiAutoVerify;
  if (typeof patch.ownerOptions === "boolean") { if (patch.ownerOptions) next.ownerOptions = true; else delete next.ownerOptions; }
  if (patch.mobile) next.mobile = patch.mobile;
  if (typeof patch.lastWorkspace === "string") {
    next.lastWorkspace = patch.lastWorkspace;
    next.lastWorkspaceConnectionId = next.selectedConnectionId;
  }
  // Issue #20: display preferences only; none of them changes what may run.
  if (patch.notifications !== undefined) next.notifications = { ...next.notifications, ...normalizeNotificationPrefs(patch.notifications) };
  if (patch.sidebar !== undefined || patch.selectedConnectionId !== undefined || patch.connections !== undefined) {
    const prefs = new Map(Object.entries(cur.sidebarByConnection ?? (cur.sidebar ? { [cur.selectedConnectionId!]: cur.sidebar } : {})));
    const sidebar = normalizeSidebarPrefs(patch.sidebar);
    if (sidebar) prefs.set(next.selectedConnectionId!, sidebar);
    next.sidebarByConnection = Object.fromEntries(prefs);
    delete next.sidebar;
  }
  const secretPatches = [...(patch.connections ?? [])];
  if (selected && typeof patch.apiKey === "string") secretPatches.push({ ...selected, apiKey: patch.apiKey });
  if (secretPatches.some(c => c.kind === "ssh" && (typeof c.token === "string" || typeof c.apiKey === "string"))) throw new Error("SSH 连接使用服务器上的 Claude 登录");
  const changedSecrets = secretPatches.some((p) => typeof p.apiKey === "string" || typeof p.token === "string");
  // Rewrite the secrets only when a key or token changes, or a connection that holds one is removed or switched to
  // Claude login (its key is dropped). Renaming, selecting or editing other fields never opens the keychain.
  const dropsSecret = !!patch.connections && cur.connections!.some((old) => {
    const f = savedFlags(old);
    if (!f.apiKey && !f.token) return false;
    const now = next.connections!.find((c) => c.id === old.id);
    return !now || (!!f.apiKey && old.authMode === "api-key" && now.authMode === "claude-login");
  });
  if (changedSecrets || dropsSecret) {
    saveSecrets(patchConnectionSecrets(readSecrets(), next.connections!, secretPatches, cur.connections));
  }
  writePrivate(settingsFile(), JSON.stringify(next, null, 2));
  return getSettings();
}
