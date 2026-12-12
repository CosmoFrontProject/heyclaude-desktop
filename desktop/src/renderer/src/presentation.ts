import type { SlashCommandInfo } from "../../../../src/protocol";
import type { ChatItem, SessionAux, SessionMeta, SidebarPrefs, ToolItem, TurnUsage, UserItem } from "../../shared/types";
import { groupConversation, hasAwaitingTool, type ConversationEntry, type ToolGroup } from "./toolGroups";
import { TOOL_LABEL } from "../../shared/tool-labels";
import { formatLocalClock, formatLocalTime } from "../../shared/time";
export { formatLocalClock, formatLocalTime };

export type PresentationEntry =
  | ({ kind: "item" } & ConversationEntry)
  | { kind: "operations"; id: string; tools: ToolGroup[] };

export function groupOperations(items: ChatItem[]): PresentationEntry[] {
  const result: PresentationEntry[] = [];
  for (const entry of groupConversation(items)) {
    const { item, children } = entry;
    if (item.kind !== "tool") { result.push({ kind: "item", ...entry }); continue; }
    const last = result.at(-1);
    const tool = { item, children };
    if (last?.kind === "operations") last.tools.push(tool);
    else result.push({ kind: "operations", id: item.id, tools: [tool] });
  }
  return result;
}

function sameGroups(a: ToolGroup[], b: ToolGroup[]): boolean {
  return a.length === b.length && a.every((group, i) => group.item === b[i].item && sameGroups(group.children, b[i].children));
}
const entryKey = (entry: PresentationEntry) => entry.kind === "item" ? `i:${entry.item.id}` : `o:${entry.id}`;

/**
 * Issue #19: grouping runs again for every streamed piece and builds new entry objects; hand back the previous one
 * wherever nothing in it changed (the same item objects, recursively), so memoised rows can skip rendering.
 */
export function reuseEntries(previous: PresentationEntry[], next: PresentationEntry[]): PresentationEntry[] {
  const old = new Map(previous.map((entry) => [entryKey(entry), entry]));
  return next.map((entry) => {
    const before = old.get(entryKey(entry));
    if (!before || before.kind !== entry.kind) return entry;
    if (before.kind === "item" && entry.kind === "item") return before.item === entry.item && sameGroups(before.children, entry.children) ? before : entry;
    if (before.kind === "operations" && entry.kind === "operations") return sameGroups(before.tools, entry.tools) ? before : entry;
    return entry;
  });
}

export interface TurnBlock { key: string; entries: PresentationEntry[]; settled: boolean }

function needsUser(entry: PresentationEntry): boolean {
  return entry.kind === "operations" ? hasAwaitingTool(entry.tools)
    : (entry.item.kind === "tool" && entry.item.status === "awaiting") || hasAwaitingTool(entry.children);
}

/**
 * Issue #19: the conversation split at each turn's end. A finished turn is `settled`: the browser may skip laying
 * out and painting it while it is off screen (content-visibility). A turn holding anything that waits for the user
 * is never settled, and the turn under way never is.
 */
export function turnBlocks(entries: PresentationEntry[]): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  let current: PresentationEntry[] = [];
  const close = (settled: boolean) => {
    if (!current.length) return;
    blocks.push({ key: entryKey(current[0]), entries: current, settled: settled && !current.some(needsUser) });
    current = [];
  };
  // A model can still write a final reply after its recap. Keep the card at this turn's end.
  const cards: PresentationEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "item") {
      if (entry.item.kind === "next_step") { cards.push(entry); continue; }
      if (entry.item.kind === "turn" || entry.item.kind === "user") current.push(...cards.splice(0));
    }
    current.push(entry);
    if (entry.kind === "item" && entry.item.kind === "turn") close(true);
  }
  current.push(...cards);
  close(false);
  return blocks;
}

export function flattenTools(tools: ToolGroup[]): ToolItem[] {
  return tools.flatMap(({ item, children }) => [item, ...flattenTools(children)]);
}

