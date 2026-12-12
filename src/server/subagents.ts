import type { AgentDefinition, HookCallback, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { isLocalUiTool, isSessionPeerTool, READ_ONLY_TOOL_NAMES, type ServerMsg, type ToolName } from "../protocol.js";

export const LOCAL_TOOLS: ToolName[] = ["read_file", "write_file", "edit_file", "glob", "grep", "bash", "web_fetch",
  "task_output", "task_stop", "monitor", "schedule_wakeup",
  "schedule_task", "list_scheduled_tasks", "update_scheduled_task", "delete_scheduled_task", "notify_user",
  "notebook_edit", "enter_worktree", "exit_worktree", "lsp"];
export const LOCAL_MCP_TOOLS = LOCAL_TOOLS.map((name) => `mcp__local__${name}`);
export const NEXT_STEP_TOOL = "mcp__display__suggest_next_step";
export const SERVER_TOOLS = ["Agent", "WebSearch", "TodoWrite"];
export const INTERACTION_TOOLS = ["AskUserQuestion", "ExitPlanMode"];
export const READ_ONLY_MCP_TOOLS = READ_ONLY_TOOL_NAMES.map((name) => `mcp__local__${name}`);
export const AGENT_TYPE = "local-task";
/**
 * Claude Code's built-in tool a delegated worker calls to hand its final report back to the main agent. It only returns
 * text inside the CLI (no file, shell or network access), so a worker may use it; without it the worker's result never
 * reaches the main agent ("ended without delivering a report through SubagentHandback"). The main agent may not.
 */
export const HANDBACK_TOOL = "SubagentHandback";

export function localAgent(prompt: string): Record<string, AgentDefinition> {
  return {
    [AGENT_TYPE]: {
      description: "General-purpose delegated work on the user's computer through the client's approved tools.",
      prompt: `${prompt}\nYou are a delegated worker. Complete only your assigned task, then return a concise result to the main agent. Your only available tools are the local MCP tools and WebSearch. Do not delegate or use TodoWrite; the main agent handles those. If a user question or plan approval is needed, return it to the main agent to present with AskUserQuestion or ExitPlanMode.`,
      tools: [...LOCAL_MCP_TOOLS, "WebSearch", HANDBACK_TOOL],
      model: "inherit",
      background: false,
      omitClaudeMd: true,
    },
  };
}

// Agent defaults to background execution in this SDK. Constrain its execution mode before it starts;
// SDK permission requests and the client's final hard-rule gate also cover delegated work.
// background: the client accepts a background worker's calls between turns (ClientCapabilities.backgroundAgents); the
// model's run_in_background is kept then, otherwise every worker runs in the foreground.
export const agentGuard = (background: boolean, sessionMessaging = false, localUi = false): HookCallback => async (event) => {
  if (event.hook_event_name !== "PreToolUse") return {};
  const deny = (reason: string) => ({ hookSpecificOutput: {
    hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason,
  } });
  if (event.tool_name.startsWith("mcp__local__") && isSessionPeerTool(event.tool_name.slice("mcp__local__".length))) {
    return sessionMessaging && !event.agent_id ? {} : deny("Session messaging is available only to the main desktop agent.");
  }
  // Local UI (ClientCapabilities.localUi): one preview per conversation and a capture the user confirms; the main agent's alone.
  if (event.tool_name.startsWith("mcp__local__") && isLocalUiTool(event.tool_name.slice("mcp__local__".length))) {
    return localUi && !event.agent_id ? {} : deny("The preview and window capture tools are available only to the main desktop agent.");
  }
  if (event.tool_name === NEXT_STEP_TOOL) return event.agent_id ? deny("Only the main agent can suggest a next step.") : {};
  if (event.tool_name === HANDBACK_TOOL) return event.agent_id ? {} : deny("Only a delegated worker hands back a report.");
  if (![...LOCAL_MCP_TOOLS, ...SERVER_TOOLS, ...INTERACTION_TOOLS].includes(event.tool_name)) return deny("This tool cannot execute on the server. Use the local MCP tools.");
  if (event.tool_name !== "Agent") return {};
  const input = event.tool_input as Record<string, unknown> | null;
  if (event.agent_id) return deny("Delegated workers cannot start further agents.");
  if (!input || typeof input.description !== "string" || typeof input.prompt !== "string") return deny("Agent needs a description and prompt.");
  if (input.isolation != null) return deny("Server worktrees and remote environments are unavailable. Use local-task without isolation.");
  if (input.subagent_type != null && input.subagent_type !== AGENT_TYPE) return deny(`Only the ${AGENT_TYPE} agent is available.`);
  return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: {
    description: input.description, prompt: input.prompt, subagent_type: AGENT_TYPE, run_in_background: background && input.run_in_background === true,
  } } };
};
export const guardAgentTools = agentGuard(false);

