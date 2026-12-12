import type { ChatItem, SessionAux, ToolItem } from "../../shared/types";

export interface BackgroundAgent {
  id: string;
  description: string;
  call?: ToolItem;
  steps: ToolItem[];
  running: boolean;
  status: string;
  endedAt?: number;
  lastActivity?: number;
}

/** The Agent result acknowledges launch. Only the separate worker notification records its end. */
export function backgroundAgents(items: ChatItem[], active: SessionAux["backgroundAgents"]): BackgroundAgent[] {
  const calls = new Map<string, ToolItem>();
  const steps = new Map<string, ToolItem[]>();
  const notices = new Map<string, Extract<ChatItem, { kind: "notice" }>>();
  const live = new Map(active?.map(a => [a.id, a]));
  const ids = new Set(live.keys());
  for (const item of items) {
    if (item.kind === "notice" && item.backgroundAgent) {
      notices.set(item.backgroundAgent.id, item);
      ids.add(item.backgroundAgent.id);
    }
    if (item.kind !== "tool") continue;
    if (item.name === "agent") {
      calls.set(item.id, item);
      // Older desktop records kept the SDK launch acknowledgment but omitted the background input flag.
      const launched = /^(?:Async agent launched\b|(?:The |Your )?agent is (?:now )?working in the background\b)/i;
      if (item.input.run_in_background === true || launched.test(item.result?.trimStart() ?? "")) ids.add(item.id);
    }
    if (item.parentId && item.parentId !== item.id) {
      const siblings = steps.get(item.parentId);
      if (siblings) siblings.push(item);
      else steps.set(item.parentId, [item]);
    }
  }
  return [...ids].map(id => {
    const call = calls.get(id);
    const notice = notices.get(id);
    const running = live.has(id);
    const children = steps.get(id) ?? [];
    let lastActivity: number | undefined;
    for (const step of children) {
      const at = step.endedAt ?? step.startedAt ?? step.at;
      if (at !== undefined && (lastActivity === undefined || at > lastActivity)) lastActivity = at;
    }
    const state = notice?.backgroundAgent?.state;
    const description = [call?.input.description, live.get(id)?.description, notice?.backgroundAgent?.description, call?.input.prompt]
      .find((s): s is string => typeof s === "string" && !!s.trim());
    return { id, call, description: description?.trim().split("\n")[0] || "未命名子任务", steps: children, running,
      endedAt: notice?.at, lastActivity, status: running ? "运行中" : state === "failed" ? "失败" : state === "stopped" ? "已停止" : state === "completed" ? "已完成" : "已结束" };
  });
}
