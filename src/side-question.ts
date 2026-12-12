// `/btw <question>`: a side question (2026-11-27). The server answers it from the conversation so far through Claude
// Code's own side-question request (src/server/side-question.ts): one model request without tool execution; neither the
// question nor the answer enters the conversation. What both peers and both clients share: the command's syntax, the
// limits and the Chinese text of each refusal.
import type { ServerMsg, SlashCommandInfo } from "./protocol.js";

export const SIDE_COMMAND = "btw";
/** The longest question the server takes; a longer one is refused whole (`invalid`), never cut. */
export const MAX_SIDE_QUESTION_CHARS = 4000;
/** What a client keeps of one answer (the server's request is bounded by the model's own output limit). */
export const MAX_SIDE_ANSWER_CHARS = 200_000;

/** The composer's / menu entry, shown only where the server offers side questions. */
export const SIDE_COMMAND_INFO: SlashCommandInfo = { name: SIDE_COMMAND, description: "heyClaude · 旁路快问：不进入对话上下文", argumentHint: "<问题>" };
export const SIDE_COMMAND_HELP = "/btw 后面写上要问的问题，例如：/btw 这个函数是干嘛的。Claude 按目前的对话回答，问题和回答都不进入对话上下文，也不打断正在进行的这一轮。";
export const SIDE_DISCONNECTED = "连接断开，没有拿到回答";

/** `/btw`, alone or followed by a question; anything else (also `/btwx`) is an ordinary message. */
export function parseSideCommand(text: unknown): { question: string } | undefined {
  if (typeof text !== "string") return undefined;
  const match = /^\s*\/btw(?:\s+([\s\S]*))?$/.exec(text);
  return match ? { question: (match[1] ?? "").trim() } : undefined;
}

/**
 * Why a side question got no answer (`side_answer.error`). busy: this session is still answering the previous one;
 * timeout: no answer in time; invalid: an empty or too long question; no_answer: the model tried to call a tool instead
 * of answering (nothing was executed); the rest as for a failed turn. Clients read an unknown code like `failed`.
 */
export const SIDE_QUESTION_ERRORS = ["busy", "timeout", "invalid", "no_answer", "auth_failed", "rate_limited", "overloaded", "failed"] as const;
export type SideQuestionError = (typeof SIDE_QUESTION_ERRORS)[number];

/** The Chinese text of a refused or failed side question. The main conversation is never affected by any of them. */
export function sideQuestionErrorText(answer: Pick<Extract<ServerMsg, { type: "side_answer" }>, "error" | "status">): string {
  const status = typeof answer.status === "number" && Number.isInteger(answer.status) && answer.status >= 100 && answer.status <= 599 ? `（HTTP ${answer.status}）` : "";
  switch (answer.error) {
    case "busy": return "上一个旁路问题还在回答，等它结束或关掉它再问。";
    case "timeout": return "旁路问题等了太久没有回答，已放弃。主对话不受影响。";
    case "invalid": return `旁路问题是空的或太长（最多 ${MAX_SIDE_QUESTION_CHARS} 字），没有发出。`;
    case "no_answer": return "Claude 没有直接回答：它想去调用工具，而旁路问题不能用工具（什么也没有执行）。换个问法，或在主对话里问。";
    case "auth_failed": return `没有拿到回答：模型服务拒绝了认证${status}。请检查设置里的 API key，或服务器上的 Claude 登录。`;
    case "rate_limited": return `没有拿到回答：模型服务限速${status}，稍等一会儿再问。`;
    case "overloaded": return `没有拿到回答：模型服务暂时过载${status}，稍后再问。`;
    default: return `没有拿到回答：服务器或模型服务出错${status}。主对话不受影响，可以再问一次。`;
  }
}