const EDIT = new Set(["write_file", "edit_file", "notebook_edit"]);
const SEARCH = new Set(["web_search", "grep", "glob"]);

function activityKind(item: ToolItem) {
  if (item.name === "read_file") return "read";
  if (EDIT.has(item.name)) return "edit";
  if (item.name === "bash" || item.name === "monitor") return "command";
  if (SEARCH.has(item.name)) return "search";
  if (item.name === "web_fetch") return "fetch";
  return "other";
}

export function stepCounts(steps: ToolItem[]): string {
  const counts = { "读": 0, "改": 0, "命令": 0, "其他": 0 };
  for (const step of steps) {
    const kind = activityKind(step);
    counts[kind === "read" ? "读" : kind === "edit" ? "改" : kind === "command" ? "命令" : "其他"]++;
  }
  return Object.entries(counts).filter(([, count]) => count).map(([label, count]) => `${label} ${count}`).join(" · ");
}

const phrases = {
  read: ["读取", "个文件"], edit: ["编辑", "个文件"], command: ["运行", "条命令"],
  search: ["搜索", "次"], fetch: ["抓取", "个网页"], other: ["处理", "个操作"],
} as const;

function activityCounts(items: ToolItem[], live: boolean): string {
  const counts = new Map<keyof typeof phrases, number>();
  for (const item of items) {
    const kind = activityKind(item);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(([kind, n]) => {
    const [verb, unit] = phrases[kind];
    return `${verb}${live ? "" : "了"} ${n} ${unit}`;
  }).join("，");
}

export function operationSummary(tools: ToolGroup[]): string {
  const done: ToolItem[] = [];
  let denied = 0, cancelled = 0, failed = 0, stopped = 0, active = 0, undelivered = 0;
  for (const item of flattenTools(tools)) {
    if (item.delivery?.state === "undelivered") undelivered++;
    if (item.delivery?.state === "cancelled") cancelled++;
    else if (item.stoppedByUser) stopped++;
    else if (item.status === "denied") denied++;
    else if (item.status === "error") failed++;
    else if (item.status === "done") done.push(item);
    else active++;
  }
  return [activityCounts(done, false), active && `${active} 个操作进行中`, denied && `${denied} 个操作已拒绝`,
    cancelled && `${cancelled} 个操作已取消`, stopped && `${stopped} 条命令已终止`, failed && `${failed} 个操作未成功`,
    undelivered && `${undelivered} 个结果未送达`].filter(Boolean).join("，");
}

const activityLabels: Readonly<Record<string, string>> = {
  ...TOOL_LABEL, lsp: "查询代码", todo: "更新任务清单", ask_user: "提问", exit_plan_mode: "提交计划",
};

function liveOperation(item: ToolItem): string {
  const { name, input } = item;
  if (name === "bash" || name === "monitor") return `正在运行 ${input.command ?? "命令"}…`;
  if (name === "read_file") return `正在读取 ${input.path ?? "文件"}…`;
  if (EDIT.has(name)) return `正在编辑 ${input.path ?? "文件"}…`;
  if (name === "agent") return `子任务：${input.description ?? "处理中"}`;
  if (name === "web_fetch") {
    let host: string;
    try { host = new URL(String(input.url)).hostname; } catch { host = ""; }
    return `正在抓取 ${host || "网页"}…`;
  }
  if (SEARCH.has(name)) {
    const query = input.query ?? input.pattern;
    return query ? `正在搜索 “${query}”…` : "正在搜索…";
  }
  const label = activityLabels[name];
  return `正在${label ?? "处理操作"}…`;
}

/** The tooltip keeps the full description, including later lines of a shell command. */
export function shortWorkingLabel(full: string): string {
  const first = full.split(/[\r\n]/, 1)[0];
  const chars = Array.from(first);
  return first === full && chars.length <= 64 ? full : chars.slice(0, 63).join("") + "…";
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (ms > 0 && ms < 1000) return `${Number((ms / 1000).toFixed(1))} 秒`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** The quiet line for an expanded call: when it started and how long it ran. Records saved without times show nothing. */
export function callTimeLine(item: Pick<ToolItem, "startedAt" | "endedAt">): string | undefined {
  if (item.startedAt === undefined) return undefined;
  const start = `开始 ${formatLocalClock(item.startedAt)}`;
  return item.endedAt === undefined ? start : `${start} · 用时 ${duration(Math.max(0, item.endedAt - item.startedAt))}`;
}

export type DateGroup = "今天" | "昨天" | "本周" | "更早";
export function dateGroup(timestamp: number, now = Date.now()): DateGroup {
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  const week = new Date(today); week.setDate(week.getDate() - (week.getDay() + 6) % 7);
  if (timestamp >= today.getTime()) return "今天";
  if (timestamp >= yesterday.getTime()) return "昨天";
  if (timestamp >= week.getTime()) return "本周";
  return "更早";
}

export function groupSessions(sessions: SessionMeta[], query = "", now = Date.now()): Array<{ label: DateGroup; sessions: SessionMeta[] }> {
  const search = query.trim().toLocaleLowerCase();
  const groups = new Map<DateGroup, SessionMeta[]>();
  const sorted = sessions.filter((s) => !search || `${s.title}\n${s.workspace}`.toLocaleLowerCase().includes(search))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const session of sorted) {
    const label = dateGroup(session.updatedAt, now);
    const group = groups.get(label) ?? [];
    group.push(session); groups.set(label, group);
  }
  return [...groups].map(([label, sessions]) => ({ label, sessions }));
}

// ---- issue #20: session list by project, pins ----

export interface SidebarGroup { key: string; label: string; title?: string; project?: string; pinned?: boolean; archived?: boolean; sessions: SessionMeta[] }
/** 侧栏底部“已归档”组的 key。 */
export const ARCHIVED_GROUP = "archived";
// Walk the parent links within this group only. Old, missing and cyclic links still show each row once.
export function sessionTree(sessions: SessionMeta[]) {
  const ids = new Set(sessions.map(s => s.id));
  const children = new Map<string, SessionMeta[]>();
  const roots = [];
  for (const session of sessions) {
    const parent = session.forkedFrom?.id;
    if (!parent || !ids.has(parent)) roots.push(session);
    else {
      const list = children.get(parent) ?? [];
      list.push(session);
      children.set(parent, list);
    }
  }
  const rows: { session: SessionMeta; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (session: SessionMeta, depth: number) => {
    if (seen.has(session.id)) return;
    seen.add(session.id);
    rows.push({ session, depth });
    for (const child of children.get(session.id) ?? []) visit(child, depth + 1);
  };
  for (const root of [...roots, ...sessions]) visit(root, 0);
  return rows;
}
const projectName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/**
 * The sidebar's groups: pinned sessions first ("置顶"), then by date (今天 / 昨天 / 本周 / 更早) or by project folder.
 * Pinned projects come first among projects, in the order they were pinned; the rest by their latest activity.
 */
export function sidebarGroups(sessions: SessionMeta[], prefs: Pick<SidebarPrefs, "groupBy" | "pinnedSessions" | "pinnedProjects">, query = "", now = Date.now(), active?: ReadonlySet<string>): SidebarGroup[] {
  const search = query.trim().toLocaleLowerCase();
  const order = activityOrder(sessions, active ?? activeSessionIds(sessions));
  const found = sessions.filter((s) => !search || `${s.title}\n${s.workspace}`.toLocaleLowerCase().includes(search)).sort(order);
  // 归档的会话收进最底下的一组（置顶的也一样：是用户自己归档的）。正在用的留在原处。
  const isArchived = (s: SessionMeta) => s.archivedAt !== undefined && !s.running && !s.needsInput;
  const archived = found.filter(isArchived);
  const tail: SidebarGroup[] = archived.length ? [{ key: ARCHIVED_GROUP, label: `已归档 · ${archived.length}`, archived: true, sessions: archived }] : [];
  return [...activeGroups(found.filter((s) => !isArchived(s)), prefs, now, order), ...tail];
}

/**
 * Issue #92: in its group, a conversation that is working, waiting for the user, starting (or failed to start) or
 * queued for a run slot comes before the idle ones; within each kind the latest activity first.
 */
export const isActiveSession = (s: SessionMeta) => !!(s.running || s.needsInput || s.starting || s.startError !== undefined || s.queueAhead !== undefined);
export const activeSessionIds = (sessions: SessionMeta[]) => new Set(sessions.filter(isActiveSession).map(s => s.id));
/** A fork tree with an active conversation in it moves up as a whole (sessionTree keeps children under their parent). */
function activityOrder(sessions: SessionMeta[], active: ReadonlySet<string>) {
  const byId = new Map(sessions.map(s => [s.id, s]));
  const lifted = new Set<string>();
  for (const id of active) {
    for (let at = byId.get(id); at && !lifted.has(at.id); at = at.forkedFrom ? byId.get(at.forkedFrom.id) : undefined) lifted.add(at.id);
  }
  return (a: SessionMeta, b: SessionMeta) => Number(lifted.has(b.id)) - Number(lifted.has(a.id)) || b.updatedAt - a.updatedAt;
}

function activeGroups(matching: SessionMeta[], prefs: Pick<SidebarPrefs, "groupBy" | "pinnedSessions" | "pinnedProjects">, now: number, byActivity: (a: SessionMeta, b: SessionMeta) => number): SidebarGroup[] {
  const pinnedIds = new Set(prefs.pinnedSessions);
  const pinned = matching.filter((s) => pinnedIds.has(s.id));
  const rest = matching.filter((s) => !pinnedIds.has(s.id));
  const groups: SidebarGroup[] = pinned.length ? [{ key: "pinned", label: "置顶", pinned: true, sessions: pinned }] : [];
  if (prefs.groupBy !== "project") {
    return [...groups, ...groupSessions(rest, "", now).map((g) => ({ key: `date:${g.label}`, label: g.label, sessions: g.sessions.sort(byActivity) }))];
  }
  const projects = new Map<string, SessionMeta[]>();
  for (const s of rest) projects.set(s.workspace, [...projects.get(s.workspace) ?? [], s]);
  const order = new Map(prefs.pinnedProjects.map((p, i) => [p, i]));
  const latest = (list: SessionMeta[]) => Math.max(0, ...list.map((s) => s.updatedAt));
  return [...groups, ...[...projects].sort(([a, la], [b, lb]) => {
    const pa = order.get(a), pb = order.get(b);
    if (pa !== undefined || pb !== undefined) return (pa ?? Infinity) - (pb ?? Infinity);
    return latest(lb) - latest(la);
  }).map(([project, list]) => {
    const name = projectName(project);
    const label = name;
    return { key: `project:${project}`, label, title: project, project, pinned: order.has(project), sessions: list };
  })];
}

export function fuzzyFiles(files: string[], query: string, limit = 30): string[] {
  const needle = query.trim().replace(/^@/, "").toLocaleLowerCase();
  return files.map((file) => {
    const hay = file.toLocaleLowerCase();
    if (!needle) return { file, score: 0 };
    let at = -1, score = 0;
    for (const char of needle) {
      const next = hay.indexOf(char, at + 1);
      if (next < 0) return { file, score: Infinity };
      score += next - at - 1;
      if (next === 0 || "/._-".includes(hay[next - 1])) score -= 3;
      at = next;
    }
    if (hay.slice(hay.lastIndexOf("/") + 1).startsWith(needle)) score -= 20;
    if (hay === needle) score -= 100;
    return { file, score };
  }).filter((r) => Number.isFinite(r.score)).sort((a, b) => a.score - b.score || a.file.length - b.file.length || a.file.localeCompare(b.file))
    .slice(0, Math.max(0, limit)).map((r) => r.file);
}

/** Always return the workspace index's spelling (including Windows case and separators). */
export function recentFiles(items: ChatItem[], files: string[], workspace: string): string[] {
  const windows = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(workspace);
  const key = (path: string) => windows ? path.replaceAll("\\", "/").toLowerCase() : path;
  const root = key(workspace).replace(/\/+$/, "") + "/";
  const indexed = new Map(files.map(file => [key(file), file]));
  const recent = new Set<string>();
  for (let i = items.length - 1; i >= 0 && recent.size < 15; i--) {
    const item = items[i];
    if (item.kind !== "tool" || !(item.name === "read_file" || EDIT.has(item.name))) continue;
    const path = item.changedPath ?? item.input.path;
    if (typeof path !== "string") continue;
    let relative = key(path);
    if (relative.startsWith(root)) relative = relative.slice(root.length);
    else if (/^(?:\/|[a-z]:\/)/i.test(relative)) continue;
    const parts: string[] = [];
    for (const part of relative.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
      else parts.push(part);
    }
    const file = indexed.get(parts.join("/"));
    if (file !== undefined) recent.add(file);
  }
  return [...recent];
}

export function diffCounts(diff = ""): { added: number; removed: number } {
  let added = 0, removed = 0, hunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) { hunk = true; continue; }
    if (!hunk && (line.startsWith("+++") || line.startsWith("---"))) continue;
    if (line.startsWith("+")) added++;
    if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

export function jsonSummary(text: string): string | undefined {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return undefined; }
  if (Array.isArray(data)) {
    if (!data.length) return "没有记录";
    const titles = data.slice(0, 3).map((item) => typeof item === "object" && item !== null && "title" in item ? String(item.title) : "").filter(Boolean);
    return `共 ${data.length} 条记录${titles.length ? ` · ${titles.join("、")}${data.length > 3 ? "…" : ""}` : ""}`;
  }
  if (data !== null && typeof data === "object") {
    const item = data as Record<string, unknown>;
    if (item.title) return `${item.title}${typeof item.enabled === "boolean" ? item.enabled ? " · 已启用" : " · 已暂停" : ""}`;
    if (item.message) return String(item.message);
    return `已返回 ${Object.keys(item).length} 项信息`;
  }
  return `结果：${String(data)}`;
}

/** “继续” is offered when the latest turn, after the latest user message, was interrupted or failed (issue #17). */
export function canContinueTurn(items: ChatItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "user") return false;
    if (item.kind === "turn") return item.subtype !== "success";
  }
  return false;
}

