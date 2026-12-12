import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, PROTOCOL_VERSION, type ClientMsg, type ErrorFrame, type ServerMsg } from "../src/protocol.js";
import { errorFrameText, legacyRefusalText, parseServerMsg, serverProtocolProblem } from "../src/wire.js";
import { turnFailureCode } from "../src/server/turn-errors.js";

// Issue #22, items 4 and 5: refusals and failed turns carry a code, and both ends declare a protocol version.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Ready = Extract<ServerMsg, { type: "ready" }>;

test("server messages are checked for structure before use", () => {
  const ok = parseServerMsg(JSON.stringify({ type: "tool_call", id: "a", name: "read_file", input: { path: "x" }, seq: 3 }));
  assert.equal(ok.ok, true);
  assert.deepEqual(parseServerMsg("{not json"), { ok: false, problem: "not_json" });
  assert.deepEqual(parseServerMsg("[1]"), { ok: false, problem: "not_object" });
  assert.deepEqual(parseServerMsg(JSON.stringify({ type: "future_message", x: 1 })), { ok: false, problem: "unknown_type", type: "future_message" });
  assert.deepEqual(parseServerMsg(JSON.stringify({ type: "__proto__" })), { ok: false, problem: "unknown_type", type: "__proto__" });
  // A tool call whose input is not an object, a ready without a secret, a negative sequence number.
  assert.deepEqual(parseServerMsg(JSON.stringify({ type: "tool_call", id: "a", name: "bash", input: "rm -rf /" })), { ok: false, problem: "bad_shape", type: "tool_call" });
  assert.deepEqual(parseServerMsg(JSON.stringify({ type: "ready", sessionId: "s", model: "m", resumed: false })), { ok: false, problem: "bad_shape", type: "ready" });
  assert.deepEqual(parseServerMsg(JSON.stringify({ type: "text_delta", text: "x", seq: -1 })), { ok: false, problem: "bad_shape", type: "text_delta" });
  assert.deepEqual(parseServerMsg(JSON.stringify({ type: "error", message: "x", fatal: "yes" })), { ok: false, problem: "bad_shape", type: "error" });
  // A server before protocol 2: no protocol in ready, an error frame without a code.
  assert.equal(parseServerMsg(JSON.stringify({ type: "ready", sessionId: "s", model: "m", secret: "x", resumed: false, nativeAuto: false })).ok, true);
  assert.equal(parseServerMsg(JSON.stringify({ type: "error", message: "The agent could not complete this turn." })).ok, true);
});

test("every error code has Chinese text, an unknown one falls back to the server's message, and versions are compared", () => {
  const codes = ["unauthorized", "invalid_hello", "hello_timeout", "session_unauthorized", "workspace_mismatch", "invalid_cursor", "version_mismatch",
    "session_limit", "fork_failed", "message_too_large", "auth_failed", "rate_limited", "overloaded", "turn_failed", "images_refused", "agent_failed"] as const;
  for (const code of codes) {
    const text = errorFrameText({ type: "error", code, message: "English text" });
    assert.match(text, /[一-鿿]/, code);
    assert.ok(!text.includes("English text"), code);
  }
  assert.match(errorFrameText({ type: "error", code: "version_mismatch", upgrade: "client", protocol: 3, minProtocol: 3, message: "" }), /升级 heyClaude 客户端/);
  assert.match(errorFrameText({ type: "error", code: "version_mismatch", upgrade: "server", message: "" }), /服务器版本过旧/);
  assert.match(errorFrameText({ type: "error", code: "session_limit", limit: 4, message: "" }), /4 个/);
  assert.match(errorFrameText({ type: "error", code: "rate_limited", status: 429, message: "" }), /HTTP 429/);
  assert.equal(errorFrameText({ type: "error", message: "old server text" }), "old server text");
  assert.equal(errorFrameText({ type: "error", code: "brand_new" as never, message: "new text" }), "new text");
  assert.equal(errorFrameText({ type: "error", code: "brand_new" as never, fatal: true, message: "new text" }), "服务器拒绝了连接：new text");
  assert.equal(serverProtocolProblem(undefined), undefined, "a server before protocol 2 is still served");
  assert.equal(serverProtocolProblem(PROTOCOL_VERSION), undefined);
  assert.equal(serverProtocolProblem(PROTOCOL_VERSION + 5), undefined, "a newer server decides itself whether it serves this client");
  assert.match(serverProtocolProblem(1, 2)!, /服务器版本过旧（协议 1）/);
  assert.match(serverProtocolProblem("2")!, /协议版本无效/);
  assert.match(legacyRefusalText(false), /token/);
  assert.match(legacyRefusalText(true), /会话恢复凭据/);
  // What a failed turn is attributed to: Claude Code's fixed error type first, then the HTTP status.
  assert.equal(turnFailureCode("authentication_failed", undefined), "auth_failed");
  assert.equal(turnFailureCode("oauth_org_not_allowed", undefined), "auth_failed");
  assert.equal(turnFailureCode(undefined, 403), "auth_failed");
  assert.equal(turnFailureCode("rate_limit", undefined), "rate_limited");
  assert.equal(turnFailureCode(undefined, 429), "rate_limited");
  assert.equal(turnFailureCode("overloaded", undefined), "overloaded");
  assert.equal(turnFailureCode("server_error", 529), "overloaded");
  assert.equal(turnFailureCode("server_error", 500), "turn_failed");
  assert.equal(turnFailureCode("billing_error", 400), "turn_failed");
  assert.equal(turnFailureCode(undefined, undefined), "turn_failed");
});

