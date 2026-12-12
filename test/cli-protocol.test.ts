import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { PROTOCOL_VERSION, type ClientMsg } from "../src/protocol.js";

// Issue #22: the terminal client declares its protocol, explains coded refusals, still works with a server before
// protocol 2 (no protocol in ready, close codes only), and checks each message before using it.
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-cli-protocol-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const messages: ClientMsg[] = [];
  const sockets: WebSocket[] = [];
  let received: ((socket: WebSocket, message: ClientMsg) => void) | undefined;
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw) => { const message = JSON.parse(raw.toString()) as ClientMsg; messages.push(message); received?.(socket, message); });
  });
  const child = spawn(process.execPath, ["--import", "tsx", "src/client/cli.ts", "--workspace", root, "--server", `ws://127.0.0.1:${port}`], {
    env: { PATH: process.env.PATH, HOME: `${root}-home`, ANTHROPIC_API_KEY: "test-placeholder", HEYCLAUDE_TOKEN: "test-placeholder" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "", errors = "";
  child.stdout.on("data", (data) => { output += data.toString(); });
  child.stderr.on("data", (data) => { errors += data.toString(); });
  const exited = once(child, "exit") as Promise<[number | null]>;
  return {
    root, sockets, messages, child, exited,
    output: () => output, errors: () => errors,
    receive: (handler: typeof received) => { received = handler; },
    wait: async (predicate: () => boolean) => {
      for (let i = 0; i < 1000 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(predicate(), `CLI timed out: ${output}\n${errors}`);
    },
    close: async () => {
      if (child.exitCode === null) { child.kill("SIGKILL"); await exited; }
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
const oldReady = { type: "ready", sessionId: "fixture-session", secret: "fixture-secret", resumed: false, model: "mock", nativeAuto: false, seq: 1 };

test("CLI with a server before protocol 2: served without a version, a bare 4001 gets the old explanation", { timeout: 15_000 }, async () => {
  const f = await fixture();
  try {
    f.receive((socket, message) => {
      if (message.type !== "hello") return;
      socket.send(JSON.stringify(oldReady));
      // An old server's turn failure: an error frame without a code. Then a malformed call, then an unknown message.
      socket.send(JSON.stringify({ type: "error", message: "The agent could not complete this turn.", seq: 2 }));
      socket.send(JSON.stringify({ type: "tool_call", id: "bad", name: "bash", input: "echo should-not-run", seq: 3 }));
      socket.send(JSON.stringify({ type: "from_the_future", seq: 4 }));
      setTimeout(() => socket.close(4001, "unauthorized"), 200);
    });
    const [code] = await f.exited;
    assert.equal(f.messages[0].type, "hello");
    assert.equal(f.messages[0].type === "hello" && f.messages[0].protocol, PROTOCOL_VERSION);
    assert.match(f.output(), /connected · session fixture-session/);
    assert.match(f.errors(), /\[服务器\] The agent could not complete this turn\./);
    assert.match(f.errors(), /已忽略一条格式不对的服务器消息（tool_call）/);
    assert.ok(!f.errors().includes("from_the_future"), "unknown types are skipped silently");
    assert.ok(!f.messages.some((m) => m.type === "tool_result"), "the malformed call never ran");
    assert.match(f.errors(), /旧版服务器不说明原因/);
    assert.equal(code, 1);
    assert.equal(f.sockets.length, 1, "no reconnect after a refusal");
  } finally { await f.close(); }
});

test("CLI explains a coded refusal and a coded turn failure in Chinese and does not reconnect after a refusal", { timeout: 15_000 }, async () => {
  const f = await fixture();
  try {
    f.receive((socket, message) => {
      if (message.type !== "hello") return;
      socket.send(JSON.stringify({ type: "error", code: "unauthorized", fatal: true, message: "The server token was not accepted." }));
      socket.close(4001, "unauthorized");
    });
    const [code] = await f.exited;
    assert.match(f.errors(), /服务器拒绝了连接：服务器 token 不对/);
    assert.ok(!f.errors().includes("旧版服务器"), "the frame explains it; the close code is not needed");
    assert.equal(code, 1);
    assert.equal(f.sockets.length, 1);
  } finally { await f.close(); }

  const g = await fixture();
  try {
    g.receive((socket, message) => {
      if (message.type !== "hello") return;
      socket.send(JSON.stringify({ ...oldReady, protocol: PROTOCOL_VERSION }));
      socket.send(JSON.stringify({ type: "error", code: "rate_limited", status: 429, message: "The model API rate-limited this request; the turn did not complete.", seq: 2 }));
    });
    await g.wait(() => /限速/.test(g.errors()));
    assert.match(g.errors(), /这一轮没有完成：模型服务限速（HTTP 429），请求或用量超过了限额/);
    assert.equal(g.child.exitCode, null, "a failed turn keeps the session");
  } finally { await g.close(); }
});