type Call = { name: string; parentId?: string };

/** Joins SDK assistant messages and MCP invocations by their exact SDK tool-use id, never call order. */
export class ToolAttribution {
  private calls = new Map<string, Call>();
  private waiting = new Map<string, { resolve(call: Call): void; reject(error: Error): void }>();
  private claimed = new Set<string>();
  private conflicts = new Set<string>();

  observe(id: string, name: string, parentId?: string) {
    const previous = this.calls.get(id);
    if (previous && (previous.name !== name || previous.parentId !== parentId)) {
      this.conflicts.add(id);
      this.waiting.get(id)?.reject(new Error("Conflicting SDK tool attribution; tool was not run."));
      return;
    }
    if (this.claimed.has(id) || this.conflicts.has(id)) return;
    const call = { name, parentId };
    this.calls.set(id, call);
    this.waiting.get(id)?.resolve(call);
  }

  async claim(name: ToolName, extra: unknown, timeoutMs = 5000): Promise<{ id: string; parentId?: string }> {
    // SDK tool() types extra as unknown. The bundled CLI writes this metadata itself, after any
    // caller metadata; the MCP server passes params._meta through as extra._meta.
    const id = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.["claudecode/toolUseId"];
    if (typeof id !== "string" || !id || this.claimed.has(id) || this.waiting.has(id)) throw new Error("Missing or duplicate SDK tool attribution; tool was not run.");
    const call = await this.lookup(id, `mcp__local__${name}`, timeoutMs);
    this.claimed.add(id);
    return { id, ...(call.parentId ? { parentId: call.parentId } : {}) };
  }

  async lookup(id: string, name: string, timeoutMs = 5000): Promise<Call> {
    if (!id || this.waiting.has(id)) throw new Error("Missing or duplicate SDK tool attribution; tool was not run.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const call = this.calls.get(id) ?? await new Promise<Call>((resolve, reject) => {
        this.waiting.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error("SDK tool attribution timed out; tool was not run.")), timeoutMs);
      });
      if (this.conflicts.has(id)) throw new Error("Conflicting SDK tool attribution; tool was not run.");
      if (call.name !== name) throw new Error("SDK tool attribution mismatch; tool was not run.");
      return call;
    } finally {
      clearTimeout(timer);
      this.waiting.delete(id);
    }
  }

  clear() {
    for (const pending of this.waiting.values()) pending.reject(new Error("Turn ended; tool was not run."));
    this.waiting.clear();
    this.calls.clear();
    this.claimed.clear();
    this.conflicts.clear();
  }
}

/** The name a client shows for an SDK tool name (local tools without their MCP prefix). */
export function displayToolName(name: string) {
  if (name.startsWith("mcp__local__")) return name.slice("mcp__local__".length);
  return ({ Agent: "agent", TodoWrite: "todo", WebSearch: "web_search", AskUserQuestion: "ask_user", ExitPlanMode: "exit_plan_mode" } as Record<string, string>)[name]
    ?? name.slice(0, 100);
}

/** At most one `tool_progress` per tool call in this interval; the first one is sent at once. */
export const TOOL_PROGRESS_INTERVAL_MS = 300;

/** Keeps delegated text out of the main transcript, while forwarding tool cards and final results. */
export class AgentMessages {
  readonly attribution = new ToolAttribution();
  private serverTools = new Map<string, string>();
  private assistantText = new Map<string, string>();
  private plans = new Map<string, string>();
  private streamed = false;
  // Issue #18: tool_use blocks being streamed, by parent and block index. Display only: their input is never used.
  private writing = new Map<string, { id: string; name: string; chars: number; sentAt: number; sentChars: number }>();

  constructor(private emit: (message: ServerMsg) => void, private now: () => number = Date.now) {}

  planText(toolUseId: string) { return this.plans.get(toolUseId); }

