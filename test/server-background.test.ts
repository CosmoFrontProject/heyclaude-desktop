import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, type ClientCapabilities, type ServerMsg } from "../src/protocol.js";
import { Workspace } from "../src/client/tools.js";

// Background workers (real SDK and CLI, model requests at the loopback mock): the main turn ends while the worker runs,
// the worker's tool call outlives that turn, and its result starts a turn of its own. Old clients keep the foreground.
async function server(root: string) {
  const children: ChildProcess[] = [];
  const start = (args: string[], env: NodeJS.ProcessEnv, pattern: RegExp) => new Promise<RegExpExecArray>((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let output = "", stderr = "";
    const timer = setTimeout(() => reject(new Error(`did not start: ${stderr}`)), 15_000);
    child.stderr!.on("data", (d) => { stderr += d; });
    child.stdout!.on("data", (d) => { output += d; const m = pattern.exec(output); if (m) { clearTimeout(timer); resolve(m); } });
    child.once("exit", () => { clearTimeout(timer); reject(new Error(`exited: ${stderr}`)); });
  });
  const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
  const reservation = net.createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  await start(["--import", "tsx", "src/server/server.ts"], { PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock[1]}` }, /heyClaude server on/);
  return { port, stop: async () => { for (const c of children.reverse()) if (c.exitCode === null) { const e = once(c, "exit"); c.kill(); await e; } } };
}

async function session(port: number, root: string, capabilities: ClientCapabilities, hold: (m: Extract<ServerMsg, { type: "tool_call" }>, messages: ServerMsg[]) => boolean) {
  const workspace = new Workspace(root);
  const messages: ServerMsg[] = [];
  const held: Array<Extract<ServerMsg, { type: "tool_call" }>> = [];
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const answer = (m: Extract<ServerMsg, { type: "tool_call" }>) => void workspace.run(m.name, m.input).then((r) => send(socket, { type: "tool_result", id: m.id, ...r }));
  socket.on("message", (raw) => {
    const m = JSON.parse(raw.toString()) as ServerMsg;
    messages.push(m);
    if (m.type === "tool_call") { if (hold(m, messages)) held.push(m); else answer(m); }
  });
  await once(socket, "open");
  send(socket, { type: "hello", token: "test-placeholder", apiKey: "test-placeholder", model: "claude-sonnet-4-6", workspace: { root, platform: process.platform, shell: "/bin/sh" }, capabilities });
  const wait = async (what: string, check: () => boolean) => {
    for (let i = 0; i < 1500 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(check(), `${what}: ${messages.map((m) => m.type).join(", ")}`);
  };
  await wait("ready", () => messages.some((m) => m.type === "ready"));
  return { socket, messages, held, answer, wait };
}

test("a background worker outlives the main turn: its call is answered between turns, and its result starts a turn of its own", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-bg-agent-"));
  const srv = await server(root);
  try {
    await writeFile(path.join(root, "fixture.txt"), "fixture content");
    const s = await session(srv.port, root, { cancel: true, userMessageStatus: true, backgroundAgents: true }, () => true);
    assert.equal((s.messages.find((m) => m.type === "ready") as Extract<ServerMsg, { type: "ready" }>).capabilities?.backgroundAgents, true);
    send(s.socket, { type: "user_message", text: "SCENARIO_AGENT_BG" });
    // The main turn ends right after launching the worker; the worker's call is still waiting for this client.
    await s.wait("main turn end", () => s.messages.some((m) => m.type === "turn_end"));
    await s.wait("the worker's call", () => s.held.length === 1);
    const agent = s.messages.find((m) => m.type === "background_agent") as Extract<ServerMsg, { type: "background_agent" }>;
    assert.equal(agent?.state, "running");
    assert.equal(s.held[0].parentId, agent.id, "the call is the worker's");
    assert.equal(s.messages.some((m) => m.type === "cancel"), false, "the main turn's end did not cancel the worker's call");
    s.answer(s.held[0]);
    await s.wait("the worker ends and its result starts a turn", () => s.messages.filter((m) => m.type === "turn_end").length === 2);
    const types = s.messages.map((m) => m.type);
    assert.ok(types.indexOf("turn_started") > types.lastIndexOf("background_agent"), "turn_started after the worker ended");
    assert.deepEqual(s.messages.filter((m) => m.type === "background_agent").map((m) => (m as { state: string }).state), ["running", "completed"]);
    const text = s.messages.filter((m) => m.type === "text_delta").map((m) => (m as { text: string }).text).join("");
    assert.match(text, /主任务已在后台启动子任务/);
    s.socket.close();
  } finally { await srv.stop(); await rm(root, { recursive: true, force: true }); }
});

test("a client without backgroundAgents keeps every worker in the foreground", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-bg-old-"));
  const srv = await server(root);
  try {
    await writeFile(path.join(root, "fixture.txt"), "fixture content");
    const s = await session(srv.port, root, { cancel: true }, (_m, messages) => !messages.some((x) => x.type === "turn_end") && false);
    send(s.socket, { type: "user_message", text: "SCENARIO_AGENT_BG" });
    await s.wait("turn end", () => s.messages.some((m) => m.type === "turn_end"));
    const types = s.messages.map((m) => m.type);
    assert.ok(types.indexOf("tool_call") < types.indexOf("turn_end"), "the worker's call came inside the turn");
    assert.equal(types.includes("background_agent"), false);
    assert.equal(types.includes("turn_started"), false);
    assert.equal((s.messages.find((m) => m.type === "ready") as Extract<ServerMsg, { type: "ready" }>).capabilities?.backgroundAgents, undefined);
    s.socket.close();
  } finally { await srv.stop(); await rm(root, { recursive: true, force: true }); }
});
