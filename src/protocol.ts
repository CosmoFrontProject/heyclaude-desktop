// heyClaude wire protocol (JSON over WebSocket).
// The client always dials out to the server; the server never connects to the client.
// The client is the trust boundary: it decides whether each tool call runs.
import type { PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import { MAX_EVENTS_PER_MESSAGE, MAX_EVENT_TEXT_CHARS } from "./limits.js";
import type { LocalSkill } from "./local-skills.js";

export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions";

export interface PermissionRequest {
  type: "permission_request";
  id: string;
  toolUseId: string;
  tool: string;
  input: Record<string, unknown>;
  title?: string;
  description?: string;
  reason?: string;
  reasonType?: string;
  suggestions?: PermissionUpdate[];
  classifierApprovable?: boolean;
  parentId?: string;
  plan?: string; // display-only assistant text belonging to this plan's parent task
  /**
   * AskUserQuestion only (issue #17): the answer may leave questions unanswered with `permission_response.unanswered`.
   * Set only when the session's Claude Code declares `ask_user_question_unanswered_v1`; without it, answer every question.
   */
  skippable?: boolean;
}

/** Tools that run on the user's computer (forwarded to the client). */
export const SESSION_PEER_TOOLS = ["list_sessions", "send_to_session", "start_session"] as const;
export type SessionPeerTool = typeof SESSION_PEER_TOOLS[number];
export const isSessionPeerTool = (name: string): name is SessionPeerTool => SESSION_PEER_TOOLS.some(tool => tool === name);

/**
 * Local UI tools (ClientCapabilities.localUi): the desktop app's preview browser and its capture of one native window.
 * Registered only for a client that declared the capability, and only the main agent may call them.
 */
export const LOCAL_UI_TOOLS = ["preview_open", "preview_screenshot", "preview_snapshot", "preview_console", "preview_input", "preview_eval",
  "preview_close", "window_screenshot"] as const;
export type LocalUiTool = typeof LOCAL_UI_TOOLS[number];
export const isLocalUiTool = (name: string): name is LocalUiTool => LOCAL_UI_TOOLS.some(tool => tool === name);
/** Look at the preview without changing it: no approval, like the other read-only tools. */
export const LOCAL_UI_READ_ONLY_TOOLS: readonly LocalUiTool[] = ["preview_screenshot", "preview_snapshot", "preview_console"];

export type ToolName = SessionPeerTool | LocalUiTool | "read_file" | "write_file" | "edit_file" | "glob" | "grep" | "bash" | "web_fetch"
  | "task_output" | "task_stop" | "monitor" | "schedule_wakeup"
  | "schedule_task" | "list_scheduled_tasks" | "update_scheduled_task" | "delete_scheduled_task" | "notify_user"
  | "notebook_edit" | "enter_worktree" | "exit_worktree" | "lsp";

/** Safe local reads; web_fetch also reads, but its open-world access still needs the client gate. */
export const READ_ONLY_TOOL_NAMES: readonly ToolName[] = ["list_sessions", "read_file", "glob", "grep", "task_output", "list_scheduled_tasks", "lsp",
  ...LOCAL_UI_READ_ONLY_TOOLS];
export const READ_ONLY_TOOLS: ReadonlySet<ToolName> = new Set(READ_ONLY_TOOL_NAMES);

export function localToolAnnotations(name: ToolName) {
  if (name === "web_fetch") return { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
  const readOnly = READ_ONLY_TOOLS.has(name);
  // The preview changes nothing on the computer, but loading a page, input and script reach whatever that page reaches.
  if (isLocalUiTool(name) && !readOnly) return { readOnlyHint: false, destructiveHint: false, ...(name === "preview_open" || name === "preview_input" || name === "preview_eval" ? { openWorldHint: true } : {}) };
  return { readOnlyHint: readOnly, destructiveHint: !readOnly && !isSessionPeerTool(name) && name !== "notify_user" && name !== "schedule_wakeup" };
}

export type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export type ToolResultContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: ImageMimeType; width?: number; height?: number };
export interface ToolResult { text: string; isError?: boolean; content?: ToolResultContentBlock[] }
/**
 * An image the user pasted or dropped into a message (issue #21): the same shape as an image block of a tool result.
 * `data` is base64; the server checks it like a tool result image (MIME, file header, MAX_IMAGE_BYTES) and the whole
 * message against MAX_USER_IMAGES and MAX_USER_IMAGE_TOTAL_BYTES.
 */
export type UserImageBlock = Extract<ToolResultContentBlock, { type: "image" }>;

/** Keep complete results cached locally; downgrade only the wire copy for an older server. */
export function toolResultForServer(result: ToolResult, supportsContent: boolean): ToolResult {
  if (supportsContent || !result.content) return result;
  const image = result.content.some((block) => block.type === "image");
  return { text: result.text + (image ? "\nImage content was not sent: this server did not declare image-result support. Upgrade the server to view the image." : ""),
    ...(result.isError !== undefined ? { isError: result.isError } : {}) };
}

/** Tools that run on the server; the client only displays them. */
export type ServerToolName = "web_search" | "todo" | "agent" | "ask_user" | "exit_plan_mode";

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm: string;
}

