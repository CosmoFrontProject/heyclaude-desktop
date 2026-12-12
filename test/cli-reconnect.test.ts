import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { send, type ClientMsg, type ServerMsg } from "../src/protocol.js";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-cli-reconnect-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const messages: Array<{ connection: number; message: ClientMsg }> = [];
  const sockets: WebSocket[] = [];
  let received: ((socket: WebSocket, message: ClientMsg, connection: number) => void) | undefined;
  server.on("connection", (socket) => {
    const connection = sockets.push(socket);
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ClientMsg;
      messages.push({ connection, message });
      received?.(socket, message, connection);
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
  return {
    root, sockets, messages, child,
    output: () => output,
    receive: (handler: typeof received) => { received = handler; },
    wait: async (predicate: () => boolean) => {
      for (let i = 0; i < 1000 && !predicate(); i++) {
        assert.equal(child.exitCode, null, `CLI exited early: ${errors}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(predicate(), `CLI timed out: ${output}\n${errors}`);
    },
    close: async () => {
      child.kill("SIGKILL");
      await exited;
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

const ready = (seq: number, resumed: false | "live" | "transcript", busy: boolean): ServerMsg => ({
  type: "ready", sessionId: "fixture-session", secret: "fixture-secret", resumed, model: "mock", nativeAuto: false, seq, busy,
});

test("CLI queues a tool result offline and replays without repeating output or execution", { timeout: 15_000 }, async () => {
  const f = await fixture();
  const call: ServerMsg = { type: "tool_call", id: "append-once", seq: 3, name: "bash", input: { command: "printf x >> count.txt; sleep 0.3; printf finished" } };
  f.receive((socket, message, connection) => {
    if (message.type !== "hello") return;
    if (connection === 1) send(socket, ready(1, false, false));
    else {
      assert.deepEqual(message.resume, { sessionId: "fixture-session", secret: "fixture-secret", lastSeq: 3 });
      send(socket, { type: "text_delta", seq: 2, text: "唯一的正文" });
      send(socket, call);
      send(socket, ready(4, "live", true));
    }
  });
  try {
    await f.wait(() => f.output().includes("›"));
    f.child.stdin.write("运行一次测试\n");
    await f.wait(() => f.messages.some(({ message }) => message.type === "user_message"));
    send(f.sockets[0], { type: "text_delta", seq: 2, text: "唯一的正文" });
    send(f.sockets[0], call);
    await f.wait(() => existsSync(path.join(f.root, "count.txt")));
    f.sockets[0].terminate();
    await f.wait(() => f.messages.some(({ connection, message }) => connection === 2 && message.type === "tool_result"));
    assert.equal(await readFile(path.join(f.root, "count.txt"), "utf8"), "x");
    assert.equal(f.output().split("唯一的正文").length - 1, 1);
    assert.match(f.output(), /\[重新连接中…\]/);
    // The tool result can reach the socket before the reconnect line reaches stdout.
    await f.wait(() => f.output().includes("[已重新连接]"));
    assert.equal(f.output().split("connected · session").length - 1, 1, "a reconnect does not print the first-connect banner again");
    const first = f.messages.find(({ connection, message }) => connection === 2 && message.type === "tool_result")!.message;
    assert.equal(first.type, "tool_result");
    if (first.type === "tool_result") assert.match(first.text, /finished/);
    send(f.sockets[1], { ...call, seq: 5 });
    await f.wait(() => f.messages.filter(({ connection, message }) => connection === 2 && message.type === "tool_result").length === 2);
    assert.equal(await readFile(path.join(f.root, "count.txt"), "utf8"), "x");
    send(f.sockets[1], { type: "turn_end", subtype: "success", seq: 6 });
    await f.wait(() => f.output().includes("[success]"));
  } finally { await f.close(); }
});

test("CLI retains a hard-rule approval answered offline and does not ask again on replay", { timeout: 15_000 }, async () => {
  const f = await fixture();
  const request: ServerMsg = {
    type: "permission_request", id: "permission-hard", toolUseId: "hard-call", tool: "mcp__local__bash", seq: 2,
    input: { command: "printf ' sudo harmless'" },
    suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__local__bash" }], behavior: "allow", destination: "session" }],
  };
  f.receive((socket, message, connection) => {
    if (message.type !== "hello") return;
    if (connection === 1) send(socket, ready(1, false, false));
    else { send(socket, request); send(socket, ready(3, "live", true)); }
  });
  try {
    await f.wait(() => f.output().includes("›"));
    f.child.stdin.write("检查一次命令\n");
    await f.wait(() => f.messages.some(({ message }) => message.type === "user_message"));
    send(f.sockets[0], request);
    await f.wait(() => f.output().includes("高风险操作，需要单独确认"));
    f.sockets[0].terminate();
    await f.wait(() => f.output().includes("重新连接中"));
    f.child.stdin.write("y\n");
    await f.wait(() => f.messages.some(({ connection, message }) => connection === 2 && message.type === "permission_response"));
    const response = f.messages.find(({ connection, message }) => connection === 2 && message.type === "permission_response")!.message;
    assert.equal(response.type, "permission_response");
    if (response.type === "permission_response") { assert.equal(response.decision, "allow"); assert.equal(response.remember, undefined); }
    assert.equal(f.output().split("高风险操作，需要单独确认").length - 1, 1);
    assert.doesNotMatch(f.output(), /本会话都允许/);
    send(f.sockets[1], { type: "tool_call", id: "hard-call", name: "bash", input: request.input, seq: 4 });
    await f.wait(() => f.messages.some(({ message }) => message.type === "tool_result"));
    assert.equal(f.output().split("高风险操作，需要单独确认").length - 1, 1);
  } finally { await f.close(); }
});

test("CLI falls back to native transcript resume when live replay is unavailable", { timeout: 15_000 }, async () => {
  const f = await fixture();
  f.receive((socket, message, connection) => {
    if (message.type !== "hello") return;
    if (connection === 1) send(socket, ready(1, false, false));
    else if (connection === 2) {
      assert.ok(message.resume);
      send(socket, { type: "resync", sessionId: "fixture-session", transcriptKept: true, reason: "Live session ended", seq: 3 });
      socket.close(4004);
    } else {
      assert.deepEqual(message.resumeTranscript, { sessionId: "fixture-session", secret: "fixture-secret" });
      assert.equal(message.resume, undefined);
      send(socket, ready(4, "transcript", false));
    }
  });
  try {
    await f.wait(() => f.output().includes("›"));
    f.child.stdin.write("保留历史\n");
    await f.wait(() => f.messages.some(({ message }) => message.type === "user_message"));
    send(f.sockets[0], { type: "text_delta", text: "历史正文", seq: 2 });
    await f.wait(() => f.output().includes("历史正文"));
    f.sockets[0].terminate();
    await f.wait(() => f.output().includes("已从 Claude Code 的会话记录恢复上下文"));
    // Each console.log is its own write to the pipe and can arrive in a later chunk: wait for the line, don't assume it.
    await f.wait(() => f.output().includes("[已重新连接]"));
    assert.equal(f.sockets.length, 3);
    assert.equal(f.output().split("历史正文").length - 1, 1);
    assert.equal(f.output().split("connected · session").length - 1, 1, "a reconnect does not print the first-connect banner again");
  } finally { await f.close(); }
});

test("CLI flags a message the server never confirmed after reconnecting, and /resend sends the same id", { timeout: 15_000 }, async () => {
  const f = await fixture();
  const capabilities = { userMessageIds: true, queuedMessages: true };
  f.receive((socket, message, connection) => {
    if (message.type !== "hello") return;
    assert.equal(message.capabilities?.userMessageStatus, true);
    send(socket, { ...ready(connection === 1 ? 1 : 2, connection === 1 ? false : "live", false), capabilities } as ServerMsg);
  });
  try {
    await f.wait(() => f.output().includes("›"));
    f.child.stdin.write("这条会丢\n");
    await f.wait(() => f.messages.some(({ message }) => message.type === "user_message"));
    const lost = f.messages.find(({ message }) => message.type === "user_message")!.message as Extract<ClientMsg, { type: "user_message" }>;
    assert.match(lost.id ?? "", /^[0-9a-f-]{36}$/);
    // The connection dies before the server confirms it.
    f.sockets[0].terminate();
    await f.wait(() => f.output().includes("可能没有送达"));
    f.child.stdin.write("/resend\n");
    await f.wait(() => f.messages.filter(({ message }) => message.type === "user_message").length === 2);
    const resent = f.messages.filter(({ message }) => message.type === "user_message")[1];
    assert.equal(resent.connection, 2);
    assert.deepEqual(resent.message, lost);
  } finally { await f.close(); }
});

test("issue #72: CLI forgets a finished turn's answers instead of resending them on every reconnect", { timeout: 15_000 }, async () => {
  const f = await fixture();
  const call: ServerMsg = { type: "tool_call", id: "answered-once", seq: 2, name: "bash", input: { command: "printf done" } };
  f.receive((socket, message, connection) => {
    if (message.type !== "hello") return;
    send(socket, ready(connection === 1 ? 1 : 4, connection === 1 ? false : "live", false));
  });
  try {
    await f.wait(() => f.output().includes("›"));
    f.child.stdin.write("运行一次\n");
    await f.wait(() => f.messages.some(({ message }) => message.type === "user_message"));
    send(f.sockets[0], call);
    await f.wait(() => f.messages.some(({ message }) => message.type === "tool_result"));
    send(f.sockets[0], { type: "turn_end", subtype: "success", seq: 3 });
    await f.wait(() => f.output().includes("[success]"));
    f.sockets[0].terminate();
    await f.wait(() => f.messages.some(({ connection, message }) => connection === 2 && message.type === "set_mode"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(f.messages.filter(({ connection, message }) => connection === 2 && message.type === "tool_result").length, 0);
  } finally { await f.close(); }
});
