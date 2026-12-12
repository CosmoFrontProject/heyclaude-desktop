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

// Issue #16, item 1: every server message used to rewrite the session state file (two fsyncs each). The sequence
// number must still never go backwards across a restart, because clients drop anything at or below their cursor.
type Ready = Extract<ServerMsg, { type: "ready" }>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a long streamed answer writes the state file only a few times, and sequence numbers survive a crash", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-seq-"));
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
  const freePort = async () => {
    const reservation = net.createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    return port;
  };
  const token = "test-placeholder";
  const hello: Extract<ClientMsg, { type: "hello" }> = { type: "hello", token, apiKey: "test-placeholder",
    model: "claude-sonnet-4-6", workspace: { root, platform: process.platform, shell: "/bin/sh" } };
  let serverChild: ChildProcess | undefined;
  try {
    const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0", MOCK_STREAM_DELAY_MS: "1" }, /mock api on (\d+)/);
    const port = await freePort();
    const serverEnv = { PORT: String(port), HEYCLAUDE_TOKEN: token, HEYCLAUDE_DATA_DIR: path.join(root, "sessions"),
      HEYCLAUDE_EVENT_LOG: path.join(root, "logs", "events.log"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock[1]}` };
    const launch = async () => { await start(["--import", "tsx", "src/server/server.ts"], serverEnv, /heyClaude server on/); return children.at(-1)!; };
    serverChild = await launch();
    const stateWrites = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/status`, { headers: { Authorization: `Bearer ${token}` } });
      return (await response.json() as { stateWrites: number }).stateWrites;
    };
    const connect = async (msg: ClientMsg) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(socket);
      const messages: ServerMsg[] = [];
      const closed = once(socket, "close");
      socket.on("error", () => {});
      socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
      await once(socket, "open");
      send(socket, msg);
      const wait = async (predicate: () => boolean) => {
        for (let i = 0; i < 6000 && !predicate(); i++) await sleep(10);
        assert.ok(predicate(), `Run did not settle (${messages.map((m) => m.type).join(", ")})`);
      };
      return { socket, messages, closed, wait };
    };
    const readyOf = async (client: Awaited<ReturnType<typeof connect>>) => {
      await client.wait(() => client.messages.some((m) => m.type === "ready"));
      return client.messages.find((m) => m.type === "ready") as Ready;
    };
    const maxSeq = (messages: ServerMsg[]) => Math.max(...messages.map((m) => m.seq ?? 0));

    // One long answer: about 400 streamed deltas.
    const first = await connect(hello);
    const ready = await readyOf(first);
    const beforeTurn = await stateWrites();
    send(first.socket, { type: "user_message", text: "SCENARIO_SCROLL" });
    await first.wait(() => first.messages.some((m) => m.type === "turn_end"));
    const deltas = first.messages.filter((m) => m.type === "text_delta").length;
    const turnWrites = (await stateWrites()) - beforeTurn;
    console.log(`long answer: ${deltas} text deltas, ${turnWrites} state writes`);
    assert.ok(deltas > 200, `the scenario should stream many deltas (got ${deltas})`);
    assert.ok(turnWrites <= 4, `state writes during one long answer: ${turnWrites} for ${deltas} deltas`);

    // Enough traffic to cross the sequence reservation at least once, then a crash with no graceful save.
    for (let turn = 0; turn < 2; turn++) {
      const seen = first.messages.length;
      send(first.socket, { type: "user_message", text: "SCENARIO_SCROLL" });
      await first.wait(() => first.messages.slice(seen).some((m) => m.type === "turn_end"));
    }
    const cursor = maxSeq(first.messages);
    assert.ok(cursor > 1000, `the cursor should pass one reservation block (got ${cursor})`);
    first.socket.terminate(); await first.closed;
    const crashed = once(serverChild!, "exit");
    serverChild!.kill("SIGKILL"); await crashed;
    serverChild = await launch();

    const again = await connect({ ...hello, resumeTranscript: { sessionId: ready.sessionId, secret: ready.secret } });
    const resumed = await readyOf(again);
    assert.equal(resumed.resumed, "transcript");
    assert.ok(resumed.seq! > cursor, `after a crash the first sequence number (${resumed.seq}) must exceed the client cursor (${cursor})`);
    send(again.socket, { type: "user_message", text: "SCENARIO_SCROLL" });
    await again.wait(() => again.messages.some((m) => m.type === "turn_end"));
    const seqs = again.messages.filter((m) => m.type !== "ready").map((m) => m.seq!);
    assert.ok(seqs.every((seq) => seq > cursor), "every message after the restart is above the old cursor");
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "sequence numbers keep increasing");
    again.socket.terminate(); await again.closed;
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
