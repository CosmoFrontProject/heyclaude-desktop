import type { ChatItem, ToolItem } from "../../shared/types";

export interface ToolGroup { item: ToolItem; children: ToolGroup[] }
export type ConversationEntry = { item: ChatItem; children: ToolGroup[] };

/** Keep the saved transcript flat; grouping is only a view of parent tool IDs. */
export function groupConversation(items: ChatItem[]): ConversationEntry[] {
  const agents = new Map<string, ToolGroup>();
  for (const item of items) {
    if (item.kind === "tool" && item.name === "agent") agents.set(item.id, { item, children: [] });
  }
  const result: ConversationEntry[] = [];
  for (const item of items) {
    const entry = item.kind === "tool" && item.name === "agent" ? agents.get(item.id)! : { item, children: [] };
    if (item.kind !== "tool" || !item.parentId || item.parentId === item.id) { result.push(entry); continue; }
    let parent = agents.get(item.parentId);
    if (!parent) {
      // A missing/late parent must not make an approval disappear.
      parent = { item: { kind: "tool", id: item.parentId, name: "agent", input: { description: "未收到说明" }, status: "error", result: "未收到子任务信息", decidedBy: "server" }, children: [] };
      agents.set(item.parentId, parent);
      result.push(parent);
    }
    const seen = new Set<string>();
    let cycle = false;
    let ancestor: ToolGroup | undefined = parent;
    while (ancestor) {
      if (ancestor.item.id === item.id) { cycle = true; break; }
      if (seen.has(ancestor.item.id)) break;
      seen.add(ancestor.item.id);
      ancestor = ancestor.item.parentId ? agents.get(ancestor.item.parentId) : undefined;
    }
    if (cycle) result.push(entry);
    else parent.children.push(entry as ToolGroup);
  }
  return result;
}

export function hasAwaitingTool(tools: ToolGroup[]): boolean {
  return tools.some(({ item, children }) => item.status === "awaiting" || hasAwaitingTool(children));
}

/** The SDK wraps a subagent's report in a hand-back frame for the model; show the user only the report. */
export function cleanAgentResult(raw: string): { text: string; meta?: string } {
  let s = raw.replace(/\r\n/g, "\n");
  const follows = s.match(/^\[Subagent hand-back\][\s\S]*?The report follows:[ \t]*\n?/);
  if (follows) s = s.slice(follows[0].length);
  let meta: string | undefined;
  const usage = s.match(/<usage>([\s\S]*?)<\/usage>/);
  if (usage) {
    const num = (k: string) => usage[1].match(new RegExp(`${k}:\\s*(\\d+)`))?.[1];
    const ms = Number(num("duration_ms"));
    const parts = [num("tool_uses") && `${num("tool_uses")} 次工具调用`, Number.isFinite(ms) && ms > 0 && `${ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`}`].filter(Boolean);
    meta = parts.length ? parts.join(" · ") : undefined;
    s = s.replace(usage[0], "");
  }
  s = s.replace(/^\s*agentId:\s*\S+\s*$/m, "");
  const lines = s.split("\n");
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length));
  if (Number.isFinite(indent) && indent > 0) s = lines.map((l) => l.slice(indent)).join("\n");
  return { text: s.trim(), meta };
}