async function harness(root: string, extraEnv: NodeJS.ProcessEnv, marker: string) {
  const children: ChildProcess[] = [];
  const sockets: WebSocket[] = [];
  const start = async (args: string[], env: NodeJS.ProcessEnv, ready: RegExp) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    return await new Promise<RegExpExecArray>((resolve, reject) => {
      let output = "", stderr = "";
      const timer = setTimeout(() => reject(new Error(`Process did not start: ${stderr}`)), 15_000);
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
  const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
  // The model API: the mock, except for models named after the failure they stand for. The error bodies carry a
  // marker that must never reach a client's error frame or the event log.
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url?.startsWith("/v1/messages") && !req.url.includes("count_tokens")) {
        const model = String(JSON.parse(body.toString()).model);
        const failure = ({ "fail-401": [401, "authentication_error"], "fail-429": [429, "rate_limit_error"], "fail-529": [529, "overloaded_error"] } as Record<string, [number, string]>)[model];
        if (failure) {
          res.writeHead(failure[0], { "content-type": "application/json", "x-should-retry": "false", "retry-after": "0" });
          res.end(JSON.stringify({ type: "error", error: { type: failure[1], message: `upstream detail ${marker}` } }));
          return;
        }
      }
      const forward = http.request({ hostname: "127.0.0.1", port: Number(mock[1]), path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${mock[1]}` } },
        (reply) => { res.writeHead(reply.statusCode ?? 500, reply.headers); reply.pipe(res); });
      forward.on("error", () => { res.writeHead(502); res.end(); });
      forward.end(body);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reservation = net.createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const token = `token-${marker}`;
  const logFile = path.join(root, "logs", "events.log");
  await start(["--import", "tsx", "src/server/server.ts"], { PORT: String(port), HEYCLAUDE_TOKEN: token, HEYCLAUDE_EVENT_LOG: logFile,
    HEYCLAUDE_DATA_DIR: path.join(root, "sessions"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`, ...extraEnv }, /heyClaude server on/);
  const connect = async (msg: ClientMsg | string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(socket);
    const messages: ServerMsg[] = [];
    const closed = once(socket, "close") as Promise<[number, Buffer]>;
    socket.on("error", () => {});
    socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    if (typeof msg === "string") socket.send(msg); else send(socket, msg);
    const wait = async (predicate: () => boolean, what = "run", ms = 30_000) => {
      for (let i = 0; i < ms / 10 && !predicate(); i++) await sleep(10);
      assert.ok(predicate(), `${what} did not settle (${messages.map((m) => m.type).join(", ")})`);
    };
    return { socket, messages, closed, wait };
  };
  const cleanup = async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    }
  };
  return { token, logFile, connect, cleanup };
}

