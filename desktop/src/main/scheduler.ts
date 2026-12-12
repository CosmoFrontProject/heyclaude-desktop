// Client-side scheduler: tasks live on this machine and start ordinary sessions when they are due.
// Runs missed while the app was closed or the Mac was asleep are caught up once, not once per miss. A run whose session
// could not start is tried again for a while instead of being used up (issue #68).
import { randomUUID } from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import { countRuns, nextRun, parseCron } from "./cron";
import type { Schedule, SchedulerPrefs, ScheduledTask, TaskDraft } from "../shared/types";
import { formatLocalTime } from "../shared/time";
import { isObject, readStateFile, tightenStatePermissions, writePrivateAtomic } from "./state-files";

const LATE_MS = 2 * 60_000; // later than this counts as a missed run
const MODES = new Set(["ask", "acceptEdits", "auto", "bypass"]);
/**
 * Issue #68: an automatic run whose session could not start (the network still down after waking, a VPN not yet up,
 * the server restarting) is tried again after these delays, the last one repeating, for up to RETRY_WINDOW_MS after
 * the first failure and never past the task's next scheduled time.
 */
export const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 300_000];
export const RETRY_WINDOW_MS = 30 * 60_000;

const zone = () => `${Intl.DateTimeFormat().resolvedOptions().timeZone}|${new Date().getTimezoneOffset()}`;
const errorText = (e: unknown) => String((e as Error)?.message ?? e);

function validRetry(value: unknown): value is NonNullable<ScheduledTask["retry"]> {
  return isObject(value) && Number.isFinite(value.at) && Number.isInteger(value.attempt) && value.attempt >= 0 && Number.isFinite(value.due)
    && (value.firstFailedAt === undefined || Number.isFinite(value.firstFailedAt)) && (value.note === undefined || typeof value.note === "string");
}

function validateMode(mode: string): void {
  if (mode === "plan") throw new Error("定时任务不能使用计划模式");
  if (!MODES.has(mode)) throw new Error("审批模式无效");
}

export interface SchedulerDeps {
  file: string;
  now?: () => number;
  /** Re-check the local workspace policy before every run, including restored tasks. */
  validateWorkspace?(workspace: string): void;
  /** Start a run; resolves to the new session id. */
  start(task: ScheduledTask, note: string | undefined): Promise<string>;
  isRunning(taskId: string): boolean;
  onChange(tasks: ScheduledTask[], prefs: SchedulerPrefs): void;
  /** Issue #68: an automatic run finally could not start (after its retries, or for a reason retrying cannot fix). */
  onLaunchFailed?(task: ScheduledTask, message: string): void;
  /** Issue #72 D: a save that is not the user's own action failed (for example a full disk); the scheduler carries on. */
  onSaveError?(error: unknown): void;
}

export function readScheduleFile(data: Buffer) {
  const value: unknown = JSON.parse(data.toString("utf8"));
  if (!isObject(value) || !Array.isArray(value.tasks) || value.tasks.some((task: unknown) => !isObject(task)
    || typeof task.id !== "string" || typeof task.workspace !== "string" || !isObject(task.schedule))) throw new Error("定时任务结构无效");
  return value;
}

export function validateSchedule(s: Schedule): void {
  if (s?.type === "cron") {
    if (typeof s.expr !== "string") throw new Error("时间表无效");
    parseCron(s.expr);
  }
  else if (s?.type === "once") { if (!Number.isFinite(s.at) || !Number.isFinite(new Date(s.at).getTime())) throw new Error("时间无效"); }
  else throw new Error("未知的时间表类型");
}

/** Date.parse alone silently moves impossible calendar dates into the following month. */
export function parseOnceAt(value: unknown): number {
  const m = typeof value === "string" && value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/);
  if (!m) throw new Error("once_at 必须是带时区偏移的 ISO-8601 时间，例如 2026-12-01T09:00:00+08:00");
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((s) => Number(s ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const at = Date.parse(value as string);
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59 || !Number.isFinite(at)) throw new Error("时间无效");
  return at;
}

export function firstRun(s: Schedule, from: number): number | undefined {
  if (s.type === "cron") return nextRun(s.expr, new Date(from)).getTime();
  return s.at > from ? s.at : undefined;
}

const fmt = formatLocalTime;

export class Scheduler {
  private tasks: ScheduledTask[] = [];
  private needsRepair = false;
  prefs: SchedulerPrefs = { keepAwake: false };
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private starting = new Set<string>();
  private now: () => number;
  /** Issue #72 D: the time zone the scheduled times were computed in, and the last tick. */
  private zone = zone();
  private lastTick: number;

