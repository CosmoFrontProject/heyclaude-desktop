// Issue #20: notification switches and session-list preferences, shared by the main process and the settings dialog.
import type { NotificationCategory, NotificationPrefs, SidebarPrefs } from "./types";

export const NOTIFICATION_CATEGORIES: ReadonlyArray<{ id: NotificationCategory; label: string; hint: string }> = [
  { id: "done", label: "完成", hint: "会话跑完一轮、后台没有剩下的事" },
  { id: "failed", label: "失败", hint: "一轮出错或达到轮数限制（你自己中断的不算）" },
  { id: "approval", label: "等确认", hint: "有操作在等你批准" },
  { id: "question", label: "提问", hint: "Claude 在问你问题或等你审阅计划" },
  { id: "scheduled", label: "定时任务", hint: "定时任务跑完、没跑完或暂停" },
  { id: "connection", label: "连接", hint: "服务器连不上、已停止自动重试" },
];

const CATEGORY_IDS = new Set<string>([...NOTIFICATION_CATEGORIES.map((c) => c.id), "sound"]);

/** Every switch is on unless the user turned it off. */
export function notificationEnabled(prefs: NotificationPrefs | undefined, category: NotificationCategory): boolean {
  return prefs?.[category] !== false;
}

/** 提示音 for completion and for anything waiting on you; on unless turned off. */
export function soundEnabled(prefs: NotificationPrefs | undefined): boolean {
  return prefs?.sound !== false;
}

/** Keep only known switches with boolean values. */
export function normalizeNotificationPrefs(raw: unknown): NotificationPrefs | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: NotificationPrefs = {};
  for (const [key, value] of Object.entries(raw)) if (CATEGORY_IDS.has(key) && typeof value === "boolean") out[key as keyof NotificationPrefs] = value;
  return out;
}

export const DEFAULT_SIDEBAR: SidebarPrefs = { groupBy: "project", pinnedSessions: [], pinnedProjects: [] };
const MAX_PINS = 200;

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096))].slice(0, MAX_PINS);
}

export function normalizeSidebarPrefs(raw: unknown): SidebarPrefs | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  return { ...(Array.isArray(value.collapsedGroups) ? { collapsedGroups: strings(value.collapsedGroups) } : {}), groupBy: value.groupBy === "date" ? "date" : "project", pinnedSessions: strings(value.pinnedSessions), pinnedProjects: strings(value.pinnedProjects) };
}
