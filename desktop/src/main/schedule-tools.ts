import { realpathSync } from "node:fs";
import type { Mode, Schedule, ScheduleApproval, ScheduledTask, TaskDraft } from "../shared/types";
import { describeCron } from "./cron";
import { formatLocalTime } from "../shared/time";
import { parseOnceAt } from "./scheduler";

/** Only this interface crosses from a session into the app's scheduler. */
export interface SessionScheduler {
  list(): ScheduledTask[];
  preview(draft: TaskDraft): TaskDraft & { nextRunAt?: number };
  save(draft: TaskDraft, origin?: "user" | "agent", connectionId?: string): ScheduledTask;
  delete(id: string): void;
}

export type ScheduleMutation = "schedule_task" | "update_scheduled_task" | "delete_scheduled_task";
export const isScheduleMutation = (name: string): name is ScheduleMutation =>
  name === "schedule_task" || name === "update_scheduled_task" || name === "delete_scheduled_task";

function fields(input: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new Error("包含不支持的任务字段；工作目录固定为当前会话目录");
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空`);
  return value.trim();
}

function parseSchedule(value: unknown): Schedule {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请提供 cron 或 once_at 时间表");
  const s = value as Record<string, unknown>;
  if (Object.keys(s).length !== 1) throw new Error("时间表必须只包含 cron 或 once_at");
  if (typeof s.cron === "string") return { type: "cron", expr: s.cron.trim() };
  if ("once_at" in s) return { type: "once", at: parseOnceAt(s.once_at) };
  throw new Error("请提供 cron 或 once_at 时间表");
}

function sameWorkspace(task: ScheduledTask, workspace: string): boolean {
  try { return realpathSync(task.workspace) === workspace; } catch { return false; }
}

export function workspaceTasks(scheduler: SessionScheduler, workspace: string): ScheduledTask[] {
  return scheduler.list().filter((t) => sameWorkspace(t, workspace));
}

export function taskSummary(task: ScheduledTask) {
  return {
    id: task.id, title: task.title,
    schedule: task.schedule.type === "cron" ? { cron: task.schedule.expr } : { once_at: new Date(task.schedule.at).toISOString() },
    description: task.schedule.type === "cron" ? describeCron(task.schedule.expr) : `一次：${formatLocalTime(task.schedule.at)}`,
    enabled: task.enabled, next_run: task.nextRunAt == null ? null : new Date(task.nextRunAt).toISOString(),
    last_run: task.lastRunAt == null ? null : new Date(task.lastRunAt).toISOString(), last_status: task.lastStatus ?? null,
  };
}

// Runtime status may advance while a card is open. Only compare the configuration the user reviewed.
const configuration = (t: ScheduledTask) => JSON.stringify([t.id, t.createdAt, t.title, t.prompt, t.workspace, t.schedule, t.mode, t.enabled]);

export function prepareScheduleMutation(scheduler: SessionScheduler, name: ScheduleMutation, input: Record<string, unknown>, workspace: string, mode: Mode, connectionId?: string) {
  const create = name === "schedule_task";
  const remove = name === "delete_scheduled_task";
  fields(input, create ? ["title", "prompt", "schedule", "mode"] : remove ? ["id"] : ["id", "title", "prompt", "schedule", "mode", "enabled"]);
  const find = (id: string) => {
    const t = workspaceTasks(scheduler, workspace).find((t) => t.id === id);
    if (!t) throw new Error("当前工作目录中找不到这个任务");
    return t;
  };
  const before = create ? undefined : find(requiredText(input.id, "任务 ID"));
  let after: ScheduleApproval["after"];
  if (!remove) {
    if (!create && Object.keys(input).length === 1) throw new Error("请提供至少一项要修改的字段");
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("启用状态无效");
    if (input.mode !== undefined && !["auto", "acceptEdits", "ask", "bypass"].includes(String(input.mode))) throw new Error("审批模式无效");
    after = scheduler.preview({
      ...(before ? { id: before.id } : {}),
      title: input.title === undefined && before ? before.title : requiredText(input.title, "标题"),
      prompt: input.prompt === undefined && before ? before.prompt : requiredText(input.prompt, "提示词"),
      workspace,
      schedule: input.schedule === undefined && before ? before.schedule : parseSchedule(input.schedule),
      mode: input.mode as Mode ?? before?.mode ?? (mode === "plan" ? "ask" : mode),
      enabled: input.enabled as boolean ?? before?.enabled ?? true,
    });
  }
  const approval: ScheduleApproval = { action: create ? "create" : remove ? "delete" : "update", before, after };
  return {
    approval,
    execute() {
      if (before && configuration(find(before.id)) !== configuration(before)) throw new Error("任务已在等待确认时被修改，请重新提交并确认");
      if (remove) { scheduler.delete(before!.id); return { id: before!.id, deleted: true }; }
      // Revalidate at execution time: a once-only date may have passed while awaiting approval.
      return taskSummary(scheduler.save(after!, "agent", connectionId));
    },
  };
}