test("refusals come as a coded error frame before the close code, and old clients without a protocol are still served", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-protocol-"));
  const marker = randomBytes(6).toString("hex");
  const server = await harness(root, {}, marker);
  const apiKey = `sk-ant-${marker}-key`;
  try {
    const workspace = { root, platform: process.platform, shell: "/bin/sh" };
    const hello = (extra: Partial<Extract<ClientMsg, { type: "hello" }>> = {}): ClientMsg => ({ type: "hello", token: server.token, apiKey, model: "claude-sonnet-4-6", workspace, ...extra });
    const refusal = async (msg: ClientMsg | string) => {
      const client = await server.connect(msg);
      const [code] = await client.closed;
      assert.equal(client.messages.length, 1, JSON.stringify(client.messages));
      const frame = client.messages[0] as ErrorFrame;
      assert.equal(frame.type, "error");
      assert.equal(frame.fatal, true);
      return { code, frame };
    };
    // Wrong token: unauthorized / 4001, without the token it was given or the right one.
    const wrongToken = await refusal(hello({ token: `wrong-${marker}` }));
    assert.equal(wrongToken.code, 4001); assert.equal(wrongToken.frame.code, "unauthorized");
    assert.ok(!JSON.stringify(wrongToken.frame).includes(marker));
    assert.deepEqual(Object.keys(wrongToken.frame).sort(), ["code", "fatal", "message", "type"]);
    // Not a hello, a hello with a malformed protocol, a hello without a workspace.
    assert.equal((await refusal(JSON.stringify({ type: "user_message", text: "hi" }))).frame.code, "invalid_hello");
    assert.equal((await refusal(hello({ protocol: "2" as never }))).frame.code, "invalid_hello");
    assert.equal((await refusal({ ...hello(), workspace: undefined } as never)).frame.code, "invalid_hello");

    // An old client (no protocol, no capabilities) is served as protocol 1; ready tells it the server's version.
    const old = await server.connect(hello());
    await old.wait(() => old.messages.some((m) => m.type === "ready"), "old client ready");
    const ready = old.messages.find((m): m is Ready => m.type === "ready")!;
    assert.equal(ready.protocol, PROTOCOL_VERSION);
    send(old.socket, { type: "user_message", text: "SCENARIO_SIDEBAR" });
    await old.wait(() => old.messages.some((m) => m.type === "turn_end"), "old client turn");
    assert.ok(!old.messages.some((m) => m.type === "error"));

    // Resume credentials: a wrong secret and the right secret from another folder are told apart, the cursor is checked.
    const wrongSecret = await refusal(hello({ protocol: PROTOCOL_VERSION, resume: { sessionId: ready.sessionId, secret: `wrong-${marker}`, lastSeq: 0 } }));
    assert.equal(wrongSecret.code, 4001); assert.equal(wrongSecret.frame.code, "session_unauthorized");
    const otherFolder = await refusal(hello({ protocol: PROTOCOL_VERSION, workspace: { ...workspace, root: path.join(root, "elsewhere") },
      resume: { sessionId: ready.sessionId, secret: ready.secret, lastSeq: 0 } }));
    assert.equal(otherFolder.frame.code, "workspace_mismatch");
    assert.ok(!JSON.stringify(otherFolder.frame).includes(ready.secret) && !JSON.stringify(otherFolder.frame).includes(root));
    assert.equal((await refusal(hello({ protocol: PROTOCOL_VERSION, resume: { sessionId: ready.sessionId, secret: ready.secret, lastSeq: -1 } }))).frame.code, "invalid_cursor");
    const forkMissing = await refusal(hello({ protocol: PROTOCOL_VERSION, fork: { sessionId: ready.sessionId, secret: ready.secret, beforeMessageId: "00000000-0000-4000-8000-000000000000" } }));
    assert.equal(forkMissing.code, 4006); assert.equal(forkMissing.frame.code, "fork_failed"); assert.equal(forkMissing.frame.reason, "fork point not found");

    // A turn the model API refuses: the code says which kind of failure; the upstream text never comes along.
    const failing = await server.connect(hello({ protocol: PROTOCOL_VERSION, model: "fail-401" }));
    await failing.wait(() => failing.messages.some((m) => m.type === "ready"), "ready");
    send(failing.socket, { type: "user_message", text: `secret question ${marker}` });
    // The turn ends first (as before protocol 2), then the frame that says why.
    await failing.wait(() => failing.messages.some((m) => m.type === "turn_end") && failing.messages.some((m) => m.type === "error"), "failed turn", 60_000);
    const turnError = failing.messages.find((m): m is ErrorFrame => m.type === "error");
    assert.equal(turnError?.code, "auth_failed", JSON.stringify(failing.messages.filter((m) => m.type !== "text_delta")));
    assert.equal(turnError?.fatal, undefined);
    assert.ok(!JSON.stringify(turnError).includes(marker));

    const log = await readFile(server.logFile, "utf8");
    assert.ok(!log.includes(marker), "the event log never holds the token, the key, the secret, the upstream text or the message");
    assert.ok(!log.includes(ready.secret));
    const entries = log.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const reason of ["invalid_hello", "workspace_mismatch", "invalid_cursor", "fork_point_not_found"]) {
      assert.ok(entries.some((e) => e.event === "connection_rejected" && e.reason === reason), reason);
    }
    assert.ok(entries.some((e) => e.event === "session_started" && e.protocol === 1), "the old client's protocol is logged as 1");
    assert.ok(entries.some((e) => e.event === "turn_end" && e.reason === "auth_failed"));
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("rate limits and overload are reported as such", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-protocol-"));
  const marker = randomBytes(6).toString("hex");
  const server = await harness(root, {}, marker);
  try {
    for (const [model, code] of [["fail-429", "rate_limited"], ["fail-529", "overloaded"]] as const) {
      const started = Date.now();
      const client = await server.connect({ type: "hello", token: server.token, apiKey: "test-placeholder", model, protocol: PROTOCOL_VERSION,
        workspace: { root, platform: process.platform, shell: "/bin/sh" } });
      await client.wait(() => client.messages.some((m) => m.type === "ready"), "ready");
      send(client.socket, { type: "user_message", text: "hello" });
      await client.wait(() => client.messages.some((m) => m.type === "turn_end") && client.messages.some((m) => m.type === "error"), model, 150_000);
      const frame = client.messages.find((m): m is ErrorFrame => m.type === "error");
      assert.equal(frame?.code, code, `${model} after ${Date.now() - started} ms: ${JSON.stringify(client.messages)}`);
      assert.ok(!JSON.stringify(frame).includes(marker));
    }
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a server can require a newer client protocol and says which side to upgrade", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-protocol-"));
  const marker = randomBytes(6).toString("hex");
  const server = await harness(root, { HEYCLAUDE_MIN_CLIENT_PROTOCOL: String(PROTOCOL_VERSION) }, marker);
  try {
    const hello = { type: "hello" as const, token: server.token, apiKey: "test-placeholder", model: "claude-sonnet-4-6", workspace: { root, platform: process.platform, shell: "/bin/sh" } };
    const old = await server.connect(hello);
    const [code] = await old.closed;
    assert.equal(code, 4001, "a client before protocol 2 stops reconnecting on 4001");
    assert.deepEqual(old.messages, [{ type: "error", code: "version_mismatch", fatal: true, upgrade: "client", protocol: PROTOCOL_VERSION, minProtocol: PROTOCOL_VERSION,
      message: "This server does not support the client's protocol version." }]);
    assert.match(errorFrameText(old.messages[0] as ErrorFrame), /客户端版本过旧.*请升级 heyClaude 客户端/s);
    const current = await server.connect({ ...hello, protocol: PROTOCOL_VERSION });
    await current.wait(() => current.messages.some((m) => m.type === "ready"), "current client");
    const log = await readFile(server.logFile, "utf8");
    assert.ok(log.split("\n").some((line) => line.includes('"reason":"version_mismatch"') && line.includes('"protocol":1')));
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
