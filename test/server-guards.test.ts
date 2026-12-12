import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { send, type ClientMsg, type ServerMsg } from "../src/protocol.js";
import { SERVER_EVENTS, type ServerEvent } from "../src/server/event-log.js";
import { secretEquals, authorized } from "../src/server/managed.js";
import { MAX_READ_IMAGE_BYTES, WEBSOCKET_MAX_PAYLOAD_BYTES } from "../src/limits.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Cancel = Extract<ServerMsg, { type: "cancel" }>;

// Issue #14: the WebSocket guards (size before the hello, Origin, constant-time token comparison) and the event log.
test("secret comparison and bearer check are constant-time helpers with the same answers", () => {
  assert.equal(secretEquals("abc", "abc"), true);
  assert.equal(secretEquals("abd", "abc"), false, "same length, different value");
  assert.equal(secretEquals("abcd", "abc"), false, "longer");
  assert.equal(secretEquals("ab", "abc"), false, "shorter");
  assert.equal(secretEquals(undefined, "abc"), false);
  assert.equal(secretEquals(42, "42"), false, "non-strings are never equal");
  assert.equal(authorized("Bearer tok", "tok"), true);
  assert.equal(authorized("Bearer tok ", "tok"), false);
  assert.equal(authorized(undefined, "tok"), false);
});

test("server and client refuse oversized WebSocket messages and Origin headers, and log only metadata", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-guards-"));
  const children: ChildProcess[] = [];
  const sockets: WebSocket[] = [];
  const marker = randomBytes(6).toString("hex");
  const token = `token-${marker}`, apiKey = `sk-ant-${marker}-key`;
  const logDir = path.join(root, "logs"), logFile = path.join(logDir, "server-events.log");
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
    await start(["--import", "tsx", "src/server/server.ts"], {
      PORT: String(port), HEYCLAUDE_TOKEN: token, HEYCLAUDE_EVENT_LOG: logFile,
      HEYCLAUDE_DATA_DIR: path.join(root, "sessions"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock[1]}`,
    }, /heyClaude server on/);
    const url = `ws://127.0.0.1:${port}`;
    const hello = (extra: Partial<Extract<ClientMsg, { type: "hello" }>> = {}): ClientMsg => ({ type: "hello", token, apiKey,
      model: "claude-sonnet-4-6", workspace: { root, platform: process.platform, shell: "/bin/sh" }, ...extra });
    const open = async (headers?: Record<string, string>) => {
      const socket = new WebSocket(url, { headers, maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES });
      sockets.push(socket);
      socket.on("error", () => {});
      await once(socket, "open");
      return socket;
    };
    const status = async (value: string) => fetch(`http://127.0.0.1:${port}/status`, { headers: { Authorization: `Bearer ${value}` } });
    assert.equal((await fetch(`http://127.0.0.1:${port}/netcheck`, { headers: { Authorization: `Bearer ${token}` } })).status, 404);

    // Origin: a browser page sends one; the desktop and terminal clients do not. Refused before any message.
    const browser = new WebSocket(url, { headers: { Origin: "http://evil.example" } });
    sockets.push(browser);
    const refusedStatus = await new Promise<number>((resolve) => {
      browser.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
      browser.on("open", () => resolve(200));
      browser.on("error", () => resolve(-1));
    });
    assert.equal(refusedStatus, 403);

    // Wrong token on the WebSocket and on HTTP: closed with 4001 / 401 and counted in /status without the value.
    const wrong = await open();
    send(wrong, hello({ token: `wrong-${marker}` }));
    const [wrongCode] = await once(wrong, "close");
    assert.equal(wrongCode, 4001);
    assert.equal((await status(`wrong-${marker}`)).status, 401);
    const authed = await status(token);
    assert.equal(authed.status, 200);
    const body = await authed.text();
    assert.equal(JSON.parse(body).authFailures, 2, "one WebSocket and one HTTP refusal");
    assert.ok(!body.includes(token) && !body.includes(marker), "/status never shows the token");

    // Before the hello: a 70 KiB message is refused without being parsed (it is not JSON, so a parse would be silent).
    const large = await open();
    large.send("x".repeat(70 * 1024));
    const [largeCode] = await once(large, "close");
    assert.equal(largeCode, 1009);

    // Above the WebSocket limit: ws refuses the frame itself. The server keeps serving afterwards.
    const huge = await open();
    huge.send(Buffer.alloc(WEBSOCKET_MAX_PAYLOAD_BYTES + 1024 * 1024, 0x61));
    const [hugeCode] = await Promise.race([once(huge, "close"), sleep(5000).then(() => [0])]);
    assert.equal(hugeCode, 1009);
    assert.equal((await status(token)).status, 200);

    // A legitimate session: the prompt, the tool output and the key all carry the marker, which must not reach the log.
    const messages: ServerMsg[] = [];
    const live = await open();
    live.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as ServerMsg));
    send(live, hello({ capabilities: { cancel: true } }));
    const waitFor = async (predicate: () => boolean, what: string) => {
      for (let n = 0; n < 2000 && !predicate(); n++) await sleep(10);
      assert.ok(predicate(), `${what}: ${messages.map((message) => message.type).join(", ")}`);
    };
    await waitFor(() => messages.some((message) => message.type === "ready"), "ready");
    const ready = messages.find((message): message is Extract<ServerMsg, { type: "ready" }> => message.type === "ready")!;
    send(live, { type: "user_message", text: `SCENARIO_RECONNECT prompt-${marker}` });
    await waitFor(() => messages.some((message) => message.type === "tool_call"), "tool call");
    const call = messages.find((message) => message.type === "tool_call")!;
    // The largest read_file image (MAX_READ_IMAGE_BYTES, 13.3 MiB of base64) must still fit the limit and reach the agent.
    const png = Buffer.alloc(MAX_READ_IMAGE_BYTES);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    send(live, { type: "tool_result", id: call.id, text: `output-${marker}`, content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }] });
    await waitFor(() => messages.some((message) => message.type === "turn_end"), "turn end after the image result");
    assert.equal(live.readyState, WebSocket.OPEN, "a legitimate image-sized message does not close the connection");
    assert.deepEqual(messages.filter((message): message is Cancel => message.type === "cancel"), []);
    send(live, { type: "close_session" });
    const [liveCode] = await once(live, "close");
    assert.equal(liveCode, 1000);

    // The log: metadata only, owner-only, every line a known event with known fields.
    const text = await readFile(logFile, "utf8");
    const entries = text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const events = entries.map((entry) => entry.event as ServerEvent);
    for (const event of events) assert.ok((SERVER_EVENTS as readonly string[]).includes(event), event);
    const allowedKeys = new Set(["time", "event", "session", "tool", "durationMs", "error", "stop", "reason", "status", "transport", "subtype", "turns", "resumed", "version", "errorName", "errorCode", "authFailures", "protocol"]);
    for (const entry of entries) for (const key of Object.keys(entry)) assert.ok(allowedKeys.has(key), `unexpected log field ${key}`);
    const find = (event: ServerEvent, match: Record<string, unknown> = {}) => entries.find((entry) => entry.event === event && Object.entries(match).every(([key, value]) => entry[key] === value));
    assert.equal(find("server_started")?.version !== undefined, true);
    assert.ok(find("connection_rejected", { reason: "origin", transport: "websocket" }), "Origin refusal is logged");
    assert.ok(find("connection_rejected", { reason: "message_too_large", transport: "websocket" }), "oversized pre-hello message is logged");
    assert.ok(find("auth_failed", { reason: "bad_token", transport: "websocket" }));
    assert.ok(find("auth_failed", { reason: "bad_token", transport: "http" }));
    const sessionPrefix = ready.sessionId.slice(0, 8);
    assert.ok(find("session_started", { session: sessionPrefix, resumed: "new" }));
    const tool = find("tool_call", { session: sessionPrefix, tool: "read_file", error: false });
    assert.ok(tool && typeof tool.durationMs === "number", "tool call logged with its duration");
    assert.ok(find("turn_end", { session: sessionPrefix, subtype: "success" }));
    assert.ok(find("session_ended", { session: sessionPrefix, stop: "user_closed" }));
    for (const leaked of [marker, "sk-ant", "token-", "output-", "prompt-"]) assert.ok(!text.includes(leaked), `log must not contain ${leaked}`);
    assert.equal((await stat(logFile)).mode & 0o777, 0o600);
    assert.equal((await stat(logDir)).mode & 0o777, 0o700);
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

