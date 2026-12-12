import { DEFAULT_MAX_RUNNING, validRunLimit } from "../shared/run-limit";
import { MANAGED_SETTINGS, DEFAULT_SERVER_API_BASE_URL } from "../shared/connections";
import { validMobileIdleHours, type EffortLevel, type Mode, type NotificationPrefs, type SidebarPrefs } from "../shared/types";
import { EFFORT_LEVELS } from "../../../src/protocol";
import { normalizeNotificationPrefs, normalizeSidebarPrefs } from "../shared/ui-prefs";
import { testLoopback, legacyConnection, storedConnections, type StoredConnection } from "./connection-settings";
import { isObject, readStateFile, reportStateWarning, writePrivateAtomic } from "./state-files";
import fs from "node:fs";
import path from "node:path";

export interface StoredSettings {
  serverUrl: string;
  apiBaseUrl: string;
  model: string;
  /** The effort the user last picked (start page or a conversation); new conversations start with it. */
  effort?: EffortLevel;
  /**
   * Written with every settings file from 2026-12-07, when the default effort became medium. Older files stored the
   * old default "high" with any model pick, so without this marker a stored "high" is dropped once (back to the default);
   * other levels were the user's own choice and are kept.
   */
  effortReset?: true;
  mode: Mode;
  autoResume: boolean;
  /** 超过 14 天没交互的会话自动归档；只在关掉时写入 false。 */
  autoArchive?: boolean;
  promptSuggestions: boolean;
  /**
   * Written with every settings file from 2026-12-07: its promptSuggestions is a choice made while the default is off.
   * Older files always stored `true` (the old default), so without this marker the stored value is ignored once and
   * suggestions start off; turning them on again afterwards is kept.
   */
  promptSuggestionsReset?: true;
  /** 外观: light or dark; absent follows the system. */
  theme?: "light" | "dark";
  maxRunning: number;
  allowBroadWorkspace: boolean;
  /** Tell Claude about the skills in ~/.claude/skills and let its read tools read that folder. On unless turned off. */
  localSkills: boolean;
  /** Local UI: give Claude the preview browser and window capture tools. Off unless turned on (owner's decision 2026-12-07). */
  localUi: boolean;
  /** Local UI: Claude checks UI changes in the preview on its own before it finishes (auto-verify). On unless turned off. */
  localUiAutoVerify: boolean;
  /** Owner switch (tap the version 5 times): show the run mode of SSH servers and the limit of conversations running at once. Display only. */
  ownerOptions?: boolean;
  lastWorkspace?: string;
  lastWorkspaceConnectionId?: string;
  mobile?: import("../shared/types").MobileSettings;
  connections?: StoredConnection[];
  pendingDirectCleanup?: string[];
  pendingApiKeyCleanup?: string[];
  selectedConnectionId?: string;
  notifications?: NotificationPrefs;
  sidebar?: SidebarPrefs;
  sidebarByConnection?: Record<string, SidebarPrefs>;
}
// "auto" is only the default for a new install (no settings file). When an existing file cannot be
// read or holds no valid mode, the user's choice is unknown, so fall back to asking every time.
const MODES = ["ask", "acceptEdits", "auto"];
const FALLBACK_MODE: Mode = "ask";
const fellBack = new Set<string>();
const DEFAULTS: StoredSettings = {
  serverUrl: "ws://127.0.0.1:18787",
  apiBaseUrl: DEFAULT_SERVER_API_BASE_URL,
  model: "",
  mode: "auto",
  autoResume: true,
  // Off unless the user turns it on (owner, 2026-12-07): generating a suggestion reads the whole conversation once more each turn.
  promptSuggestions: false,
  maxRunning: DEFAULT_MAX_RUNNING,
  allowBroadWorkspace: false,
  localSkills: true,
  localUi: false,
  localUiAutoVerify: true,
};

function setAsideBefore(file: string): boolean {
  const prefix = path.basename(file) + ".";
  try { return fs.readdirSync(path.dirname(file)).some((name) => name.startsWith(prefix) && /\.(?:corrupt|unreadable)-/.test(name.slice(prefix.length - 1))); }
  catch { return false; }
}

