export interface PluginSessions {
  sessions: { id: string; title: string; status: string; live: boolean; contextTokens?: number; lastTurnEndedAt?: number }[];
}
export interface StatusText { text: string; tone: "normal" | "warn" }
export interface PluginInfo {
  id: string; name: string; version: string; permissions: string[]; hash?: string; description?: string;
  status: "disabled" | "enabled" | "changed" | "stopped"; reason?: string;
  memoryKiB?: number; processId?: number; logs: string[]; value?: StatusText;
}
export interface PluginList { safe: boolean; directory: string; plugins: PluginInfo[]; official?: { keepWarm: boolean } }
export interface PluginBridge {
  list(refresh?: boolean): Promise<PluginList>;
  action(action: "enable" | "disable" | "delete" | "disableAll" | "openFolder" | "prepareFolder", id?: string, hash?: string): Promise<void>;
  onChange(listener: () => void): () => void;
  /** Official plugins: on or off for the whole app. */
  setOfficial(id: "keep-warm", on: boolean): Promise<void>;
  /** Official keep warm for one conversation. */
  keepWarm(sessionId: string, on: boolean, limitMs?: number): Promise<void>;
}
export function permissionLabel(permission: string) {
  if (permission === "session.observe") return "查看对话状态，包括标题、运行状态、上下文大小和上一轮结束时间。看不到对话内容。";
  if (permission === "ui.statusBar") return "在状态栏显示一行文字";
  if (permission === "notify") return "以插件名称发送系统通知。";
  return "敏感权限 · 可以访问 " + permission.slice(4);
}

export function isolationFor(plugin: { permissions: string[] }) {
  return plugin.permissions.some(p => p.startsWith("net:")) ? "dedicated" : "shared";
}


/** Official keep warm (保热) of one conversation (main/plugins/official/keep-warm.ts). Display data only. */
export interface KeepWarmView {
  available: boolean; on: boolean; count: number; ttlMs: number;
  nextAt?: number; stopsAt?: number; limitMs?: number; waiting?: boolean; refreshing?: boolean; note?: string;
}

/** Settings → 插件: the switch for the whole plugin feature (always exposed; takes effect after a restart). */
export interface PluginSwitchBridge {
  get(): Promise<{ running: boolean; saved: boolean; forced?: boolean }>;
  set(on: boolean): Promise<void>;
  relaunch(): Promise<void>;
}
