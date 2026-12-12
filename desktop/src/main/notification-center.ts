// Issue #20: the app's own system notifications (completion, failure, approval, question, scheduled task, connection).
// No Electron import: the caller passes a factory, so tests never show a real notification.
// - Each category has a switch in the settings; all are on unless turned off.
// - The conversation the user is looking at (window visible and focused) is never notified about.
// - Clicking only brings that conversation forward; a notification never carries an approve/deny action.
// - The notification object is kept until it is clicked, closed or fails, so it cannot be garbage-collected (which
//   would drop its click handler) while it is still on screen. At most MAX_KEPT are kept.
// - These do not count against notify_user's per-session limits (that limiter lives in the session).
import type { NotificationCategory, NotificationPrefs } from "../shared/types";
import { notificationEnabled } from "../shared/ui-prefs";

export interface AppNotice { category: NotificationCategory; title: string; body: string; sessionId?: string; connectionId?: string }

/** The part of Electron's Notification this uses. */
export interface NotificationLike {
  on(event: "click" | "close" | "failed", listener: () => void): unknown;
  show(): void;
}

export interface NotificationCenterDeps {
  create(options: { title: string; body: string }): NotificationLike;
  prefs(): NotificationPrefs | undefined;
  /** True when this session is on screen in a visible, focused window. */
  watching(sessionId?: string, connectionId?: string): boolean;
  onClick(sessionId?: string, connectionId?: string): void;
  supported?(): boolean;
  /** Test mode: record instead of showing. */
  record?(notice: AppNotice): void;
}

export const MAX_KEPT = 50;

export class NotificationCenter {
  private kept = new Set<NotificationLike>();
  constructor(private deps: NotificationCenterDeps) {}

  /** Whether a notice of this kind would be shown now (switch on, conversation not in view). */
  wanted(notice: Pick<AppNotice, "category" | "sessionId" | "connectionId">): boolean {
    if (!notificationEnabled(this.deps.prefs(), notice.category)) return false;
    return !this.deps.watching(notice.sessionId, notice.connectionId);
  }

  show(notice: AppNotice): boolean {
    if (!this.wanted(notice)) return false;
    if (this.deps.record) { this.deps.record(notice); return true; }
    if (this.deps.supported && !this.deps.supported()) return false;
    const n = this.deps.create({ title: notice.title, body: notice.body });
    const release = () => { this.kept.delete(n); };
    n.on("click", () => { release(); this.deps.onClick(notice.sessionId, notice.connectionId); });
    n.on("close", release);
    n.on("failed", release);
    this.kept.add(n);
    while (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.values().next().value!);
    n.show();
    return true;
  }

  /** For tests: how many notification objects are being kept alive. */
  get keptCount() { return this.kept.size; }
}

const FAILED: Record<string, string> = { error_during_execution: "执行出错", error_max_turns: "达到轮数限制", error_max_budget_usd: "达到费用上限" };

/**
 * What to say when an ordinary (not scheduled) session's turn ends. Nothing for a turn the user interrupted, or
 * when the session still has background work or a wakeup that will start another turn on its own.
 */
export function turnEndNotice(subtype: string, session: { id: string; title: string; hasPendingWork: boolean; needsInput: boolean }): AppNotice | undefined {
  if (subtype === "interrupted" || session.needsInput) return undefined;
  if (subtype === "success") {
    if (session.hasPendingWork) return undefined;
    return { category: "done", title: "heyClaude 完成了", body: session.title || "点这里查看结果", sessionId: session.id };
  }
  return { category: "failed", title: "heyClaude 没有完成", body: `${session.title ? `${session.title}：` : ""}${FAILED[subtype] ?? "本轮没有正常结束"}`, sessionId: session.id };
}

/** Only conversations that wait for the user (an approval, a question or a plan) count on the Dock icon. */
export function dockBadge(waiting: number): string {
  return waiting > 0 ? String(waiting) : "";
}
