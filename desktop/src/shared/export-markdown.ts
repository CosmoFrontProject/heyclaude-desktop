import { heldLabels, isHeldPeerItem } from "./peer-messages";
import { visibleControls } from "./visible-text";
// Issue #20: a conversation as Markdown. Only the session's metadata and rows go in; the caller never passes the
// session's resume credentials (SavedSession.resume), and image data is never in the rows (only MIME and size).
// Base64 that a tool result or message happens to contain (data: URLs, long encoded runs) is left out too.
// Tool calls go into <details>, so the file reads like the chat: messages first, calls folded.
import type { ChatItem, SessionMeta, ToolItem } from "./types";
import { formatLocalClock, formatLocalTime } from "./time";
import { TOOL_LABEL } from "./tool-labels";

const DATA_URL = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]{32,}/g;
const LONG_BASE64 = /[A-Za-z0-9+/]{800,}={0,2}/g;

/** Drop embedded image/binary encodings; the rest of the text stays as it was. */
export function stripEncoded(text: string): string {
  return text.replace(DATA_URL, "[已省略编码数据]").replace(LONG_BASE64, "[已省略编码数据]");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A fenced block whose fence is longer than any backtick run inside, so the content cannot close it. */
export function fenced(text: string, language = "text"): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text.replace(/\n$/, "")}\n${fence}`;
}

const STATUS: Record<ToolItem["status"], string> = { pending: "未开始", awaiting: "等待确认", running: "运行中", done: "已完成", error: "出错", denied: "未执行" };
const TURN: Record<string, string> = { error_during_execution: "执行出错", error_max_turns: "达到轮数限制", interrupted: "已中断" };
const EVENT: Record<string, string> = { "background-task": "后台任务", monitor: "监视器", wakeup: "唤醒", session: "其他对话" };

function toolTitle(item: ToolItem): string {
  if (item.name === "agent") return `子任务：${String(item.input.description ?? "未命名")}`;
  if (item.name === "ask_user") return "向你提问";
  if (item.name === "exit_plan_mode") return "工作计划";
  if (item.name === "todo") return "更新任务清单";
  return TOOL_LABEL[item.name] ?? item.name;
}

function toolBrief(item: ToolItem): string {
  const input = item.input as Record<string, unknown>;
  const value = input.command ?? input.path ?? input.url ?? input.query ?? input.pattern ?? input.title ?? "";
  return String(value).split("\n")[0].slice(0, 160);
}

function stamp(at: number | undefined): string {
  return at === undefined ? "" : ` · ${formatLocalClock(at)}`;
}

function toolSection(item: ToolItem, children: ToolItem[], depth = 0): string {
  const brief = toolBrief(item);
  const status = item.stoppedByUser ? "已终止" : item.delivery ? (item.delivery.state === "cancelled" ? "已取消" : "未送达") : STATUS[item.status];
  const summary = `${escapeHtml(toolTitle(item))}${brief ? ` · <code>${escapeHtml(brief)}</code>` : ""} · ${status}${escapeHtml(stamp(item.startedAt ?? item.at))}`;
  const parts: string[] = [`<details>`, `<summary>${summary}</summary>`, ""];
  const input = item.name === "bash" || item.name === "monitor" ? String(item.input.command ?? "")
    : item.name === "agent" ? String(item.input.prompt ?? "") : JSON.stringify(item.input, null, 2);
  if (input) parts.push(fenced(stripEncoded(input), item.name === "bash" || item.name === "monitor" ? "sh" : item.name === "agent" ? "text" : "json"), "");
  if (item.diff) parts.push(fenced(stripEncoded(item.diff), "diff"), "");
  if (item.reason) parts.push(`> ${stripEncoded(item.reason).replace(/\n/g, " ")}`, "");
  if (item.result) parts.push(fenced(stripEncoded(item.result)), "");
  for (const image of item.resultImages ?? []) parts.push(`（图片${image.width && image.height ? ` ${image.width}×${image.height}` : ""}，${image.mimeType}，未导出）`, "");
  if (item.delivery) parts.push(`> ${item.delivery.note}`, "");
  for (const child of children) parts.push(toolSection(child, [], depth + 1), "");
  parts.push("</details>");
  return parts.join("\n");
}

export function sessionMarkdown(meta: Pick<SessionMeta, "title" | "workspace" | "model" | "createdAt" | "updatedAt">, items: readonly ChatItem[], exportedAt = Date.now()): string {
  const out: string[] = [`# ${meta.title.replace(/\n/g, " ")}`, ""];
  out.push(`- 工作目录：\`${meta.workspace}\``);
  if (meta.model) out.push(`- 模型：${meta.model}`);
  out.push(`- 开始：${formatLocalTime(meta.createdAt)} · 最近：${formatLocalTime(meta.updatedAt)}`, `- 导出：${formatLocalTime(exportedAt)}`, "");
  const tools = items.filter((i): i is ToolItem => i.kind === "tool");
  const ids = new Set(tools.map((t) => t.id));
  const childrenOf = (id: string) => tools.filter((t) => t.parentId === id && t.id !== id);
  for (const item of items) {
    switch (item.kind) {
      case "user":
        out.push(`## 你${stamp(item.at)}`, "", stripEncoded(item.text), "");
        // Issue #21: only the type and size of attached images are kept on this computer.
        for (const image of item.images ?? []) out.push(`（图片${image.width && image.height ? ` ${image.width}×${image.height}` : ""}，${image.mimeType}，${item.imagesUnsent ? "没有发送" : "未导出"}）`, "");
        break;
      case "next_step":
        out.push(escapeHtml(stripEncoded(item.recap)), "");
        if (item.ask) out.push(escapeHtml(stripEncoded(item.ask)), "");
        break;
      case "assistant": if (item.text.trim()) out.push(`## Claude${stamp(item.at)}`, "", stripEncoded(item.text), ""); break;
      case "thinking": out.push("<details>", `<summary>思考${escapeHtml(stamp(item.at))}</summary>`, "", stripEncoded(item.text.trim()), "", "</details>", ""); break;
      case "tool":
        // Child calls are listed inside their subagent's section.
        if (item.parentId && ids.has(item.parentId) && item.parentId !== item.id) break;
        out.push(toolSection(item, item.name === "agent" ? childrenOf(item.id) : []), "");
        break;
      case "turn": {
        const bits = [item.subtype === "success" ? "本轮结束" : `本轮结束：${TURN[item.subtype] ?? item.subtype}`];
        if (item.durationMs != null) bits.push(`${Math.round(item.durationMs / 1000)} 秒`);
        if (item.costUsd != null) bits.push(`$${item.costUsd.toFixed(4)}`);
        else if (item.costUnknown) bits.push("费用未知");
        if (item.sideQuestions) bits.push(`含 ${item.sideQuestions} 个旁路问题`); // `/btw`: their requests are in this turn's cost
        if (item.keepWarms) bits.push(`含 ${item.keepWarms} 次保热`); // official keep warm: refreshes counted into this turn
        out.push(`*${bits.join(" · ")}*`, "", "---", "");
        break;
      }
      case "compaction": out.push(`*${item.state === "running" ? "正在压缩上下文" : item.state === "failed" ? "上下文压缩没有完成" : "已压缩上下文"}*`, ""); break;
      case "error": out.push(`> ⚠ ${stripEncoded(item.message).replace(/\n/g, "\n> ")}`, ""); break;
      case "notice": out.push(`> ${stripEncoded(item.message).replace(/\n/g, "\n> ")}`, ""); break;
      case "event": {
        if (isHeldPeerItem(item)) {
          const from = visibleControls(item.from.title);
          out.push(`> 其他对话 · ${heldLabels[item.held]}`, "", fenced(stripEncoded(`来自「${from}」\n\n${visibleControls(item.text)}`)), "");
          break;
        }
        const [first, ...rest] = stripEncoded(item.text).split("\n");
        out.push(`> ${EVENT[item.source] ?? "事件"}：${first}`, "");
        if (rest.length) out.push(fenced(rest.join("\n")), "");
        break;
      }
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** A file name from the title: no path separators or characters Finder dislikes. */
export function exportFileName(title: string): string {
  const base = title.replace(/[\/\\:*?"<>|\n\r\t]+/g, " ").replace(/\s+/g, " ").replace(/^[.\s]+/, "").trim().slice(0, 80) || "heyClaude 会话";
  return `${base}.md`;
}
