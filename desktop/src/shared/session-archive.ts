// 归档会话：侧栏把它们收进底部的“已归档”组，记录和工作区都不动。归档只是显示上的整理，不影响能做什么。
import type { SessionMeta } from "./types";

/** 超过这么久没有交互（发消息、回复结束、撤销改动）的会话自动归档。 */
export const AUTO_ARCHIVE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** 最后一次交互；刚从归档里恢复的会话从恢复时起重新计时，不会马上又被自动归档。 */
export function lastActivity(meta: Pick<SessionMeta, "updatedAt" | "restoredAt">): number {
  return Math.max(meta.updatedAt, meta.restoredAt ?? 0);
}

/**
 * 该不该自动归档：已归档的、置顶的、正在用的（在线、运行中、等你回复、有后台任务）都不动。
 * `busy` 由调用方给出，包括当前打开着的会话。
 */
export function autoArchiveDue(meta: SessionMeta, { now, pinned, busy }: { now: number; pinned: ReadonlySet<string>; busy: ReadonlySet<string> }): boolean {
  if (meta.archivedAt !== undefined || pinned.has(meta.id) || busy.has(meta.id) || (meta.localId !== undefined && busy.has(meta.localId))) return false;
  if (meta.online || meta.running || meta.needsInput || meta.background) return false;
  return now - lastActivity(meta) >= AUTO_ARCHIVE_AFTER_MS;
}

/** 改归档状态后的元数据（不改 updatedAt：归档不算交互，侧栏顺序不变）。 */
export function withArchived<T extends SessionMeta>(meta: T, archived: boolean, now: number): T {
  const next = { ...meta };
  if (archived) { next.archivedAt = meta.archivedAt ?? now; }
  else if (meta.archivedAt !== undefined) { delete next.archivedAt; next.restoredAt = now; }
  return next;
}
