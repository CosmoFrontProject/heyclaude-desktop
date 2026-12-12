// heyClaude terminal client (prototype). The desktop app will replace this UI
// but keep the same protocol and the same local Workspace executor.
//
//   HEYCLAUDE_TOKEN=... ANTHROPIC_API_KEY=... npx tsx src/client/cli.ts --workspace ~/proj [--server ws://127.0.0.1:8787] [--yes] [--plan]
import { assertLocalNetworkPolicy } from "./claude-network.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { send, toolResultForServer, sessionLimitText, transcriptWarningText, PROTOCOL_VERSION, SESSION_LIMIT_CLOSE_CODE, FORK_FAILED_CLOSE_CODE, forkFailedText, type ToolResult, type AskQuestion, type CancelReason, type ClientMsg, type PermissionRequest, type QuestionAnswer, type ServerMsg, type TodoItem, type ToolName, type Unanswered, type UserMessageState } from "../protocol.js";
import { WEBSOCKET_MAX_PAYLOAD_BYTES } from "../limits.js";
import { errorFrameText, legacyRefusalText, parseServerMsg, serverProtocolProblem } from "../wire.js";
import { Workspace, DESKTOP_ONLY_TOOLS } from "./tools.js";
import { CONTINUE_PROMPT, formatAnswers, parseQuestions, reconstructTodos } from "./interactions.js";
import { checkUrl, urlHost } from "./web.js";
import { judgeBash, judgeFetchUrl } from "../../desktop/src/main/policy.js";
import { assertWorkspaceAllowed } from "./workspace-safety.js";
import { assertTerminalFileRequest } from "./terminal-file-policy.js";
import { describeEditRequest } from "./edits.js";
import { commandSummary, terminalText, visibleControls } from "./shell.js";

const { values: args } = parseArgs({
  options: {
    server: { type: "string", default: process.env.HEYCLAUDE_SERVER ?? "ws://127.0.0.1:8787" },
    workspace: { type: "string", default: process.cwd() },
    model: { type: "string" },
    yes: { type: "boolean", default: false }, // skip ordinary approvals (testing only); hard rules still ask
    plan: { type: "boolean", default: false },
    "allow-broad-workspace": { type: "boolean", default: false },
  },
});

try {
  assertWorkspaceAllowed(args.workspace!, {
    allowBroadWorkspace: args["allow-broad-workspace"], allowHint: "在启动命令中加上 --allow-broad-workspace",
  });
} catch (error) { console.error((error as Error).message); process.exit(1); }

const token = process.env.HEYCLAUDE_TOKEN ?? "";
// Key lookup: env var first, then a 600-permission file so the key never has to be typed on the command line.
const keyFile = path.join(os.homedir(), ".config", "heyclaude", "apikey");
const apiKey = (process.env.ANTHROPIC_API_KEY ?? (existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "")).trim();
if (!apiKey) { console.error(`No API key. Set ANTHROPIC_API_KEY or put it in ${keyFile} (chmod 600).`); process.exit(1); }

const ws = new Workspace(args.workspace!);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const approvedCalls = new Map<string, { signature: string; directoryVersion: number; privateHost?: string }>();
const requestedCalls = new Set<string>();
const executedCalls = new Set<string>();
const deniedCalls = new Set<string>();
type Reply = Extract<ClientMsg, { type: "tool_result" | "permission_response" }>;
const replies = new Map<string, Reply>();
const pendingPermissions = new Set<string>();
const replyKey = (msg: Reply) => `${msg.type}:${msg.id}`;
// Calls and requests the server stopped waiting for (`cancel`), keyed like replies; and the aborts of those still open.
const serverCancelled = new Map<string, CancelReason>();
const callAborts = new Map<string, AbortController>();
const CANCEL_TEXT: Record<string, string> = { timeout: "服务器等待超时", turn_ended: "本轮已结束", interrupted: "已中断", cancelled: "Claude Code 已取消" };
const cancelText = (reason: string) => Object.hasOwn(CANCEL_TEXT, reason) ? CANCEL_TEXT[reason] : CANCEL_TEXT.cancelled;
/** Abort when the turn ends or the server cancels this one call or request. */
function callSignal(key: string) {
  const controller = new AbortController();
  callAborts.set(key, controller);
  if (serverCancelled.has(key)) controller.abort();
  return { signal: AbortSignal.any([turnAbort.signal, controller.signal]), cancelled: () => controller.signal.aborted,
    done: () => { if (callAborts.get(key) === controller) callAborts.delete(key); } };
}
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const agents = new Map<string, { description: string; running: boolean }>();
const agentPrefix = (parentId?: string) => parentId ? `[子任务：${agents.get(parentId)?.description ?? "未命名"}] ` : "";
let plan = args.plan;
let todos: TodoItem[] = [];
let turnAbort = new AbortController();
let userPrompt: AbortController | undefined;
const dismissed = { text: "The user dismissed the question.", isError: true };
let assistantText = "";