/** The quiet line under a user message (issue #17); only appended messages show their normal progress. */
export function deliveryNote(item: UserItem): { text: string; warn?: boolean; resend?: boolean; hint?: string } | undefined {
  switch (item.delivery) {
    case "unconfirmed": return { text: "可能没有送达", warn: true, resend: true };
    case "cancelled": return { text: "停止时还没处理，已取消", resend: true };
    case "still_queued": return { text: "已停止本轮，这条消息仍会处理" };
    case "sending": return item.appended ? { text: "发送中" } : undefined;
    case "queued": return item.appended ? { text: "排队中", hint: "已插入本轮，Claude 做完当前这一步（比如正在跑的命令）后读到" } : undefined;
    case "delivered": return item.appended ? { text: "已送达" } : undefined;
    default: return undefined;
  }
}

// ---- issue #18: display data ----

/** 834, 12.3k, 1.2M: token counts in a quiet line. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Cache hit rate = cache reads ÷ (input + cache reads + cache writes); undefined when the turn read nothing. */
export function cacheHitRate(usage: TurnUsage): number | undefined {
  const total = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return total > 0 ? usage.cacheReadTokens / total : undefined;
}

/**
 * A cache hit rate as shown: one decimal, rounded down, so 99.6% never reads as 100% (in an agent turn every model call
 * re-reads the whole conversation from the cache, so real rates sit around 99.5–99.97%). Exactly 100 is "100%".
 */