export interface AskQuestion {
  question: string;
  header: string;
  options: Array<{ label: string; description?: string; preview?: string }>;
  multiSelect?: boolean;
}

export interface NextStep { recap: string; ask?: string; actions?: Array<{ label: string }> }

function displayLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
}

export function cleanPromptSuggestion(value: unknown): string {
  return [...displayLine(value).slice(0, 600)].slice(0, 300).join("");
}

export function cleanPreview(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
  const preview = [...text.slice(0, 8000)].slice(0, 4000).join("");
  return preview.trim() ? preview : undefined;
}

/** Reject invalid tool arguments. A receiving client also bounds older or untrusted wire text. */
export function cleanNextStep(input: Record<string, unknown>, overflow: "reject" | "truncate"): NextStep {
  const line = (value: unknown, limit: number, name: string) => {
    const chars = [...displayLine(value).slice(0, 2 * limit + 1)];
    if (!chars.length || (overflow === "reject" && chars.length > limit)) throw new Error(`${name}须为 1–${limit} 字的文字`);
    return chars.slice(0, limit).join("");
  };
  const recap = line(input.recap, 300, "recap");
  const ask = input.ask === undefined ? undefined : line(input.ask, 100, "ask");
  if (input.actions === undefined && !ask) return { recap };
  if (!Array.isArray(input.actions) || input.actions.length < 1 || input.actions.length > 2) throw new Error("actions 须有 1–2 个按钮，有 ask 时必填");
  const actions = input.actions.map(action => ({ label: line(action?.label, 24, "label") }));
  return { recap, ...(ask ? { ask } : {}), actions };
}

export interface QuestionAnswer { selected: number[]; other?: string }

export interface WorkspaceInfo {
  root: string; // absolute path of the folder the user granted
  platform: string; // e.g. "darwin"
  shell: string; // e.g. "/bin/zsh"
  home?: string;
}

/** How an AskUserQuestion question went unanswered (the SDK's `annotations[question].unanswered`, minus `dismissed`). */
export type Unanswered = "skipped" | "replied_in_chat";

/**
 * Where a `user_message` with an `id` stands (issue #17). queued: the server has it, Claude Code has not started on it
 * (it may still be waiting for the running turn); delivered: Claude Code took it into a turn; cancelled: the user's
 * interrupt removed it before Claude Code took it, it never runs; still_queued: the user interrupted, but Claude Code
 * keeps it and will still run it (a CLI that cannot cancel queued messages). Clients treat an unknown state like queued.
 */
export type UserMessageState = "queued" | "delivered" | "cancelled" | "still_queued";

/** A client-generated user message ID: a lowercase or uppercase RFC 4122 UUID, as Claude Code's `uuid` field requires. */
export const USER_MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClientEvent { source: "background-task" | "monitor" | "wakeup" | "session"; text: string }

/** The wire copy of background events: the server keeps the first events and characters only, so cut them here too. */
export function eventsForServer(events: ClientEvent[]): ClientEvent[] {
  return events.slice(0, MAX_EVENTS_PER_MESSAGE).map((event) => ({ ...event, text: event.text.slice(0, MAX_EVENT_TEXT_CHARS) }));
}

/**
 * Optional features, negotiated per connection: the client lists what it understands in `hello`, the server lists
 * what it offers in `ready`. A peer that leaves a flag out gets the older behaviour; new flags go here.
 */
