import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { send, type ClientMsg } from "../src/protocol.js";

// Issue #9: when the server stops waiting, the terminal withdraws the prompt or stops the command and sends nothing.
test("CLI declares cancel, withdraws a waiting prompt, stops a running command and never answers a cancelled call", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-cli-cancel-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  let socket: WebSocket | undefined;
  const messages: ClientMsg[] = [];
  server.on("connection", (s) => {
    socket = s;
    s.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as ClientMsg;
      messages.push(m);
      if (m.type === "hello") send(s, { type: "ready", sessionId: "cancel-test", model: "mock", nativeAuto: false, secret: "fixture-secret", resumed: false, capabilities: { cancel: true } });
    });
  });
  const child = spawn(process.execPath, ["--import", "tsx", "src/client/cli.ts", "--workspace", root, "--server", `ws://127.0.0.1:${port}`], {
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
    assert.ok(predicate(), `CLI timed out: ${output}\n${errors}`);
  };
  const response = (id: string) => messages.find((m) => m.type === "permission_response" && m.id === id) as Extract<ClientMsg, { type: "permission_response" }> | undefined;
  const result = (id: string) => messages.find((m) => m.type === "tool_result" && m.id === id) as Extract<ClientMsg, { type: "tool_result" }> | undefined;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await waitFor(() => output.includes("›"));
    const hello = messages.find((m) => m.type === "hello");
    assert.equal(hello?.type === "hello" && hello.capabilities?.cancel, true);
    child.stdin.write("检查当前项目\n");
    await waitFor(() => messages.some((m) => m.type === "user_message"));

    // A withdrawn approval prompt: no answer is sent, and keys typed afterwards cannot approve the next prompt.
    const command = { command: "printf 'withdrawn approval'" };
    send(socket!, { type: "permission_request", id: "stale", toolUseId: "stale-call", tool: "mcp__local__bash", input: command });
    await waitFor(() => output.includes("是否允许"));
    send(socket!, { type: "cancel", target: "permission_request", id: "stale", reason: "timeout" });
    await waitFor(() => output.includes("审批已撤销：服务器等待超时"));
    child.stdin.write("y\n");
    output = "";
    send(socket!, { type: "permission_request", id: "next", toolUseId: "next-call", tool: "mcp__local__bash", input: { command: "printf 'next approval'" } });
    await waitFor(() => output.includes("是否允许"));
    await sleep(200);
    assert.equal(response("next"), undefined, "the stale keystroke must not answer the next prompt");
    child.stdin.write("n\n");
    await waitFor(() => !!response("next"));
    assert.equal(response("next")!.decision, "deny");
    assert.equal(response("stale"), undefined, "the server discarded the request; the CLI does not answer it");
    send(socket!, { type: "tool_call", id: "stale-call", name: "bash", input: command });
    await sleep(300);
    assert.equal(result("stale-call")?.isError, true, "a withdrawn approval cannot be executed later");

    // A running foreground command is stopped and its result is not sent.
    output = "";
    const started = Date.now();
    send(socket!, { type: "tool_call", id: "running", name: "bash", input: { command: "sleep 8; printf finished" } });
    await sleep(400);
    send(socket!, { type: "cancel", target: "tool_call", id: "running", reason: "timeout" });
    await waitFor(() => output.includes("结果未送达"));
    assert.ok(Date.now() - started < 6000, "the command was stopped, not waited for");
    await sleep(200);
    assert.equal(result("running"), undefined);

    // A result already sent when the cancel arrives is reported as not delivered.
    output = "";
    send(socket!, { type: "tool_call", id: "done", name: "bash", input: { command: "printf done" } });
    await waitFor(() => !!result("done"));
    send(socket!, { type: "cancel", target: "tool_call", id: "done", reason: "turn_ended" });
    await waitFor(() => output.includes("上一个结果未送达：本轮已结束"));
  } finally {
    child.kill("SIGKILL");
    await exited;
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
