// Official "保热" (keep warm): while a conversation is idle, refresh its prompt cache shortly before it expires.
//
// The refresh is a `/btw` side question sent by this computer: Claude Code answers it with the conversation as context
// (a cache read, which restarts the cache's lifetime) and nothing is added to the conversation. The answer is dropped.
// It runs only for a conversation the user switched it on for, never in unattended scheduled runs, stops when the
// session closes, and stops by itself after the time the user chose (counted from their last message), at most 24 hours.
// Nothing here is user intent and nothing here can approve anything.
import { randomUUID } from "node:crypto";
import type { ClientMsg, ServerMsg } from "../../../../../src/protocol";
import type { KeepWarmView } from "../../../shared/plugins";

export const KEEP_WARM_LEAD_MS = 60_000;
const HOUR = 60 * 60_000;
/** How long the user may keep a conversation warm after their last message: at most 24 hours (owner, 2026-12-01). */
export const KEEP_WARM_LIMITS: readonly number[] = [HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 24 * HOUR];
export const KEEP_WARM_DEFAULT_LIMIT = 2 * HOUR;
export const isKeepWarmLimit = (value: unknown): value is number => KEEP_WARM_LIMITS.includes(value as number);
export const KEEP_WARM_ANSWER_TIMEOUT_MS = 100_000;
const RETRY_BUSY_MS = 15_000, RETRY_OFFLINE_MS = 30_000;
export const KEEP_WARM_QUESTION = "（这是 heyClaude 的保热请求，只为让提示缓存不过期。不用做任何事，只回复一个字：好）";

