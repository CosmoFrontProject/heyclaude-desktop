import { randomBytes } from "node:crypto";

/** 只保留最近一分钟的尝试，内存上限等于限额。 */
export class MinuteLimit {
  private attempts: number[] = [];
  constructor(private limit: number, private now = Date.now) {}
  full() {
    this.attempts = this.attempts.filter(at => at > this.now() - 60_000);
    return this.attempts.length >= this.limit;
  }
  take() {
    if (this.full()) return false;
    this.attempts.push(this.now());
    return true;
  }
}

export class Pairing {
  private current?: { code: string; expiresAt: number };
  readonly attempts: MinuteLimit;
  constructor(private now = Date.now) { this.attempts = new MinuteLimit(10, now); }
  issue() {
    return this.current = { code: randomBytes(16).toString("base64url"), expiresAt: this.now() + 120_000 };
  }
  consume(code: unknown) {
    if (!this.current || this.current.code !== code || this.now() >= this.current.expiresAt) return false;
    this.current = undefined;
    return true;
  }
  clear() { this.current = undefined; }
}