export function hitRateText(rate: number): string {
  if (rate >= 1) return "100%";
  return `${(Math.floor(Math.max(0, rate) * 1000) / 10).toFixed(1)}%`;
}

/** The token part of a turn's line, and its longer tooltip. */
export function turnUsageText(usage: TurnUsage): { text: string; title: string } {
  const rate = cacheHitRate(usage);
  const hit = rate === undefined ? "" : ` · 缓存命中 ${hitRateText(rate)}`;
  return {
    text: `输入 ${formatTokens(usage.inputTokens)} · 输出 ${formatTokens(usage.outputTokens)} · 缓存读 ${formatTokens(usage.cacheReadTokens)} / 写 ${formatTokens(usage.cacheWriteTokens)}${hit}`,
    title: [`未缓存输入 ${usage.inputTokens} tokens，输出 ${usage.outputTokens} tokens`,
      `缓存读取 ${usage.cacheReadTokens} tokens，缓存写入 ${usage.cacheWriteTokens} tokens`,
      "命中率 = 缓存读 ÷（输入 + 缓存读 + 缓存写）",
      usage.mainOnly ? "这一轮刚从会话记录恢复，只统计了主对话，不含子任务和压缩。" : "包括子任务和压缩的调用。"].join("\n"),
  };
}

/**
 * `/btw`: said on a turn whose cost and tokens include side questions. Claude Code reports no separate figures for a
 * side question; it adds the request to the session's totals, which the next turn's line is worked out from.
 */
