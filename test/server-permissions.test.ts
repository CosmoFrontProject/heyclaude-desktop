import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, type ClientCapabilities, type PermissionMode, type PermissionRequest, type ServerMsg } from "../src/protocol.js";

// The installed SDK/CLI makes real permission decisions; every model request uses the local mock.
test("SDK permissions cover edits, remembered rules, plan/ask interactions, child calls and cancellation", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-sdk-permissions-"));
  const children: ChildProcess[] = [];
  const sockets: WebSocket[] = [];
  const start = async (args: string[], env: NodeJS.ProcessEnv, ready: RegExp) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    return await new Promise<RegExpExecArray>((resolve, reject) => {
      let output = "", stderr = "";
      const timer = setTimeout(() => reject(new Error(`Process startup timed out: ${stderr}`)), 10_000);
      child.stderr!.on("data", (data) => { stderr += data.toString(); });
      child.stdout!.on("data", (data) => {
        output += data.toString();
        const match = ready.exec(output);
        if (match) { clearTimeout(timer); resolve(match); }
      });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`Process exited: ${stderr}`)); });
    });
  };
  try {
    const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
    const reservation = net.createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    await start(["--import", "tsx", "src/server/server.ts"], { PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock[1]}` }, /heyClaude server on/);

    const connect = async (mode: PermissionMode, capabilities?: ClientCapabilities) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(socket);
      const messages: ServerMsg[] = [];
      let answer = (request: PermissionRequest) => send(socket, { type: "permission_response", id: request.id, decision: "deny", message: "test denial" });
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as ServerMsg;
        messages.push(message);
        if (message.type === "permission_request") answer(message);
        if (message.type === "tool_call") send(socket, { type: "tool_result", id: message.id, text: "client mock result" });
      });
      const waitFor = async (predicate: () => boolean) => {
        for (let n = 0; n < 2000 && !predicate(); n++) {
          assert.equal(messages.find((message) => message.type === "error"), undefined);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(predicate(), `SDK did not settle: ${messages.map((message) => message.type).join(", ")}`);
      };
      await once(socket, "open");
      send(socket, { type: "hello", token: "test-placeholder", apiKey: "test-placeholder", mode, model: "claude-sonnet-4-6", workspace: { root, platform: process.platform, shell: "/bin/sh" }, ...(capabilities ? { capabilities } : {}) });
      await waitFor(() => messages.some((message) => message.type === "ready"));
      assert.equal(messages.find((message) => message.type === "ready")?.nativeAuto, false);
      return { socket, messages, waitFor, answer: (fn: typeof answer) => { answer = fn; }, turn: async (scenario: string) => {
        const from = messages.length;
        send(socket, { type: "user_message", text: scenario });
        await waitFor(() => messages.slice(from).some((message) => message.type === "turn_end"));
        return messages.slice(from);
      } };
    };

    const manual = await connect("default");
    let phase = await manual.turn("SCENARIO_PERMISSION_EDIT");
    assert.equal(phase.filter((m) => m.type === "permission_request").length, 1);
    assert.equal(phase.filter((m) => m.type === "tool_call").length, 0);
    manual.answer((request) => send(manual.socket, { type: "permission_response", id: request.id, decision: "allow", remember: true }));
    phase = await manual.turn("SCENARIO_PERMISSION_BASH");
    assert.equal(phase.filter((m) => m.type === "permission_request").length, 1, "SDK should apply its own remembered rule to the second call");
    assert.equal(phase.filter((m) => m.type === "tool_call").length, 2);
    const request = phase.find((m) => m.type === "permission_request")!;
    assert.equal(request.type, "permission_request");
    assert.ok(request.suggestions?.length);
    assert.ok(request.suggestions?.every((suggestion) => suggestion.destination === "session"));
    const call = phase.find((m) => m.type === "tool_call")!;
    assert.equal(call.id, request.toolUseId);

    const edits = await connect("acceptEdits");
    phase = await edits.turn("SCENARIO_NATIVE_PROBE");
    assert.deepEqual(phase.filter((m) => m.type === "permission_request").map((m) => m.tool), [
      "mcp__local__write_file", "mcp__local__edit_file", "mcp__local__notebook_edit", "mcp__local__bash", "AskUserQuestion",
    ], "acceptEdits does not automatically approve these MCP edit tools");
    assert.deepEqual(phase.filter((m) => m.type === "tool_call").map((m) => m.name), ["read_file"]);

    const planning = await connect("plan");
    planning.answer((request) => {
      if (request.tool === "AskUserQuestion") {
        const question = (request.input.questions as Array<{ question: string }>)[0].question;
        send(planning.socket, { type: "permission_response", id: request.id, decision: "allow", updatedInput: { answers: { [question]: "摘要" } } });
      } else if (request.tool === "ExitPlanMode") {
        assert.match(request.plan ?? "", /原生权限验证计划/);
        send(planning.socket, { type: "set_mode", mode: "acceptEdits" });
        send(planning.socket, { type: "permission_response", id: request.id, decision: "allow" });
      } else send(planning.socket, { type: "permission_response", id: request.id, decision: "deny" });
    });
    phase = await planning.turn("SCENARIO_NATIVE_PROBE");
    const planRequests = phase.filter((m) => m.type === "permission_request");
    assert.deepEqual(planRequests.map((m) => m.tool), ["mcp__local__write_file", "mcp__local__edit_file", "mcp__local__notebook_edit", "mcp__local__bash", "AskUserQuestion", "ExitPlanMode"]);
    assert.ok(planRequests.slice(0, 4).every((request) => request.reasonType === "mode"));
    assert.deepEqual(phase.filter((m) => m.type === "tool_call").map((m) => m.name), ["read_file"]);
    assert.ok(phase.some((m) => m.type === "server_tool_result" && /请选择输出方式.*摘要/.test(m.text)));
    assert.ok(phase.some((m) => m.type === "server_tool_result" && /approved exiting plan mode/.test(m.text)));
    assert.ok(!phase.some((m) => m.type === "server_tool" && ["ask_user", "exit_plan_mode"].includes(m.name)), "native interactions have one permission-driven UI row");

    const child = await connect("auto");
    phase = await child.turn("SCENARIO_PERMISSION_AGENT");
    const delegated = phase.find((m) => m.type === "server_tool" && m.name === "agent");
    const delegatedPermission = phase.find((m) => m.type === "permission_request");
    assert.ok(delegated && delegatedPermission);
    assert.equal(delegatedPermission.parentId, delegated.id);
    assert.equal(delegatedPermission.tool, "mcp__local__bash");
    assert.ok(delegatedPermission.suggestions?.length, "fallback Auto must use SDK default and actually ask");

    const cancelled = await connect("default");
    let pending: PermissionRequest | undefined;
    cancelled.answer((request) => { pending = request; send(cancelled.socket, { type: "interrupt" }); });
    phase = await cancelled.turn("SCENARIO_PERMISSION_EDIT");
    assert.ok(pending);
    assert.ok(!phase.some((m) => m.type === "tool_call"));
    send(cancelled.socket, { type: "permission_response", id: pending.id, decision: "allow" });
    cancelled.answer((request) => send(cancelled.socket, { type: "permission_response", id: request.id, decision: "deny" }));
    phase = await cancelled.turn("SCENARIO_PERMISSION_EDIT");
    assert.ok(!phase.some((m) => m.type === "tool_call"), "late approval cannot execute a cancelled call");

    // Bypass (owner's decision 2026-11-24): only for a client that declares it. The real CLI then asks for no tool call.
    const bypass = await connect("bypassPermissions", { bypassPermissions: true });
    const bypassReady = bypass.messages.find((m) => m.type === "ready");
    assert.equal(bypassReady?.type === "ready" && bypassReady.capabilities?.bypassPermissions, true);
    phase = await bypass.turn("SCENARIO_NATIVE_PROBE");
    assert.deepEqual(phase.filter((m) => m.type === "permission_request" && m.tool.startsWith("mcp__local__")).map((m) => m.type === "permission_request" && m.tool), [],
      "no forwarded call asks under bypassPermissions");
    assert.deepEqual(phase.filter((m) => m.type === "tool_call").map((m) => m.name), ["read_file", "write_file", "edit_file", "notebook_edit", "bash"]);
    // Without the capability the mode is refused: the session runs in "default" and asks as before.
    const refused = await connect("bypassPermissions");
    const refusedReady = refused.messages.find((m) => m.type === "ready");
    assert.equal(refusedReady?.type === "ready" ? refusedReady.capabilities?.bypassPermissions : "no ready", undefined);
    phase = await refused.turn("SCENARIO_PERMISSION_EDIT");
    assert.equal(phase.filter((m) => m.type === "permission_request").length, 1);
    assert.equal(phase.filter((m) => m.type === "tool_call").length, 0);
    // A session started in another mode can switch into it later (the CLI was started allowing it).
    const switching = await connect("default", { bypassPermissions: true });
    send(switching.socket, { type: "set_mode", mode: "bypassPermissions" });
    phase = await switching.turn("SCENARIO_PERMISSION_EDIT");
    assert.equal(phase.filter((m) => m.type === "permission_request").length, 0, "set_mode into bypass mid-session");
    assert.equal(phase.filter((m) => m.type === "tool_call").length, 1);
  } finally {
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) { const closed = once(socket, "close"); socket.close(); await closed; }
      else socket.terminate();
    }
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