// Human interactions share one queue, including multiple questions in the same tool batch.
let terminalChain: Promise<unknown> = Promise.resolve();
function terminal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  const p = terminalChain.then(async () => {
    signal.throwIfAborted();
    const result = await fn();
    signal.throwIfAborted();
    return result;
  });
  terminalChain = p.catch(() => {});
  return p;
}

async function hardReason(name: ToolName, input: Record<string, unknown>): Promise<string | undefined> {
  assertLocalNetworkPolicy(name, input);
  if (name === "exit_worktree" && input.discard === true) return "丢弃工作树中未提交的修改";
  if (name === "bash" || name === "monitor") {
    const rule = judgeBash(String(input.command ?? ""), ws.cwd, os.homedir());
    if (rule.verdict === "ask") return rule.reason;
  }
  if (name === "web_fetch") {
    const url = String(input.url ?? "");
    const net = await checkUrl(url);
    if (net.privateNet) return net.reason;
    const rule = judgeFetchUrl(url);
    if (rule.verdict === "ask") return rule.reason;
  }
}

const signature = (name: string, input: Record<string, unknown>) => JSON.stringify([name, input]);

/** Issue #72 C: the host an approved private-network fetch may reach; nothing for any other approval. */
async function privateFetchHost(name: ToolName, input: Record<string, unknown>): Promise<string | undefined> {
  if (name !== "web_fetch") return undefined;
  const url = String(input.url ?? "");
  return (await checkUrl(url)).privateNet ? urlHost(url) : undefined;
}

function approve(name: string, input: Record<string, unknown>, signal: AbortSignal, prefix = "", request?: PermissionRequest, hardAsk?: string): Promise<"allow" | "deny" | "always"> {
  if (!hardAsk && args.yes) return Promise.resolve("allow");
  return terminal(signal, async () => {
    // Model-supplied text must not rewrite the prompt: commands, paths and edits show control characters spelled out.
    const detail = visibleControls(String(name === "bash" ? input.command
      : name === "edit_file" ? describeEditRequest(input)
      : name === "write_file" ? `${input.path} (${String(input.content ?? "").length} chars)`
      : JSON.stringify(input)));
    process.stdout.write(`\n${cyan(`${prefix}⏵ ${terminalText(name)}`)}\n${detail}\n`);
    for (const text of [request?.title, request?.description, request?.reason, hardAsk]) if (text) console.log(terminalText(String(text)));
    const remember = !hardAsk && !!request?.suggestions?.length;
    const a = (await rl.question(hardAsk ? "高风险操作，需要单独确认：[y] 允许 / [n] 拒绝：" : `是否允许？[y] 允许 / [n] 拒绝${remember ? " / [a] 本会话都允许" : ""}：`, { signal })).trim().toLowerCase();
    signal.throwIfAborted();
    return a === "a" && remember ? "always" : a === "y" ? "allow" : "deny";
  });
}

