import type { ConnStatus } from "../shared/types";

/** What the guard reads from the run's live session. */
export interface WatchedRun {
  readonly status: ConnStatus;
  readonly needsInput: boolean;
  aux(): { wakeup?: unknown };
}

export interface TaskRunGuardOptions {
  /** How long a run whose last turn ended may stay open for background work alone. */
  lingerMs: number;
  /** How long a run may try to reconnect before it is given up. */
  reconnectMs: number;
  /** End the run: record it, tell the user and close its session (the caller does all three). */
  end(status: "success" | "error", note: string): void;
}

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

/**
 * Issue #68: exits for one unattended run, which otherwise might never count as finished (every later due time
 * skipped, the computer kept awake, the server's CLI kept):
 * - its last turn ended but background commands, monitors or held events keep it open: after `lingerMs` without a
 *   new turn it is ended (a wakeup it is still waiting for, a turn or a question waiting for the user postpone this);
 *   the next due run may also end it at once (endLingering), instead of being skipped;
 * - it cannot reconnect to the server for `reconnectMs`: it is given up and recorded as failed.
 * Ending never approves anything: the caller closes the session, which stops its background work.
 */
export class TaskRunGuard {
  private lingerTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private lastSubtype = "success";
  private done = false;

  constructor(private run: WatchedRun, private options: TaskRunGuardOptions) {}

  /** The last turn ended and only background work keeps the run open. */
  get lingering() { return !this.done && this.lingerTimer !== undefined; }

  /** The run's turn ended; `pendingWork`: background work still keeps it open. */
  turnEnded(subtype: string, pendingWork: boolean) {
    if (this.done) return;
    this.lastSubtype = subtype;
    if (!pendingWork) { this.stop(); return; }
    if (!this.lingerTimer) this.armLinger();
  }

  status(status: ConnStatus) {
    if (this.done) return;
    if (status === "closed") { this.stop(); return; }
    if (status === "busy") this.clearLinger();
    if (status === "ready" || status === "busy") { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (status === "reconnecting" && !this.reconnectTimer) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        if (this.run.status === "reconnecting") this.end("error", `连不上服务器超过 ${minutes(this.options.reconnectMs)} 分钟，已放弃这次运行`);
      }, this.options.reconnectMs);
      this.reconnectTimer.unref?.();
    }
  }

  /** The next due run starts: a run that only lingers is ended now rather than making that one skip. */
  endLingering(note: string): boolean {
    if (!this.lingering) return false;
    this.end(this.lastSubtype === "success" ? "success" : "error", note);
    return true;
  }

  /** The run ended some other way (finished, cancelled, closed). */
  stop() {
    this.done = true;
    this.clearLinger();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private armLinger() {
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = undefined;
      if (this.done || this.run.status === "closed") return;
      // Working again, reconnecting, waiting for the user or for its own wakeup: look again later.
      if (this.run.status !== "ready" || this.run.needsInput || this.run.aux().wakeup) { this.armLinger(); return; }
      this.end(this.lastSubtype === "success" ? "success" : "error",
        `最后一轮结束后，后台任务或攒着的事件过了 ${minutes(this.options.lingerMs)} 分钟还没结束，已停止`);
    }, this.options.lingerMs);
    this.lingerTimer.unref?.();
  }

  private clearLinger() { clearTimeout(this.lingerTimer); this.lingerTimer = undefined; }

  private end(status: "success" | "error", note: string) {
    if (this.done) return;
    this.stop();
    this.options.end(status, note);
  }
}
