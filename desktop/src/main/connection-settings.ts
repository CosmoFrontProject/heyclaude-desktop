import { MANAGED_SETTINGS, DEFAULT_SERVER_API_BASE_URL, DEFAULT_PREINSTALLED_ROOT, validPreinstalledRoot } from "../shared/connections";
import type { Connection, ConnectionPatch, Settings } from "../shared/types";
import { serverKey } from "../../../src/client/server-key";
import { parseHost } from "./remote/ssh-config";
import { DEFAULT_RELAY } from "../shared/relay-settings";

export type StoredConnection = Omit<Extract<Connection, { kind: "ssh" }>, "hasApiKey" | "hasToken">
  | Omit<Extract<Connection, { kind: "direct" }>, "hasApiKey" | "hasToken">;
export interface ConnectionSecrets { apiKey?: string; token?: string }
export interface StoredSecrets extends ConnectionSecrets { connections?: Record<string, ConnectionSecrets> }

export function connectionSecrets(store: StoredSecrets, id: string): ConnectionSecrets {
  const existing = store.connections && Object.hasOwn(store.connections, id) ? store.connections[id] : undefined;
  return { ...(existing ?? (id === "legacy-direct" ? { apiKey: store.apiKey, token: store.token } : {})) };
}

export function removeRetiredSecrets(store: StoredSecrets, ids: string[], apiKeyIds: string[] = []): StoredSecrets {
  const connections = { ...store.connections };
  for (const id of ids) delete connections[id];
  for (const id of apiKeyIds) {
    if (!Object.hasOwn(connections, id)) continue;
    const { apiKey: _removed, ...rest } = connections[id];
    connections[id] = rest;
  }
  // Only direct-address retirement also removes the pre-profile, top-level credentials.
  return ids.length ? { connections } : { ...store, connections };
}

export function patchConnectionSecrets(store: StoredSecrets, connections: StoredConnection[], patches: Array<ConnectionSecrets & { id: string }>, previous: StoredConnection[] = connections): StoredSecrets {
  const next = Object.fromEntries(connections.map((c) => [c.id, connectionSecrets(store, c.id)]));
  // An old login profile could hold a key for local approvals. Never reuse it for a server.
  for (const profile of previous) if (profile.authMode === "claude-login" && Object.hasOwn(next, profile.id)) delete next[profile.id].apiKey;
  for (const p of patches) {
    const sec = Object.hasOwn(next, p.id) ? next[p.id] : undefined;
    if (!sec) continue;
    for (const key of ["apiKey", "token"] as const) {
      if (typeof p[key] !== "string") continue;
      if (p[key]!.trim()) sec[key] = p[key]!.trim(); else delete sec[key];
    }
  }
  for (const profile of connections) if (profile.authMode === "claude-login") delete next[profile.id].apiKey;
  return { connections: next };
}

export function connectionUrl(value: unknown, kind: "api" | "server"): string {
  if (typeof value !== "string" || /[\x00-\x20\x7f]/.test(value)) throw new Error("连接地址不能包含空格或控制字符");
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("连接地址无效"); }
  const schemes = kind === "api" ? ["http:", "https:"] : ["ws:", "wss:"];
  if (!schemes.includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error(kind === "api" ? "API 地址须为 http:// 或 https://，不能包含账号、密码或查询参数" : "服务器地址须为 ws:// 或 wss://，不能包含账号、密码或查询参数");
  }
  return url.href.replace(/\/+$/, "");
}

export function testLoopback(value: Pick<Extract<Connection, { kind: "direct" }>, "testLoopback" | "serverUrl">, env = process.env, packaged = !!process.versions.electron && !process.defaultApp): boolean {
  return !packaged && !env.ELECTRON_RENDERER_URL && !!env.HEYCLAUDE_USER_DATA && env.HEYCLAUDE_TEST_LOOPBACK === "1" && value.testLoopback === true
    && /^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(value.serverUrl);
}

export function storedConnection(value: ConnectionPatch, readingLegacy = false): StoredConnection {
  serverKey(value?.id);
  if (typeof value.name !== "string" || !value.name.trim() || value.name.length > 120) throw new Error("请填写服务器名称（最多 120 个字符）");
  const base = { id: value.id, name: value.name.trim() };
  if (value.kind === "ssh") {
    parseHost(value.host);
    const managed = { ...base, kind: "ssh" as const, host: value.host, ...MANAGED_SETTINGS, relay: { ...DEFAULT_RELAY } };
    if (value.isolation !== "preinstalled") return managed;
    // A preinstalled server (platform-managed) keeps its run mode and data root; everything else is the managed default.
    // A bad root read from disk falls back to the default instead of making the whole settings file unreadable.
    let preinstalledRoot = DEFAULT_PREINSTALLED_ROOT;
    try { preinstalledRoot = validPreinstalledRoot(value.preinstalledRoot ?? DEFAULT_PREINSTALLED_ROOT); }
    catch (error) { if (!readingLegacy) throw error; }
    return { ...managed, isolation: "preinstalled", preinstalledRoot };
  }
  if (value.kind !== "direct") throw new Error("服务器连接类型无效");
  const apiBaseUrl = value.authMode === "claude-login" ? DEFAULT_SERVER_API_BASE_URL : connectionUrl(value.apiBaseUrl, "api");
  if (testLoopback(value)) return { ...base, apiBaseUrl, kind: "direct", testLoopback: true, authMode: value.authMode, serverUrl: connectionUrl(value.serverUrl, "server") };
  if (!readingLegacy) throw new Error("请通过 SSH 添加服务器");
  return { ...base, apiBaseUrl, kind: "direct", authMode: "api-key", serverUrl: connectionUrl(value.serverUrl, "server") };
}

export function storedConnections(values: ConnectionPatch[], readingLegacy = false): StoredConnection[] {
  if (!Array.isArray(values) || values.length > 50) throw new Error("最多可配置 50 个服务器连接");
  const result = values.map(c => storedConnection(c, readingLegacy));
  if (new Set(result.map((c) => c.id.toLowerCase())).size !== result.length) throw new Error("服务器标识不能重复");
  return result;
}

export function legacyConnection(settings: Pick<Settings, "serverUrl" | "apiBaseUrl">): StoredConnection {
  return { id: "legacy-direct", name: "直接地址", kind: "direct", authMode: "api-key", serverUrl: settings.serverUrl, apiBaseUrl: settings.apiBaseUrl };
}
