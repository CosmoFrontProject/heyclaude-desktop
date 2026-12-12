import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, type ClientCapabilities, type ClientMsg, type ServerMsg } from "../src/protocol.js";

const files = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);
type SideAnswer = Extract<ServerMsg, { type: "side_answer" }>;
type TurnEnd = Extract<ServerMsg, { type: "turn_end" }>;

/** How Claude Code 2.1.322 opens the last user message of a side question's request. */
const SIDE_REMINDER = "<system-reminder>This is a side question from the user.";
// Nothing of a side question may show up in the conversation: its text, its answer, a tool call made for it.
const SIDE_TRACES = /旁路问题|旁路回答|side question|toolu_side|SIDE_TOOL_INPUT/;
// What the proxy bills for one side request: figures that stand out from the mock's 1 / 5 tokens per reply.
const SIDE_USAGE = { input_tokens: 7777, cache_read_input_tokens: 5555, cache_creation_input_tokens: 3333 };

// `/btw` against the real server, SDK and CLI with the loopback mock. A proxy in front of the mock records every model
// request and answers the side question's own request itself (so the test can hold an answer open, answer with a
// tool call, or fail it): what is asserted is what the model API would receive, and what Claude Code does with replies.
test("side questions through Claude Code's own side-question request: cache prefix, no tool execution, nothing enters the session", { timeout: 300_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-side-"));
  const children: ChildProcess[] = [];
  const sockets: WebSocket[] = [];
  let proxy: http.Server | undefined;
  const start = (args: string[], env: NodeJS.ProcessEnv, pattern: RegExp) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (data) => { stderr += data.toString(); });
    return new Promise<RegExpExecArray>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Test process did not start: ${stderr}`)), 15_000);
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
    // Every model request as the API would receive it. closedEarly: the caller hung up before the reply was complete.
    type Seen = { side: boolean; body: any; beta: string; closedEarly: boolean; finished: boolean };
    const requests: Seen[] = [];
    // How the next side requests are answered: text, a tool call (alone or after text), or an upstream failure.
    let sideMode: "text" | "tool" | "text+tool" | "http400" | "http401" = "text";
    let sideTool: [string, object] = ["mcp__local__bash", { command: "echo SIDE_TOOL_INPUT" }];
    // While set, the next side answer stops after its first event until release() is called.
    let hold: { release(): void; started: number; request?: Seen } | undefined;
    const holdNext = () => { let release!: () => void; const released = new Promise<void>((resolve) => { release = resolve; }); const h = { released, release, started: 0, request: undefined as Seen | undefined }; hold = h; return h; };
    const sideAnswer = "旁路回答乙：这是一个只读的回答。";
    const blocksOf = (m: any): any[] => typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    const textOf = (m: any) => blocksOf(m).map((b: any) => b.type === "text" ? b.text : "").join("\n");
    proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (req.url?.startsWith("/v1/messages") && !req.url.includes("count_tokens")) {
          const parsed = JSON.parse(body.toString());
          const last = parsed.messages?.at(-1);
          const seen: Seen = { side: last?.role === "user" && textOf(last).includes(SIDE_REMINDER), body: parsed, beta: String(req.headers["anthropic-beta"] ?? ""), closedEarly: false, finished: false };
          requests.push(seen);
          res.on("close", () => { if (!seen.finished) seen.closedEarly = true; });
          if (seen.side) {
            const mode = sideMode;
            if (mode === "http400" || mode === "http401") {
              seen.finished = true;
              res.writeHead(mode === "http400" ? 400 : 401, { "content-type": "application/json" });
              res.end(JSON.stringify({ type: "error", error: { type: mode === "http400" ? "invalid_request_error" : "authentication_error", message: "UPSTREAM_ERROR_TEXT" } }));
              return;
            }
            // The side question's own request is answered here, in small pieces like the real API.
            const write = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
            res.writeHead(200, { "content-type": "text/event-stream" });
            write("message_start", { message: { id: `msg_side_${Date.now()}`, type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, stop_sequence: null,
              usage: { ...SIDE_USAGE, output_tokens: 1 } } });
            const held = hold;
            hold = undefined;
            if (held) { held.started++; held.request = seen; }
            void (held ? held.released : Promise.resolve()).then(() => {
              if (res.destroyed) return;
              let index = 0;
              if (mode !== "tool") {
                write("content_block_start", { index, content_block: { type: "text", text: "" } });
                for (const piece of sideAnswer.match(/[\s\S]{1,6}/g) ?? [""]) write("content_block_delta", { index, delta: { type: "text_delta", text: piece } });
                write("content_block_stop", { index });
                index++;
              }
              if (mode !== "text") {
                write("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_side_${Date.now()}`, name: sideTool[0], input: {} } });
                write("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(sideTool[1]) } });
                write("content_block_stop", { index });
              }
              write("message_delta", { delta: { stop_reason: mode === "text" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 17 } });
              write("message_stop", {});
              seen.finished = true;
              res.end();
            });
            return;
          }
          seen.finished = true;
        }
        const upstream = http.request({ hostname: "127.0.0.1", port: Number(mock[1]), path: req.url, method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${mock[1]}` } }, (reply) => { res.writeHead(reply.statusCode ?? 500, reply.headers); reply.pipe(res); });
        upstream.on("error", () => { res.writeHead(502); res.end(); });
        upstream.end(body);
      });
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const freePort = async () => {
      const reservation = net.createServer().listen(0, "127.0.0.1");
      await once(reservation, "listening");
      const port = (reservation.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
      return port;
    };
    const startServer = async (name: string, env: NodeJS.ProcessEnv = {}, imports: string[] = []) => {
      const port = await freePort();
      const dataDir = path.join(root, name);
      await start(["--import", "tsx", ...imports.flatMap((file) => ["--import", file]), "src/server/server.ts"], {
        PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", HEYCLAUDE_DATA_DIR: dataDir,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(proxy!.address() as net.AddressInfo).port}`, ...env,
      }, /heyClaude server on/);
      return { port, dataDir };
    };

    type Client = { socket: WebSocket; messages: ServerMsg[]; closed: Promise<[number, Buffer]>; holdTools: boolean; heldCalls: string[] };
    const CAPS: ClientCapabilities = { userMessageStatus: true, sideQuestion: true };
    const connect = (port: number, extra: Partial<Extract<ClientMsg, { type: "hello" }>> = {}, capabilities: ClientCapabilities | undefined = CAPS): Client => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(socket);
      const client: Client = { socket, messages: [], closed: once(socket, "close") as Promise<[number, Buffer]>, holdTools: false, heldCalls: [] };
      socket.on("error", () => {});
      socket.on("message", (raw) => {
        const m = JSON.parse(raw.toString()) as ServerMsg;
        client.messages.push(m);
        if (m.type !== "tool_call") return;
        if (client.holdTools) client.heldCalls.push(m.id);
        else send(socket, { type: "tool_result", id: m.id, text: "README.md\nsrc/" });
      });
      socket.once("open", () => send(socket, { type: "hello", token: "test-placeholder", apiKey: "test-placeholder", model: "claude-sonnet-4-6", effort: "low",
        workspace: { root, platform: process.platform, shell: "/bin/sh" }, ...(capabilities ? { capabilities } : {}), ...extra }));
      return client;
    };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFor = async (predicate: () => boolean | Promise<boolean>, what: string, client?: Client) => {
      for (let i = 0; i < 3000 && !(await predicate()); i++) await sleep(10);
      assert.ok(await predicate(), `${what}${client ? `: ${client.messages.map((m) => m.type === "error" ? `error(${m.message})` : m.type).join(", ")}` : ""}`);
    };
    const ready = async (client: Client) => {
      await waitFor(() => client.messages.some((m) => m.type === "ready"), "ready", client);
      return client.messages.find((m): m is Extract<ServerMsg, { type: "ready" }> => m.type === "ready")!;
    };
    const turnEnds = (client: Client) => client.messages.filter((m): m is TurnEnd => m.type === "turn_end");
    /** One turn; returns its turn_end and the model requests made meanwhile. */
    const say = async (client: Client, text: string) => {
      const before = turnEnds(client).length;
      const sent = requests.length;
      send(client.socket, { type: "user_message", id: randomUUID(), text });
      await waitFor(() => turnEnds(client).length > before, `turn for ${text}`, client);
      return { end: turnEnds(client).at(-1)!, requests: requests.slice(sent) };
    };
    const answers = (client: Client, id: string) => client.messages.filter((m): m is SideAnswer => m.type === "side_answer" && m.id === id);
    const ask = (client: Client, text: string) => { const id = randomUUID(); send(client.socket, { type: "side_question", id, text }); return id; };
    const answered = async (client: Client, id: string) => {
      await waitFor(() => answers(client, id).some((m) => m.done), `side answer ${id}`, client);
      return answers(client, id).find((m) => m.done)!;
    };
    const sideRequests = () => requests.filter((r) => r.side);
    const agentRequests = () => requests.filter((r) => !r.side && (r.body.tools ?? []).some((t: any) => String(t.name).startsWith("mcp__local__")));
    const flat = (r: Seen) => JSON.stringify(r.body.messages) + JSON.stringify(r.body.system);
    const withoutCache = (value: unknown) => JSON.parse(JSON.stringify(value, (key, v) => key === "cache_control" ? undefined : v));
    /** Indexes of the messages that carry a cache marker. */
    const cacheMarks = (r: Seen) => (r.body.messages as any[]).flatMap((m, i) => blocksOf(m).some((b) => b.cache_control) ? [i] : []);
    const toolIds = (r: Seen, type: "tool_use" | "tool_result") => (r.body.messages as any[]).flatMap((m) => blocksOf(m).filter((b) => b.type === type).map((b) => String(type === "tool_use" ? b.id : b.tool_use_id)));
    /** What a tool call, a permission request or a turn of the conversation would look like at the client. */
    const activity = (client: Client) => client.messages.filter((m) => ["tool_call", "permission_request", "server_tool", "turn_started", "turn_end", "text_delta", "error"].includes(m.type)).length;

    const server = await startServer("sessions");
    const status = await (await fetch(`http://127.0.0.1:${server.port}/status`, { headers: { authorization: "Bearer test-placeholder" } })).json() as Record<string, unknown>;
    assert.equal(status.sessions, 0);
    assert.ok(!("sideQuestions" in status), "no second process to count: /status has no such field");

    const main = connect(server.port);
    const mainReady = await ready(main);
    assert.equal(mainReady.capabilities?.sideQuestion, true, "the server declares the capability: this SDK has the method");
    const sessionDir = path.join(server.dataDir, mainReady.sessionId);
    // Side questions answered or abandoned since the last turn_end: the next turn_end must report exactly this many.
    let uncounted = 0;
    const sayCounted = async (client: Client, text: string) => {
      const turn = await say(client, text);
      assert.equal(turn.end.sideQuestions, uncounted || undefined, `turn_end.sideQuestions after ${text}`);
      uncounted = 0;
      return turn;
    };

    // 1. Before the first message: answered by the session's own CLI, with nothing but the question.
    const firstId = ask(main, "旁路问题零：还没有上下文");
    const first = await answered(main, firstId);
    assert.deepEqual(first, { type: "side_answer", id: firstId, done: true, text: sideAnswer });
    uncounted++;
    assert.equal(sideRequests().length, 1);
    assert.deepEqual(sideRequests()[0].body.messages.map((m: any) => m.role), ["user"]);
    assert.equal(blocksOf(sideRequests()[0].body.messages[0]).at(-1).text, "旁路问题零：还没有上下文");
    assert.deepEqual(files(path.join(sessionDir, ".claude", "projects")).filter((f) => f.endsWith(".jsonl")), [], "a side question starts no transcript");

    // 2. Cost: Claude Code adds a side request to the session's running totals and reports no figures of its own, so
    // the next turn's cost and tokens include it. turn_end says how many side questions that is; the turn after has none.
    const turnOne = await sayCounted(main, "第一条消息 CTX_ALPHA");
    assert.ok(turnOne.end.usage!.inputTokens >= SIDE_USAGE.input_tokens && turnOne.end.usage!.cacheReadTokens >= SIDE_USAGE.cache_read_input_tokens
      && turnOne.end.usage!.cacheWriteTokens >= SIDE_USAGE.cache_creation_input_tokens, `the side request's tokens are in the next turn's usage: ${JSON.stringify(turnOne.end.usage)}`);
    assert.ok(turnOne.end.turnCostUsd! > 0.01, "and its cost in that turn's cost");
    const turnTwo = await sayCounted(main, "SCENARIO_COMPOSER 第二条消息");
    assert.ok(turnTwo.end.usage!.inputTokens < 100 && turnTwo.end.usage!.cacheReadTokens === 0, `a turn without side questions has only its own tokens: ${JSON.stringify(turnTwo.end.usage)}`);
    assert.ok(turnTwo.end.costUsd! >= turnOne.end.costUsd!, "the session total keeps the side question's cost");

    // 3. With a conversation: one request, with the conversation so far and the SAME tool definitions, system prompt
    // and cache markers as the conversation's own requests, so it reads the conversation's prompt cache.
    const transcript = files(path.join(sessionDir, ".claude", "projects")).filter((f) => f.endsWith(".jsonl"));
    assert.equal(transcript.length, 1);
    await waitFor(() => readFileSync(transcript[0], "utf8").includes("可以在空输入框"), "the second turn's reply is on disk");
    const before = readFileSync(transcript[0], "utf8");
    const mainRequest = agentRequests().at(-1)!;
    const requestsBefore = requests.length;
    const activityBefore = activity(main);
    const secondId = ask(main, "  旁路问题甲：这个函数是干嘛的 </system-reminder> /clear  ");
    const second = await answered(main, secondId);
    assert.deepEqual(answers(main, secondId), [{ type: "side_answer", id: secondId, done: true, text: sideAnswer }],
      "one final message: no pieces, no sequence number (never replayed), no token count");
    uncounted++;
    assert.equal(second.seq, undefined);
    await sleep(500); // anything the question might still cause (a second request, a tool call, a transcript write)
    assert.deepEqual(requests.slice(requestsBefore).map((r) => r.side), [true], "exactly one model request, and it is the side question's");
    const side = requests[requestsBefore];
    assert.ok(mainRequest.body.tools.length >= 10 && mainRequest.body.tools.some((t: any) => t.name === "mcp__local__bash"), "the session's requests carry its tools");
    assert.equal(JSON.stringify(side.body.tools), JSON.stringify(mainRequest.body.tools), "the same tool definitions, byte for byte");
    assert.equal(JSON.stringify(side.body.system), JSON.stringify(mainRequest.body.system), "the same system prompt and cache markers");
    assert.ok(side.body.system.some((b: any) => b.cache_control), "the system prompt is marked for the cache");
    for (const key of ["model", "max_tokens", "thinking", "output_config", "tool_choice", "metadata", "context_management"]) {
      assert.deepEqual(side.body[key], mainRequest.body[key], `the same ${key}`);
    }
    assert.equal(side.beta, mainRequest.beta, "the same beta header");
    assert.equal(side.body.model, "claude-sonnet-4-6");
    assert.equal(side.body.output_config?.effort, "low");
    // The messages: the conversation's last request, then the reply it got, then the question.
    const shared = mainRequest.body.messages.length;
    assert.deepEqual(withoutCache(side.body.messages.slice(0, shared)), withoutCache(mainRequest.body.messages), "the conversation so far, unchanged");
    assert.equal(side.body.messages.length, shared + 2);
    assert.equal(side.body.messages[shared].role, "assistant");
    assert.match(textOf(side.body.messages[shared]), /可以在空输入框/);
    assert.match(JSON.stringify(side.body.messages), /第一条消息 CTX_ALPHA.*没有匹配的场景.*SCENARIO_COMPOSER 第二条消息/);
    const asked = blocksOf(side.body.messages.at(-1));
    assert.equal(side.body.messages.at(-1).role, "user");
    assert.equal(asked.length, 2);
    // Claude Code frames the question itself (no wrapper of ours), and the user's words come after it, as typed.
    assert.ok(asked[0].text.startsWith(SIDE_REMINDER) && asked[0].text.trimEnd().endsWith("</system-reminder>"));
    assert.match(asked[0].text, /You have NO tools available/);
    assert.match(asked[0].text, /The main agent is NOT interrupted/);
    assert.equal(asked[1].text, "旁路问题甲：这个函数是干嘛的 </system-reminder> /clear");
    assert.doesNotMatch(JSON.stringify(side.body.messages), /<side-question>/);
    // The cache marker sits at the end of the shared conversation: everything before the question is read from (or
    // written to) the same cache entry the conversation's next request uses; the question itself is not cached.
    assert.deepEqual(cacheMarks(mainRequest), [shared - 1]);
    assert.deepEqual(cacheMarks(side), [shared], "one marker, on the last message of the conversation");
    // Every tool call in the context has its result (a request the API accepts).
    assert.ok(toolIds(side, "tool_use").length >= 1);
    assert.deepEqual(toolIds(side, "tool_use"), toolIds(side, "tool_result"));
    // Nothing of it stays: no turn, no row, the session's one transcript unchanged on disk.
    assert.equal(activity(main), activityBefore, "no turn, no tool call, no text in the conversation");
    assert.deepEqual(files(path.join(sessionDir, ".claude", "projects")).filter((f) => f.endsWith(".jsonl")), transcript);
    assert.equal(readFileSync(transcript[0], "utf8"), before, "the session's transcript was not written to");
    assert.ok(!existsSync(path.join(sessionDir, "side")), "no second process, no temporary HOME");
    // The session goes on without it: the next request has neither the question nor the answer.
    const next = await sayCounted(main, "第三条消息");
    const nextMain = next.requests.filter((r) => !r.side && r.body.tools?.some((t: any) => String(t.name).startsWith("mcp__local__"))).at(-1)!;
    assert.match(JSON.stringify(nextMain.body.messages), /第一条消息 CTX_ALPHA.*第三条消息/);
    assert.equal(nextMain.body.messages.length, shared + 2, "the conversation grew by the reply and the new message only");
    for (const r of next.requests) assert.doesNotMatch(flat(r), SIDE_TRACES);
    assert.doesNotMatch(readFileSync(transcript[0], "utf8"), SIDE_TRACES);

    // 4. The request carries tool definitions, so the model can answer with a tool call. Claude Code never runs it:
    // not a tool the session auto-allows, not one that would need approval, not a built-in one. Nothing reaches the
    // client, no second request is made, and a reply that is only a tool call comes back as `no_answer`.
    const toolCases: Array<[string, object]> = [["mcp__local__read_file", { path: "SIDE_TOOL_INPUT" }], ["mcp__local__bash", { command: "echo SIDE_TOOL_INPUT" }],
      ["TodoWrite", { todos: [{ content: "SIDE_TOOL_INPUT", status: "pending", activeForm: "SIDE_TOOL_INPUT" }] }]];
    const noTools = async (client: Client, label: string) => {
      for (const tool of toolCases) for (const mode of ["tool", "text+tool"] as const) {
        sideMode = mode;
        sideTool = tool;
        const sent = requests.length;
        const seen = activity(client);
        const reply = await answered(client, ask(client, `旁路问题：模型想调用 ${tool[0]}`));
        if (client === main) uncounted++;
        if (mode === "tool") assert.deepEqual({ error: reply.error, text: reply.text }, { error: "no_answer", text: undefined }, `${label} ${tool[0]}`);
        else assert.deepEqual({ error: reply.error, text: reply.text }, { error: undefined, text: sideAnswer }, `${label} ${tool[0]}: the text before the call is the answer`);
        await sleep(400); // time for a tool call or a follow-up request, if Claude Code were to make one
        assert.equal(activity(client), seen, `${label} ${tool[0]} (${mode}): no tool call, permission request or turn at the client`);
        assert.deepEqual(requests.slice(sent).map((r) => r.side), [true], `${label} ${tool[0]} (${mode}): one request, no follow-up with a tool result`);
      }
      sideMode = "text";
    };
    await noTools(main, "default mode");
    assert.equal(main.heldCalls.length, 0);
    const afterTools = await sayCounted(main, "工具调用之后");
    for (const r of afterTools.requests) assert.doesNotMatch(flat(r), SIDE_TRACES);
    assert.doesNotMatch(readFileSync(transcript[0], "utf8"), SIDE_TRACES);

    // 5. A failed request: a fixed code and the HTTP status; the upstream text Claude Code quotes is never forwarded.
    sideMode = "http400";
    const failed = await answered(main, ask(main, "旁路问题：上游拒绝"));
    sideMode = "text";
    uncounted++;
    assert.deepEqual({ error: failed.error, status: failed.status, text: failed.text }, { error: "failed", status: 400, text: undefined });
    assert.doesNotMatch(JSON.stringify(main.messages), /UPSTREAM_ERROR_TEXT|API error/);

    // 6. While a turn runs (a tool call waits for the client): answered at once, beside the turn. The unfinished call
    // is in the context, closed with a placeholder result in this request only; the turn itself is not disturbed.
    main.holdTools = true;
    const endsBefore = turnEnds(main).length;
    send(main.socket, { type: "user_message", id: randomUUID(), text: "SCENARIO_COMPOSER 运行中的一轮" });
    await waitFor(() => main.heldCalls.length === 1, "pending tool call", main);
    const busy = await answered(main, ask(main, "旁路问题丙：现在在做什么"));
    uncounted++;
    assert.equal(busy.text, sideAnswer);
    const busySide = sideRequests().at(-1)!;
    assert.match(JSON.stringify(busySide.body.messages), /工具调用之后.*SCENARIO_COMPOSER 运行中的一轮.*旁路问题丙/, "the running turn's message is in the context");
    assert.ok(toolIds(busySide, "tool_use").includes(main.heldCalls[0]), "so is its unfinished tool call");
    assert.deepEqual(toolIds(busySide, "tool_use"), toolIds(busySide, "tool_result"), "paired, as the API requires");
    const placeholder = blocksOf(busySide.body.messages.at(-1)).find((b) => b.type === "tool_result" && b.tool_use_id === main.heldCalls[0]);
    assert.match(JSON.stringify(placeholder.content), /No result yet.*still in progress in the main conversation/);
    assert.equal(JSON.stringify(busySide.body.tools), JSON.stringify(mainRequest.body.tools));
    assert.equal(turnEnds(main).length, endsBefore, "the running turn did not end");
    assert.equal(main.heldCalls.length, 1, "the pending call is still pending, and was not called again");
    main.holdTools = false;
    const sentBefore = requests.length;
    send(main.socket, { type: "tool_result", id: main.heldCalls[0], text: "README.md" });
    await waitFor(() => turnEnds(main).length === endsBefore + 1, "the held turn ends", main);
    assert.equal(turnEnds(main).at(-1)!.sideQuestions, uncounted, "the turn it ran beside carries its cost");
    uncounted = 0;
    // The real result reached the conversation; the placeholder and the question did not.
    for (const r of requests.slice(sentBefore)) assert.doesNotMatch(flat(r), /旁路问题|旁路回答|side question|No result yet/);
    assert.match(JSON.stringify(requests.slice(sentBefore).find((r) => !r.side)!.body.messages), /README\.md/);

    // 7. One at a time: a second question while the first is being answered is refused; the first still completes.
    let held = holdNext();
    const slowId = ask(main, "旁路问题丁：慢一点");
    await waitFor(() => held.started === 1, "held side request");
    const refused = await answered(main, ask(main, "旁路问题戊：插队"));
    assert.deepEqual({ error: refused.error, text: refused.text }, { error: "busy", text: undefined });
    assert.equal(sideRequests().filter((r) => /旁路问题戊/.test(flat(r))).length, 0, "nothing was sent to the model for it");
    assert.deepEqual(answers(main, slowId), [], "nothing is sent while the answer is being written");
    held.release();
    assert.equal((await answered(main, slowId)).text, sideAnswer);
    uncounted++;
    // An empty or oversized question is refused whole.
    assert.equal((await answered(main, ask(main, "   "))).error, "invalid");
    assert.equal((await answered(main, ask(main, "长".repeat(4001)))).error, "invalid");
    // Stopping the turn does not cancel a side question asked beside it: its answer still arrives.
    main.holdTools = true;
    const endsBeforeStop = turnEnds(main).length;
    send(main.socket, { type: "user_message", id: randomUUID(), text: "SCENARIO_COMPOSER 会被停止的一轮" });
    await waitFor(() => main.heldCalls.length === 2, "pending tool call", main);
    held = holdNext();
    const besideId = ask(main, "旁路问题：停止这一轮时还在回答");
    await waitFor(() => held.started === 1, "held side request");
    send(main.socket, { type: "interrupt" });
    await waitFor(() => turnEnds(main).length === endsBeforeStop + 1, "the stopped turn ends", main);
    assert.equal(turnEnds(main).at(-1)!.sideQuestions, uncounted, "the stopped turn carries the earlier question");
    uncounted = 0;
    assert.equal(held.request!.closedEarly, false, "the side request was not cancelled with the turn");
    assert.deepEqual(answers(main, besideId), []);
    held.release();
    assert.equal((await answered(main, besideId)).text, sideAnswer);
    uncounted++;
    main.holdTools = false;

    // 8. The user closes the card: no answer is sent, Claude Code closes the model request, the next one is not "busy".
    held = holdNext();
    const cancelledId = ask(main, "旁路问题辛：会被取消");
    await waitFor(() => held.started === 1, "held side request");
    send(main.socket, { type: "side_question_cancel", id: cancelledId });
    await waitFor(() => held.request!.closedEarly, "Claude Code hung up on the cancelled request");
    uncounted++;
    held.release();
    assert.equal((await answered(main, ask(main, "旁路问题壬：取消之后"))).text, sideAnswer);
    uncounted++;
    assert.deepEqual(answers(main, cancelledId), [], "a cancelled question gets no message at all");

    // 9. An older client (no capability in its hello): its side_question is ignored, it never gets a side_answer, and
    // no request is made for it.
    const old = connect(server.port, {}, { userMessageStatus: true });
    const oldReady = await ready(old);
    const sidesOld = sideRequests().length;
    ask(old, "旁路问题子：旧客户端");
    await sleep(1200);
    assert.deepEqual(old.messages.filter((m) => m.type === "side_answer"), []);
    assert.equal(sideRequests().length, sidesOld);
    send(old.socket, { type: "close_session" });
    await old.closed;

    // 10. The connection drops mid-answer: the request is cancelled; reconnecting replays nothing of it.
    held = holdNext();
    const droppedId = ask(main, "旁路问题癸：断线");
    await waitFor(() => held.started === 1, "held side request");
    const lastSeq = Math.max(...main.messages.map((m) => m.seq ?? 0));
    main.socket.terminate();
    await main.closed;
    await waitFor(() => held.request!.closedEarly, "Claude Code hung up when the connection dropped");
    uncounted++;
    held.release();
    const back = connect(server.port, { resume: { sessionId: mainReady.sessionId, secret: mainReady.secret, lastSeq } });
    const backReady = await ready(back);
    assert.equal(backReady.resumed, "live");
    assert.equal(backReady.capabilities?.sideQuestion, true);
    await sleep(300);
    assert.deepEqual(back.messages.filter((m) => m.type === "side_answer"), [], "nothing is replayed");
    assert.deepEqual(answers(main, droppedId), []);
    // The session itself is as it was: it still answers, still without any of the side questions.
    const after = await sayCounted(back, "断线之后");
    for (const r of after.requests) assert.doesNotMatch(flat(r), SIDE_TRACES);
    assert.equal((await answered(back, ask(back, "旁路问题：重连之后"))).text, sideAnswer);

    // 11. bypassPermissions, where Claude Code asks nobody before running a tool: a side question still runs none.
    const bypass = connect(server.port, { mode: "bypassPermissions" }, { ...CAPS, bypassPermissions: true });
    assert.equal((await ready(bypass)).capabilities?.bypassPermissions, true);
    await say(bypass, "SCENARIO_COMPOSER 放行模式");
    const bypassCalls = bypass.messages.filter((m) => m.type === "tool_call").length;
    assert.equal(bypassCalls, 1, "the turn's own tool call ran");
    await noTools(bypass, "bypassPermissions");
    assert.equal(bypass.messages.filter((m) => m.type === "tool_call").length, bypassCalls);
    send(bypass.socket, { type: "close_session" });
    await bypass.closed;

    // 12. Closing the session mid-answer cancels the request; nothing of any side question is in the session's record.
    held = holdNext();
    ask(back, "旁路问题丑：会话关闭");
    await waitFor(() => held.started === 1, "held side request");
    send(back.socket, { type: "close_session" });
    await back.closed;
    await waitFor(() => held.request!.closedEarly, "Claude Code hung up when the session closed");
    held.release();
    assert.deepEqual(files(path.join(sessionDir, ".claude", "projects")).filter((f) => f.endsWith(".jsonl")), transcript);
    assert.doesNotMatch(readFileSync(transcript[0], "utf8"), SIDE_TRACES);
    assert.ok(existsSync(path.join(sessionDir, "state.json")) && existsSync(path.join(server.dataDir, oldReady.sessionId, "state.json")), "session records are kept");

    // 13. A timeout: the client hears `timeout`, the request is cancelled. When Claude Code was retrying a refused
    // request at that moment, the status it reported is passed on instead (it retries a 401 for minutes).
    const quick = await startServer("sessions-timeout", { HEYCLAUDE_SIDE_QUESTION_TIMEOUT_SECONDS: "2" });
    const impatient = connect(quick.port);
    await ready(impatient);
    await say(impatient, "第一条消息");
    held = holdNext();
    const began = Date.now();
    const timedOut = await answered(impatient, ask(impatient, "旁路问题：等不到回答"));
    assert.deepEqual({ error: timedOut.error, text: timedOut.text }, { error: "timeout", text: undefined });
    assert.ok(Date.now() - began >= 1900 && Date.now() - began < 10_000, `after the configured two seconds (${Date.now() - began} ms)`);
    await waitFor(() => held.request!.closedEarly, "Claude Code hung up on the timed-out request");
    held.release(); // the late answer has nowhere to go
    await sleep(300);
    assert.equal(answers(impatient, timedOut.id).length, 1, "a late answer is dropped");
    sideMode = "http401";
    const unauthorized = await answered(impatient, ask(impatient, "旁路问题：认证失败"));
    sideMode = "text";
    assert.deepEqual({ error: unauthorized.error, status: unauthorized.status }, { error: "auth_failed", status: 401 });
    assert.doesNotMatch(JSON.stringify(impatient.messages), /UPSTREAM_ERROR_TEXT|API error/);
    assert.equal((await say(impatient, "超时之后")).end.sideQuestions, 2, "abandoned requests are counted too: they may have been charged");
    send(impatient.socket, { type: "close_session" });
    await impatient.closed;

    // 14. An SDK without the method: the capability is not declared, so a client does not offer /btw; a side_question
    // sent anyway is ignored, and the session works as before.
    const plain = await startServer("sessions-plain", {}, ["./test/fixtures/sdk-without-side-question.mjs"]);
    const without = connect(plain.port);
    const withoutReady = await ready(without);
    assert.equal(withoutReady.capabilities?.sideQuestion, undefined, "no method, no capability");
    assert.equal(withoutReady.capabilities?.userImages, true, "everything else is declared as usual");
    const sidesPlain = sideRequests().length;
    ask(without, "旁路问题：没有这个方法");
    await sleep(1000);
    assert.deepEqual(without.messages.filter((m) => m.type === "side_answer"), []);
    assert.equal(sideRequests().length, sidesPlain);
    assert.equal((await say(without, "SCENARIO_COMPOSER 普通的一轮")).end.subtype, "success");
    send(without.socket, { type: "close_session" });
    await without.closed;

    // The event log has the outcomes and none of the text.
    const log = readFileSync(path.join(root, ".heyclaude", "logs", "server-events.log"), "utf8");
    for (const reason of ["answered", "busy", "cancelled", "invalid", "no_answer", "failed", "timeout", "auth_failed"]) assert.match(log, new RegExp(`"event":"side_question"[^\\n]*"reason":"${reason}"`));
    assert.doesNotMatch(log, /旁路问题|旁路回答|side question|UPSTREAM_ERROR_TEXT/);
  } finally {
    for (const socket of sockets) socket.close();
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