async function permission(request: PermissionRequest) {
  const cached = replies.get(`permission_response:${request.id}`);
  if (cached) { sendReply(cached); return; }
  if (pendingPermissions.has(request.id)) return;
  pendingPermissions.add(request.id);
  const call = callSignal(`permission_response:${request.id}`);
  const signal = call.signal;
  const directoryVersion = ws.directoryVersion;
  const name = request.tool.replace(/^mcp__local__/, "") as ToolName;
  try {
    if (!busy) throw new Error("This turn has ended.");
    signal.throwIfAborted();
    if (requestedCalls.has(request.toolUseId) || executedCalls.has(request.toolUseId)) throw new Error("Duplicate permission request.");
    requestedCalls.add(request.toolUseId);
    if (DESKTOP_ONLY_TOOLS.has(name)) throw new Error(`${name} is not supported in the terminal client. Use the desktop app.`);
    assertTerminalFileRequest(ws, name, request.input);
    if (request.tool === "AskUserQuestion" || request.tool === "ExitPlanMode") {
      const response = await interact(request, signal, agentPrefix(request.parentId));
      signal.throwIfAborted();
      sendReply({ type: "permission_response", id: request.id, ...response });
      return;
    }
    const hard = await hardReason(name, request.input);
    signal.throwIfAborted();
    const decision = await approve(name, request.input, signal, agentPrefix(request.parentId), request, hard);
    if (directoryVersion !== ws.directoryVersion) throw new Error("The working directory changed. Issue a new call.");
    signal.throwIfAborted();
    if (decision !== "deny") approvedCalls.set(request.toolUseId, { signature: signature(name, request.input), directoryVersion, privateHost: hard ? await privateFetchHost(name, request.input) : undefined });
    else deniedCalls.add(request.toolUseId);
    sendReply({ type: "permission_response", id: request.id, decision: decision === "deny" ? "deny" : "allow", remember: decision === "always" || undefined });
  } catch (e) {
    deniedCalls.add(request.toolUseId);
    // The server already gave up on a cancelled request; an answer would only be discarded.
    if (!call.cancelled()) sendReply({ type: "permission_response", id: request.id, decision: "deny", message: signal.aborted ? "This turn was cancelled." : String((e as Error).message) });
  } finally {
    pendingPermissions.delete(request.id);
    call.done();
  }
}

const SKIP = Symbol("skip");
async function readAnswer(q: AskQuestion, i: number, signal: AbortSignal, skippable: boolean): Promise<QuestionAnswer | typeof SKIP> {
  console.log(terminalText(`\nQ${i + 1} ${q.header}：${q.question}`));
  q.options.forEach((o, n) => console.log(terminalText(`  ${n + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`)));
  const skip = skippable ? "；/skip 跳过所有问题" : "";
  while (true) {
    const raw = (await rl.question(q.multiSelect ? `输入编号（多选用逗号分隔），或填写 其他：自由文本${skip}：` : `输入编号，或填写 其他：自由文本${skip}：`, { signal })).trim();
    signal.throwIfAborted();
    // Issue #17: skipping is not a choice; only offered when the server can tell Claude Code (request.skippable).
    if (skippable && raw === "/skip") return SKIP;
    const answer: QuestionAnswer = /^\d+(?:\s*[,，]\s*\d+)*$/.test(raw)
      ? { selected: raw.split(/[,，]/).map((n) => Number(n.trim()) - 1) }
      : { selected: [], other: raw.replace(/^其他[:：]\s*/, "") };
    try { formatAnswers([q], [answer]); return answer; }
    catch (e) { console.log(String((e as Error).message)); }
  }
}

async function interact(request: PermissionRequest, signal: AbortSignal, prefix = ""): Promise<{ decision: "allow" | "deny"; updatedInput?: Record<string, unknown>; message?: string; unanswered?: Record<string, Unanswered> }> {
  return terminal(signal, async () => {
    if (prefix) console.log(`\n${cyan(`${prefix}${request.tool === "AskUserQuestion" ? "需要回答" : "审阅计划"}`)}`);
    if (request.tool === "AskUserQuestion") {
      const questions = parseQuestions(request.input);
      const answers: QuestionAnswer[] = [];
      for (let i = 0; i < questions.length; i++) {
        const answer = await readAnswer(questions[i], i, signal, request.skippable === true);
        if (answer === SKIP) {
          console.log(dim("  [已跳过]"));
          return { decision: "allow", updatedInput: {}, unanswered: Object.fromEntries(questions.map((q) => [q.question, "skipped" as const])) };
        }
        answers.push(answer);
      }
      return { decision: "allow", updatedInput: { answers: Object.fromEntries(questions.map((q, i) => [q.question,
        [...answers[i].selected.map((n) => q.options[n].label), answers[i].other?.trim()].filter(Boolean).join(", ")])) } };
    }
    plan = true;
    console.log(`\n${cyan("计划")}\n${terminalText(request.plan || (!request.parentId && assistantText) || "Claude Code 未提供计划正文。")}`);
    const answer = (await rl.question("[y] 批准并开始 / 回车继续修改：", { signal })).trim().toLowerCase();
    signal.throwIfAborted();
    if (answer === "y") { plan = false; if (connected) send(sock, { type: "set_mode", mode: "default" }); return { decision: "allow" }; }
    const comment = (await rl.question("修改意见（可留空）：", { signal })).trim();
    return { decision: "deny", message: `The user requested revisions. Plan mode remains on.${comment ? `\nUser comment: ${comment}` : ""}` };
  });
}

