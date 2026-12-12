import type { SavedSession, SessionMeta } from "../shared/types";
import { isObject, readStateFile, reportStateWarning, writePrivateAtomic } from "./state-files";

export interface LastSession { connectionId: string; sessionId: string }
type Viewed = Pick<SessionMeta, "id" | "connectionId" | "localId" | "taskId">;

export function lastViewed(previous: LastSession | null, meta: Viewed | null, live: boolean): LastSession | null {
  if (!meta?.connectionId || meta.taskId || meta.id === meta.localId) return null;
  if (previous?.connectionId === meta.connectionId && previous.sessionId === meta.id) return previous;
  return live ? { connectionId: meta.connectionId, sessionId: meta.id } : null;
}

export function shouldAutoResume(enabled: boolean | undefined, owner: string, last: LastSession | null, saved: SavedSession | null): boolean {
  return enabled !== false && last?.connectionId === owner && !!saved && saved.meta.id === last.sessionId && !saved.meta.taskId
    && (saved.connectionId ?? saved.meta.connectionId ?? owner) === owner
    && typeof saved.resume?.secret === "string" && !!saved.resume.secret && saved.resume.sessionId === last.sessionId
    && typeof saved.resume.serverUrl === "string" && !!saved.resume.serverUrl;
}

export const expiredRecord = "服务器已不保留这个会话的记录";

/**
 * Continuing a saved conversation that failed is tried again on its own: most failures are a connection that is not
 * back yet (a jump host refused once, a reconnect in progress), and the view used to stop at “重试接续” until clicked.
 * Delays before each retry (the last one repeats), and how many: together about 4.5 minutes.
 */
export const RESUME_RETRY_MS = [3000, 5000, 10_000, 15_000, 20_000, 30_000];
export const RESUME_RETRIES = 12;
/** Failures retrying cannot fix: the record, its credentials, the server's identity or the workspace changed or is gone. */
const PERMANENT_RESUME = /恢复凭据|标识已更改|保存记录已更改|记录不符|不属于当前服务器|已切换|已删除|地址已更改|配置已更改|工作目录不存在|尚未配置|已停用/;
/**
 * The delay before retry `n` (1-based) of a failed continuation, or undefined to show the failure now. `refusal` is the
 * reason the server gave when it ended the attempt's session: only session_active (an old connection not dropped yet)
 * is worth waiting out; other refusals (version mismatch, session limit, transcript gone) stay.
 */
export function resumeRetryDelay(error: unknown, n: number, refusal?: string): number | undefined {
  if (n < 1 || n > RESUME_RETRIES) return undefined;
  if (refusal !== undefined && refusal !== "session_active") return undefined;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if ((error as { name?: string } | undefined)?.name === "AbortError" || message === expiredRecord || PERMANENT_RESUME.test(message)) return undefined;
  return RESUME_RETRY_MS[Math.min(n, RESUME_RETRY_MS.length) - 1];
}
export function resumeFailure(reason: unknown) {
  return "没有自动接上上次的会话：" + (reason instanceof Error ? reason.message : "连接失败");
}

export class LastSessionStore {
  value: LastSession | null;
  private dirty = false;
  constructor(private file: string) {
    this.value = readStateFile(file, data => {
      const v: unknown = JSON.parse(data.toString("utf8"));
      if (v === null) return null;
      if (!isObject(v) || typeof v.connectionId !== "string" || !/^[\w-]{1,80}$/.test(v.connectionId)
        || typeof v.sessionId !== "string" || !/^[\w-]{8,64}$/.test(v.sessionId)) throw new Error("会话编号无效");
      return { connectionId: v.connectionId, sessionId: v.sessionId };
    }) ?? null;
  }
  update(meta: Viewed | null, live = false) {
    const next = lastViewed(this.value, meta, live);
    if (this.value === next) return;
    this.value = next;
    this.dirty = true;
    this.flush();
  }
  flush() {
    if (!this.dirty) return;
    try { writePrivateAtomic(this.file, JSON.stringify(this.value)); this.dirty = false; }
    catch { reportStateWarning(this.file, "未能保存上次打开的会话。请检查应用数据目录的权限和磁盘空间。"); }
  }
}