  constructor(private deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.lastTick = this.now();
    tightenStatePermissions(path.dirname(deps.file), [deps.file]);
    const hadFile = existsSync(deps.file);
    const d = readStateFile(deps.file, readScheduleFile);
    this.needsRepair = hadFile && !d; // retry the private replacement after an unreadable or corrupt file
    if (d) {
      this.tasks = d.tasks;
      this.prefs = { keepAwake: !!d.prefs?.keepAwake };
    }
    // A run that was in flight when the app quit can't be resumed.
    for (const t of this.tasks) {
      if (t.awayAction !== undefined && t.awayAction !== "wait" && t.awayAction !== "deny") { delete t.awayAction; this.needsRepair = true; }
      if (t.retry !== undefined && !validRetry(t.retry)) { delete t.retry; this.needsRepair = true; }
      let badSchedule: string | undefined;
      try { validateSchedule(t.schedule); } catch (e) { badSchedule = errorText(e); }
      if (badSchedule !== undefined) {
        // Issue #72 D: one hand-edited bad entry must not stop the tasks after it from firing.
        this.needsRepair = true;
        t.enabled = false; t.nextRunAt = undefined; delete t.retry; t.lastStatus = "error";
        t.lastNote = `时间表无效：${badSchedule}`;
      } else if (!MODES.has(t.mode)) {
        this.needsRepair = true;
        t.enabled = false; t.nextRunAt = undefined; t.lastStatus = "error";
        t.lastNote = t.mode === "plan" ? "定时任务不能使用计划模式" : "审批模式无效";
      } else if (t.lastStatus === "queued") {
        this.needsRepair = true;
        this.markNotStarted(t, "应用退出时还未开始");
      } else if (t.lastStatus === "running" || t.lastStatus === "needs_input") {
        this.needsRepair = true;
        t.lastStatus = "error"; t.lastNote = "应用退出时还没跑完";
      }
      // A one-off task stays enabled while its run starts (issue #68); one that was starting when the app quit is done.
      if (t.schedule?.type === "once" && t.enabled && t.nextRunAt === undefined && t.retry === undefined) { t.enabled = false; this.needsRepair = true; }
    }
  }

  list() {
    return this.tasks.map((t) => {
      let workspaceError: string | undefined;
      try { this.deps.validateWorkspace?.(t.workspace); }
      catch (e: any) { workspaceError = String(e?.message ?? e); }
      return { ...t, schedule: { ...t.schedule }, workspaceError };
    });
  }

  startTimer(intervalMs = 20_000) {
    this.stopTimer();
    const tick = () => { void this.tick().catch(() => console.error(`定时任务自动保存失败，保留原文件：${this.deps.file}`)); };
    this.timer = setInterval(tick, intervalMs);
    tick(); // catch up right away on launch
  }
  stopTimer() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  /** Validate and normalize without persisting, so approval shows exactly what will be saved. */
  preview(draft: TaskDraft): TaskDraft & { nextRunAt?: number } {
    const title = String(draft.title ?? "").trim();
    const prompt = String(draft.prompt ?? "").trim();
    if (!title) throw new Error("请填写标题");
    if (!prompt) throw new Error("请填写要让 Claude 做什么");
    if (typeof draft.workspace !== "string" || !draft.workspace) throw new Error("请选择工作目录");
    if (typeof draft.enabled !== "boolean") throw new Error("启用状态无效");
    validateMode(draft.mode);
    validateSchedule(draft.schedule);
    const now = this.now();
    if (draft.id && !this.tasks.some((t) => t.id === draft.id)) throw new Error("找不到这个任务");
    const next = draft.enabled ? firstRun(draft.schedule, now) : undefined;
    if (draft.enabled && next === undefined) throw new Error("这个时间已经过去了");
    if (draft.awayAction !== undefined && draft.awayAction !== "wait" && draft.awayAction !== "deny") throw new Error("无人值守的处理方式无效");
    return { ...draft, title, prompt, schedule: { ...draft.schedule }, nextRunAt: next };
  }

  /** origin: who is saving. The panel saves as "user"; the agent's tools save as "agent". */
  save(draft: TaskDraft, origin: "user" | "agent" = "user", connectionId?: string): ScheduledTask {
    const prepared = this.preview(draft);
    const existing = draft.id ? this.tasks.find((t) => t.id === draft.id) : undefined;
    const promptBy = !existing || existing.prompt !== prepared.prompt ? origin : existing.promptBy ?? "user";
    const task: ScheduledTask = {
      ...prepared, promptBy, connectionId: existing ? existing.connectionId : connectionId,
      id: existing?.id ?? randomUUID(), createdAt: existing?.createdAt ?? this.now(),
      ...(existing && { lastRunAt: existing.lastRunAt, lastStatus: existing.lastStatus, lastNote: existing.lastNote, lastSessionId: existing.lastSessionId }),
    };
    if (existing) {
      // Issue #68: a run waiting to be retried is dropped when the user pauses the task or changes when it runs.
      if (!task.enabled || JSON.stringify(existing.schedule) !== JSON.stringify(task.schedule)) delete existing.retry;
      Object.assign(existing, task);
    } else this.tasks.push(task);
    this.persist();
    return { ...task, schedule: { ...task.schedule } };
  }