export function turnSideQuestionsText(count: number): { text: string; title: string } {
  return { text: `含 ${count} 个旁路问题`,
    title: "这一轮结束前问过的旁路问题（/btw）由同一个 Claude Code 进程向模型发请求。Claude Code 不单独报它们的用量，只加进会话累计，所以它们的费用和 token 算在这一轮里。" };
}

/** The context meter beside the composer: percent of the window, and how close automatic compaction is. */
export function contextMeter(context: NonNullable<SessionAux["context"]>): { percent: number; level: "ok" | "warn" | "high"; title: string } {
  const percent = Math.min(100, Math.round(context.usedTokens / context.maxTokens * 100));
  const limit = context.autoCompactTokens ?? context.maxTokens;
  const ratio = context.usedTokens / limit;
  const level = ratio >= 0.95 ? "high" : ratio >= 0.8 ? "warn" : "ok";
  const title = `上下文已用 ${formatTokens(context.usedTokens)} / ${formatTokens(context.maxTokens)} tokens（${percent}%）。`
    + (context.autoCompactTokens ? `到 ${formatTokens(context.autoCompactTokens)} 左右会自动压缩。` : "");
  return { percent, level, title };
}

export function compactionText(item: Extract<ChatItem, { kind: "compaction" }>): string {
  if (item.state === "running") return "正在压缩上下文…";
  if (item.state === "failed") return "上下文压缩没有完成";
  const tokens = item.preTokens !== undefined
    ? ` · 约 ${formatTokens(item.preTokens)}${item.postTokens !== undefined ? ` → ${formatTokens(item.postTokens)}` : ""} tokens` : "";
  return `${item.trigger === "auto" ? "已自动压缩上下文" : "已压缩上下文"}${tokens}`;
}