  /** Issue #18: “正在准备 write_file…（已生成 N 字符）”. Counts characters of the streamed input; never parses it. */
  private progress(m: Extract<SDKMessage, { type: "stream_event" }>) {
    const parent = m.parent_tool_use_id ?? "";
    const event = m.event;
    if (event.type === "message_start") {
      for (const key of [...this.writing.keys()]) if (key.startsWith(`${parent}\n`)) this.writing.delete(key);
      return;
    }
    const key = `${parent}\n${"index" in event ? event.index : ""}`;
    if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
      if (event.content_block.name === NEXT_STEP_TOOL) return;
      const block = { id: event.content_block.id, name: displayToolName(event.content_block.name), chars: 0, sentAt: this.now(), sentChars: 0 };
      this.writing.set(key, block);
      this.emit({ type: "tool_progress", id: block.id, name: block.name, chars: 0, ...(parent ? { parentId: parent } : {}) });
    } else if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
      const block = this.writing.get(key);
      if (!block) return;
      block.chars += event.delta.partial_json.length;
      if (this.now() - block.sentAt < TOOL_PROGRESS_INTERVAL_MS || block.chars === block.sentChars) return;
      block.sentAt = this.now();
      block.sentChars = block.chars;
      this.emit({ type: "tool_progress", id: block.id, name: block.name, chars: block.chars, ...(parent ? { parentId: parent } : {}) });
    } else if (event.type === "content_block_stop") this.writing.delete(key);
  }

  accept(m: SDKMessage) {
    if (m.type === "stream_event") this.progress(m);
    if (m.type === "stream_event" && m.parent_tool_use_id === null) {
      if (m.event.type === "content_block_delta" && m.event.delta.type === "text_delta") {
        this.streamed = true;
        this.emit({ type: "text_delta", text: m.event.delta.text });
      } else if (m.event.type === "content_block_delta" && m.event.delta.type === "thinking_delta" && m.event.delta.thinking) {
        this.emit({ type: "thinking_delta", text: m.event.delta.thinking });
      }
    } else if (m.type === "assistant") {
      const parentId = m.parent_tool_use_id ?? undefined;
      const text = m.message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
      if (text.trim()) this.assistantText.set(parentId ?? "", text);
      for (const b of m.message.content) {
        if (b.type !== "tool_use") continue;
        if (b.name === "ExitPlanMode") {
          // The CLI validates ExitPlanMode against a schema without `plan` and strips it before canUseTool, so take
          // the plan from the model's raw tool_use input here; fall back to the text the model wrote before the call.
          const raw = (b.input as { plan?: unknown } | undefined)?.plan;
          const plan = (typeof raw === "string" && raw.trim()) ? raw : this.assistantText.get(parentId ?? "");
          if (plan) this.plans.set(b.id, plan);
        }
        this.attribution.observe(b.id, b.name, parentId);
        if (INTERACTION_TOOLS.includes(b.name)) { this.serverTools.set(b.id, b.name); continue; }
        if (!SERVER_TOOLS.includes(b.name) || this.serverTools.has(b.id)) continue;
        this.serverTools.set(b.id, b.name);
        const raw = (b.input ?? {}) as Record<string, unknown>;
        const input = b.name === "Agent" ? { description: raw.description, prompt: raw.prompt, subagent_type: raw.subagent_type ?? AGENT_TYPE } : raw;
        this.emit({ type: "server_tool", id: b.id, name: b.name === "Agent" ? "agent" : b.name === "TodoWrite" ? "todo" : "web_search",
          input, ...(parentId ? { parentId } : {}) });
      }
      if (!parentId) {
        if (!this.streamed) {
          const text = m.message.content.flatMap((b) => b.type === "text" ? [b.text] : []).join("");
          if (text) this.emit({ type: "text_delta", text });
        }
        this.streamed = false;
      }
    } else if (m.type === "user" && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (b.type !== "tool_result" || !this.serverTools.has(b.tool_use_id)) continue;
        const text = typeof b.content === "string" ? b.content
          : Array.isArray(b.content) ? b.content.flatMap((c) => c.type === "text" ? [c.text] : []).join("") : "";
        this.emit({ type: "server_tool_result", id: b.tool_use_id, text: text.slice(0, 8000), isError: !!b.is_error });
        this.serverTools.delete(b.tool_use_id);
      }
    }
  }

  finish(reason: string) {
    for (const id of this.serverTools.keys()) this.emit({ type: "server_tool_result", id, text: reason, isError: true });
    this.serverTools.clear();
    this.assistantText.clear();
    this.plans.clear();
    this.writing.clear();
    this.streamed = false;
    this.attribution.clear();
  }
}