export interface QuotaWindow { label: string; percent: number; resetsAt?: number }
export interface RateNotice { status: "allowed" | "allowed_warning" | "rejected"; resetsAt?: number }
export interface PlanUsage {
  available: boolean;
  fetchedAt: number;
  windows: QuotaWindow[];
  overage?: { enabled: boolean; percent?: number; usedCredits?: number; monthlyLimit?: number; currency?: string };
}
export interface SubscriptionUsage { plan?: PlanUsage; rate?: RateNotice }
export interface ClientCapabilities {
  sessionMessaging?: boolean;
  /** Understands server `cancel` messages; without it the server never sends one. */
  cancel?: boolean;
  /** Understands `transcript_warning`; without it the server never sends one. */
  transcriptWarnings?: boolean;
  /** Understands `user_message_status` (issue #17); without it the server never sends one. */
  userMessageStatus?: boolean;
  // Issue #18: display-only data. Without a flag the server never sends that message; none of it is user intent.
  /** Understands `context_usage`. */
  contextUsage?: boolean;
  subscriptionUsage?: boolean;
  /** Understands `compaction`. */
  compaction?: boolean;
  /** Understands `tool_progress`. */
  toolProgress?: boolean;
  /** Understands `thinking_delta`. */
  thinking?: boolean;
  /** Understands `model_state`. */
  modelState?: boolean;
  /** Understands `commands` (the slash commands Claude Code offers, for the composer's / menu). */
  commands?: boolean;
  /** Understands `session_title` (the short title Claude Code generates for the conversation). */
  sessionTitle?: boolean;
  nextStep?: boolean;
  promptSuggestions?: boolean;
  /**
   * Background workers: understands `background_agent` and `turn_started`, and accepts a running background worker's
   * tool calls between turns. Without it the server keeps every worker in the foreground.
   */
  backgroundAgents?: boolean;
  /**
   * Bypass mode (owner's decision 2026-11-24): may set `bypassPermissions` (hello.mode / set_mode). Claude Code then asks
   * for nothing and this client runs every forwarded call without its own checks. Without it the server refuses the mode.
   */
  bypassPermissions?: boolean;
  /**
   * Local skills (2026-11-27): `hello.localSkills` lists skills in the user's own ~/.claude/skills, and this client's
   * read tools can read that folder. Without it the server ignores the list.
   */
  localSkills?: boolean;
  /** Understands `side_answer` and may send `side_question` (`/btw`, see src/side-question.ts). */
  sideQuestion?: boolean;
  /**
   * Local UI (2026-12-07): this client runs LOCAL_UI_TOOLS (a preview browser window per conversation, and a capture of
   * one native window). Without it the server does not register them.
   */
  localUi?: boolean;
  /**
   * With localUi: the user left "改完界面后自动验证" on. The system prompt then tells Claude to check a UI change in the
   * preview before it ends its turn (Claude Desktop's auto-verify); without it the tools are there for when the user asks.
   */
  localUiAutoVerify?: boolean;
}
export interface ServerCapabilities {
  toolResultContent?: boolean;
  /** Delegated workers may run in the background (see ClientCapabilities.backgroundAgents). */
  backgroundAgents?: boolean;
  /** Accepts `bypassPermissions` (see ClientCapabilities.bypassPermissions); without it the mode is refused. */
  bypassPermissions?: boolean;
  /**
   * This run was started by a hello that declared `localSkills`: its checked catalogue is in Claude's system prompt, and
   * a message starting with `/<name>` of one of them reaches Claude. A server without it ignores `hello.localSkills`.
   */
  localSkills?: boolean;
  /** Tells the client when it gives up on a forwarded tool call or a permission request (see `cancel`). */
  cancel?: boolean;
  /** Reports native transcript lines the server could not save (see `transcript_warning`). */
  transcriptWarnings?: boolean;
  /**
   * Issue #17: a `user_message` may carry `id`. The server treats a repeated ID as the same message (it is not run
   * twice), passes the ID to Claude Code as the message's `uuid`, reports its progress with `user_message_status` and
   * names the last ID it received in `ready.lastUserMessageId`.
   */
  userMessageIds?: boolean;
  /** Issue #17: accepts `user_message` while a turn runs; Claude Code takes it in when it is ready, in the same turn or the next. */
  queuedMessages?: boolean;
  // Issue #18. Each message below is sent only to a client that declared the matching ClientCapabilities flag.
  /** Sends `context_usage` at the end of each turn and, at most every few seconds, while one runs. */
  contextUsage?: boolean;
  subscriptionUsage?: boolean;
  /** Reports compaction with `compaction`, and accepts `compact` (manual compaction) when idle. */
  compaction?: boolean;
  /** Sends `tool_progress` while the model writes a tool call's input. */
  toolProgress?: boolean;
  /** Sends `thinking_delta` when the API returns readable thinking (it may not: see docs/details.md). */
  thinking?: boolean;
  /** Accepts `set_model` and `hello.effort`, and reports the model Claude Code actually runs with `model_state`. */
  setModel?: boolean;
  /** Sends `commands` once Claude Code has started, and again when its list changes. */
  commands?: boolean;
  /** Sends `session_title` when Claude Code has written a title for the conversation (and when it changes). */
  sessionTitle?: boolean;
  nextStep?: boolean;
  promptSuggestions?: boolean;
  /** `turn_end` may carry `usage` (this turn's tokens) and `credentialExpiresAt`. */
  turnUsage?: boolean;
  /**
   * Issue #63: `turn_end.turnCostUsd` is this turn's own cost, worked out on the server from the running total. It is
   * left out when the turn's share is unknown (the first turn after a transcript resume or a fork, whose total
   * includes earlier runs). A client without this flag works from `costUsd` itself.
   */
  turnCost?: boolean;
  /**
   * Issue #21: accepts `hello.fork`. The new session starts from a copy of the source session's native transcript,
   * cut before `beforeMessageId` when given. A server without it ignores `fork` and starts an empty session.
   */
  fork?: boolean;
  /** Issue #21: accepts image blocks in `user_message.content`. A server without it ignores them. */
  userImages?: boolean;
  /**
   * Accepts `side_question` (`/btw`) from a client that declared ClientCapabilities.sideQuestion: a question answered
   * from the conversation so far, without tools and without entering the conversation. A server without it never gets
   * one. Declared only when the server's Agent SDK has the (internal) side-question request (src/server/side-question.ts).
   */
  sideQuestion?: boolean;
}

