// What clients do with what the server sends (issue #22): a structural check of each message before it is used, and
// the Chinese text for each error frame code. Shared by the desktop app and the terminal client.
import { cleanNextStep, cleanPromptSuggestion, forkFailedText, MIN_SERVER_PROTOCOL, peerProtocol, serverErrorText, sessionLimitText, type ServerMemory, type MemoryRequirement, type ErrorFrame, type ServerMsg } from "./protocol.js";

type Check = (value: unknown) => boolean;
const str: Check = (value) => typeof value === "string";
const num: Check = (value) => typeof value === "number" && Number.isFinite(value);
const bool: Check = (value) => typeof value === "boolean";
const obj: Check = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const opt = (check: Check): Check => (value) => value === undefined || check(value);
const oneOf = (...values: unknown[]): Check => (value) => values.includes(value);

const bytes = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export function readServerMemory(value: unknown): ServerMemory | undefined {
  const m = value as Partial<ServerMemory> | null;
  if (m && bytes(m.available) && bytes(m.limit) && bytes(m.used)) return { available: m.available, limit: m.limit, used: m.used };
}
export function readMemoryRequirement(value: unknown): MemoryRequirement | undefined {
  const m = value as Partial<MemoryRequirement> | null;
  if (m && bytes(m.available) && bytes(m.limit) && bytes(m.needed)) return { available: m.available, limit: m.limit, needed: m.needed };
}
const memorySize = (n: number) => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + " GB" : Math.round(n / 1024 ** 2) + " MB";
export function memoryLowText(m?: MemoryRequirement) {
  return "服务器内存不足" + (m ? `：可用 ${memorySize(m.available)}，开新会话约需 ${memorySize(m.needed)}（上限 ${memorySize(m.limit)}）` : "") + "。可以先关掉一些空闲会话再试。";
}

/**
 * The fields each known message must have to be used at all. Only what the clients read without further checks is
 * listed; display fields they already check one by one (context_usage numbers, model lists, usage) stay open.
 */
function validSubscription(value: unknown): boolean {
  if (!obj(value)) return false;
  const { plan, rate } = value as Record<string, any>;
  const date = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 8.64e15;
  if (rate !== undefined && (!obj(rate) || !oneOf("allowed", "allowed_warning", "rejected")(rate.status) || !opt(date)(rate.resetsAt))) return false;
  if (plan === undefined) return rate !== undefined;
  if (!obj(plan) || !bool(plan.available) || !date(plan.fetchedAt) || !Array.isArray(plan.windows) || plan.windows.length > 32) return false;
  if (!plan.windows.every((w: any) => obj(w) && typeof w.label === "string" && w.label.length <= 80 && num(w.percent) && w.percent >= 0 && w.percent <= 100 && opt(date)(w.resetsAt))) return false;
  const e = plan.overage;
  return !e || (obj(e) && bool(e.enabled) && [e.percent, e.usedCredits, e.monthlyLimit].every(opt(num)) && opt(str)(e.currency));
}
const SHAPES: Record<ServerMsg["type"], Record<string, Check>> = {
  ready: { sessionId: str, model: str, secret: str, resumed: oneOf(false, "live", "transcript"), nativeAuto: opt(bool), busy: opt(bool),
    capabilities: opt(obj), lastUserMessageId: opt(str), protocol: opt(num), interruptedTurn: opt(bool) },
  resync: { sessionId: opt(str), transcriptKept: bool, reason: opt(str) },
  transcript_info: { sessionId: str, available: bool, expiresAt: opt(num) },
  permission_request: { id: str, toolUseId: str, tool: str, input: obj, parentId: opt(str), plan: opt(str), title: opt(str), description: opt(str),
    reason: opt(str), suggestions: opt(Array.isArray), skippable: opt(bool), classifierApprovable: opt(bool) },
  text_delta: { text: str },
  tool_call: { id: str, name: str, input: obj, parentId: opt(str) },
  server_tool: { id: str, name: str, input: obj, parentId: opt(str) },
  background_agent: { id: str, state: oneOf("running", "completed", "failed", "stopped"), description: opt(str) },
  turn_started: { reason: oneOf("background_agent") },
  server_tool_result: { id: str, text: str, isError: opt(bool) },
  turn_end: { subtype: str, costUsd: opt(num), turnCostUsd: opt(num), turns: opt(num), credentialExpiresAt: opt(str), sideQuestions: opt(num) },
  cancel: { target: str, id: str, reason: str },
  transcript_warning: { reason: opt(str), errorCode: opt(str) },
  user_message_status: { id: str, state: str },
  subscription_usage: { usage: validSubscription },
  context_usage: {},
  compaction: { state: str },
  tool_progress: { id: str, name: opt(str) },
  thinking_delta: { text: str },
  model_state: { model: str },
  commands: { commands: (v: unknown) => Array.isArray(v) },
  prompt_suggestion: { text: str },
  next_step: { id: str, recap: str },
  session_title: { title: str },
  side_answer: { id: str, delta: opt(str), text: opt(str), done: opt(bool), error: opt(str), status: opt(num) },
  error: { message: str, code: opt(str), fatal: opt(bool), upgrade: opt(oneOf("client", "server")), protocol: opt(num), minProtocol: opt(num),
    limit: opt(num), reason: opt(str), status: opt(num), errorCode: opt(str) },
};