export function readStoredSettings(file: string): StoredSettings {
  const stored: StoredSettings = { ...DEFAULTS };
  let missing = false;
  const raw = readStateFile(file, (data) => {
    const value: unknown = JSON.parse(data.toString("utf8"));
    if (!isObject(value)) throw new Error("设置结构无效");
    if (value.connections !== undefined) storedConnections(value.connections, true);
    return value;
  }, () => { missing = true; return undefined; }, { remember: true });
  // Issue #72 D: a file set aside earlier means this is not a new install, even if writing the fallback failed then
  // (or the app restarted since): never return to the new-install default Auto.
  if (!raw && missing && !fellBack.has(file) && setAsideBefore(file)) fellBack.add(file);
  if (!raw && (!missing || fellBack.has(file))) {
    stored.mode = FALLBACK_MODE;
    if (!missing) {
      // The unreadable file was set aside (or left in place); record the fallback so the next read,
      // including after a restart, does not see a missing file and return to the new-install default.
      fellBack.add(file);
      try { writePrivateAtomic(file, JSON.stringify({ mode: FALLBACK_MODE }, null, 2)); } catch { /* original kept; next read falls back again */ }
      reportStateWarning(`${file}#mode`, "设置文件读不出来，审批模式已改回“每次询问”；需要 Auto 或自动编辑请重新选择。");
    }
  }
  if (raw) {
    for (const key of ["serverUrl", "apiBaseUrl", "model", "lastWorkspace", "lastWorkspaceConnectionId", "selectedConnectionId"] as const) {
      if (typeof raw[key] === "string") stored[key] = raw[key];
    }
    if (EFFORT_LEVELS.includes(raw.effort) && (raw.effortReset === true || raw.effort !== "high")) stored.effort = raw.effort;
    if (MODES.includes(raw.mode)) stored.mode = raw.mode;
    else {
      stored.mode = FALLBACK_MODE;
      reportStateWarning(`${file}#mode`, "设置文件里的审批模式无效，已改回“每次询问”；需要 Auto 或自动编辑请重新选择。");
    }
    if (isObject(raw.mobile) && typeof raw.mobile.enabled === "boolean") {
      const { enabled, port, idleHours } = raw.mobile;
      stored.mobile = { enabled, ...(Number.isInteger(port) && port >= 20000 && port <= 60000 ? { port } : {}),
        // Anything but one of the offered choices falls back to the default four hours (never to "一直开着").
        ...(validMobileIdleHours(idleHours) ? { idleHours } : {}) };
    }
    if (validRunLimit(raw.maxRunning)) stored.maxRunning = raw.maxRunning;
    if (raw.promptSuggestionsReset === true && typeof raw.promptSuggestions === "boolean") stored.promptSuggestions = raw.promptSuggestions;
    if (raw.theme === "light" || raw.theme === "dark") stored.theme = raw.theme;
    if (typeof raw.autoResume === "boolean") stored.autoResume = raw.autoResume;
    if (raw.autoArchive === false) stored.autoArchive = false;
    if (typeof raw.allowBroadWorkspace === "boolean") stored.allowBroadWorkspace = raw.allowBroadWorkspace;
    if (typeof raw.localSkills === "boolean") stored.localSkills = raw.localSkills;
    if (typeof raw.localUi === "boolean") stored.localUi = raw.localUi;
    if (typeof raw.localUiAutoVerify === "boolean") stored.localUiAutoVerify = raw.localUiAutoVerify;
    if (raw.ownerOptions === true) stored.ownerOptions = true;
    for (const field of ["pendingDirectCleanup", "pendingApiKeyCleanup"] as const) {
      if (Array.isArray(raw[field])) stored[field] = raw[field].filter((id: unknown) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id));
    }
    if (raw.connections) stored.connections = storedConnections(raw.connections, true);
    else if (typeof raw.serverUrl === "string") stored.connections = [legacyConnection(stored)];
    const notifications = normalizeNotificationPrefs(raw.notifications);
    if (notifications) stored.notifications = notifications;
    const sidebar = normalizeSidebarPrefs(raw.sidebar);
    if (sidebar) stored.sidebar = sidebar;
    if (isObject(raw.sidebarByConnection)) stored.sidebarByConnection = Object.fromEntries(
      Object.entries(raw.sidebarByConnection).flatMap(([id, value]) => {
        const prefs = normalizeSidebarPrefs(value);
        return prefs ? [[id, prefs]] : [];
      }));
  }
  stored.promptSuggestionsReset = true;
  stored.effortReset = true;
  stored.connections ??= [];
  if (!stored.connections.some((c) => c.id === stored.selectedConnectionId)) stored.selectedConnectionId = stored.connections[0]?.id;
  if (Array.isArray(raw?.connections)) {
    const changed = raw.connections.filter((c, i) => {
      const normalized = stored.connections![i];
      // Compared with the normalized profile: a preinstalled server keeps its own run mode and data root.
      return normalized.kind === "ssh" && (Object.keys(MANAGED_SETTINGS).some((key) => c[key] !== (normalized as Record<string, unknown>)[key])
        || (normalized.isolation === "preinstalled" && c.preinstalledRoot !== normalized.preinstalledRoot)
        || (c.relay && (c.relay.client !== normalized.relay?.client || c.relay.config !== normalized.relay?.config)));
    });
    if (changed.length) {
      const keys = changed.filter(c => c.authMode === "api-key").map(c => c.id);
      if (keys.length) stored.pendingApiKeyCleanup = [...new Set([...(stored.pendingApiKeyCleanup ?? []), ...keys])];
      const selected = stored.connections.find(c => c.id === stored.selectedConnectionId);
      if (selected) stored.apiBaseUrl = selected.apiBaseUrl;
      // Issue #72 D: the normalized settings are used either way; a failed write is tried again at the next read.
      try { writePrivateAtomic(file, JSON.stringify(stored, null, 2)); }
      catch { reportStateWarning(file + "#managed-write", "服务器连接的新配置没能写回设置文件（磁盘或权限问题），这次先按新配置运行，下次读取时会再写。"); }
      const restart = changed.some(c => c.isolation === "none" || c.egress === "relay");
      reportStateWarning(file + "#managed", "服务器连接已统一为容器隔离、服务器直连、服务器上的 Claude 登录。"
        + (restart ? "服务器会在没有会话时按新配置重启。" : ""));
    }
  }
  return stored;
}