/** Which client flag a server message needs; messages not listed go to every client. */
export const CLIENT_CAPABILITY: Partial<Record<ServerMsg["type"], keyof ClientCapabilities>> = {
  next_step: "nextStep", prompt_suggestion: "promptSuggestions",
  cancel: "cancel", transcript_warning: "transcriptWarnings", user_message_status: "userMessageStatus",
  subscription_usage: "subscriptionUsage", context_usage: "contextUsage", compaction: "compaction", tool_progress: "toolProgress", thinking_delta: "thinking", model_state: "modelState", commands: "commands", session_title: "sessionTitle",
  background_agent: "backgroundAgents", turn_started: "backgroundAgents",
  side_answer: "sideQuestion",
};
export const clientAccepts = (capabilities: ClientCapabilities | undefined, type: ServerMsg["type"]) => {
  const flag = CLIENT_CAPABILITY[type];
  return !flag || capabilities?.[flag] === true;
};

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
/** A model ID as a gateway may name it (`claude-opus-5-5`, `claude-opus-5-5[1m]`, a Bedrock ARN): one printable word. */
export const MODEL_ID = /^[\x21-\x7e]{1,200}$/;
/** A conversation title as either peer may show it: one line, no control characters, at most 80 characters. */
export function cleanSessionTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const title = value.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return title ? [...title].slice(0, 80).join("") : undefined;
}
/** One entry of Claude Code's built-in model list (`supportedModels()`). A gateway may not serve every entry. */
export interface ModelChoice { id: string; name: string; description?: string; resolved?: string; efforts?: EffortLevel[] }
/** Claude Code's model list (SDK ModelInfo: value, displayName, ...) as ModelChoice entries: valid IDs, short texts, at most 50. */
export function modelChoicesFromSdk(list: unknown): ModelChoice[] {
  if (!Array.isArray(list)) return [];
  return cleanModelChoices(list.map((m) => ({ id: m?.value, name: m?.displayName ?? m?.value, description: m?.description, resolved: m?.resolvedModel, efforts: m?.supportedEffortLevels })));
}
/** What a peer may show of a model list (display data; choosing one is still checked by the server). */
export function cleanModelChoices(list: unknown): ModelChoice[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>(), out: ModelChoice[] = [];
  const text = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max) : undefined;
  for (const m of list) {
    const id = (m as { id?: unknown })?.id;
    if (typeof id !== "string" || !MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const { name, description, resolved, efforts } = m as { name?: unknown; description?: unknown; resolved?: unknown; efforts?: unknown };
    const desc = text(description, 300);
    out.push({ id, name: text(name, 100) ?? id, ...(desc ? { description: desc } : {}),
      ...(typeof resolved === "string" && MODEL_ID.test(resolved) ? { resolved } : {}),
      ...(Array.isArray(efforts) ? { efforts: efforts.filter((e): e is EffortLevel => EFFORT_LEVELS.includes(e)) } : {}) });
    if (out.length >= 50) break;
  }
  return out;
}
/** A slash command Claude Code runs when a message starts with /name (display data only; it authorizes nothing). */
export interface SlashCommandInfo { name: string; description?: string; argumentHint?: string; aliases?: string[] }
export const SLASH_COMMAND_NAME = /^[A-Za-z0-9][\w:.-]{0,63}$/;
/** What a peer may show of a command list: well-formed names, short texts, at most 200 entries. */
export function cleanCommands(list: unknown): SlashCommandInfo[] {
  if (!Array.isArray(list)) return [];
  const text = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max) : undefined;
  const seen = new Set<string>(), out: SlashCommandInfo[] = [];
  for (const c of list) {
    const name = (c as { name?: unknown })?.name;
    if (typeof name !== "string" || !SLASH_COMMAND_NAME.test(name) || seen.has(name)) continue;
    seen.add(name);
    const description = text((c as { description?: unknown }).description, 300), argumentHint = text((c as { argumentHint?: unknown }).argumentHint, 80);
    const rawAliases = (c as { aliases?: unknown }).aliases;
    const aliases = Array.isArray(rawAliases) ? rawAliases.filter((a): a is string => typeof a === "string" && SLASH_COMMAND_NAME.test(a)).slice(0, 8) : [];
    out.push({ name, ...(description ? { description } : {}), ...(argumentHint ? { argumentHint } : {}), ...(aliases.length ? { aliases } : {}) });
    if (out.length >= 200) break;
  }
  return out;
}
/**
 * Tokens of one turn, from the result's `modelUsage` (all models, subagents and compaction included) as the difference
 * from the previous result. mainOnly: the first turn after a transcript resume, whose totals include earlier runs, so
 * only the main loop's own `usage` is known.
 */