export type ParsedServerMsg = { ok: true; message: ServerMsg } | { ok: false; problem: "not_json" | "not_object" | "unknown_type" | "bad_shape"; type?: string };

/** Parse one frame from the server and check its structure; never trusts a cast. */
export function parseServerMsg(raw: string): ParsedServerMsg {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { ok: false, problem: "not_json" }; }
  if (!obj(value)) return { ok: false, problem: "not_object" };
  const message = value as Record<string, unknown>;
  const type = typeof message.type === "string" ? message.type : undefined;
  const shape = type !== undefined && Object.hasOwn(SHAPES, type) ? SHAPES[type as ServerMsg["type"]] : undefined;
  // A newer server's message this client does not know: skipped, like an unknown capability (it would not be sent
  // to a client that did not ask for it, see CLIENT_CAPABILITY).
  if (!shape) return { ok: false, problem: "unknown_type", ...(type && /^[a-z_]{1,40}$/.test(type) ? { type } : {}) };
  if (message.seq !== undefined && !(Number.isSafeInteger(message.seq) && (message.seq as number) >= 0)) return { ok: false, problem: "bad_shape", type };
  for (const [field, check] of Object.entries(shape)) if (!check(message[field])) return { ok: false, problem: "bad_shape", type };
  if (type === "next_step") {
    try { Object.assign(message, cleanNextStep(message, "truncate")); }
    catch { return { ok: false, problem: "bad_shape", type }; }
  }
  if (type === "prompt_suggestion") {
    message.text = cleanPromptSuggestion(message.text);
    if (!message.text) return { ok: false, problem: "bad_shape", type };
  }
  return { ok: true, message: message as unknown as ServerMsg };
}

const statusNote = (status?: number) => typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? `（HTTP ${status}）` : "";
const UPGRADE_SERVER = "托管服务器和预装服务器（平台管理）都会在重新连接时自动升级。";

/** A server whose `ready.protocol` this client cannot work with; undefined when it can. */
export function serverProtocolProblem(declared: unknown, min = MIN_SERVER_PROTOCOL): string | undefined {
  const protocol = peerProtocol(declared);
  if (protocol === undefined) return "服务器声明的协议版本无效，已断开。\n请检查服务器地址是否指向 heyClaude 服务器。";
  if (protocol < min) return `服务器版本过旧（协议 ${protocol}），这个客户端至少需要协议 ${min}。\n${UPGRADE_SERVER}`;
}

/**
 * The Chinese text for an error frame: the first line says what happened, the rest what to do. A frame without a code
 * (a server before protocol 2) or with a code this client does not know shows the server's own message.
 */