let sock: WebSocket;
let connected = false;
let closing = false;
let reconnecting = false;
let retry = 0;
/** Issue #22: the refusal the server explained in a fatal error frame, shown when it closes the connection. */
let refused: string | undefined;
let retryTimer: NodeJS.Timeout | undefined;
let heartbeat: NodeJS.Timeout | undefined;
let lastPong = 0;
let lastSeq = 0;
let resume: { sessionId: string; secret: string } | undefined;
let transcriptResume = false;
let interruptPending = false;
let busy = false;
let supportsToolResultContent = false;
let promptGeneration = 0;
// Issue #17: the last message sent and what the server said about it, for /resend after a reconnect. The terminal
// client does not send while a turn runs (no appended messages); it only types at the idle prompt.
let serverMessageIds = false;
let lastMessage: { message: Extract<ClientMsg, { type: "user_message" }>; state?: UserMessageState } | undefined;
let lastTurnSubtype: string | undefined;
function sendMessage(message: Extract<ClientMsg, { type: "user_message" }>) {
  turnAbort = new AbortController();
  assistantText = "";
  busy = true;
  lastMessage = { message };
  send(sock, message);
}

function sendReply(reply: Reply) {
  replies.set(replyKey(reply), reply);
  if (!closing && connected && sock.readyState === WebSocket.OPEN) {
    try { send(sock, reply.type === "tool_result" ? { type: reply.type, id: reply.id, ...toolResultForServer(reply, supportsToolResultContent) } : reply); }
    catch { sock.terminate(); }
  }
}

function scheduleReconnect(immediate = false) {
  if (closing || retryTimer) return;
  const delay = immediate ? 0 : [1000, 2000, 4000, 8000, 15_000][Math.min(retry++, 4)];
  retryTimer = setTimeout(() => { retryTimer = undefined; connect(); }, delay);
}

function endInput() {
  busy = false;
  approvedCalls.clear();
  turnAbort.abort();
  userPrompt?.abort();
  // Do not carry a partially typed answer into the next user-message prompt.
  if (process.stdin.isTTY) rl.write(null, { ctrl: true, name: "u" });
  const generation = ++promptGeneration;
  void terminalChain.then(() => { if (generation === promptGeneration) return promptUser(); });
}

async function promptUser() {
  if (!connected || closing || busy) return;
  userPrompt?.abort();
  const ctrl = new AbortController();
  userPrompt = ctrl;
  busy = false;
  try {
    const text = (await rl.question(plan ? "\n计划 › " : "\n› ", { signal: ctrl.signal })).trim();
    ctrl.signal.throwIfAborted();
    if (!text) return promptUser();
    if (text === "/exit") { void closeClient(0); return; }
    if (!connected) return;
    if (text === "/resend") {
      if (!lastMessage || lastMessage.state) { console.log(dim("没有需要重发的消息。")); return promptUser(); }
      sendMessage(lastMessage.message); // same id: a server that did receive it does not run it twice
      return;
    }
    // “继续” after an interrupted or failed turn: fixed text, not the user's words.
    if (text === "/continue") {
      if (!lastTurnSubtype || lastTurnSubtype === "success") { console.log(dim("上一轮没有被中断或失败。")); return promptUser(); }
      sendMessage({ type: "user_message", id: randomUUID(), text: CONTINUE_PROMPT, plan: plan || undefined });
      return;
    }
    sendMessage({ type: "user_message", id: randomUUID(), text, plan: plan || undefined });
  } catch (e) { if (!ctrl.signal.aborted) throw e; }
}