export interface TurnUsage { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; mainOnly?: boolean }

/**
 * Issue #22: the wire protocol's version. `hello.protocol` and `ready.protocol` carry it; a peer that leaves it out
 * speaks protocol 1 (everything before issue #22). Optional features stay negotiated by capabilities; the version
 * only moves when a peer can no longer serve an older one. History:
 *   1: everything up to issue #21.
 *   2: issue #22. Connection refusals and turn failures are sent as an error frame with a `code` (see ErrorFrame).
 */
export const PROTOCOL_VERSION = 2;
/** The oldest client protocol this server serves. A lower `hello.protocol` gets `version_mismatch` (upgrade: client). */
export const MIN_CLIENT_PROTOCOL = 1;
/** The oldest server protocol this client works with. A lower `ready.protocol` ends the connection (upgrade: server). */
export const MIN_SERVER_PROTOCOL = 1;
/** The protocol a peer declared: its positive integer, 1 when absent, undefined when malformed. */
export function peerProtocol(value: unknown): number | undefined {
  if (value === undefined) return 1;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * Codes of the error frame (issue #22). Connection codes come with `fatal: true` just before the server closes the
 * connection (the close code stays for older clients, see ERROR_CLOSE_CODES); retrying the same hello fails the same
 * way. Turn codes report why one turn failed; the session goes on. Clients must read an unknown code like
 * `turn_failed` (not fatal) or, with `fatal: true`, like a refusal they cannot explain: new codes stay compatible.
 */
export const CONNECTION_ERROR_CODES = ["unauthorized", "invalid_hello", "hello_timeout", "session_unauthorized", "workspace_mismatch",
  "invalid_cursor", "version_mismatch", "session_limit", "memory_low", "session_active", "fork_failed", "message_too_large",
  "server_error"] as const;
export const TURN_ERROR_CODES = ["auth_failed", "rate_limited", "overloaded", "turn_failed", "images_refused", "agent_failed"] as const;
export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];
export type TurnErrorCode = (typeof TURN_ERROR_CODES)[number];
export type ErrorCode = ConnectionErrorCode | TurnErrorCode;
export interface ServerMemory { available: number; used: number; limit: number }
export interface MemoryRequirement { available: number; needed: number; limit: number }

/**
 * The error frame. Its shape is fixed across protocol versions: `type` and `message` are what every client since the
 * first reads, and later versions only add optional fields, never rename or retype one. `message` is English, fixed
 * per code and never carries a credential, a prompt, a tool argument or output, or upstream response text.
 */
export interface ErrorFrame {
  type: "error";
  message: string;
  /** Absent from servers before protocol 2. */
  code?: ErrorCode;
  /** The server closes the connection right after this frame. */
  fatal?: boolean;
  /** version_mismatch: which side has to be upgraded. */
  upgrade?: "client" | "server";
  /** version_mismatch: the server's protocol, and the oldest client protocol it serves. */
  protocol?: number;
  minProtocol?: number;
  /** session_limit: how many sessions the server runs at once. */
  limit?: number;
  memory?: MemoryRequirement;
  /** fork_failed: "fork source unavailable" or "fork point not found" (the same text as the 4006 close reason). */
  reason?: string;
  /** auth_failed / rate_limited / overloaded / turn_failed: the upstream HTTP status, when Claude Code reported one. */
  status?: number;
  /**
   * Issue #66, server_error: the Node error code of the failure, when it had one (ENOSPC, EDQUOT, EROFS, EACCES...).
   * Only the code: never a path or a message.
   */
  errorCode?: string;
}
/** The close code that follows each connection error frame (what clients before protocol 2 go by). */
export const ERROR_CLOSE_CODES: Record<ConnectionErrorCode, number> = {
  unauthorized: 4001, invalid_hello: 4001, hello_timeout: 4001, session_unauthorized: 4001, workspace_mismatch: 4001,
  invalid_cursor: 4001, version_mismatch: 4001, session_limit: 4005, memory_low: 4005, session_active: 4002, fork_failed: 4006, message_too_large: 1009,
  server_error: 1011,
};
/** Issue #66: Node error codes that mean the server's data directory cannot be written. */
export const STORAGE_ERROR_CODES: ReadonlySet<string> = new Set(["ENOSPC", "EDQUOT", "EROFS", "EACCES", "EPERM", "EIO"]);
export const NODE_ERROR_CODE = /^(E[A-Z0-9]{1,20}|ERR_[A-Z0-9_]{1,40})$/;
export function serverErrorText(errorCode?: string) {
  const code = typeof errorCode === "string" && NODE_ERROR_CODE.test(errorCode) ? errorCode : undefined;
  if (code && STORAGE_ERROR_CODES.has(code)) {
    const cause = code === "ENOSPC" ? "服务器磁盘已满" : code === "EDQUOT" ? "服务器磁盘配额已用完" : "服务器的数据目录不可写";
    return `${cause}（${code}），服务器没能保存会话状态，这个会话已结束。\n清理服务器磁盘或检查 ~/.heyclaude 的权限后，再重新打开会话。`;
  }
  return `服务器处理这个会话时出错${code ? `（${code}）` : ""}，这个会话已结束。\n请重新打开会话；反复出现时请查看服务器上的 ~/.heyclaude/logs/server-events.log。`;
}

/** The server refuses a new session because it already runs as many as its memory allows (issue #16). */
export const SESSION_LIMIT_CLOSE_CODE = 4005;
/**
 * Issue #21: the server cannot fork. Reasons: "fork source unavailable" (no native transcript to copy) or
 * "fork point not found" (the source transcript has no user message with that ID).
 */
export const FORK_FAILED_CLOSE_CODE = 4006;
export const forkFailedText = (reason?: string) => reason === "fork point not found"
  ? "原会话的记录里找不到这条消息（可能还没写进 Claude Code 的会话记录），没能分叉。"
  : "服务器上没有原会话的记录，没能分叉。";
export const sessionLimitText = (limit?: number) =>
  `服务器同时运行的会话已达上限${limit ? `（${limit} 个）` : ""}，请先关闭其他会话再试。`;

/** `errorCode` is the CLI's code (ENOSPC, EDQUOT, or a later one). */
export function transcriptWarningText(errorCode: string) {
  const cause = errorCode === "EDQUOT" ? "磁盘配额已用完" : errorCode === "ENOSPC" ? "磁盘已满" : "服务器磁盘写入失败";
  return `服务器没能写完会话记录，可能是${cause}。之后继续这个会话时，可能缺少部分上下文。`;
}

/**
 * Why the server stopped waiting. Clients must treat an unknown value like "cancelled" so new reasons stay compatible.
 * timeout: the forwarded call ran out of its attached waiting time; turn_ended: the SDK turn finished first;
 * interrupted: the user's interrupt; cancelled: the SDK itself cancelled the call or permission request.
 */
export type CancelReason = "timeout" | "turn_ended" | "interrupted" | "cancelled";
/** What a `cancel` refers to; `id` is that message's own `id` (tool_call id or permission_request id). */
export type CancelTarget = "tool_call" | "permission_request";

// ---- client -> server ----
export type ClientMsg =
  // effort (issue #18): only for a server whose ready.capabilities.setModel is true; older servers ignore it.
  // protocol (issue #22): the client's PROTOCOL_VERSION; absent means 1.
  | { type: "hello"; token: string; apiKey: string; workspace: WorkspaceInfo; model?: string; effort?: EffortLevel; mode?: PermissionMode;
      protocol?: number; capabilities?: ClientCapabilities;
      // Issue #62: a random ID the desktop client keeps per installation (data directory). With onlyIfOffline, the
      // server replaces a detached session this installation attached last; older servers ignore it.
      installId?: string;
      // Local skills (see src/local-skills.ts), only read from a client that declared capabilities.localSkills and only
      // when a run starts (a new session, a fork, resumeTranscript): the server checks the list again; older servers
      // ignore it. A live `resume` keeps the run's own list.
      localSkills?: LocalSkill[];
      resume?: { sessionId: string; secret: string; lastSeq: number };
      resumeTranscript?: { sessionId: string; secret: string; onlyIfOffline?: boolean };
      // Issue #21, only for a server whose ready.capabilities.fork is true (others start an empty session): a new
      // session whose context is the source session's, up to just before the user message `beforeMessageId` (a
      // user_message id the source received), or all of it without one. The source's secret only proves access to
      // it; the new session gets its own secret. Not combined with resume or resumeTranscript.
      fork?: { sessionId: string; secret: string; beforeMessageId?: string } }
  | { type: "transcript_info"; token: string; sessionId: string; secret: string }
  // text: typed by the user (may be empty). events: generated by the client (a background task ended, monitor
  // output, a wakeup); the server wraps them so the agent never mistakes them for the user's words.
  // id (issue #17): a client-generated UUID; resending the same id is the same message. Only for a server whose
  // ready.capabilities.userMessageIds is true; older servers ignore it.
  // content (issue #21): images the user pasted or dropped, only for a server whose ready.capabilities.userImages is
  // true; older servers ignore it. The text stays in `text`.
  | { type: "user_message"; text: string; events?: ClientEvent[]; plan?: boolean; id?: string; content?: UserImageBlock[] }
  | ({ type: "tool_result"; id: string } & ToolResult)
  | { type: "set_mode"; mode: PermissionMode }
  // unanswered (issue #17): AskUserQuestion questions, by question text, the user skipped or answered in the chat
  // instead. Only for a request with `skippable: true`; such a question needs no entry in updatedInput.answers.
  | { type: "permission_response"; id: string; decision: "allow" | "deny"; message?: string; remember?: boolean; updatedInput?: Record<string, unknown>;
      unanswered?: Record<string, Unanswered> }
  | { type: "interrupt" }
  // Issue #18, only for a server whose ready.capabilities say so. compact: manual compaction (`/compact`), ignored while
  // a turn runs. set_model: between turns; model absent keeps the model, effort null goes back to the model's default.
  | { type: "compact" }
  | { type: "set_model"; model?: string; effort?: EffortLevel | null }
  // `/btw` (src/side-question.ts), only for a server whose ready.capabilities.sideQuestion is true. id: a client-generated
  // UUID naming the answer's `side_answer` message. side_question_cancel: the user closed the card; the server drops the
  // answer, tells Claude Code to stop the request, and sends nothing more for this id.
  | { type: "side_question"; id: string; text: string }
  | { type: "side_question_cancel"; id: string }
  | { type: "close_session" };

// ---- server -> client ----
export type ServerMsg = (
  // lastUserMessageId (issue #17): the last user_message id this run of the session received.
  // protocol (issue #22): the server's PROTOCOL_VERSION; absent means 1.
  | { type: "ready"; sessionId: string; model: string; nativeAuto: boolean; secret: string; resumed: "live" | "transcript" | false; busy?: boolean; capabilities?: ServerCapabilities;
      lastUserMessageId?: string; protocol?: number;
      // Issue #62: this transcript resume replaced a CLI that was in the middle of a turn.
      interruptedTurn?: boolean }
  | { type: "resync"; sessionId: string; transcriptKept: boolean; reason: string }
  | { type: "transcript_info"; sessionId: string; available: boolean; expiresAt?: number }
  | PermissionRequest
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: ToolName; input: Record<string, unknown>; parentId?: string; autoModeVerdict?: unknown }
  | { type: "server_tool"; id: string; name: ServerToolName; input: Record<string, unknown>; parentId?: string } // display only
  // A delegated worker running in the background: `id` is its Agent call's id (its tool calls carry it as parentId).
  // completed / failed / stopped: it ended; Claude Code then starts a turn of its own with the result (turn_started).
  | { type: "background_agent"; id: string; state: "running" | "completed" | "failed" | "stopped"; description?: string }
  // A turn nobody sent a message for: Claude Code took up a background worker's result. turn_end closes it as usual.
  | { type: "turn_started"; reason: "background_agent" }
  | { type: "server_tool_result"; id: string; text: string; isError?: boolean } // display only
  // usage / credentialExpiresAt (issue #18): see ServerCapabilities.turnUsage. credentialExpiresAt is Claude Code's
  // ISO 8601 estimate of when the server's claude.ai login ends; absent for API keys.
  // sideQuestions (`/btw`): how many side questions were answered (or abandoned mid-request) since the previous
  // turn_end. Claude Code adds their model requests to the session's running totals without separate figures, so this
  // turn's turnCostUsd and usage include them; the number lets a client say so.
  | { type: "turn_end"; subtype: string; costUsd?: number; turnCostUsd?: number; turns?: number; usage?: TurnUsage; credentialExpiresAt?: string; sideQuestions?: number }
  // The server no longer waits for this call or request: any later tool_result / permission_response is discarded.
  // Sent only to clients whose hello declared capabilities.cancel.
  | { type: "cancel"; target: CancelTarget; id: string; reason: CancelReason }
  // Claude Code could not save lines of this session's native transcript (session_writes_lost). Sent when it happens
  // and again when the transcript is next resumed. Only to clients whose hello declared capabilities.transcriptWarnings.
  | { type: "transcript_warning"; reason: "writes_lost"; errorCode: string }
  // Progress of the user_message with this id (issue #17). Sent when it changes and again when the same id is sent
  // twice; kept in the replay log. Only to clients whose hello declared capabilities.userMessageStatus.
  | { type: "user_message_status"; id: string; state: UserMessageState }
  // ---- issue #18: display-only data, each sent only to clients that declared its ClientCapabilities flag ----
  // How full the context window is. autoCompactTokens: where automatic compaction starts, when Claude Code reports it.
  | { type: "subscription_usage"; usage: SubscriptionUsage }
  | { type: "context_usage"; usedTokens: number; maxTokens: number; autoCompactTokens?: number }
  // Compaction began, ended (with the token counts before and after) or failed.
  | { type: "compaction"; state: "started" | "finished" | "failed"; trigger?: "manual" | "auto"; preTokens?: number; postTokens?: number }
  // The model is writing the input of tool call `id`; chars counts what it wrote so far. Never executable: the call
  // runs, and is approved, only from its complete tool_call / permission_request.
  | { type: "tool_progress"; id: string; name: string; chars: number; parentId?: string }
  // Readable thinking of the main agent, as the API streams it.
  | { type: "thinking_delta"; text: string }
  // The model Claude Code runs (from system/init), the effort asked for (null: the model's default), and the
  // built-in model list. error: the last set_model was refused; the model did not change.
  | { type: "model_state"; model: string; effort: EffortLevel | null; models?: ModelChoice[]; error?: "model_rejected" | "effort_rejected" }
  | { type: "commands"; commands: SlashCommandInfo[] }
  | { type: "session_title"; title: string }
  | { type: "prompt_suggestion"; text: string }
  | ({ type: "next_step"; id: string } & NextStep)
  // The answer to `side_question` id: one message with `done: true`, carrying the whole answer in `text` or a fixed
  // code in `error` (SIDE_QUESTION_ERRORS; `status` is the upstream HTTP status when known). `delta` (a piece of text
  // before `done`) is reserved for a server that streams: this one does not, and clients accept both. Display data:
  // it has no seq, is not kept in the replay log and is never replayed. Only to the connection that asked, and only if
  // its hello declared capabilities.sideQuestion.
  | { type: "side_answer"; id: string; delta?: string; text?: string; done?: boolean; error?: string; status?: number }
  // See ErrorFrame (issue #22): the one message whose shape never changes between protocol versions.
  | ErrorFrame
) & { seq?: number }; // Always present on server output; optional for local fixtures and display helpers.

export const send = (ws: { send(data: string): void }, msg: ClientMsg | ServerMsg) =>
  ws.send(JSON.stringify(msg));