/** “正在准备 write_file…（已生成 1,234 字符）”: only a label, the input itself is never shown or used. */
export function preparingText(preparing: NonNullable<SessionAux["preparing"]>): string {
  return `正在准备 ${preparing.name}…${preparing.chars ? `（已生成 ${preparing.chars.toLocaleString("en-US")} 字符）` : ""}`;
}

export { effortName } from "../../shared/effort";

// ---- issue #20: working line, single-command stop, message times ----

/** How long a foreground command runs before 终止 appears on it. */
export const STOP_AFTER_MS = 3000;
export function canStopCommand(item: ToolItem, now = Date.now()): boolean {
  return item.name === "bash" && item.status === "running" && !item.input.run_in_background && item.startedAt !== undefined && now - item.startedAt >= STOP_AFTER_MS;
}

export function workingLabel(state: { pending: boolean; active: ToolItem[]; compacting: boolean; preparing?: SessionAux["preparing"] }): string {
  if (state.pending) return "等待你确认";
  if (state.active.length === 1) return liveOperation(state.active[0]);
  if (state.active.length > 1) return `正在${activityCounts(state.active, true)}…`;
  if (state.compacting) return "正在压缩上下文…";
  if (state.preparing) return preparingText(state.preparing);
  return "思考中";
}

/** “14:05” beside a message; the full date is in its tooltip. Older records have no time and show nothing. */
export function messageTime(at: number | undefined): { text: string; title: string } | undefined {
  if (at === undefined || !Number.isFinite(at)) return undefined;
  return { text: formatLocalClock(at).slice(0, 5), title: formatLocalTime(at) };
}

