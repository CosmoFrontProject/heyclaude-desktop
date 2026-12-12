import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, SESSION_LIMIT_CLOSE_CODE, type ClientMsg, type ServerMsg } from "../src/protocol.js";

// Issue #16, items 2 and 3: the CLI is let exit by itself so it can report lost transcript lines, and the server
// refuses new sessions past its limit without touching the ones already running.
type Ready = Extract<ServerMsg, { type: "ready" }>;
type Warning = Extract<ServerMsg, { type: "transcript_warning" }>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function harness(root: string, extraEnv: NodeJS.ProcessEnv = {}) {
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
  const reservation = net.createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const token = "test-placeholder";
  const logFile = path.join(root, "logs", "events.log");
  await start(["--import", "tsx", "src/server/server.ts"], { PORT: String(port), HEYCLAUDE_TOKEN: token, HEYCLAUDE_EVENT_LOG: logFile,
    HEYCLAUDE_DATA_DIR: path.join(root, "sessions"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock[1]}`, ...extraEnv }, /heyClaude server on/);
  const hello: Extract<ClientMsg, { type: "hello" }> = { type: "hello", token, apiKey: "test-placeholder", model: "claude-sonnet-4-6",
    workspace: { root, platform: process.platform, shell: "/bin/sh" }, capabilities: { cancel: true, transcriptWarnings: true } };
  const connect = async (msg: ClientMsg = hello) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(socket);
    const messages: ServerMsg[] = [];
    const closed = once(socket, "close") as Promise<[number, Buffer]>;
    socket.on("error", () => {});
    socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    send(socket, msg);
    const wait = async (predicate: () => boolean, what = "run") => {
      for (let i = 0; i < 2000 && !predicate(); i++) await sleep(10);
      assert.ok(predicate(), `${what} did not settle (${messages.map((m) => m.type).join(", ")})`);
    };
    const ready = async () => {
      await wait(() => messages.some((m) => m.type === "ready"), "ready");
      return messages.find((m) => m.type === "ready") as Ready;
    };
    const turn = async (text: string) => {
      const seen = messages.length;
      send(socket, { type: "user_message", text });
      await wait(() => messages.slice(seen).some((m) => m.type === "turn_end"), text);
    };
    return { socket, messages, closed, wait, ready, turn };
  };
  const status = async () => (await (await fetch(`http://127.0.0.1:${port}/status`, { headers: { Authorization: `Bearer ${token}` } })).json()) as
    { sessions: number; maxSessions: number };
  const cleanup = async () => {
    for (const socket of sockets) socket.terminate();
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    }
  };
  return { connect, status, cleanup, logFile, hello };
}

/**
 * A path whose writes fail with ENOSPC: /dev/full on Linux; on macOS a file on a small disk image filled up first.
 * The native transcript is replaced by a link to it, so the CLI's next lines are lost the way a full disk loses them.
 */
function fullDiskTarget(root: string): { target: string; release(): void } | undefined {
  if (process.platform === "linux" && existsSync("/dev/full")) return { target: "/dev/full", release() {} };
  if (process.platform !== "darwin") return undefined;
  const image = path.join(root, "full.dmg"), mount = path.join(root, "full");
  try {
    execFileSync("hdiutil", ["create", "-size", "2m", "-fs", "HFS+", "-layout", "NONE", "-volname", "HCFULL", image], { stdio: "ignore" });
    execFileSync("hdiutil", ["attach", image, "-nobrowse", "-noverify", "-mountpoint", mount], { stdio: "ignore" });
  } catch { return undefined; }
  // Fill to the last byte: a few small lines still fit in what larger chunks leave over.
  for (const size of [64 * 1024, 4096, 512, 1]) {
    const chunk = Buffer.alloc(size);
    try { for (let i = 0; i < 10_000; i++) writeFileSync(path.join(mount, "fill"), chunk, { flag: "a" }); } catch { /* full at this size */ }
  }
  return { target: path.join(mount, "lost.jsonl"), release() {
    try { execFileSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" }); } catch { /* already gone */ }
  } };
}

test("closing a session lets the CLI exit by itself, and lost transcript lines reach the client now and on resume", { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-lost-"));
  const full = fullDiskTarget(root);
  if (!full) { t.skip("no way to make writes fail with ENOSPC on this platform"); await rm(root, { recursive: true, force: true }); return; }
  const server = await harness(root);
  try {
    const first = await server.connect();
    const ready = await first.ready();
    await first.turn("SCENARIO_SIDEBAR");
    const projects = path.join(root, "sessions", ready.sessionId, ".claude", "projects");
    const transcript = readdirSync(projects).map((dir) => path.join(projects, dir, `${ready.sessionId}.jsonl`)).find(existsSync);
    assert.ok(transcript, "the first turn wrote a native transcript");
    const kept = readFileSync(transcript);
    rmSync(transcript);
    symlinkSync(full.target, transcript);
    await first.turn("SCENARIO_SIDEBAR");
    assert.equal(first.messages.some((m) => m.type === "transcript_warning"), false, "the CLI reports lost lines only as it exits");

    const closing = Date.now();
    send(first.socket, { type: "close_session" });
    const [code] = await first.closed;
    const closeMs = Date.now() - closing;
    assert.equal(code, 1000);
    const warning = first.messages.find((m): m is Warning => m.type === "transcript_warning");
    assert.ok(warning, `the client that closed the session is told (${first.messages.map((m) => m.type).join(", ")})`);
    assert.equal(warning.errorCode, "ENOSPC");
    assert.equal(warning.reason, "writes_lost");
    assert.ok(warning.seq! > Math.max(...first.messages.filter((m) => m !== warning).map((m) => m.seq ?? 0)));
    assert.ok(closeMs < 5000, `closing took ${closeMs} ms`);
    console.log(`close_session to socket close: ${closeMs} ms`);

    // Room again: the transcript holds the first turn only. Its next continuation is told once; a later one is not.
    unlinkSync(transcript);
    writeFileSync(transcript, kept);
    const resumed = await server.connect({ ...server.hello, resumeTranscript: { sessionId: ready.sessionId, secret: ready.secret } });
    assert.equal((await resumed.ready()).resumed, "transcript");
    await resumed.wait(() => resumed.messages.some((m) => m.type === "transcript_warning"), "warning on resume");
    assert.equal((resumed.messages.find((m) => m.type === "transcript_warning") as Warning).errorCode, "ENOSPC");
    send(resumed.socket, { type: "close_session" }); await resumed.closed;
    const again = await server.connect({ ...server.hello, resumeTranscript: { sessionId: ready.sessionId, secret: ready.secret } });
    await again.ready();
    await sleep(300);
    assert.equal(again.messages.some((m) => m.type === "transcript_warning"), false);
    send(again.socket, { type: "close_session" }); await again.closed;

    const log = await readFile(server.logFile, "utf8");
    const lost = log.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.event === "transcript_writes_lost");
    assert.equal(lost.length, 1);
    assert.equal(lost[0].errorCode, "ENOSPC");
    assert.equal(lost[0].transcript, true);
    assert.ok(!log.includes("test-placeholder") && !log.includes("SCENARIO_"), "the event log holds no credentials or message text");
  } finally {
    await server.cleanup();
    full.release();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("past the session limit new sessions are refused with a clear code, and running sessions are not affected", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-limit-"));
  const server = await harness(root, { HEYCLAUDE_MAX_SESSIONS: "2" });
  try {
    assert.equal((await server.status()).maxSessions, 2);
    const a = await server.connect(), b = await server.connect();
    const readyA = await a.ready();
    await b.ready();

    const refused = await server.connect();
    const [code, reason] = await refused.closed;
    assert.equal(code, SESSION_LIMIT_CLOSE_CODE);
    assert.equal(reason.toString(), "session limit 2");
    // Issue #22: only the error frame that says why, before the close code older clients go by.
    assert.deepEqual(refused.messages, [{ type: "error", code: "session_limit", fatal: true, limit: 2, message: "The server already runs as many sessions as it allows." }],
      "nothing is started for a refused session");
    assert.equal((await server.status()).sessions, 2);

    // Running sessions keep working, reattach and can be continued in place at the limit.
    await a.turn("SCENARIO_SIDEBAR");
    await b.turn("SCENARIO_SIDEBAR");
    a.socket.terminate(); await a.closed;
    const reattached = await server.connect({ ...server.hello, resume: { sessionId: readyA.sessionId, secret: readyA.secret, lastSeq: Math.max(...a.messages.map((m) => m.seq ?? 0)) } });
    assert.equal((await reattached.ready()).resumed, "live");
    const replaced = await server.connect({ ...server.hello, resumeTranscript: { sessionId: readyA.sessionId, secret: readyA.secret } });
    assert.equal((await replaced.ready()).resumed, "transcript");
    assert.equal((await reattached.closed)[0], 4002);
    await replaced.turn("SCENARIO_SIDEBAR");

    // Closing one frees its place.
    send(b.socket, { type: "close_session" }); await b.closed;
    const after = await server.connect();
    await after.ready();
    assert.equal((await server.status()).sessions, 2);
    const log = await readFile(server.logFile, "utf8");
    assert.equal(log.split("\n").filter((line) => line.includes('"reason":"session_limit"')).length, 1);
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("low memory refuses a new CLI, fork and offline transcript but allows live replay", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-memory-"));
  const counter = path.join(root, "memory-current");
  writeFileSync(counter, "0");
  const server = await harness(root, { NODE_OPTIONS: "--import=./test/fixtures/memory-counters.mjs" });
  try {
    const first = await server.connect();
    const ready = await first.ready();
    const credentials = { sessionId: ready.sessionId, secret: ready.secret };
    await first.turn("SCENARIO_SIDEBAR");
    const lastSeq = Math.max(...first.messages.map(m => m.seq ?? 0));
    const MiB = 1024 ** 2;
    writeFileSync(counter, String(2047 * MiB));
    const expectLow = async (extra: Partial<typeof server.hello>, rss: number) => {
      const refused = await server.connect({ ...server.hello, ...extra });
      assert.equal((await refused.closed)[0], SESSION_LIMIT_CLOSE_CODE);
      assert.deepEqual(refused.messages, [{ type: "error", code: "memory_low", fatal: true,
        message: "The server has insufficient memory for another session.",
        memory: { available: MiB, needed: (rss + 256) * MiB, limit: 2048 * MiB } }]);
    };
    await expectLow({}, 200);
    await expectLow({ fork: credentials }, 200);
    first.socket.terminate(); await first.closed;
    const live = await server.connect({ ...server.hello, resume: { ...credentials, lastSeq } });
    assert.equal((await live.ready()).resumed, "live");
    const other = await server.connect({ ...server.hello, resumeTranscript: { ...credentials, onlyIfOffline: true } });
    await other.closed;
    assert.equal(other.messages[0].type === "error" && other.messages[0].code, "session_active");
    await live.turn("SCENARIO_SIDEBAR");
    send(live.socket, { type: "close_session" }); await live.closed;
    await expectLow({ resumeTranscript: credentials }, 400);
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("issue #66: an unwritable data directory refuses the one connection with a code, and the server and other sessions go on", { timeout: 120_000, skip: process.getuid?.() === 0 ? "root ignores permissions" : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-readonly-"));
  const sessionsDir = path.join(root, "sessions");
  const setWritable = (writable: boolean) => {
    for (const dir of [sessionsDir, ...readdirSync(sessionsDir).map((name) => path.join(sessionsDir, name))]) {
      try { chmodSync(dir, writable ? 0o700 : 0o500); } catch { /* not a directory */ }
    }
  };
  const server = await harness(root);
  try {
    const a = await server.connect();
    await a.ready();
    await a.turn("SCENARIO_SIDEBAR");
    const b = await server.connect();
    const readyB = await b.ready();
    await b.turn("SCENARIO_SIDEBAR");
    send(b.socket, { type: "close_session" }); await b.closed;

    setWritable(false);
    const expectRefused = async (attempt: Awaited<ReturnType<typeof server.connect>>, what: string) => {
      const [code] = await attempt.closed;
      assert.equal(code, 1011, `${what}: ${JSON.stringify(attempt.messages)}`);
      const error = attempt.messages.find((m) => m.type === "error") as Extract<ServerMsg, { type: "error" }> | undefined;
      assert.equal(error?.code, "server_error", what);
      assert.equal(error?.fatal, true, what);
      assert.match(String(error?.errorCode), /^(EACCES|EPERM)$/, what);
    };
    await expectRefused(await server.connect(), "new session");
    await expectRefused(await server.connect({ ...server.hello, resumeTranscript: { sessionId: readyB.sessionId, secret: readyB.secret } }), "transcript resume");
    const resync = await server.connect({ ...server.hello, resume: { sessionId: readyB.sessionId, secret: readyB.secret, lastSeq: 1 } });
    assert.equal((await resync.closed)[0], 4004, "a resync without a reservable number is still sent");
    const sent = resync.messages.find((m) => m.type === "resync")!;
    assert.equal(sent.seq, undefined);

    // The server is still up, and the session that was already running still finishes its turns.
    assert.equal((await server.status()).sessions, 1);
    assert.equal(a.socket.readyState, WebSocket.OPEN);
    await a.turn("SCENARIO_SIDEBAR");

    setWritable(true);
    const after = await server.connect();
    await after.ready();
    const log = await readFile(server.logFile, "utf8");
    assert.ok(/"event":"(connection_failed|session_failed)"[^\n]*"errorCode":"(EACCES|EPERM)"/.test(log), "the failure is logged with its code");
  } finally {
    try { setWritable(true); } catch { /* already removed */ }
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("issue #65: resending a message the transcript already holds ends the turn instead of leaving the session busy", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-resend-"));
  const server = await harness(root);
  try {
    const hello = { ...server.hello, capabilities: { ...server.hello.capabilities, userMessageStatus: true } };
    const first = await server.connect(hello);
    const ready = await first.ready();
    const id = randomUUID();
    send(first.socket, { type: "user_message", id, text: "SCENARIO_SIDEBAR" });
    await first.wait(() => first.messages.some((m) => m.type === "turn_end"), "first turn");
    send(first.socket, { type: "close_session" });
    await first.closed;

    const again = await server.connect({ ...hello, resumeTranscript: { sessionId: ready.sessionId, secret: ready.secret, onlyIfOffline: true } });
    const resumed = await again.ready();
    const seen = again.messages.length;
    send(again.socket, { type: "user_message", id, text: "SCENARIO_SIDEBAR" }); // the same ID: the client could not confirm it
    await again.wait(() => again.messages.slice(seen).some((m) => m.type === "turn_end"), "the resend's turn end");
    const statuses = again.messages.slice(seen).filter((m) => m.type === "user_message_status").map((m) => (m as { state: string }).state);
    assert.equal(statuses.at(-1), "delivered", `the message reaches a final state: ${JSON.stringify(again.messages.slice(seen).map((m) => m.type === "user_message_status" ? `status:${(m as { state: string }).state}` : m.type))}`);
    assert.equal(again.messages.slice(seen).some((m) => m.type === "text_delta"), false, "it does not run a second time");

    // The session is usable: a new message has a turn end, and a reconnect does not report it busy.
    await again.turn("SCENARIO_SIDEBAR");
    again.socket.terminate(); await again.closed;
    const cursor = Math.max(...again.messages.map((m) => m.seq ?? 0));
    const live = await server.connect({ ...hello, resume: { sessionId: resumed.sessionId, secret: resumed.secret, lastSeq: cursor } });
    assert.equal((await live.ready()).busy, false);
    await live.turn("SCENARIO_SIDEBAR");
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("issue #65: after /clear, a transcript resume continues the cleared conversation, not the one before it", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-clear-"));
  const server = await harness(root);
  try {
    const first = await server.connect();
    const ready = await first.ready();
    await first.turn("CTX_BEFORE");
    const seenClear = first.messages.length;
    send(first.socket, { type: "user_message", text: "/clear" });
    await first.wait(() => first.messages.slice(seenClear).some((m) => m.type === "turn_end"), "/clear");
    await first.turn("CTX_AFTER SCENARIO_CONTEXT_PROBE");
    const probe = (messages: ServerMsg[]) => messages.filter((m) => m.type === "text_delta").map((m) => (m as { text: string }).text).join("").match(/上下文标记：([^\n]*)/g)?.at(-1);
    assert.match(probe(first.messages) ?? "", /CTX_AFTER/);
    assert.doesNotMatch(probe(first.messages) ?? "", /CTX_BEFORE/, "the CLI itself cleared the context");
    send(first.socket, { type: "close_session" });
    await first.closed;

    const state = JSON.parse(readFileSync(path.join(root, "sessions", ready.sessionId, "state.json"), "utf8")) as { native?: string };
    assert.ok(state.native && state.native !== ready.sessionId, "the record follows the native session /clear started");

    const again = await server.connect({ ...server.hello, resumeTranscript: { sessionId: ready.sessionId, secret: ready.secret } });
    await again.ready();
    await again.turn("CTX_RESUME SCENARIO_CONTEXT_PROBE");
    const markers = probe(again.messages) ?? "";
    assert.match(markers, /CTX_AFTER/, "what was said after /clear is still known");
    assert.match(markers, /CTX_RESUME/);
    assert.doesNotMatch(markers, /CTX_BEFORE/, "what /clear removed does not come back");
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("issue #62: a dropped session in its grace period is continued from the transcript by the same installation, never taken from another", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-offline-"));
  // Short grace periods: before the fix the session stayed locked until the busy one (12 s here, 2 hours by default) ran out.
  const server = await harness(root, { HEYCLAUDE_GRACE_SECONDS: "2", HEYCLAUDE_BUSY_GRACE_SECONDS: "12" });
  const installId = randomUUID();
  const hello = { ...server.hello, installId };
  try {
    // 1. The client crashes in the middle of a turn (a tool call is waiting for it): no close_session.
    const first = await server.connect(hello);
    const ready = await first.ready();
    const credentials = { sessionId: ready.sessionId, secret: ready.secret };
    send(first.socket, { type: "user_message", text: "SCENARIO_RECONNECT" });
    await first.wait(() => first.messages.some((m) => m.type === "tool_call"), "tool_call");
    first.socket.terminate();
    await first.closed;
    await sleep(300);
    assert.equal((await server.status()).sessions, 1, "still in its grace period");

    // Another installation (or a client that sends none) is still refused: the first client might come back.
    for (const other of [{ ...server.hello, installId: randomUUID() }, server.hello]) {
      const refused = await server.connect({ ...other, resumeTranscript: { ...credentials, onlyIfOffline: true } });
      await refused.closed;
      assert.equal(refused.messages[0].type === "error" && refused.messages[0].code, "session_active");
    }

    // The restarted client continues from the transcript at once; the old CLI is ended.
    const again = await server.connect({ ...hello, resumeTranscript: { ...credentials, onlyIfOffline: true } });
    const resumed = await again.ready();
    assert.equal(resumed.resumed, "transcript");
    assert.equal(resumed.interruptedTurn, true, "the replaced CLI was in the middle of a turn");
    assert.equal((await server.status()).sessions, 1);
    const log = await readFile(server.logFile, "utf8");
    assert.match(log, /"event":"session_ended"[^\n]*"stop":"resumed_elsewhere"/, "the old CLI was stopped");
    await again.turn("SCENARIO_SIDEBAR");

    // 2. While a connection uses it, even the same installation is refused (another window, or a stale disk record).
    const attached = await server.connect({ ...hello, resumeTranscript: { ...credentials, onlyIfOffline: true } });
    await attached.closed;
    assert.equal(attached.messages[0].type === "error" && attached.messages[0].code, "session_active");
    assert.equal(again.socket.readyState, WebSocket.OPEN, "the session in use is untouched");
    send(again.socket, { type: "close_session" });
    await again.closed;

    // 3. The issue's comment: the user moves on while a transcript resume is in flight (hello sent, no ready yet).
    const cancelled = await server.connect({ ...hello, resumeTranscript: { ...credentials, onlyIfOffline: true } });
    cancelled.socket.terminate();
    await cancelled.closed;
    let retried: Ready | undefined;
    for (let attempt = 0; attempt < 4 && !retried; attempt++) {
      await sleep(attempt ? 1000 : 300);
      const next = await server.connect({ ...hello, resumeTranscript: { ...credentials, onlyIfOffline: true } });
      await next.wait(() => next.messages.some((m) => m.type === "ready" || m.type === "error"), "ready or refusal");
      if (next.messages.some((m) => m.type === "ready")) retried = await next.ready();
    }
    assert.equal(retried?.resumed, "transcript", "continued within the grace period");
    assert.equal(retried?.interruptedTurn, undefined, "nothing was running");
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("issue #72: a message the user's stop cancels before any turn starts still ends the turn", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-stopcancel-"));
  const server = await harness(root);
  try {
    const hello = { ...server.hello, capabilities: { ...server.hello.capabilities, userMessageStatus: true } };
    const first = await server.connect(hello);
    const ready = await first.ready();
    await first.turn("SCENARIO_SIDEBAR"); // the CLI is up and has declared its capabilities
    for (let round = 0; round < 3; round++) {
      const seen = first.messages.length;
      const id = randomUUID();
      // The message and the stop arrive together, before the message reaches Claude Code.
      send(first.socket, { type: "user_message", id, text: "SCENARIO_SIDEBAR" });
      send(first.socket, { type: "interrupt" });
      await first.wait(() => first.messages.slice(seen).some((m) => m.type === "turn_end"), `round ${round}: the stopped message's turn end`);
      const states = first.messages.slice(seen).filter((m) => m.type === "user_message_status" && m.id === id).map((m) => (m as { state: string }).state);
      assert.ok(states.at(-1) === "cancelled" || states.at(-1) === "delivered", `a final state: ${states.join(",")}`);
      await sleep(200);
    }
    // A message the server refuses whole (its images failed the check) also ends the turn the client waits for.
    const seenImage = first.messages.length;
    send(first.socket, { type: "user_message", id: randomUUID(), text: "看图", content: [{ type: "image", mimeType: "image/png", data: "bm90IGEgcG5n" }] });
    await first.wait(() => first.messages.slice(seenImage).some((m) => m.type === "turn_end"), "the refused message's turn end");
    first.socket.terminate(); await first.closed;
    const cursor = Math.max(...first.messages.map((m) => m.seq ?? 0));
    const live = await server.connect({ ...hello, resume: { sessionId: ready.sessionId, secret: ready.secret, lastSeq: cursor } });
    assert.equal((await live.ready()).busy, false, "the server is not left busy");
    await live.turn("SCENARIO_SIDEBAR");
  } finally {
    await server.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