function connect() {
  if (closing) return;
  // The server's messages are bounded by the same limit; a larger frame closes the connection instead of being buffered.
  const current = new WebSocket(args.server!, { handshakeTimeout: 15_000, maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES });
  sock = current;
  current.on("open", () => {
    if (current !== sock || closing) { current.close(); return; }
    lastPong = Date.now();
    heartbeat = setInterval(() => {
      if (Date.now() - lastPong >= 45_000) { current.terminate(); return; }
      if (current.readyState === WebSocket.OPEN) current.ping();
    }, 15_000);
    send(current, {
      type: "hello", token, apiKey, model: args.model, mode: plan ? "plan" : "default", protocol: PROTOCOL_VERSION,
      capabilities: { cancel: true, transcriptWarnings: true, userMessageStatus: true },
      workspace: { root: ws.root, platform: process.platform, shell: process.platform === "win32" ? "Git Bash" : process.env.SHELL || "/bin/sh", home: os.homedir() },
      ...(resume ? transcriptResume ? { resumeTranscript: resume } : { resume: { ...resume, lastSeq } } : {}),
    });
  });
  current.on("pong", () => { if (current === sock) lastPong = Date.now(); });
  current.on("message", (raw) => {
    if (current !== sock || closing) return;
    // Issue #22: checked before use. An unknown type (a newer server) is skipped; a known one with the wrong shape too,
    // with a note, so a version mismatch shows instead of a strange failure further on.
    const parsed = parseServerMsg(raw.toString());
    if (!parsed.ok) {
      if (parsed.problem !== "unknown_type") console.error(dim(`\n[已忽略一条格式不对的服务器消息${parsed.type ? `（${parsed.type}）` : ""}；客户端和服务器版本可能不一致]`));
      return;
    }
    const msg = parsed.message;
    // A refusal (issue #22): the server closes right after; say why and do not reconnect.
    if (msg.type === "error" && msg.fatal) { refused = errorFrameText(msg); return; }
    void onMessage(msg);
  });
  current.on("close", (code, reason) => {
    if (current !== sock || closing) return;
    clearInterval(heartbeat);
    connected = false;
    userPrompt?.abort();
    promptGeneration++;
    if (refused) { console.error(`\n${refused}`); void closeClient(1); return; }
    // A server before protocol 2 sends no error frame: go by the close code.
    if (code === 4001 || code === 4002 || code === SESSION_LIMIT_CLOSE_CODE || code === FORK_FAILED_CLOSE_CODE) {
      const limit = Number(/^session limit (\d+)$/.exec(String(reason ?? ""))?.[1]) || undefined;
      console.error(code === 4001 ? `\n${legacyRefusalText(!!resume)}` : code === 4002 ? "\n会话已在另一个客户端打开，当前连接已关闭。"
        : code === FORK_FAILED_CLOSE_CODE ? `\n${forkFailedText(String(reason ?? ""))}` : `\n${sessionLimitText(limit)}`);
      void closeClient(1);
      return;
    }
    if (!reconnecting) console.log(dim("\n[重新连接中…]"));
    reconnecting = true;
    scheduleReconnect(transcriptResume);
  });
  current.on("error", () => { current.terminate(); });
}

