import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { TranscriptStore } from "../src/server/session-state.js";
import { send, type ClientMsg, type ServerMsg } from "../src/protocol.js";

type Ready = Extract<ServerMsg, { type: "ready" }>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("real SDK survives detach, replays once, protects secrets and resumes its kept native history", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-resume-"));
  const children: ChildProcess[] = [];
  const sockets: WebSocket[] = [];
  const start = async (args: string[], env: NodeJS.ProcessEnv, ready: RegExp) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const match = await new Promise<RegExpExecArray>((resolve, reject) => {
      let output = "", stderr = "";
      const timer = setTimeout(() => reject(new Error(`Mock process did not start: ${stderr}`)), 10_000);
      child.stderr!.on("data", (data) => { stderr += data.toString(); });
      child.stdout!.on("data", (data) => {
        output += data.toString();
        const match = ready.exec(output);
        if (match) { clearTimeout(timer); resolve(match); }
      });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`Mock process exited: ${stderr}`)); });
    });
    return { child, match };
  };
  try {
    const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
    const reservation = net.createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const serverEnv = { PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", HEYCLAUDE_GRACE_SECONDS: "0.3", HEYCLAUDE_BUSY_GRACE_SECONDS: "1",
      HEYCLAUDE_DATA_DIR: path.join(root, "sessions"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.match[1]}` };
    let server = (await start(["--import", "tsx", "src/server/server.ts"], serverEnv, /heyClaude server on/)).child;
    const hello: Extract<ClientMsg, { type: "hello" }> = { type: "hello", token: "test-placeholder", apiKey: "test-placeholder",
      model: "claude-sonnet-4-6", workspace: { root, platform: process.platform, shell: "/bin/sh" } };
    const connect = async (msg: ClientMsg = hello) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(socket);
      const messages: ServerMsg[] = [];
      const closed = once(socket, "close");
      socket.on("error", () => {});
      socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
      await once(socket, "open");
      send(socket, msg);
      const wait = async (predicate: () => boolean) => {
        for (let i = 0; i < 1500 && !predicate(); i++) {
          assert.equal(messages.find((message) => message.type === "error"), undefined);
          await sleep(10);
        }
        assert.ok(predicate(), `Run did not settle (${messages.map((m) => m.type).join(", ")})`);
      };
      return { socket, messages, closed, wait };
    };
    const creds = (ready: Ready, lastSeq: number) => ({ ...hello, resume: { sessionId: ready.sessionId, secret: ready.secret, lastSeq } });
    const readyOf = async (client: Awaited<ReturnType<typeof connect>>) => {
      await client.wait(() => client.messages.some((m) => m.type === "ready"));
      return client.messages.find((m) => m.type === "ready") as Ready;
    };

    const first = await connect({ ...hello, capabilities: { sessionTitle: true } });
    const ready = await readyOf(first);
    assert.equal(ready.resumed, false);
    assert.ok(ready.secret.length >= 32);
    assert.equal((await stat(path.join(root, "sessions", ready.sessionId))).mode & 0o777, 0o700);
    assert.ok(!(await readFile(path.join(root, "sessions", ready.sessionId, "state.json"), "utf8")).includes(ready.secret));
    send(first.socket, { type: "user_message", text: "SCENARIO_RECONNECT" });
    await first.wait(() => first.messages.some((m) => m.type === "tool_call"));
    const call = first.messages.find((m) => m.type === "tool_call")!;
    // Hold the first tool call so no result or end-of-turn title check can run.
    const store = new TranscriptStore(serverEnv.HEYCLAUDE_DATA_DIR);
    await first.wait(() => !!store.transcriptFile(ready.sessionId));
    const title = "标题在第一轮结束之前出现";
    await appendFile(store.transcriptFile(ready.sessionId)!, JSON.stringify({ type: "ai-title", aiTitle: title, sessionId: ready.sessionId }) + "\n");
    await first.wait(() => first.messages.some(m => m.type === "session_title" && m.title === title));
    assert.equal(first.messages.some(m => m.type === "turn_end"), false);
    first.socket.terminate();
    await first.closed;
    // A turn is running: the session outlives the idle grace (0.3 s) and waits up to the busy one (1 s).
    await sleep(600);
    const second = await connect(creds(ready, call.seq!));
    const reattached = await readyOf(second);
    assert.equal(reattached.resumed, "live");
    assert.equal(reattached.busy, true);
    assert.deepEqual(second.messages.filter((m) => m.type === "tool_call"), [call], "pending call is re-sent even when cursor already saw it");
    send(second.socket, { type: "tool_result", id: call.id, text: "reconnect fixture" });
    send(second.socket, { type: "tool_result", id: call.id, text: "duplicate must be ignored" });
    await second.wait(() => second.messages.some((m) => m.type === "turn_end"));
    assert.match(second.messages.filter((m) => m.type === "text_delta").map((m) => m.text).join(""), /reconnect fixture/);
    assert.equal(second.messages.filter((m) => m.type === "turn_end").length, 1);
    const expectedReplay = second.messages.filter((m) => m.type !== "ready" && m.seq! > call.seq!);
    second.socket.terminate(); await second.closed;
    const third = await connect(creds(ready, call.seq!));
    assert.equal((await readyOf(third)).busy, false);
    assert.deepEqual(third.messages.filter((m) => m.type !== "ready"), expectedReplay);

    const refused = await connect({ ...hello, resume: { sessionId: ready.sessionId, secret: "wrong", lastSeq: call.seq! } });
    assert.equal((await refused.closed)[0], 4001);
    // Issue #22: the refusal is explained by code; the frame carries neither secret.
    assert.deepEqual(refused.messages.map((message) => message.type === "error" ? message.code : message.type), ["session_unauthorized"]);
    assert.ok(!JSON.stringify(refused.messages).includes(ready.secret));

    const beforePermission = third.messages.length;
    send(third.socket, { type: "user_message", text: "SCENARIO_RECONNECT_PERMISSION" });
    await third.wait(() => third.messages.slice(beforePermission).some((m) => m.type === "permission_request"));
    const permission = third.messages.slice(beforePermission).find((m) => m.type === "permission_request")!;
    third.socket.terminate(); await third.closed;
    const fourth = await connect(creds(ready, permission.seq!));
    await readyOf(fourth);
    assert.deepEqual(fourth.messages.filter((m) => m.type === "permission_request"), [permission]);
    send(fourth.socket, { type: "permission_response", id: permission.id, decision: "allow" });
    send(fourth.socket, { type: "permission_response", id: permission.id, decision: "deny" });
    await fourth.wait(() => fourth.messages.some((m) => m.type === "tool_call"));
    const approvedCall = fourth.messages.find((m) => m.type === "tool_call")!;
    send(fourth.socket, { type: "tool_result", id: approvedCall.id, text: "approved after detach" });
    await fourth.wait(() => fourth.messages.some((m) => m.type === "turn_end"));
    send(fourth.socket, { type: "close_session" }); await fourth.closed;

    const seed = await connect();
    const seedReady = await readyOf(seed);
    send(seed.socket, { type: "user_message", text: "SCENARIO_TRANSCRIPT_SEED" });
    await seed.wait(() => seed.messages.some((m) => m.type === "tool_call"));
    const seedCall = seed.messages.find((m) => m.type === "tool_call")!;
    send(seed.socket, { type: "tool_result", id: seedCall.id, text: "durable native history fixture" });
    await seed.wait(() => seed.messages.some((m) => m.type === "turn_end"));
    const startPending = seed.messages.length;
    send(seed.socket, { type: "user_message", text: "SCENARIO_RECONNECT" });
    await seed.wait(() => seed.messages.slice(startPending).some((m) => m.type === "tool_call"));
    const pending = seed.messages.slice(startPending).find((m) => m.type === "tool_call")!;
    seed.socket.terminate(); await seed.closed;
    await sleep(1500);
    const info = await connect({ type: "transcript_info", token: hello.token, sessionId: seedReady.sessionId, secret: seedReady.secret });
    await info.closed;
    assert.equal(info.messages.find((m) => m.type === "transcript_info")?.available, true);
    const expired = await connect(creds(seedReady, pending.seq!));
    await expired.closed;
    assert.equal(expired.messages.find((m) => m.type === "resync")?.transcriptKept, true);
    const native = await connect({ ...hello, resumeTranscript: { sessionId: seedReady.sessionId, secret: seedReady.secret } });
    const nativeReady = await readyOf(native);
    assert.equal(nativeReady.resumed, "transcript");
    assert.equal(nativeReady.sessionId, seedReady.sessionId);
    assert.ok(nativeReady.seq! > pending.seq!);
    send(native.socket, { type: "user_message", text: "SCENARIO_TRANSCRIPT_RESUME" });
    await native.wait(() => native.messages.some((m) => m.type === "tool_call"));
    const nativeCall = native.messages.find((m) => m.type === "tool_call")!;
    send(native.socket, { type: "tool_result", id: nativeCall.id, text: "new read after resume" });
    await native.wait(() => native.messages.some((m) => m.type === "turn_end"));
    assert.match(native.messages.filter((m) => m.type === "text_delta").map((m) => m.text).join(""), /已验证原生会话历史/);
    // Issue #63, measured with the real SDK: the first result after a transcript resume carries the saved total, so its
    // costUsd includes the earlier run (a client that splits it from zero counts that run again). The server sends the
    // turn's own share only when it knows it: for the new session's first turn, not for the first turn after resume.
    const seedEnd = seed.messages.find((m) => m.type === "turn_end") as Extract<ServerMsg, { type: "turn_end" }>;
    const resumedEnd = native.messages.find((m) => m.type === "turn_end") as Extract<ServerMsg, { type: "turn_end" }>;
    assert.ok(seedEnd.costUsd! > 0);
    assert.equal(seedEnd.turnCostUsd, seedEnd.costUsd);
    assert.ok(resumedEnd.costUsd! > seedEnd.costUsd!, "the resumed total includes the earlier turns");
    assert.equal(resumedEnd.turnCostUsd, undefined);
    assert.equal(nativeReady.capabilities?.turnCost, true);

    const hot = await connect({ ...hello, resumeTranscript: { sessionId: seedReady.sessionId, secret: seedReady.secret } });
    const hotReady = await readyOf(hot);
    assert.equal(hotReady.resumed, "transcript", "explicit native continuation must not silently attach at the server cursor");
    assert.equal((await native.closed)[0], 4002);
    const lastSeq = hotReady.seq!;
    const serverExit = once(server, "exit"); server.kill(); await serverExit; await hot.closed;
    server = (await start(["--import", "tsx", "src/server/server.ts"], serverEnv, /heyClaude server on/)).child;
    const restarted = await connect(creds(seedReady, lastSeq));
    await restarted.closed;
    assert.equal(restarted.messages.find((m) => m.type === "resync")?.transcriptKept, true);
    // Issue #16: the state file is no longer written per message, but numbering after a restart stays above the cursor.
    assert.ok(restarted.messages.find((m) => m.type === "resync")!.seq! > lastSeq, "a restarted server numbers above the client's cursor");
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