export function errorFrameText(frame: ErrorFrame): string {
  const status = statusNote(frame.status);
  switch (frame.code) {
    case "unauthorized": return "服务器拒绝了连接：服务器 token 不对。\n桌面端请在“设置 → 服务器”重新连接，终端客户端请核对服务器凭据。";
    case "invalid_hello": return "服务器拒绝了连接：客户端的连接请求格式不对。\n通常是客户端和服务器版本不一致；请把两边都升级到最新版本。";
    case "hello_timeout": return "服务器在 15 秒内没有收到连接请求，已断开。\n请检查网络后重新打开会话。";
    case "session_unauthorized": return "服务器上找不到这个会话，或会话恢复凭据不符（服务器可能被重置过）。\n这个会话无法在服务器上继续，请新建会话。";
    case "workspace_mismatch": return "这个会话属于另一个工作文件夹，服务器拒绝在当前文件夹继续它。\n请在原来的工作文件夹打开它，或新建会话。";
    case "invalid_cursor": return "会话恢复位置无效，服务器拒绝了这次重连。\n请重新打开这个会话。";
    case "version_mismatch": return frame.upgrade === "server"
      ? `服务器版本过旧${frame.protocol ? `（协议 ${frame.protocol}）` : ""}。\n${UPGRADE_SERVER}`
      : `客户端版本过旧：服务器${frame.protocol ? `使用协议 ${frame.protocol}，` : ""}${frame.minProtocol ? `至少需要客户端协议 ${frame.minProtocol}` : "不再支持这个客户端"}。\n请升级 heyClaude 客户端。`;
    case "memory_low": return memoryLowText(readMemoryRequirement(frame.memory));
    case "session_active": return "这个会话已在另一处连接，暂时只能查看本机记录。";
    case "session_limit": return sessionLimitText(typeof frame.limit === "number" && Number.isSafeInteger(frame.limit) && frame.limit > 0 ? frame.limit : undefined);
    case "fork_failed": return forkFailedText(frame.reason);
    case "message_too_large": return "连接请求超过了服务器允许的大小，已被拒绝。\n请升级客户端；仍出现时检查工作区路径。";
    case "auth_failed": return `这一轮没有完成：模型服务拒绝了认证${status}，可能是 API key 无效或过期、登录失效或没有权限。\n请检查设置里的 API key，或服务器上的 Claude 登录。`;
    case "rate_limited": return `这一轮没有完成：模型服务限速${status}，请求或用量超过了限额。\n稍等一会儿再点“继续”。`;
    case "overloaded": return `这一轮没有完成：模型服务暂时过载${status}。\n通常过一会儿就好，稍后点“继续”。`;
    case "turn_failed": return `这一轮没有完成：模型服务或 Claude Code 报告了错误${status}。\n可以点“继续”重试；反复出现时请查看服务器上的 ~/.heyclaude/logs/server-events.log。`;
    case "images_refused": return "图片的类型、大小或数量超出限制，这条消息整条没有发出。";
    case "agent_failed": return "服务器上的 Claude Code 意外退出，这个会话已结束。";
    case "server_error": return serverErrorText(frame.errorCode);
    default: return frame.fatal ? `服务器拒绝了连接：${frame.message}` : frame.message;
  }
}

/** Connection error codes whose refusal is about this session's resume or fork credentials, not the server token. */
export const SESSION_REFUSALS: ReadonlySet<string> = new Set(["session_unauthorized", "workspace_mismatch", "invalid_cursor"]);

/** The text for a 4001 close from a server before protocol 2, which does not say why. */
export function legacyRefusalText(resuming: boolean): string {
  return resuming
    ? "服务器拒绝了这次连接（旧版服务器不说明原因）：可能是会话恢复凭据失效、工作文件夹不符，或服务器 token 不对。\n请重新连接服务器；无法继续的会话请新建。"
    : "服务器拒绝了连接（旧版服务器不说明原因）：最可能是服务器 token 不对。\n请重新连接服务器或核对终端客户端的服务器凭据。";
}
