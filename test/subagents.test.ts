import { test } from "node:test";
import assert from "node:assert/strict";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMsg } from "../src/protocol.js";
import { AgentMessages, AGENT_TYPE, HANDBACK_TOOL, agentGuard, guardAgentTools, localAgent, LOCAL_MCP_TOOLS, SERVER_TOOLS, ToolAttribution } from "../src/server/subagents.js";

const extra = (id: string) => ({ _meta: { "claudecode/toolUseId": id } });
const assistant = (content: unknown[], parent: string | null = null) => ({ type: "assistant", parent_tool_use_id: parent, message: { content } }) as SDKMessage;
const result = (id: string, content: unknown, parent: string | null = null) => ({
  type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
}) as SDKMessage;

test("subagent tools are exactly local MCP tools plus WebSearch, without server file or shell access", () => {
  const agents = localAgent("Workspace instructions");
  assert.deepEqual(Object.keys(agents), [AGENT_TYPE]);
  assert.deepEqual(agents[AGENT_TYPE].tools, [...LOCAL_MCP_TOOLS, "WebSearch", HANDBACK_TOOL], "the worker can hand its report back");
  assert.equal(agents[AGENT_TYPE].background, false);
  assert.equal(agents[AGENT_TYPE].model, "inherit");
  assert.equal(agents[AGENT_TYPE].omitClaudeMd, true);
  assert.deepEqual(SERVER_TOOLS, ["Agent", "WebSearch", "TodoWrite"]);
});

async function guard(name: string, input: unknown, agent?: string, messaging = false) {
  const hook = messaging ? agentGuard(false, true) : guardAgentTools;
  return hook({ hook_event_name: "PreToolUse", session_id: "test", transcript_path: "", cwd: "",
    tool_name: name, tool_input: input, tool_use_id: "call", ...(agent ? { agent_id: agent } : {}) }, "call", { signal: new AbortController().signal });
}

test("session tools need the desktop capability and only the main agent can invoke them", async () => {
  const worker = localAgent("workspace")[AGENT_TYPE];
  for (const name of ["list_sessions", "send_to_session", "start_session"]) {
    const tool = "mcp__local__" + name;
    assert.ok(!worker.tools?.includes(tool));
    assert.equal((await guard(tool, {}) as any).hookSpecificOutput.permissionDecision, "deny");
    assert.equal((await guard(tool, {}, "worker", true) as any).hookSpecificOutput.permissionDecision, "deny");
    assert.deepEqual(await guard(tool, {}, undefined, true), {});
  }
});

test("local UI tools need the desktop capability and only the main agent can invoke them", async () => {
  const worker = localAgent("workspace")[AGENT_TYPE];
  const call = (tool: string, localUi: boolean, agent?: string) => agentGuard(false, false, localUi)({ hook_event_name: "PreToolUse", session_id: "test", transcript_path: "", cwd: "",
    tool_name: tool, tool_input: {}, tool_use_id: "call", ...(agent ? { agent_id: agent } : {}) }, "call", { signal: new AbortController().signal });
  for (const name of ["preview_open", "preview_screenshot", "preview_snapshot", "preview_console", "preview_input", "preview_eval", "preview_close", "window_screenshot"]) {
    const tool = "mcp__local__" + name;
    assert.ok(!worker.tools?.includes(tool));
    assert.equal((await call(tool, false) as any).hookSpecificOutput.permissionDecision, "deny");
    assert.equal((await call(tool, true, "worker") as any).hookSpecificOutput.permissionDecision, "deny");
    assert.deepEqual(await call(tool, true), {});
  }
});

test("server guard forces foreground custom agents and excludes alternate types, isolation, nested agents and built-ins", async () => {
  const input = { description: "Read the project", prompt: "Read README", run_in_background: true, model: "opus" };
  const output = await guard("Agent", input);
  assert.deepEqual(output, { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: {
    description: input.description, prompt: input.prompt, subagent_type: AGENT_TYPE, run_in_background: false,
  } } });
  assert.equal(input.run_in_background, true);
  for (const [name, args, agent] of [
    ["Agent", { ...input, isolation: "worktree" }], ["Agent", { ...input, isolation: "remote" }],
    ["Agent", { ...input, subagent_type: "Explore" }], ["Agent", { ...input, subagent_type: "fork" }],
    ["Agent", input, "worker"], ["Bash", { command: "pwd" }], ["Read", { file_path: "/etc/passwd" }],
    ["mcp__display__suggest_next_step", {}, "worker"], ["Task", input], ["Agent", {}],
  ] as const) {
    const denied = await guard(name, args, agent);
    assert.equal((denied as any).hookSpecificOutput.permissionDecision, "deny");
  }
  assert.deepEqual(await guard("mcp__local__bash", { command: "sudo anything" }, "worker"), {});
  assert.deepEqual(await guard("WebSearch", {}, "worker"), {});
  // A worker hands its report back; the main agent has nothing to hand back to.
  assert.deepEqual(await guard(HANDBACK_TOOL, { report: "done" }, "worker"), {});
  assert.equal((await guard(HANDBACK_TOOL, { report: "x" }) as any).hookSpecificOutput.permissionDecision, "deny");
});

test("identical concurrent calls keep the exact parent when MCP and assistant messages arrive out of order", async () => {
  const attribution = new ToolAttribution();
  const second = attribution.claim("read_file", extra("read-b"));
  const main = attribution.claim("read_file", extra("read-main"));
  attribution.observe("read-a", "mcp__local__read_file", "agent-a");
  attribution.observe("read-main", "mcp__local__read_file");
  attribution.observe("read-b", "mcp__local__read_file", "agent-b");
  assert.deepEqual(await second, { id: "read-b", parentId: "agent-b" });
  assert.deepEqual(await main, { id: "read-main" });
  assert.deepEqual(await attribution.claim("read_file", extra("read-a")), { id: "read-a", parentId: "agent-a" });
  await assert.rejects(attribution.claim("read_file", extra("read-a")), /duplicate/);
});

