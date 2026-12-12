import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { send, type ClientMsg, type ToolName } from "../src/protocol.js";

test("CLI labels subagent tools and still asks for hard-rule approval with --yes", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-cli-agent-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const messages: ClientMsg[] = [];
  let socket: WebSocket | undefined;
  server.on("connection", (s) => {
    socket = s;
    s.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ClientMsg;
      messages.push(message);
      if (message.type === "hello") send(s, { type: "ready", sessionId: "test-session", model: "test", nativeAuto: false, secret: "fixture-secret", resumed: false });
    });
  });
  await writeFile(path.join(root, "input.txt"), "local fixture");
  const child = spawn(process.execPath, ["--import", "tsx", "src/client/cli.ts", "--workspace", root, "--server", `ws://127.0.0.1:${port}`, "--yes"], {
    env: { PATH: process.env.PATH, HOME: `${root}-home`, ANTHROPIC_API_KEY: "test-placeholder", HEYCLAUDE_TOKEN: "test-placeholder" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", (data) => { output += data.toString(); });
  child.stderr.on("data", (data) => { errors += data.toString(); });
  const exited = once(child, "exit");
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 1000 && !predicate(); i++) {
      assert.equal(child.exitCode, null, `CLI exited early: ${errors}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(predicate(), `CLI did not reach expected state: ${output}\n${errors}`);
  };
  const result = (id: string) => messages.find((m): m is Extract<ClientMsg, { type: "tool_result" }> => m.type === "tool_result" && m.id === id);
  try {
    await waitFor(() => output.includes("›"));
    child.stdin.write("请检查项目\n");
    await waitFor(() => messages.some((m) => m.type === "user_message"));
    send(socket!, { type: "server_tool", id: "agent-a", name: "agent", input: { description: "读取项目", prompt: "读取文件", subagent_type: "general-purpose" } });
    send(socket!, { type: "server_tool", id: "agent-b", name: "agent", input: { description: "检查命令", prompt: "检查命令", subagent_type: "general-purpose" } });
    send(socket!, { type: "tool_call", id: "read", parentId: "agent-a", name: "read_file", input: { path: "input.txt" } });
    await waitFor(() => !!result("read"));
    assert.match(result("read")!.text, /local fixture/);
    assert.match(output, /\[子任务：读取项目\] ✓ read_file input\.txt/);
    send(socket!, { type: "tool_call", id: "remote", parentId: "agent-b", name: "bash", input: { command: "ssh example.invalid true" } });
    await waitFor(() => output.includes("高风险操作，需要单独确认"));
    assert.match(output, /\[子任务：检查命令\] ⏵ bash/);
    assert.equal(result("remote"), undefined);
    child.stdin.write("n\n");
    await waitFor(() => !!result("remote"));
    assert.equal(result("remote")!.isError, true);
    assert.match(result("remote")!.text, /denied/);
    send(socket!, { type: "tool_call", id: "discard", name: "exit_worktree", input: { keep: false, discard: true } });
    await waitFor(() => output.includes("⏵ exit_worktree"));
    assert.equal(result("discard"), undefined);
    child.stdin.write("a\n");
    await waitFor(() => !!result("discard"));
    assert.equal(result("discard")!.isError, true);
    assert.match(result("discard")!.text, /denied/);
    const notebook = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ id: "code", cell_type: "code", source: ["x = 1\n"], metadata: {}, outputs: [], execution_count: null }] });
    await writeFile(path.join(root, "demo.ipynb"), notebook);
    send(socket!, { type: "tool_call", id: "notebook", name: "notebook_edit", input: { path: "demo.ipynb", cell_id: "code", edit_mode: "replace", new_source: "x = 2\n" } });
    await waitFor(() => !!result("notebook"));
    assert.equal(result("notebook")!.isError, undefined);
    send(socket!, { type: "tool_call", id: "lsp", name: "lsp", input: { operation: "definition", path: "input.txt", line: 1, character: 1 } });
    await waitFor(() => !!result("lsp"));
    assert.match(result("lsp")!.text, /supports TypeScript, JavaScript and Python/);
    send(socket!, { type: "server_tool", id: "search", parentId: "agent-a", name: "web_search", input: { query: "fixture" } });
    send(socket!, { type: "server_tool_result", id: "agent-a", text: "读取完成" });
    send(socket!, { type: "server_tool_result", id: "agent-b", text: "命令未执行", isError: true });
    send(socket!, { type: "turn_end", subtype: "success" });
    await waitFor(() => output.includes("[success]"));
    assert.match(output, /\[子任务：读取项目\] ⌕ web_search fixture/);
    assert.match(output, /子任务：读取项目（已完成）/);
    assert.match(output, /子任务：检查命令（未完成）/);
  } finally {
    child.kill("SIGKILL");
    await exited;
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

for (const flags of [[], ["--yes"], ["--plan"]]) {
  test(`CLI reports desktop-only tools without prompting (${flags[0] ?? "default"})`, { timeout: 15_000 }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-cli-schedules-"));
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const results: Array<Extract<ClientMsg, { type: "tool_result" }>> = [];
    const names: ToolName[] = ["schedule_task", "list_scheduled_tasks", "update_scheduled_task", "delete_scheduled_task", "notify_user"];
    server.on("connection", (socket) => socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ClientMsg;
      if (message.type === "hello") send(socket, { type: "ready", sessionId: "test-session", model: "test", nativeAuto: false, secret: "fixture-secret", resumed: false });
      if (message.type === "user_message") {
        for (const name of names) send(socket, { type: "tool_call", id: name, name, input: {} });
      }
      if (message.type === "tool_result") results.push(message);
    }));
    const child = spawn(process.execPath, ["--import", "tsx", "src/client/cli.ts", "--workspace", root, "--server", `ws://127.0.0.1:${port}`, ...flags], {
      env: { PATH: process.env.PATH, HOME: `${root}-home`, ANTHROPIC_API_KEY: "test-placeholder", HEYCLAUDE_TOKEN: "test-placeholder" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "", errors = "";
    child.stdout.on("data", (data) => { output += data.toString(); });
    child.stderr.on("data", (data) => { errors += data.toString(); });
    const exited = once(child, "exit");
    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 1000 && !predicate(); i++) {
        assert.equal(child.exitCode, null, `CLI exited early: ${errors}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(predicate(), `CLI did not settle: ${output}\n${errors}`);
    };
    try {
      await waitFor(() => output.includes("›"));
      child.stdin.write("安排一次检查并提醒我\n");
      await waitFor(() => results.length === names.length);
      for (const result of results) {
        assert.equal(result.isError, true);
        assert.match(result.text, /not supported in the terminal client/);
      }
      assert.doesNotMatch(output, /是否允许|高风险操作|本会话允许/);
    } finally {
      child.kill("SIGKILL");
      await exited;
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}
