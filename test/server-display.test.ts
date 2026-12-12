import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, type ClientCapabilities, type ClientMsg, type ServerMsg } from "../src/protocol.js";

const ALL: ClientCapabilities = { nextStep: true, cancel: true, userMessageStatus: true, contextUsage: true, compaction: true, toolProgress: true, thinking: true, modelState: true };
const DISPLAY_TYPES = ["next_step", "prompt_suggestion","context_usage", "compaction", "tool_progress", "thinking_delta", "model_state"];

// Issue #18, against the real SDK and CLI with the loopback mock: context usage, compaction, per-turn tokens, model
// and effort switching, streamed tool input and thinking. All of it is display data, sent only to clients that ask.
test("display data: context usage, compaction, turn tokens, model switching, tool progress and thinking", { timeout: 150_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-display-"));
  const children: ChildProcess[] = [];
  const sockets: WebSocket[] = [];
  let proxy: http.Server | undefined;
  const start = (args: string[], env: NodeJS.ProcessEnv, pattern: RegExp) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (data) => { stderr += data.toString(); });
    return new Promise<RegExpExecArray>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Test process did not start: ${stderr}`)), 10_000);
      let output = "";
      child.stdout!.on("data", (data) => {
        output += data.toString();
        const match = pattern.exec(output);
        if (match) { clearTimeout(timer); resolve(match); }
      });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`Test process exited: ${stderr}`)); });
    });
  };
  try {
    const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
    // What each model request asked for; a model named bad-model is refused like an unknown gateway model.
    const requests: Array<{ model: string; effort?: string; lastUser: string }> = [];
    proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (req.url?.startsWith("/v1/messages") && !req.url.includes("count_tokens")) {
          const parsed = JSON.parse(body.toString());
          if (parsed.model === "bad-model") {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "model: bad-model" } }));
            return;
          }
          const users = (parsed.messages ?? []).filter((m: any) => m.role === "user");
          const last = users.at(-1);
          requests.push({ model: parsed.model, effort: parsed.output_config?.effort,
            lastUser: typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "") });
        }
        const upstream = http.request({ hostname: "127.0.0.1", port: Number(mock[1]), path: req.url, method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${mock[1]}` } }, (reply) => { res.writeHead(reply.statusCode ?? 500, reply.headers); reply.pipe(res); });
        upstream.on("error", () => { res.writeHead(502); res.end(); });
        upstream.end(body);
      });
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const reservation = net.createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    await start(["--import", "tsx", "src/server/server.ts"], {
      PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`,
    }, /heyClaude server on/);

    const connect = (capabilities: ClientCapabilities | undefined, messages: ServerMsg[], onMessage?: (m: ServerMsg, socket: WebSocket) => void,
      resume?: Extract<ClientMsg, { type: "hello" }>["resume"]) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(socket);
      socket.on("message", (raw) => { const m = JSON.parse(raw.toString()) as ServerMsg; messages.push(m); onMessage?.(m, socket); });
      socket.once("open", () => send(socket, { type: "hello", token: "test-placeholder", apiKey: "test-placeholder", model: "claude-sonnet-4-6",
        workspace: { root, platform: process.platform, shell: "/bin/sh" }, resume, ...(capabilities ? { capabilities } : {}) }));
      return socket;
    };
    const waitFor = async (messages: ServerMsg[], predicate: () => boolean, what: string) => {
      for (let i = 0; i < 3000 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(predicate(), `${what}: ${messages.map((m) => m.type).join(", ")}`);
    };
    const of = <T extends ServerMsg["type"]>(messages: ServerMsg[], type: T) => messages.filter((m): m is Extract<ServerMsg, { type: T }> => m.type === type);

    const messages: ServerMsg[] = [];
    const socket = connect(ALL, messages, (m, ws) => {
      // write_file needs approval in the default mode: refuse it, the card's input is all this test needs.
      if (m.type === "permission_request") send(ws, { type: "permission_response", id: m.id, decision: "deny", message: "test" });
    });
    await waitFor(messages, () => messages.some((m) => m.type === "ready"), "ready");
    const ready = of(messages, "ready")[0];
    for (const flag of ["contextUsage", "compaction", "toolProgress", "thinking", "setModel", "turnUsage"] as const) assert.equal(ready.capabilities?.[flag], true, flag);

    // 1. Thinking and tokens. Two identical turns: the second reports its own tokens, not the running total.
    for (const n of [1, 2]) {
      send(socket, { type: "user_message", text: `SCENARIO_THINKING ${n}` });
      await waitFor(messages, () => of(messages, "turn_end").length === n, `thinking turn ${n}`);
    }
    const thinking = of(messages, "thinking_delta").map((m) => m.text).join("");
    assert.equal(thinking, "先看看用户要什么。\n再决定要不要读文件。".repeat(2), "thinking deltas arrive as the API streamed them");
    const [first, second] = of(messages, "turn_end");
    assert.ok(first.usage && second.usage, "turn_end carries usage");
    assert.equal(first.usage.cacheReadTokens, 800);
    assert.equal(second.usage.cacheReadTokens, 800, "the second turn is the difference from the first");
    assert.equal(second.usage.cacheWriteTokens, 80);
    assert.ok(second.usage.inputTokens >= 120 && second.usage.outputTokens >= 5);
    assert.equal(second.usage.mainOnly, undefined);
    assert.equal(first.credentialExpiresAt, undefined, "an API key has no login expiry");
    // The usage log has one line per result with the same per-turn figures, next to the event log.
    const usageFile = path.join(root, ".heyclaude", "logs", `usage-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const usageLines = (await readFile(usageFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(usageLines.length, 2);
    assert.equal(usageLines[1].cacheReadTokens, 800);
    assert.equal(usageLines[1].cacheWriteTokens, 80);
    assert.equal(usageLines[1].inputTokens, second.usage.inputTokens);
    assert.equal(usageLines[1].subtype, "success");
    assert.match(usageLines[1].session, /^[0-9a-f]{8}$/);
    assert.ok(usageLines[1].models && Object.keys(usageLines[1].models).length >= 1);
    assert.ok(!JSON.stringify(usageLines).includes("SCENARIO_THINKING"), "no message text in the usage log");

    // 2. Context usage after the turn; the actual model and Claude Code's model list.
    await waitFor(messages, () => of(messages, "context_usage").length > 0, "context usage");
    const context = of(messages, "context_usage").at(-1)!;
    assert.ok(context.maxTokens > 0 && context.usedTokens > 0 && context.usedTokens < context.maxTokens);
    assert.ok(context.autoCompactTokens === undefined || context.autoCompactTokens < context.maxTokens);
    await waitFor(messages, () => of(messages, "model_state").some((m) => !!m.models?.length), "model list");
    const state = of(messages, "model_state").at(-1)!;
    assert.equal(state.model, "claude-sonnet-4-6");
    assert.equal(state.effort, null);
    assert.ok(state.models!.every((m) => typeof m.id === "string" && typeof m.name === "string"));

    // 3. Streamed tool input: progress before the approval card, which still carries the complete input.
    send(socket, { type: "user_message", text: "SCENARIO_TOOL_STREAM" });
    await waitFor(messages, () => of(messages, "turn_end").length === 3, "tool stream turn");
    const request = of(messages, "permission_request")[0];
    const progress = of(messages, "tool_progress").filter((m) => m.id === request.toolUseId);
    assert.ok(progress.length >= 2, `several progress messages (${progress.length})`);
    assert.equal(progress[0].name, "write_file");
    assert.equal(progress[0].chars, 0);
    assert.ok(progress.every((m, i) => i === 0 || m.chars > progress[i - 1].chars), "the count only grows");
    assert.ok(messages.indexOf(progress.at(-1)!) < messages.indexOf(request), "progress comes before the card");
    assert.equal(String(request.input.content).length, "流式参数演示\n".length * 400, "the card has the whole input");

    // 4. Manual compaction between turns: started, finished with the token counts, then the turn ends.
    send(socket, { type: "compact" });
    await waitFor(messages, () => of(messages, "turn_end").length === 4, "compaction turn");
    const compaction = of(messages, "compaction");
    assert.deepEqual(compaction.map((m) => m.state), ["started", "finished"]);
    assert.equal(compaction[1].trigger, "manual");
    assert.ok((compaction[1].preTokens ?? 0) > 0);
    assert.equal(of(messages, "user_message_status").length, 0, "compaction is not a user message");

    // 5. Switching model and effort between turns; the next request uses both.
    send(socket, { type: "set_model", model: "claude-opus-5-5", effort: "high" });
    await waitFor(messages, () => of(messages, "model_state").some((m) => m.model === "claude-opus-5-5" && m.effort === "high"), "model switched");
    const before = requests.length;
    send(socket, { type: "user_message", text: "SCENARIO_SIDEBAR 换模型之后" });
    await waitFor(messages, () => of(messages, "turn_end").length === 5, "turn after switching");
    const after = requests.slice(before).filter((r) => r.lastUser.includes("换模型之后"));
    assert.ok(after.length && after.every((r) => r.model === "claude-opus-5-5" && r.effort === "high"), JSON.stringify(after));
    // A model the gateway refuses: reported, and the session stays on the model it had.
    send(socket, { type: "set_model", model: "bad-model" });
    await waitFor(messages, () => of(messages, "model_state").some((m) => m.error === "model_rejected"), "refused model");
    assert.equal(of(messages, "model_state").at(-1)!.model, "claude-opus-5-5");
    send(socket, { type: "set_model", effort: null });
    await waitFor(messages, () => of(messages, "model_state").at(-1)!.effort === null, "default effort");

    send(socket, { type: "user_message", text: "SCENARIO_NEXT_STEP" });
    await waitFor(messages, () => of(messages, "turn_end").length === 6, "下一步工具调用完成");
    assert.equal(of(messages, "next_step").length, 1);
    assert.equal(of(messages, "next_step")[0].actions?.[0].label, "检查启动配置");
    assert.ok(of(messages, "text_delta").map(m => m.text).join("").includes("已显示"));
    assert.equal(of(messages, "permission_request").length, 1, "展示工具无需审批");

    const card = of(messages, "next_step")[0];
    const resume = { sessionId: ready.sessionId, secret: ready.secret, lastSeq: card.seq! - 1 };
    for (const capabilities of [{}, { nextStep: true }]) {
      const replay: ServerMsg[] = [];
      connect(capabilities, replay, undefined, resume);
      await waitFor(replay, () => of(replay, "ready").length > 0, "卡片断线重放");
      assert.deepEqual(of(replay, "next_step"), capabilities.nextStep ? [card] : []);
    }

    // 6. An older client declares none of these: it gets none of the new messages (turn_end's extra fields are harmless).
    const old: ServerMsg[] = [];
    const legacy = connect(undefined, old, (m, ws) => { if (m.type === "permission_request") send(ws, { type: "permission_response", id: m.id, decision: "deny" }); });
    await waitFor(old, () => old.some((m) => m.type === "ready"), "legacy ready");
    send(legacy, { type: "user_message", text: "SCENARIO_THINKING 旧客户端" });
    await waitFor(old, () => old.some((m) => m.type === "turn_end"), "legacy turn");
    send(legacy, { type: "user_message", text: "SCENARIO_TOOL_STREAM" });
    await waitFor(old, () => old.filter((m) => m.type === "turn_end").length === 2, "legacy tool turn");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(old.filter((m) => DISPLAY_TYPES.includes(m.type)), []);
    assert.ok(old.some((m) => m.type === "text_delta"), "the answer itself still arrives");
  } finally {
    for (const socket of sockets) socket.close();
    // Wait for the processes to exit before removing their HOME: a server still shutting down (and its CLI) kept
    // writing there, which made the removal fail now and then with ENOTEMPTY.
    await Promise.all(children.map((child) => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      child.kill();
    })));
    proxy?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