  delete(id: string) {
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.persist();
  }

  setPrefs(p: Partial<SchedulerPrefs>) {
    if (typeof p.keepAwake === "boolean") this.prefs.keepAwake = p.keepAwake;
    this.persist();
    return { ...this.prefs };
  }

  hasEnabled() { return this.tasks.some((t) => t.enabled && (t.nextRunAt !== undefined || t.retry !== undefined)); }
  get hasStarting() { return this.starting.size > 0; }
  private isRunning(id: string) { return this.starting.has(id) || this.deps.isRunning(id); }

  async runNow(id: string) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new Error("找不到这个任务");
    validateMode(t.mode);
    if (this.isRunning(id)) throw new Error("这个任务上一次还没跑完");
    await this.launch(t, "手动运行");
  }

  /**
   * Called by the session when a run ends or starts waiting for the user. Issue #72 D: it runs inside the session's
   * callbacks, so a failed save is reported (once, by the caller's warning key) instead of thrown into the session.
   */
  report(taskId: string, status: NonNullable<ScheduledTask["lastStatus"]>, note?: string, sessionId?: string, startedAt?: number) {
    const t = this.tasks.find((x) => x.id === taskId);
    if (!t) return;
    t.lastStatus = status;
    if (startedAt !== undefined) t.lastRunAt = startedAt;
    if (note !== undefined) t.lastNote = note;
    if (sessionId) t.lastSessionId = sessionId;
    this.persistQuietly();
  }

  /**
   * Issue #72 B: a run still waiting for a free slot when the app quit or its session closed never started. A one-off
   * task stays enabled and runs at the next tick (the next launch); a recurring one keeps its schedule.
   */
  notStarted(taskId: string, note: string, sessionId?: string) {
    const t = this.tasks.find((x) => x.id === taskId);
    if (!t) return;
    if (sessionId) t.lastSessionId = sessionId;
    this.markNotStarted(t, note);
    this.persistQuietly();
  }

  private markNotStarted(t: ScheduledTask, note: string) {
    t.lastStatus = "skipped"; t.lastNote = note;
    if (t.schedule.type !== "once") return;
    const due = t.lastRunAt ?? this.now();
    t.enabled = true;
    t.retry = { at: this.now(), attempt: 0, due, note: `补跑：原定 ${fmt(due)}（上次${note}）` };
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    let changed = this.needsRepair;
    try {
      const now = this.now();
      if (this.followZone()) changed = true;
      this.lastTick = now;
      // A copy: a task deleted while an earlier one was starting must not start (issue #72 D).
      for (const t of [...this.tasks]) {
        if (!this.tasks.includes(t) || !t.enabled) continue;
        try {
          const scheduled = t.nextRunAt !== undefined && t.nextRunAt <= now;
          const retry = t.retry && t.retry.at <= now ? t.retry : undefined;
          if (!scheduled && !retry) continue;
          changed = true;
          let due: number, note: string | undefined;
          if (scheduled) {
            due = t.nextRunAt!;
            if (now - due > LATE_MS) {
              const missed = t.schedule.type === "cron" ? 1 + countRuns(t.schedule.expr, new Date(due), new Date(now)) : 1;
              note = `补跑：原定 ${fmt(due)}${missed > 1 ? `，期间共错过 ${missed} 次，只补跑一次` : ""}`;
            }
            // Advance first so a crash mid-run can't make it fire again and again. A one-off task stays enabled until
            // its session has started (issue #68). A newer scheduled time replaces a retry still waiting.
            t.nextRunAt = t.schedule.type === "cron" ? nextRun(t.schedule.expr, new Date(now)).getTime() : undefined;
            delete t.retry;
          } else {
            due = retry!.due;
            note = retry!.note;
          }
          if (this.isRunning(t.id)) {
            delete t.retry;
            if (t.schedule.type === "once") t.enabled = false;
            t.lastStatus = "skipped"; t.lastNote = `${fmt(due)} 那次跳过：上一次还没跑完`; t.lastRunAt = now;
            continue;
          }
          await this.launch(t, note, { due, retry: scheduled ? undefined : retry });
        } catch (e) {
          // Issue #72 D: a bad entry (a cron expression edited by hand) is switched off; the others still run.
          if (!this.tasks.includes(t)) continue;
          changed = true;
          t.enabled = false; t.nextRunAt = undefined; delete t.retry;
          t.lastStatus = "error"; t.lastNote = `时间表无效：${errorText(e)}`;
        }
      }
    } finally {
      this.ticking = false;
      if (changed) this.persist();
      else this.deps.onChange(this.list(), { ...this.prefs });
    }
  }

  /**
   * Issue #72 D: after the computer's time zone changes, recurring tasks are recomputed from the last tick in the new
   * zone, so the first run after the change is at the new local time (and one due in between still runs now).
   */
  private followZone(): boolean {
    const current = zone();
    if (current === this.zone) return false;
    this.zone = current;
    for (const t of this.tasks) {
      if (!t.enabled || t.schedule.type !== "cron" || t.nextRunAt === undefined) continue;
      try { t.nextRunAt = nextRun(t.schedule.expr, new Date(this.lastTick)).getTime(); } catch { /* the tick switches it off */ }
    }
    return true;
  }

  /**
   * `auto`: an automatic run (not "立即运行"). Issue #68: when its session cannot be started it is tried again later
   * (RETRY_DELAYS_MS) instead of being used up, and a final failure is reported through onLaunchFailed. Issue #68 /
   * #72 D: everything after the run is marked as starting is inside try/finally, so a failed save (a full disk) is a
   * run that did not start, never a task stuck as "still running".
   */
  private async launch(t: ScheduledTask, note: string | undefined, auto?: { due: number; retry?: ScheduledTask["retry"] }) {
    this.starting.add(t.id);
    let failure: string | undefined;
    let retryable = true;
    try {
      t.lastRunAt = this.now();
      t.lastStatus = "running";
      t.lastNote = note;
      try { this.persist(); }
      catch (e) { failure = `定时任务没能保存到磁盘（${(e as NodeJS.ErrnoException)?.code ?? "未知错误"}）`; }
      if (failure === undefined) {
        try { this.deps.validateWorkspace?.(t.workspace); }
        catch (e) { failure = errorText(e); retryable = false; }
      }
      if (failure === undefined) {
        try { t.lastSessionId = await this.deps.start({ ...t }, note); }
        catch (e) { failure = errorText(e); }
      }
    } finally {
      this.starting.delete(t.id);
    }
    if (failure === undefined) {
      delete t.retry;
      if (auto && t.schedule.type === "once") t.enabled = false;
    } else if (!auto || !retryable || !this.scheduleRetry(t, failure, auto.due, note, auto.retry)) {
      const attempts = auto?.retry?.attempt ?? 0;
      delete t.retry;
      if (auto && t.schedule.type === "once") t.enabled = false;
      t.lastStatus = "error";
      t.lastNote = `没能启动：${failure}${attempts > 0 ? `（已重试 ${attempts} 次）` : ""}`;
      if (auto) {
        try { this.deps.onLaunchFailed?.({ ...t, schedule: { ...t.schedule } }, t.lastNote); }
        catch { /* a notice must not break the scheduler */ }
      }
    }
    this.persistQuietly();
  }

  private scheduleRetry(t: ScheduledTask, failure: string, due: number, note: string | undefined, previous?: ScheduledTask["retry"]): boolean {
    const now = this.now();
    const firstFailedAt = previous?.firstFailedAt ?? now;
    const attempt = (previous?.attempt ?? 0) + 1;
    const at = now + RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
    const until = Math.min(firstFailedAt + RETRY_WINDOW_MS, t.schedule.type === "cron" && t.nextRunAt !== undefined ? t.nextRunAt : Infinity);
    if (at > until) return false;
    t.retry = { at, attempt, due, firstFailedAt, ...(note !== undefined ? { note } : {}) };
    t.lastStatus = "error";
    t.lastNote = `没能启动：${failure}；${fmt(at)} 再试（第 ${attempt} 次重试）`;
    return true;
  }

  private persist() {
    writePrivateAtomic(this.deps.file, JSON.stringify({ tasks: this.tasks, prefs: this.prefs }, null, 2));
    this.needsRepair = false;
    this.deps.onChange(this.list(), { ...this.prefs });
  }

  /** Issue #72 D: saves that are not the user's own action. The state stays in memory and the next save tries again. */
  private persistQuietly() {
    try { this.persist(); }
    catch (error) {
      this.needsRepair = true;
      try { this.deps.onSaveError?.(error); } catch { /* reporting must not break the caller either */ }
      this.deps.onChange(this.list(), { ...this.prefs });
    }
  }
}
