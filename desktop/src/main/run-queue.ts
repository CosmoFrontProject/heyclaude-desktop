import { DEFAULT_MAX_RUNNING } from "../shared/run-limit";

interface Participant {
  status: string;
  queuePositionChanged(ahead: number | undefined): void;
}

interface Waiting {
  session: Participant;
  start(deferred: boolean): void;
}

/**
 * Issue #72 B: whether a session uses one of the run slots. A turn counts while it runs on the server, also while the
 * client reconnects (the server keeps running it); a turn waiting for the user's approval or answer does not, like
 * the power blocker.
 */
export function occupiesRunSlot(session: { turnRunning: boolean; needsInput: boolean }): boolean {
  return session.turnRunning && !session.needsInput;
}

/** 全部服务器共用一条队列。start 同步发送并更新 busy，下一次准入就能看到它。 */
export class RunQueue {
  private waiting: Waiting[] = [];
  private releasing = 0;
  private draining = false;
  private stopped = false;
  private limit = DEFAULT_MAX_RUNNING;

  constructor(private busyCount: () => number) {}

  setLimit(limit: number) {
    this.limit = limit;
    this.drain();
  }

  request(session: Participant, append: boolean, start: (deferred: boolean) => void, onWait: () => void) {
    if (this.stopped) throw new Error("应用正在退出");
    if (append) { start(false); return; }
    if (this.waiting.some(entry => entry.session === session)) throw new Error("请先取消或等这条消息发出");
    // Issue #62: only reconnecting sessions waiting ahead do not hold a connected one back.
    if (!this.waiting.some(entry => entry.session.status === "ready") && this.hasRoom()) { start(false); return; }
    this.waiting.push({ session, start });
    onWait();
    session.queuePositionChanged(this.waiting.length - 1);
  }

  remove(session: Participant) {
    const index = this.waiting.findIndex(entry => entry.session === session);
    if (index < 0) return false;
    this.waiting.splice(index, 1);
    session.queuePositionChanged(undefined);
    this.updatePositions(index);
    return true;
  }

  /** 为正在退出的 CLI 暂留名额，直到 close_session 的断开确认（或现有超时）。 */
  finished(release?: () => Promise<void>) {
    if (release && this.waiting.length && !this.stopped) {
      this.releasing++;
      void (async () => {
        try { await release(); }
        catch { /* 本机清理失败也要归还名额。 */ }
        finally { this.releasing--; this.drain(); }
      })();
    } else this.drain();
  }

  drain() {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      while (this.waiting.length && this.hasRoom()) {
        // Issue #62: the queue is shared by every server. A session that is reconnecting (its server may be down for
        // long) keeps its place; the first connected one behind it starts, and it gets the next free slot once back.
        const index = this.waiting.findIndex(entry => entry.session.status === "ready");
        if (index < 0) break;
        const [next] = this.waiting.splice(index, 1);
        next.session.queuePositionChanged(undefined);
        this.updatePositions(index);
        next.start(true);
      }
    } finally { this.draining = false; }
  }

  stop() { this.stopped = true; }
  private hasRoom() { return this.busyCount() + this.releasing < this.limit; }
  private updatePositions(from: number) {
    for (let i = from; i < this.waiting.length; i++) this.waiting[i].session.queuePositionChanged(i);
  }
}