test("clients accept server messages up to the shared limit and refuse larger frames", { timeout: 30_000 }, async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const port = (wss.address() as net.AddressInfo).port;
  wss.on("connection", (conn, request) => {
    if (request.url === "/big") conn.send(Buffer.alloc(WEBSOCKET_MAX_PAYLOAD_BYTES + 1, 0x61));
    else conn.send(Buffer.alloc(1024 * 1024, 0x62));
  });
  try {
    const ok = new WebSocket(`ws://127.0.0.1:${port}/ok`, { maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES });
    const [data] = await once(ok, "message");
    assert.equal((data as Buffer).length, 1024 * 1024);
    ok.close();
    const big = new WebSocket(`ws://127.0.0.1:${port}/big`, { maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES });
    // The client reports the oversized frame as an error, then closes. events.once would reject on that error, so wait for close only.
    let refused = "";
    big.on("error", (error) => { refused = error.message; });
    // ws closes locally after the error (code 1006: no close frame came from the peer); what matters is that it closed.
    const code = await Promise.race([new Promise<number>((resolve) => big.on("close", (value) => resolve(value))), sleep(10_000).then(() => -1)]);
    assert.ok(code === 1006 || code === 1009, `closed with ${code}`);
    assert.match(refused, /Max payload size exceeded/);
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
