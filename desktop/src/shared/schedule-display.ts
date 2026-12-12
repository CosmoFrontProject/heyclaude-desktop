import { describeCron } from "../main/cron";
import type { Schedule, ToolItem } from "./types";
import { formatLocalTime } from "./time";

type Approval = NonNullable<ToolItem["scheduleApproval"]>;

export const scheduleApprovalLabels = {
  create: { title: "创建定时任务", confirm: "创建", cancel: "不要" },
  update: { title: "修改定时任务", confirm: "保存更改", cancel: "不要" },
  delete: { title: "删除定时任务", confirm: "删除", cancel: "不要" },
} as const;

export function describeTaskTime(at?: number): string {
  return at === undefined ? "无" : formatLocalTime(at);
}

export function describeTaskSchedule(schedule: Schedule): string {
  return schedule.type === "cron" ? `${describeCron(schedule.expr)}（本机时间）` : `一次：${describeTaskTime(schedule.at)}`;
}

export interface ScheduleApprovalRow { label: string; before?: string; after?: string; changed: boolean }

/** Show unchanged fields too, so a small update cannot hide the task that will run. */
export function scheduleApprovalRows(approval: Approval): ScheduleApprovalRow[] {
  const fields = (task: NonNullable<Approval["after"]>) => [
    task.title, task.prompt, describeTaskSchedule(task.schedule), describeTaskTime(task.nextRunAt),
    ({ auto: "Auto", acceptEdits: "自动编辑", ask: "每次询问", plan: "计划", bypass: "Bypass（不询问任何操作）" })[task.mode],
    task.workspace, task.enabled ? "已启用" : "已暂停",
  ];
  const before = approval.before && fields(approval.before);
  const after = approval.after && fields(approval.after);
  return ["标题", "任务内容", "时间表", "下次运行", "审批模式", "工作目录", "状态"].map((label, i) => ({
    label, before: before?.[i], after: after?.[i], changed: !!before && !!after && before[i] !== after[i],
  }));
}
