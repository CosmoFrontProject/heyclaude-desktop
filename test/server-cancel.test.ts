import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, type ClientMsg, type ServerMsg } from "../src/protocol.js";

type Cancel = Extract<ServerMsg, { type: "cancel" }>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Issue #9: the server tells a capable client when it stops waiting; an older client never sees the new message.
test("server cancels timed-out and interrupted waits, live and replayed, only for clients that declared the capability", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-cancel-"));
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
    await start(["--import", "tsx", "src/server/server.ts"], {
      PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", HEYCLAUDE_TOOL_TIMEOUT_SECONDS: "1",
      HEYCLAUDE_DATA_DIR: path.join(root, "sessions"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock[1]}`,
    }, /heyClaude server on/);

    const hello = (extra: Partial<Extract<ClientMsg, { type: "hello" }>> = {}): ClientMsg => ({ type: "hello", token: "test-placeholder", apiKey: "test-placeholder",
      model: "claude-sonnet-4-6", workspace: { root, platform: process.platform, shell: "/bin/sh" }, ...extra });
    const connect = async (msg: ClientMsg) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(socket);
      const messages: ServerMsg[] = [];
      socket.on("error", () => {});
      socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
      await once(socket, "open");
      send(socket, msg);
      const waitFor = async (predicate: () => boolean, what: string) => {
        for (let n = 0; n < 2000 && !predicate(); n++) {
          assert.equal(messages.find((message) => message.type === "error"), undefined);
          await sleep(10);
        }
        assert.ok(predicate(), `${what}: ${messages.map((message) => message.type).join(", ")}`);
      };
      await waitFor(() => messages.some((message) => message.type === "ready"), "ready");
      return { socket, messages, waitFor };
    };
    const cancels = (messages: ServerMsg[]) => messages.filter((message): message is Cancel => message.type === "cancel");
    const typed = (messages: ServerMsg[]) => messages.filter((message) => message.type === "text_delta").map((message) => message.type === "text_delta" ? message.text : "").join("");

    // A capable client that never answers: the attached deadline expires, the client is told, the model gets the timeout.
    const fresh = await connect(hello({ capabilities: { cancel: true } }));
    const ready = fresh.messages.find((message) => message.type === "ready");
    assert.equal(ready?.type === "ready" && ready.capabilities?.cancel, true);
    send(fresh.socket, { type: "user_message", text: "SCENARIO_RECONNECT" });
    await fresh.waitFor(() => fresh.messages.some((message) => message.type === "tool_call"), "tool call");
    const call = fresh.messages.find((message) => message.type === "tool_call")!;
    await fresh.waitFor(() => fresh.messages.some((message) => message.type === "turn_end"), "turn end after timeout");
    assert.deepEqual(cancels(fresh.messages).map(({ target, id, reason }) => ({ target, id, reason })), [{ target: "tool_call", id: call.id, reason: "timeout" }]);
    const order = fresh.messages.map((message) => message.type);
    assert.ok(order.indexOf("cancel") < order.indexOf("turn_end"), "the client hears about the cancellation before the turn ends");
    assert.match(typed(fresh.messages), /Timed out waiting for the client/);
    // A late result for a cancelled call changes nothing: the next turn starts cleanly.
    send(fresh.socket, { type: "tool_result", id: call.id, text: "late result that must be discarded" });
    const cancelSeq = cancels(fresh.messages)[0].seq!;

    // Replay respects the capability of the connection that resumes, not the one that was attached when it happened.
    const secret = ready?.type === "ready" ? ready.secret : "";
    const sessionId = ready?.type === "ready" ? ready.sessionId : "";
    fresh.socket.terminate();
    const legacyResume = await connect(hello({ resume: { sessionId, secret, lastSeq: call.seq! } }));
    assert.ok(legacyResume.messages.some((message) => message.type === "turn_end"), "the replay still delivers the turn");
    assert.equal(cancels(legacyResume.messages).length, 0, "an older client never receives cancel, live or replayed");
    legacyResume.socket.terminate();
    const capableResume = await connect(hello({ resume: { sessionId, secret, lastSeq: call.seq! }, capabilities: { cancel: true } }));
    assert.deepEqual(cancels(capableResume.messages).map((message) => message.seq), [cancelSeq]);
    capableResume.socket.terminate();

    // An older client (no capabilities in hello) still times out the same way, but is never sent `cancel`.
    const legacy = await connect(hello());
    send(legacy.socket, { type: "user_message", text: "SCENARIO_RECONNECT" });
    await legacy.waitFor(() => legacy.messages.some((message) => message.type === "turn_end"), "legacy turn end");
    assert.ok(legacy.messages.some((message) => message.type === "tool_call"));
    assert.equal(cancels(legacy.messages).length, 0);
    assert.match(typed(legacy.messages), /Timed out waiting for the client/);
    legacy.socket.terminate();

    // Interrupt while a permission request waits: the request is withdrawn with the interrupt as its reason.
    const asking = await connect(hello({ capabilities: { cancel: true } }));
    send(asking.socket, { type: "user_message", text: "SCENARIO_PERMISSION_EDIT" });
    await asking.waitFor(() => asking.messages.some((message) => message.type === "permission_request"), "permission request");
    const request = asking.messages.find((message) => message.type === "permission_request")!;
    send(asking.socket, { type: "interrupt" });
    await asking.waitFor(() => asking.messages.some((message) => message.type === "turn_end"), "interrupted turn end");
    assert.deepEqual(cancels(asking.messages).map(({ target, id, reason }) => ({ target, id, reason })), [{ target: "permission_request", id: request.id, reason: "interrupted" }]);
    send(asking.socket, { type: "permission_response", id: request.id, decision: "allow" });

    // Interrupt while a forwarded call runs: told once, as interrupted, even though the SDK's own abort follows.
    const from = asking.messages.length;
    send(asking.socket, { type: "user_message", text: "SCENARIO_RECONNECT" });
    await asking.waitFor(() => asking.messages.slice(from).some((message) => message.type === "tool_call"), "second tool call");
    const running = asking.messages.slice(from).find((message) => message.type === "tool_call")!;
    send(asking.socket, { type: "interrupt" });
    await asking.waitFor(() => asking.messages.slice(from).some((message) => message.type === "turn_end"), "second interrupted turn end");
    await sleep(1500); // past the 1 s deadline: no second notice for the same call
    assert.deepEqual(cancels(asking.messages.slice(from)).map(({ target, id, reason }) => ({ target, id, reason })), [{ target: "tool_call", id: running.id, reason: "interrupted" }]);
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