// Persist the disabled profiles before opening the vault. A locked keychain must not
// enable the old transport or prevent opening the read-only archive.
export function retireDirectSettings(file: string, clean: (ids: string[], apiKeyIds: string[]) => void) {
  const s = readStoredSettings(file);
  const retired = s.connections!.filter(c => c.kind === "direct" && !testLoopback(c)).map(c => c.id);
  if (retired.length) {
    s.connections = s.connections!.filter(c => !retired.includes(c.id));
    if (!s.connections.some(c => c.id === s.selectedConnectionId)) s.selectedConnectionId = s.connections[0]?.id;
    s.serverUrl = "";
    s.pendingDirectCleanup = [...new Set([...(s.pendingDirectCleanup ?? []), ...retired])];
    // Issue #72 D: without the saved list the vault must not be opened; the app still starts (direct connections
    // are refused when used) and the next launch tries again.
    try { writePrivateAtomic(file, JSON.stringify(s, null, 2)); }
    catch {
      reportStateWarning("retired-direct-write", "停用直接地址连接的设置没能写入磁盘（磁盘或权限问题），下次启动会再试。");
      return;
    }
    reportStateWarning("retired-direct", "直接地址连接已停用，以后请通过 SSH 服务器连接；原来的会话记录仍可在未归属的历史里查看");
  }
  if (!s.pendingDirectCleanup?.length && !s.pendingApiKeyCleanup?.length) return;
  try {
    clean(s.pendingDirectCleanup ?? [], s.pendingApiKeyCleanup ?? []);
    delete s.pendingApiKeyCleanup;
    delete s.pendingDirectCleanup;
    writePrivateAtomic(file, JSON.stringify(s, null, 2));
  } catch {
    reportStateWarning("retired-secrets", "旧连接的密钥清理尚未完成。请解锁钥匙串后重新启动。");
  }
}
