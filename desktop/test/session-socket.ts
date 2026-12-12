import { EventEmitter } from "node:events";
import type { ClientMsg, ServerMsg, ToolName } from "../../src/protocol";
import { READ_ONLY } from "../../src/client/tools";

type LocalCall = Extract<ServerMsg, { type: "tool_call" }>;
type InteractionCall = Omit<LocalCall, "name"> & { name: "ask_user" | "exit_plan_mode" };

/** Simulate the SDK's permission-before-execution sequence without executing an agent or using an API. */
export class Socket extends EventEmitter {
  sent: ClientMsg[] = [];
  online = true;
  pings = 0;
  private calls = new Map<string, LocalCall | InteractionCall>();
  send(raw: string) {
    if (!this.online) throw new Error("Socket is disconnected");
    const message = JSON.parse(raw) as ClientMsg;
    this.sent.push(message);
    if (message.type !== "permission_response") return;
    const call = this.calls.get(message.id);
    if (call && message.decision === "allow" && call.name !== "ask_user" && call.name !== "exit_plan_mode") {
      queueMicrotask(() => this.receive(call as LocalCall));
    }
  }
  close(code = 1000, reason = "") { if (!this.online) return; this.online = false; this.emit("close", code, Buffer.from(reason)); }
  terminate() { this.close(1006); }
  ping() { this.pings++; }
  receive(message: ServerMsg) { this.emit("message", Buffer.from(JSON.stringify(message))); }
  request(call: LocalCall | InteractionCall) {
    if (READ_ONLY.has(call.name as ToolName)) { this.receive(call as LocalCall); return; }
    this.calls.set(call.id, call);
    const tool = call.name === "ask_user" ? "AskUserQuestion" : call.name === "exit_plan_mode" ? "ExitPlanMode" : `mcp__local__${call.name}`;
    this.receive({ type: "permission_request", id: call.id, toolUseId: call.id, tool, input: call.name === "exit_plan_mode" ? {} : call.input, parentId: call.parentId,
      ...(call.name === "exit_plan_mode" ? { plan: String(call.input.plan ?? "") } : {}),
      suggestions: [{ type: "addRules", rules: [{ toolName: tool }], behavior: "allow", destination: "session" }] });
  }
  permission(id: string) { return this.sent.find((message): message is Extract<ClientMsg, { type: "permission_response" }> => message.type === "permission_response" && message.id === id); }
  result(id: string): Extract<ClientMsg, { type: "tool_result" }> | undefined {
    const result = this.sent.find((message): message is Extract<ClientMsg, { type: "tool_result" }> => message.type === "tool_result" && message.id === id);
    if (result) return result;
    const response = this.permission(id);
    const call = this.calls.get(id);
    // The SDK turns a denial into a tool result without forwarding the local call.
    if (response && call && (response.decision === "deny" || call.name === "ask_user" || call.name === "exit_plan_mode")) {
      return { type: "tool_result", id, text: response.message ?? JSON.stringify(response.updatedInput ?? {}), isError: response.decision === "deny" };
    }
  }
}