/** Commands for what follows the /: names starting with it, then aliases, then names and descriptions containing it. */
export function rankCommands(commands: readonly SlashCommandInfo[], query: string): SlashCommandInfo[] {
  const q = query.toLowerCase();
  const score = (c: SlashCommandInfo) => {
    const name = c.name.toLowerCase();
    if (!q) return 0;
    if (name.startsWith(q)) return name === q ? 0 : 1;
    if (c.aliases?.some((a) => a.toLowerCase().startsWith(q))) return 2;
    if (name.includes(q)) return 3;
    if (c.description?.toLowerCase().includes(q)) return 4;
    return -1;
  };
  return commands.map((c) => [c, score(c)] as const).filter(([, s]) => s >= 0)
    .sort((a, b) => a[1] - b[1] || a[0].name.localeCompare(b[0].name)).slice(0, 50).map(([c]) => c);
}

/**
 * Issue #72 C: what "本会话都允许" covers, read from the rules Claude Code suggested. In practice the rule is the whole
 * tool (every later command, not just this one), which the card has to say next to the button.
 */
export function rememberScope(item: ToolItem): string | undefined {
  const rules: Array<{ toolName?: unknown; ruleContent?: unknown }> = [];
  for (const update of (item.permission?.suggestions ?? []) as Array<{ type?: unknown; behavior?: unknown; rules?: unknown }>) {
    if (update?.type === "addRules" && update.behavior === "allow" && Array.isArray(update.rules)) rules.push(...update.rules);
  }
  if (!rules.length) return undefined;
  const label = TOOL_LABEL[item.name] ?? item.name;
  if (rules.some((rule) => rule?.ruleContent === undefined)) return `范围是整个“${label}”工具：之后这场会话里的所有${label}调用都不再询问，不只这一条。硬规则仍逐次确认。`;
  const contents = rules.map((rule) => String(rule.ruleContent)).slice(0, 3).join("、");
  return `范围：符合 ${contents} 的${label}调用。本机对之后的调用仍会再确认一次。`;
}

/**
 * Issue #72 C: a link in Claude's answer whose text is not its address (`[文档](https://x/?d=<data>)`) shows the full
 * address before the browser opens it. A link that shows its own address (with or without the scheme) opens directly.
 */
export function linkNeedsConfirm(href: string, text: string): boolean {
  let url: URL;
  try { url = new URL(href); } catch { return false; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false; // never opened (see handleChatLink)
  const plain = (value: string) => value.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  let decoded = href;
  try { decoded = decodeURI(href); } catch { /* keep as written */ }
  const shown = plain(text);
  return !shown || (shown !== plain(href) && shown !== plain(decoded));
}

export const linkConfirmText = (href: string) => `打开这个链接？链接文字和实际地址不同，完整地址是：\n\n${href}`;