test("missing, mismatched and never-observed metadata fails closed; interruption releases pending joins", async () => {
  const attribution = new ToolAttribution();
  await assert.rejects(attribution.claim("read_file", {}), /Missing/);
  attribution.observe("wrong", "mcp__local__bash", "agent-a");
  await assert.rejects(attribution.claim("read_file", extra("wrong")), /mismatch/);
  await assert.rejects(attribution.claim("read_file", extra("unknown"), 1), /timed out/);
  const pending = attribution.claim("read_file", extra("pending"));
  attribution.clear();
  await assert.rejects(pending, /Turn ended/);
});

test("subagent text never reaches main chat, but its search and local calls retain attribution", async () => {
  const events: ServerMsg[] = [];
  const messages = new AgentMessages((event) => events.push(event));
  messages.accept(assistant([{ type: "tool_use", id: "agent-a", name: "Agent", input: { description: "Read project", prompt: "Read .", subagent_type: AGENT_TYPE } }]));
  messages.accept({ type: "stream_event", parent_tool_use_id: "agent-a", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hidden stream" } } } as SDKMessage);
  messages.accept(assistant([{ type: "text", text: "hidden prose" }, { type: "tool_use", id: "read-a", name: "mcp__local__read_file", input: { path: "." } }], "agent-a"));
  messages.accept(assistant([{ type: "tool_use", id: "search-a", name: "WebSearch", input: { query: "query" } }], "agent-a"));
  messages.accept(result("search-a", [{ type: "text", text: "search answer" }], "agent-a"));
  messages.accept(result("agent-a", "Final delegated answer"));
  messages.accept(assistant([{ type: "text", text: "Main answer" }]));
  assert.deepEqual(await messages.attribution.claim("read_file", extra("read-a")), { id: "read-a", parentId: "agent-a" });
  assert.deepEqual(events.map((event) => event.type), ["server_tool", "server_tool", "server_tool_result", "server_tool_result", "text_delta"]);
  assert.deepEqual((events[0] as any).input, { description: "Read project", prompt: "Read .", subagent_type: AGENT_TYPE });
  assert.equal((events[1] as any).parentId, "agent-a");
  assert.equal((events[3] as any).text, "Final delegated answer");
  assert.equal((events[4] as any).text, "Main answer");
});

test("interrupt settles every running server card and does not complete finished cards again", () => {
  const events: ServerMsg[] = [];
  const messages = new AgentMessages((event) => events.push(event));
  messages.accept(assistant(["a", "b"].map((id) => ({ type: "tool_use", id, name: "Agent", input: {} }))));
  messages.accept(result("a", "done"));
  messages.finish("已中断");
  assert.deepEqual(events.filter((event) => event.type === "server_tool_result"), [
    { type: "server_tool_result", id: "a", text: "done", isError: false },
    { type: "server_tool_result", id: "b", text: "已中断", isError: true },
  ]);
});


test("conflicting attribution is rejected instead of assigning a tool to another agent", async () => {
  const attribution = new ToolAttribution();
  attribution.observe("conflict", "mcp__local__read_file", "agent-a");
  attribution.observe("conflict", "mcp__local__read_file", "agent-b");
  await assert.rejects(attribution.claim("read_file", extra("conflict")), /Conflicting/);
  const pending = attribution.claim("read_file", extra("racing"));
  attribution.observe("racing", "mcp__local__read_file", "agent-a");
  attribution.observe("racing", "mcp__local__bash", "agent-a");
  await assert.rejects(pending, /Conflicting/);
});

test("native plan text is tied to its exact tool call and parent and cleared at turn end", async () => {
  const messages = new AgentMessages(() => {});
  messages.accept(assistant([{ type: "text", text: "Main plan" }]));
  messages.accept(assistant([{ type: "text", text: "Child plan" }], "child"));
  messages.accept(assistant([{ type: "tool_use", name: "ExitPlanMode", id: "child-exit", input: {} }], "child"));
  messages.accept(assistant([{ type: "text", text: "Different later child text" }], "child"));
  messages.accept(assistant([{ type: "tool_use", name: "ExitPlanMode", id: "main-exit", input: {} }]));
  assert.equal(messages.planText("child-exit"), "Child plan");
  assert.equal(messages.planText("main-exit"), "Main plan");
  assert.deepEqual(await messages.attribution.lookup("child-exit", "ExitPlanMode"), { name: "ExitPlanMode", parentId: "child" });
  messages.finish("done");
  assert.equal(messages.planText("child-exit"), undefined);
});

import { AgentMessages as AgentMessagesForPlan } from "../src/server/subagents.js";
test("ExitPlanMode's plan is taken from the model's raw tool input, which the CLI strips before canUseTool", () => {
  const msgs = new AgentMessagesForPlan(() => {});
  msgs.accept({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "p1", name: "ExitPlanMode", input: { plan: "## 计划\n1. 改 b.py" } }] } } as any);
  assert.equal(msgs.planText("p1"), "## 计划\n1. 改 b.py");
  msgs.accept({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "我的计划：改 b.py" }] } } as any);
  msgs.accept({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "p2", name: "ExitPlanMode", input: {} }] } } as any);
  assert.equal(msgs.planText("p2"), "我的计划：改 b.py", "falls back to the text written before the call");
});