export type KeepWarmReadiness = "ok" | "busy" | "offline" | "unsupported";
export interface KeepWarmHost {
  ttlMs: number;
  readiness(): KeepWarmReadiness;
  /** Sends the side question; false when it could not be sent. */
  send(message: Extract<ClientMsg, { type: "side_question" }>): boolean;
  changed(): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export class KeepWarm {
  private on = false;
  /** Chosen by the user when switching it on (KEEP_WARM_LIMITS). */
  private limit = KEEP_WARM_DEFAULT_LIMIT;
  /** When the cache was last written or read: the end of a turn, or a refresh that was answered. */
  private warmAt?: number;
  /** The last message the user sent (or when keep warm was switched on): the idle limit counts from here. */
  private activeAt = 0;
  private timer?: unknown;
  private pending?: { id: string; sentAt: number; timer: unknown };
  private count = 0;
  private sent = 0;
  private due?: number;
  private note?: string;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(private host: KeepWarmHost) {
    this.now = host.now ?? Date.now;
    this.setTimer = host.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    this.clearTimer = host.clearTimer ?? (t => clearTimeout(t as NodeJS.Timeout));
  }

  get enabled() { return this.on; }

  /** lastWarm: when the conversation's last turn ended, if any. limit: see KEEP_WARM_LIMITS. Again while on: a new limit. */
  enable(lastWarm: number | undefined, limit: number) {
    if (!isKeepWarmLimit(limit)) throw new Error("invalid keep-warm limit");
    this.limit = limit;
    this.activeAt = this.now();
    if (this.on) { this.schedule(); return; }
    this.on = true;
    this.count = 0;
    this.note = undefined;
    if (lastWarm !== undefined && (this.warmAt === undefined || lastWarm > this.warmAt)) this.warmAt = lastWarm;
    this.schedule();
  }

  disable(note?: string) {
    if (!this.on && !note) return;
    this.on = false;
    this.note = note;
    this.due = undefined;
    this.clear();
    this.host.changed();
  }

  /** A turn ended: the cache was just used. */
  warmed(at = this.now()) {
    this.warmAt = at;
    if (this.on) this.schedule();
  }

  /** The user sent a message: restart the idle limit. */
  active(at = this.now()) { this.activeAt = at; }

  /** Is this side answer ours (a refresh), not the user's `/btw`? */
  owns(id: string) { return this.pending?.id === id; }

  receive(m: Extract<ServerMsg, { type: "side_answer" }>) {
    const pending = this.pending;
    if (!pending || pending.id !== m.id || m.done !== true) return;
    this.clearTimer(pending.timer);
    this.pending = undefined;
    if (typeof m.error === "string") {
      this.note = "上一次续热没有成功，稍后再试";
      this.retry(RETRY_OFFLINE_MS);
      return;
    }
    // The request reached the model when it was sent: that is when the cache's lifetime restarted.
    this.warmAt = pending.sentAt;
    this.count++;
    this.note = undefined;
    this.schedule();
  }

  /** Refreshes counted since the last turn ended (they are inside the next turn's side-question count and cost). */
  takeSent() { const n = this.sent; this.sent = 0; return n; }

  /**
   * A turn ended at `at` and the server counted `asked` side questions into it. Refreshes are side questions too: they
   * are taken out and reported on their own, so the turn row says "含 N 次保热" instead of counting them as the user's
   * `/btw`. The cache was just used, so the next refresh is scheduled from `at`.
   */
  settleTurn(asked: number, at: number): { sideQuestions?: number; keepWarms?: number } {
    const keepWarms = this.takeSent();
    const sideQuestions = asked - Math.min(asked, keepWarms);
    this.warmed(at);
    return { ...(sideQuestions ? { sideQuestions } : {}), ...(keepWarms ? { keepWarms } : {}) };
  }

  /** The user's click in the composer row. Throws when the server cannot answer side questions. */
  set(on: boolean, limit: number = KEEP_WARM_DEFAULT_LIMIT, sideQuestions: boolean, lastTurnAt: number | undefined) {
    if (!on) { this.disable(); return; }
    if (!sideQuestions) throw new Error("这个服务器不支持旁路问题，无法保热，请升级服务器。");
    this.enable(lastTurnAt, limit);
  }

  view(available: boolean): KeepWarmView {
    const now = this.now();
    const expired = this.warmAt !== undefined && now > this.warmAt + this.host.ttlMs;
    return { available, on: this.on, count: this.count, ttlMs: this.host.ttlMs,
      ...(this.on && this.due !== undefined ? { nextAt: this.due } : {}),
      ...(this.on ? { limitMs: this.limit, stopsAt: this.activeAt + this.limit } : {}),
      ...(this.on && (this.warmAt === undefined || expired) && !this.pending ? { waiting: true } : {}),
      ...(this.pending ? { refreshing: true } : {}),
      ...(this.note ? { note: this.note } : {}) };
  }

  dispose() { this.on = false; this.clear(); }

  private expired(now: number) { return now - this.activeAt >= this.limit; }
  private stopNote() { return `已按你选的时间停止保热（最后一条消息后 ${Math.round(this.limit / HOUR)} 小时）`; }

  private clear() {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    if (this.pending) { this.clearTimer(this.pending.timer); this.pending = undefined; }
  }

  private schedule() {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.due = undefined;
    if (!this.on) return;
    const now = this.now();
    if (this.expired(now)) { this.disable(this.stopNote()); return; }
    // Nothing cached yet, or it already expired: refreshing now would pay for writing the whole cache again. Wait for
    // the next turn (warmed() reschedules).
    if (this.warmAt === undefined || now > this.warmAt + this.host.ttlMs) { this.host.changed(); return; }
    this.due = Math.max(now, this.warmAt + this.host.ttlMs - KEEP_WARM_LEAD_MS);
    this.timer = this.setTimer(() => this.fire(), this.due - now);
    this.host.changed();
  }

  private retry(ms: number) {
    if (!this.on) return;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    const now = this.now();
    // Past the cache's end a retry would only rebuild it: stop trying until the next turn.
    if (this.warmAt !== undefined && now + ms > this.warmAt + this.host.ttlMs) { this.timer = undefined; this.due = undefined; this.host.changed(); return; }
    this.due = now + ms;
    this.timer = this.setTimer(() => this.fire(), ms);
    this.host.changed();
  }

  private fire() {
    this.timer = undefined;
    if (!this.on || this.pending) return;
    if (this.expired(this.now())) { this.disable(this.stopNote()); return; }
    const state = this.host.readiness();
    // A running turn uses (and so refreshes) the cache itself; its end reschedules through warmed().
    if (state === "busy") { this.retry(RETRY_BUSY_MS); return; }
    if (state === "offline") { this.retry(RETRY_OFFLINE_MS); return; }
    if (state === "unsupported") { this.disable("这个服务器不支持旁路问题，无法保热"); return; }
    const message = { type: "side_question" as const, id: randomUUID(), text: KEEP_WARM_QUESTION };
    if (!this.host.send(message)) { this.retry(RETRY_OFFLINE_MS); return; }
    this.sent++;
    const timer = this.setTimer(() => {
      if (this.pending?.id !== message.id) return;
      this.pending = undefined;
      this.note = "续热没有收到回应，稍后再试";
      this.retry(RETRY_OFFLINE_MS);
    }, KEEP_WARM_ANSWER_TIMEOUT_MS);
    this.pending = { id: message.id, sentAt: this.now(), timer };
    this.due = undefined;
    this.host.changed();
  }
}

/** What a session gets from the plugin host (HEYCLAUDE_PLUGINS=1); without it a session has no keep warm at all. */
export type KeepWarmFactory = (host: KeepWarmHost) => KeepWarm;
export const keepWarmFactory: KeepWarmFactory = host => new KeepWarm(host);