async function onMessage(msg: ServerMsg) {
  if (msg.type !== "ready" && msg.type !== "resync" && msg.seq !== undefined && msg.seq <= lastSeq) {
    if (msg.type === "tool_call" || msg.type === "permission_request") {
      const cached = replies.get(`${msg.type === "tool_call" ? "tool_result" : "permission_response"}:${msg.id}`);
      if (cached) sendReply(cached);
    }
    return;
  }
  if (msg.seq !== undefined) lastSeq = Math.max(lastSeq, msg.seq);
  switch (msg.type) {
    case "ready": {
      // Issue #22: a server too old for this client (none is, today: MIN_SERVER_PROTOCOL is 1).
      const versionProblem = serverProtocolProblem(msg.protocol);
      if (versionProblem) { console.error(`\n${versionProblem}`); void closeClient(1); break; }
      supportsToolResultContent = msg.capabilities?.toolResultContent === true;
      serverMessageIds = msg.capabilities?.userMessageIds === true;
      connected = true;
      retry = 0;
      if (msg.secret) resume = { sessionId: msg.sessionId, secret: msg.secret };
      if (msg.resumed === "transcript") {
        busy = false;
        console.log(dim("\n已从 Claude Code 的会话记录恢复上下文"));
      } else if (msg.busy !== undefined) busy = msg.busy;
      if (reconnecting) console.log(dim("\n[已重新连接]"));
      else console.log(dim(`connected · session ${terminalText(String(msg.sessionId))} · ${terminalText(String(msg.model))} · workspace ${ws.root}`));
      // A status for it would have been replayed before ready; none means the server never got it.
      if ((reconnecting || msg.resumed === "transcript") && serverMessageIds && lastMessage && !lastMessage.state && msg.lastUserMessageId !== lastMessage.message.id) {
        console.log("上一条消息可能没有送达。输入 /resend 重新发送（服务器收到过的话不会执行两次）。");
      }
      reconnecting = false;
      transcriptResume = false;
      send(sock, { type: "set_mode", mode: plan ? "plan" : "default" });
      for (const reply of replies.values()) sendReply(reply);
      if (interruptPending) { send(sock, { type: "interrupt" }); interruptPending = false; }
      if (!busy) void terminalChain.then(() => promptUser());
      break;
    }
    case "resync":
      if (!msg.transcriptKept || !resume) {
        console.error("\n无法恢复会话：服务器已不再保留这份会话记录。");
        void closeClient(1);
        break;
      }
      connected = false;
      transcriptResume = true;
      // Issue #72: the new run from the transcript never asks for the old run's calls again.
      replies.clear();
      turnAbort.abort();
      approvedCalls.clear();
      void ws.interruptForeground();
      sock.terminate();
      break;
    case "text_delta":
      assistantText += msg.text;
      process.stdout.write(terminalText(msg.text));
      break;
    case "permission_request":
      await permission(msg);
      break;
    case "tool_call": {
      const cached = replies.get(`tool_result:${msg.id}`);
      if (cached) { sendReply(cached); break; }
      if (executedCalls.has(msg.id)) break;
      executedCalls.add(msg.id);
      const call = callSignal(`tool_result:${msg.id}`);
      const signal = call.signal;
      const directoryVersion = ws.directoryVersion;
      const prefix = agentPrefix(msg.parentId);
      let out: ToolResult;
      let ran = false;
      try {
        if (!busy || signal.aborted) out = dismissed;
        else if (deniedCalls.has(msg.id)) out = { text: "Denied tool call.", isError: true };
        else if (requestedCalls.has(msg.id) && !approvedCalls.has(msg.id)) out = { text: "This call has no completed permission approval.", isError: true };
        else if (DESKTOP_ONLY_TOOLS.has(msg.name)) out = await ws.run(msg.name, msg.input);
        else {
          assertTerminalFileRequest(ws, msg.name, msg.input);
          const approved = approvedCalls.get(msg.id);
          approvedCalls.delete(msg.id);
          const matches = approved?.signature === signature(msg.name, msg.input) && approved.directoryVersion === directoryVersion;
          if (approved && !matches) throw new Error("The call changed after approval. Issue a new call.");
          const hard = await hardReason(msg.name, msg.input);
          const ok = !hard || matches || await approve(msg.name, msg.input, signal, prefix, undefined, hard) === "allow";
          signal.throwIfAborted();
          ran = ok && directoryVersion === ws.directoryVersion;
          out = directoryVersion !== ws.directoryVersion ? { text: "The working directory changed. Issue a new call.", isError: true }
            : ok ? await ws.run(msg.name, msg.input, { allowPrivateHost: !hard ? undefined : matches ? approved.privateHost : await privateFetchHost(msg.name, msg.input), signal }) : { text: "The user denied this tool call.", isError: true };
        }
      } catch (e) { out = signal.aborted ? dismissed : { text: String((e as Error).message), isError: true }; }
      call.done();
      const brief = msg.name === "bash" ? msg.input.command : (msg.input.path ?? msg.input.pattern ?? "");
      const cancelled = serverCancelled.get(`tool_result:${msg.id}`);
      const note = cancelled ? `（${cancelText(cancelled)}，${ran ? "结果未送达" : "已取消"}）` : "";
      console.log(dim(`\n  ${prefix}${out.isError ? "✗" : "✓"} ${terminalText(String(msg.name))} ${commandSummary(String(brief))}${note}`));
      if (msg.name === "enter_worktree" || msg.name === "exit_worktree" || msg.name === "lsp") console.log(dim(terminalText(out.text)));
      // The server discards results it stopped waiting for; the call is still marked executed so a replay cannot rerun it.
      if (!cancelled) sendReply({ type: "tool_result", id: msg.id, ...out });
      break;
    }
    case "cancel": {
      if (msg.target !== "tool_call" && msg.target !== "permission_request") break; // a future target this client does not know
      const key = `${msg.target === "tool_call" ? "tool_result" : "permission_response"}:${String(msg.id)}`;
      if (serverCancelled.has(key)) break;
      serverCancelled.set(key, msg.reason);
      const open = callAborts.get(key);
      if (open) {
        open.abort();
        // An answer half-typed for the withdrawn prompt must not carry into the next one.
        if (process.stdin.isTTY) rl.write(null, { ctrl: true, name: "u" });
        console.log(dim(`\n  [${msg.target === "tool_call" ? "本机调用" : "审批"}已撤销：${cancelText(msg.reason)}]`));
      } else if (replies.has(key) && msg.target === "tool_call") console.log(dim(`\n  [上一个结果未送达：${cancelText(msg.reason)}]`));
      replies.delete(key); // never resend what the server already discarded
      break;
    }
    case "server_tool":
      if (msg.name === "agent") {
        const description = terminalText(String(msg.input.description ?? "未命名")).replace(/\s+/g, " ").slice(0, 200);
        agents.set(msg.id, { description, running: true });
        console.log(dim(`\n  ${agentPrefix(msg.parentId)}子任务：${description}（运行中）`));
      } else if (msg.name === "todo") {
        try {
          const next = reconstructTodos(msg.input);
          if (JSON.stringify(next) !== JSON.stringify(todos)) {
            todos = next;
            console.log(`\n${agentPrefix(msg.parentId)}任务清单 (${todos.filter((t) => t.status === "completed").length}/${todos.length})`);
            for (const t of todos) console.log(`  ${{ pending: "○", in_progress: "◐", completed: "✓" }[t.status]} ${terminalText(t.content)}`);
          }
        } catch { console.log("任务清单格式无效"); }
      } else console.log(dim(`\n  ${agentPrefix(msg.parentId)}⌕ ${terminalText(String(msg.name))} ${terminalText(String(msg.input.query ?? "")).slice(0, 100)} (server)`));
      break;
    case "server_tool_result": {
      const agent = agents.get(msg.id);
      if (agent) {
        agent.running = false;
        console.log(dim(`\n  子任务：${agent.description}（${msg.isError ? "未完成" : "已完成"}）\n${terminalText(msg.text)}`));
      }
      break;
    }
    case "user_message_status":
      if (lastMessage?.message.id === msg.id) {
        lastMessage.state = msg.state;
        if (msg.state === "cancelled") console.log(dim("\n[这条消息在停止时还没处理，已取消]"));
        else if (msg.state === "still_queued") console.log(dim("\n[已停止本轮，这条消息仍会处理]"));
      }
      break;
    case "turn_end":
      lastTurnSubtype = msg.subtype;
      // Issue #72: before turn_end the server finished or cancelled every call of the turn and replays only pending
      // requests, so their answers are never needed again (as in the desktop's forgetSettledCalls). executedCalls
      // (IDs only) stays, so a stray replay still cannot run a call twice.
      replies.clear();
      for (const agent of agents.values()) {
        if (agent.running) console.log(dim(`\n  子任务：${agent.description}（已结束）`));
      }
      agents.clear();
      console.log(dim(`\n[${terminalText(String(msg.subtype))}${msg.costUsd != null ? ` · $${msg.costUsd.toFixed(4)}` : ""}${msg.turns ? ` · ${msg.turns} turns` : ""}]`));
      endInput();
      break;
    case "transcript_warning":
      console.error(`\n${transcriptWarningText(String(msg.errorCode))}`);
      break;
    case "error":
      // Issue #22: by code (auth failed, rate limited, overloaded, other); the server's own text for an unknown one.
      console.error(`\n[服务器] ${terminalText(errorFrameText(msg))}`);
      if (!busy) break;
      endInput();
      break;
  }
}

async function closeClient(code: number) {
  if (closing) return;
  closing = true;
  clearTimeout(retryTimer);
  clearInterval(heartbeat);
  if (connected && sock.readyState === WebSocket.OPEN) send(sock, { type: "close_session" });
  sock?.close();
  turnAbort.abort(); userPrompt?.abort(); rl.close();
  await ws.close();
  process.exit(code);
}
function interruptOrClose() {
  if (busy) {
    turnAbort.abort(); approvedCalls.clear();
    void ws.interruptForeground();
    if (connected) send(sock, { type: "interrupt" }); else interruptPending = true;
    console.log(dim("\n[interrupt sent]"));
  } else void closeClient(0);
}
rl.on("SIGINT", interruptOrClose);
process.on("SIGINT", interruptOrClose);
rl.on("close", () => { void closeClient(0); });
process.on("SIGTERM", () => { void closeClient(0); });
process.on("SIGHUP", () => { void closeClient(0); });
connect();
