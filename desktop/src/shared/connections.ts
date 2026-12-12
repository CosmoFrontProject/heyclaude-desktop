import type { Connection, RemoteAuthStatus, RemoteState, Settings } from "./types";

// Used to configure the remote CLI. Desktop networking never sends a request to this URL.
export const DEFAULT_SERVER_API_BASE_URL = "https://api.anthropic.com";

export const MANAGED_SETTINGS = {
  authMode: "claude-login", apiBaseUrl: DEFAULT_SERVER_API_BASE_URL,
  isolation: "container", egress: "direct", nativeAuto: true, stripBetas: false,
} as const;

/** The data root of a preinstalled server (the platform's persistent volume); see docs/preinstalled-server.md. */
export const DEFAULT_PREINSTALLED_ROOT = "/srv/slot/data/cruntime";
/** Where images before 2026-11-24 kept it; their launcher (and the new one's first start) moves it to the default. */
export const LEGACY_PREINSTALLED_ROOT = "/srv/slot/data/heyclaude";
/**
 * A connection set to either of the two image defaults follows the data wherever the server keeps it: the new place
 * first, the old one for a slot still on an old image (desktop/src/main/remote/index.ts resolveRoot). A data root set by
 * hand is used as it is.
 */
export const IMAGE_PREINSTALLED_ROOTS: readonly string[] = [DEFAULT_PREINSTALLED_ROOT, LEGACY_PREINSTALLED_ROOT];

/** What a server added in the settings starts as: a preinstalled (platform managed) one under the default data root. */
export const NEW_SSH_SETTINGS = { ...MANAGED_SETTINGS, isolation: "preinstalled", preinstalledRoot: DEFAULT_PREINSTALLED_ROOT } as const;

/**
 * A preinstalled server's data root: absolute, normalized, no whitespace, colon or control characters, short enough that
 * `<root>/run/server.sock` fits a Unix socket path. The remote scripts check the same rules again (scripts.ts `fixedRoot`).
 */
export function validPreinstalledRoot(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value === "/" || value.length > 80 || value.endsWith("/")
    || /[\s:\\\x00-\x1f\x7f]/.test(value) || value.includes("//") || value.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("预装服务器的数据目录必须是绝对路径（例如 /srv/slot/data/cruntime），不含空格、冒号和 . / .. ，最长 80 个字符");
  }
  return value;
}

export const AUTH_MESSAGE: Record<RemoteAuthStatus, string> = {
  "logged-in": "Claude 已登录", "logged-out": "未登录", unknown: "无法确认登录状态",
};

export function availableConnections(settings: Settings): Connection[] {
  return settings.connections ?? [];
}

export function settingsNeedSetup(settings: Settings): boolean {
  const connections = availableConnections(settings);
  const selected = connections.find((c) => c.id === settings.selectedConnectionId) ?? connections[0];
  if (!selected || (selected.authMode === "api-key" && !selected.hasApiKey)) return true;
  return selected.kind === "ssh" ? !selected.host : !selected.hasToken;
}

export function updateRemoteStates(states: RemoteState[], next: RemoteState): RemoteState[] {
  return [...states.filter((state) => state.connectionId !== next.connectionId), next];
}

export function visibleRemoteState(states: RemoteState[], connectionId?: string): RemoteState | undefined {
  if (!connectionId) return;
  return states.find(state => state.connectionId === connectionId) ?? { connectionId, step: "idle", message: "未连接" };
}

export function connectionSummary(profile: Connection) {
  return profile.kind === "direct" ? profile.serverUrl : [
    profile.isolation === "container" ? "容器" : profile.isolation === "preinstalled" ? "预装服务器" : "直接运行",
    profile.egress === "relay" ? "中转" : "直连",
    profile.authMode === "api-key" ? "API key" : "Claude 登录",
  ].join(" · ");
}
