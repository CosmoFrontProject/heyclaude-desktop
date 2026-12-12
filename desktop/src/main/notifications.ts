import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export interface UserNotification { sessionId: string; title: string; body: string }

/** One limiter per live session, shared by all its turns and subagents. */
export class NotificationLimiter {
  private count = 0;
  private lastAt?: number;
  constructor(private now: () => number = Date.now) {}

  check() {
    if (this.count >= 20) throw new Error("本会话通知已达到 20 条上限");
    if (this.lastAt !== undefined && this.now() - this.lastAt < 30_000) throw new Error("通知过于频繁；每 30 秒最多发送 1 条");
  }

  send(deliver: () => void) {
    this.check();
    deliver();
    this.lastAt = this.now();
    this.count++;
  }
}

export function parseNotification(input: Record<string, unknown>): Pick<UserNotification, "title" | "body"> {
  if (typeof input.title !== "string" || !input.title.trim() || typeof input.body !== "string" || !input.body.trim()) throw new Error("通知标题和内容不能为空");
  return { title: input.title.trim(), body: input.body.trim() };
}

/** Test mode records instead of calling the operating system. No Electron dependency. */
export function recordNotification(file: string, notification: UserNotification, at = Date.now()) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ ...notification, at }) + "\n", { mode: 0o600 });
}
