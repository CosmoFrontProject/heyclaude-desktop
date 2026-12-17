import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { send, type ServerMsg } from "../src/protocol.js";
import { Workspace } from "../src/client/tools.js";

// Real SDK subprocesses, but all model requests terminate at the loopback mock.
test("SDK delegates with only local tools, attributes results, and interrupts child work", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-sdk-agent-"));
  const children: ChildProcess[] = [];
  let socket: WebSocket | undefined;
  let proxy: http.Server | undefined;
  const start = async (args: string[], env: NodeJS.ProcessEnv, pattern: RegExp) => {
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
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`Test process exited: ${stderr}`)); });
    });
  };
  try {
    await writeFile(path.join(root, "fixture.txt"), "fixture content");
    const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
    const requests: Array<{ child: boolean; names: string[]; results: Array<{ id: string; text: string; images: any[] }> }> = [];
    const searchDefinitions = new Map<string, any>();
    let systemInstructions = "";
    proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (req.url?.startsWith("/v1/messages") && !req.url.includes("count_tokens")) {
          const parsed = JSON.parse(body.toString());
          systemInstructions = JSON.stringify(parsed.system);
          for (const definition of parsed.tools ?? []) {
            if (["mcp__local__grep", "mcp__local__glob", "mcp__local__edit_file", "mcp__local__bash", "mcp__local__monitor"].includes(definition.name)) searchDefinitions.set(definition.name, definition);
          }
          const userText = (parsed.messages ?? []).filter((m: any) => m.role === "user")
            .flatMap((m: any) => typeof m.content === "string" ? [m.content] : m.content.filter((b: any) => b.type === "text").map((b: any) => b.text)).join("\n");
          const results = (parsed.messages ?? []).flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
            .filter((b: any) => b.type === "tool_result")
            .map((b: any) => ({ id: b.tool_use_id, text: typeof b.content === "string" ? b.content :
              (b.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n"),
              images: Array.isArray(b.content) ? b.content.filter((c: any) => c.type === "image") : [] }));
          requests.push({ child: userText.includes("HEYCLAUDE_MOCK_AGENT_TASK"), names: (parsed.tools ?? []).map((t: any) => t.name), results });
        }
        const upstream = http.request({ hostname: "127.0.0.1", port: Number(mock[1]), path: req.url, method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${mock[1]}` } }, (reply) => {
          res.writeHead(reply.statusCode ?? 500, reply.headers);
          reply.pipe(res);
        });
        upstream.on("error", () => { res.writeHead(502); res.end(); });
        upstream.end(body);
      });
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as net.AddressInfo).port;
    const reservation = net.createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    await start(["--import", "tsx", "src/server/server.ts"], {
      PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxyPort}`,
    }, /heyClaude server on/);
    const workspace = new Workspace(root);
    const messages: ServerMsg[] = [];
    let interruptNext = false;
    let interruptedTool: Extract<ServerMsg, { type: "tool_call" }> | undefined;
    socket = new WebSocket(`ws://127.0.0.1:${port}`);
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ServerMsg;
      messages.push(message);
      if (message.type !== "tool_call") return;
      if (interruptNext) {
        interruptedTool = message;
        interruptNext = false;
        send(socket!, { type: "interrupt" });
      } else {
        assert.equal(message.name, "read_file");
        void workspace.run(message.name, message.input).then((result) => send(socket!, { type: "tool_result", id: message.id, ...result }));
      }
    });
    await once(socket, "open");
    send(socket, { type: "hello", token: "test-placeholder", apiKey: "test-placeholder", model: "claude-sonnet-4-6",
      workspace: { root, platform: process.platform, shell: "/bin/sh" } });
    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 2000 && !predicate(); i++) {
        const error = messages.find((m) => m.type === "error");
        assert.equal(error, undefined);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(predicate(), `SDK mock run did not settle: ${messages.map((message) => message.type).join(", ")}`);
    };
    await waitFor(() => messages.some((m) => m.type === "ready"));
    assert.equal(messages.find((m) => m.type === "ready")?.capabilities?.toolResultContent, true);
    send(socket, { type: "user_message", text: "SCENARIO_AGENT" });
    await waitFor(() => messages.some((m) => m.type === "turn_end"));
    const agent = messages.find((m) => m.type === "server_tool" && m.name === "agent");
    assert.ok(agent?.type === "server_tool");
    assert.equal(agent.input.subagent_type, "local-task");
    const local = messages.filter((m) => m.type === "tool_call");
    assert.equal(local.length, 1);
    assert.equal(local[0].parentId, agent.id);
    assert.deepEqual(local[0].input, { path: "." });
    const resultIndex = messages.findIndex((m) => m.type === "server_tool_result" && m.id === agent.id);
    assert.ok(resultIndex > 0);
    assert.ok(!messages.slice(0, resultIndex).some((m) => m.type === "text_delta"), "child text leaked into main chat");
    const final = messages.flatMap((m) => m.type === "text_delta" ? [m.text] : []).join("");
    assert.match(final, /^主任务收到子任务结果：/);
    assert.match(final, /子任务已读取项目目录/);
    assert.match(final, /fixture\.txt/);
    const expected = ["read_file", "write_file", "edit_file", "glob", "grep", "web_fetch", "bash", "task_output", "task_stop", "monitor", "schedule_wakeup",
      "schedule_task", "list_scheduled_tasks", "update_scheduled_task", "delete_scheduled_task", "notify_user",
      "notebook_edit", "enter_worktree", "exit_worktree", "lsp"].map((name) => `mcp__local__${name}`).concat("WebSearch").sort();
    const childRequests = requests.filter((r) => r.child);
    assert.ok(childRequests.length >= 2);
    for (const request of childRequests) assert.deepEqual([...request.names].sort(), expected);
    for (const request of requests.filter((r) => !r.child && r.names.length)) {
      assert.deepEqual([...request.names].sort(), [...expected, "Agent", "TodoWrite", "AskUserQuestion", "ExitPlanMode"].sort());
    }
    // Inspect the real SDK wire schemas, rather than assuming the server's Zod fields survive conversion.
    for (const name of ["grep", "glob"]) {
      const definition = searchDefinitions.get(`mcp__local__${name}`);
      assert.ok(definition, `${name} definition reached the loopback model`);
      const limit = definition.input_schema.properties.max_results;
      assert.equal(limit.type, "integer");
      assert.equal(limit.minimum, 1);
      assert.equal(limit.maximum, 100_000);
      assert.match(definition.description, /20-second.*100000/);
    }
    for (const name of ["bash", "monitor"]) {
      const schema = searchDefinitions.get(`mcp__local__${name}`).input_schema;
      assert.equal(schema.properties.description.type, "string");
      assert.match(schema.properties.description.description, /10 words/);
      assert.deepEqual(schema.required, ["command"]);
    }
    const grepDefinition = searchDefinitions.get("mcp__local__grep");
    assert.equal(grepDefinition.input_schema.properties.files_only.type, "boolean");
    assert.match(grepDefinition.description, /JavaScript regular expression/);
    assert.match(grepDefinition.description, /clipped around the first match/);
    // edit_file keeps the single-replacement fields and adds an all-or-nothing edits array.
    const editDefinition = searchDefinitions.get("mcp__local__edit_file");
    assert.ok(editDefinition, "edit_file definition reached the loopback model");
    assert.deepEqual(editDefinition.input_schema.required, ["path"]);
    const edits = editDefinition.input_schema.properties.edits;
    assert.equal(edits.type, "array");
    assert.equal(edits.minItems, 1);
    assert.equal(edits.maxItems, 100);
    assert.deepEqual([...edits.items.required].sort(), ["new_string", "old_string"]);
    assert.equal(editDefinition.input_schema.properties.old_string.type, "string");
    assert.match(editDefinition.description, /matches must not overlap.*only if all of them match/);

    const endCount = () => messages.filter((m) => m.type === "turn_end").length;
    interruptNext = true;
    send(socket, { type: "user_message", text: "SCENARIO_AGENT" });
    await waitFor(() => !!interruptedTool && endCount() === 2);
    assert.ok(interruptedTool!.parentId);
    const interruptedAgent = messages.find((m) => m.type === "server_tool_result" && m.id === interruptedTool!.parentId && m.isError);
    assert.ok(interruptedAgent, "interrupt must finish the child card as cancelled");
    // A cancelled child cannot resume when a late result arrives.
    send(socket, { type: "tool_result", id: interruptedTool!.id, text: "late result" });
    send(socket, { type: "user_message", text: "SCENARIO_AGENT" });
    await waitFor(() => endCount() === 3);
    assert.equal(messages.filter((m) => m.type === "tool_call").length, 3);
    assert.equal(messages.filter((m) => m.type === "turn_end").at(-1)?.subtype, "success");
    assert.ok(!messages.some((m) => m.type === "error"), "intentional interruption must not report an SDK failure");

    await t.test("a budgeted large read_file page reaches the model without persisted-output", async () => {
      const source = Array.from({ length: 2000 }, (_, i) => `fixture-line-${i + 1}: ${"large-file-content ".repeat(4)}`).join("\n");
      assert.ok(source.length > 100_000);
      await writeFile(path.join(root, "README.md"), source);
      const page = await workspace.run("read_file", { path: "README.md" });
      assert.equal(page.isError, undefined);
      assert.ok(page.text.length > 40_000, "exercise a full page near the SDK threshold");
      assert.ok(page.text.length <= 45_000);
      assert.ok(Buffer.byteLength(page.text) <= 50 * 1024);
      assert.match(page.text, /^\[Showing lines 1-\d+ of 2000\. Use offset=\d+ to continue\.\]/);

      send(socket!, { type: "user_message", text: "SCENARIO_RECONNECT" });
      await waitFor(() => endCount() === 4);
      const call = messages.findLast((m) => m.type === "tool_call" && m.name === "read_file");
      assert.ok(call?.type === "tool_call");
      assert.deepEqual(call.input, { path: "README.md" });
      const received = requests.flatMap((request) => request.results).find((result) => result.id === call.id);
      assert.ok(received, "the loopback model endpoint received the tool result");
      assert.doesNotMatch(received.text, /<persisted-output>/);
      // The installed CLI sometimes appends its own remaining-token reminder to the tool result.
      // Ignore only that exact SDK suffix; every executor byte must still arrive unchanged.
      const modelText = received.text.replace(/\n\n<system-reminder>\n<total_tokens>\d+ tokens left<\/total_tokens>\n<\/system-reminder>$/, "");
      assert.equal(modelText, page.text);
    });
    await t.test("image read_file content reaches the real SDK model request without persisted-output", async () => {
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlK3z8AAAAASUVORK5CYII=", "base64");
      // Trailing bytes leave the PNG readable while pushing base64 well beyond the text-result budget.
      const bytes = Buffer.concat([png, Buffer.alloc(100_000)]);
      await writeFile(path.join(root, "README.md"), bytes);
      send(socket!, { type: "user_message", text: "SCENARIO_RECONNECT" });
      await waitFor(() => endCount() === 5);
      const call = messages.findLast((m) => m.type === "tool_call" && m.name === "read_file");
      assert.ok(call?.type === "tool_call");
      const received = requests.flatMap((request) => request.results).find((result) => result.id === call.id);
      assert.ok(received, "the loopback model endpoint received the image tool result");
      assert.doesNotMatch(received.text, /<persisted-output>/);
      assert.deepEqual(received.images, [{ type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } }]);
      assert.match(systemInstructions, /mark finished work complete and remove skipped items/);
      assert.match(systemInstructions, /continue any work that does not depend on its result, then end your turn/i);
      assert.match(systemInstructions, /Timed out waiting for the client/);
      assert.match(systemInstructions, /side effects on that computer are unknown/);
      assert.match(systemInstructions, /Do not blindly rerun commands with side effects/);
      assert.match(systemInstructions, /Reply in the language the user types in/);
      assert.match(systemInstructions, /compaction summaries are often English; they do not change it/);
    });
    await workspace.close();
  } finally {
    if (socket && socket.readyState === WebSocket.OPEN) {
      const closed = once(socket, "close");
      socket.close();
      await closed;
    } else socket?.terminate();
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
    if (proxy) { proxy.closeAllConnections(); await new Promise<void>((resolve) => proxy!.close(() => resolve())); }
    // The SDK CLI may still be flushing MCP logs under root for a moment after its server exits.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// Issue #17, with the real SDK and its bundled CLI against the loopback mock: message IDs, appending while a turn runs,
// interrupting with a queued message, a message sent right after an interrupt, and skipping a question.
test("user message IDs, appended messages, interrupts with queued messages and skipped questions", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-sdk-messages-"));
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
    await writeFile(path.join(root, "README.md"), "readme content");
    const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
    // Every user text and tool result the model was sent, to see what reached it.
    const seen: string[] = [];
    proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (req.url?.startsWith("/v1/messages") && !req.url.includes("count_tokens")) {
          const parsed = JSON.parse(body.toString());
          for (const m of parsed.messages ?? []) {
            for (const block of typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content) {
              if (block.type === "text") seen.push(block.text);
              if (block.type === "tool_result") seen.push(typeof block.content === "string" ? block.content : JSON.stringify(block.content));
            }
          }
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
    const workspace = new Workspace(root);
    const messages: ServerMsg[] = [];
    // Local read_file calls are held until released, so a turn can be kept running.
    const heldCalls: Array<Extract<ServerMsg, { type: "tool_call" }>> = [];
    let holdCalls = false;
    const answer = (call: Extract<ServerMsg, { type: "tool_call" }>) =>
      void workspace.run(call.name, call.input).then((result) => send(socket, { type: "tool_result", id: call.id, ...result }));
    const connect = (hello: Record<string, unknown>) => {
      const next = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(next);
      next.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as ServerMsg;
        messages.push(message);
        if (message.type === "tool_call") { if (holdCalls) heldCalls.push(message); else answer(message); }
      });
      next.once("open", () => send(next, { type: "hello", token: "test-placeholder", apiKey: "test-placeholder", model: "claude-sonnet-4-6",
        workspace: { root, platform: process.platform, shell: "/bin/sh" }, capabilities: { cancel: true, userMessageStatus: true }, ...hello } as never));
      return next;
    };
    let socket = connect({});
    const waitFor = async (predicate: () => boolean, what: string) => {
      for (let i = 0; i < 2000 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(predicate(), `${what}: ${messages.map((m) => m.type === "user_message_status" ? `status:${m.state}` : m.type).join(", ")}`);
    };
    const ends = () => messages.filter((m) => m.type === "turn_end").length;
    const states = (id: string) => messages.flatMap((m) => m.type === "user_message_status" && m.id === id ? [m.state] : []);
    await waitFor(() => messages.some((m) => m.type === "ready"), "ready");
    const ready = messages.find((m) => m.type === "ready");
    assert.ok(ready?.type === "ready");
    assert.equal(ready.capabilities?.userMessageIds, true);
    assert.equal(ready.capabilities?.queuedMessages, true);

    // 1. An ID sent twice is one message: one turn, and the duplicate is answered with its state.
    const first = randomUUID();
    send(socket, { type: "user_message", id: first, text: "SCENARIO_SIDEBAR 第一条" });
    send(socket, { type: "user_message", id: first, text: "SCENARIO_SIDEBAR 第一条" });
    await waitFor(() => ends() === 1 && states(first).includes("delivered"), "first turn");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(ends(), 1, "the resent ID did not start a second turn");
    assert.deepEqual(states(first).slice(0, 2), ["queued", "queued"], "the duplicate is answered with the state it had");
    assert.equal(seen.filter((text) => text.includes("第一条")).length > 0, true);

    // 2. A message appended while a local call is pending reaches the same turn: queued, then delivered, one turn_end.
    holdCalls = true;
    send(socket, { type: "user_message", id: randomUUID(), text: "SCENARIO_RECONNECT 读一下" });
    await waitFor(() => heldCalls.length === 1, "held call");
    const appended = randomUUID();
    send(socket, { type: "user_message", id: appended, text: "追加：顺便说明文件大小" });
    await waitFor(() => states(appended).includes("queued"), "appended queued");
    assert.ok(!messages.slice(messages.findLastIndex((m) => m.type === "tool_call")).some((m) => m.type === "turn_end"));
    holdCalls = false;
    answer(heldCalls.shift()!);
    await waitFor(() => ends() === 2, "appended turn end");
    assert.ok(states(appended).includes("delivered"), "Claude Code took the appended message in");
    assert.ok(seen.some((text) => text.includes("追加：顺便说明文件大小")), "the appended text reached the model");

    // 3. Interrupting with a queued message cancels it: it never reaches the model and never starts a turn.
    holdCalls = true;
    send(socket, { type: "user_message", id: randomUUID(), text: "SCENARIO_RECONNECT 再读一次" });
    await waitFor(() => heldCalls.length === 1, "second held call");
    const doomed = randomUUID();
    send(socket, { type: "user_message", id: doomed, text: "排队后被停止的消息" });
    await waitFor(() => states(doomed).includes("queued"), "doomed queued");
    await new Promise((resolve) => setTimeout(resolve, 300)); // let the SDK hand it to the CLI's queue
    send(socket, { type: "interrupt" });
    await waitFor(() => ends() === 3 && states(doomed).includes("cancelled"), "interrupted turn end");
    heldCalls.length = 0;
    holdCalls = false;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(ends(), 3, "the cancelled message did not run by itself");
    assert.ok(!states(doomed).includes("delivered"));
    assert.ok(!seen.some((text) => text.includes("排队后被停止的消息")), "the cancelled message never reached the model");

    // 4. A message sent right after an interrupt waits for that turn to end, then runs in its own turn.
    holdCalls = true;
    send(socket, { type: "user_message", id: randomUUID(), text: "SCENARIO_RECONNECT 第三次" });
    await waitFor(() => heldCalls.length === 1, "third held call");
    const afterStop = randomUUID();
    send(socket, { type: "interrupt" });
    send(socket, { type: "user_message", id: afterStop, text: "SCENARIO_SIDEBAR 停下后的新要求" });
    heldCalls.length = 0;
    holdCalls = false;
    await waitFor(() => states(afterStop).includes("delivered") && ends() === 4, "message after the interrupt");
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Held until the interrupted turn's result, it then ran as the next turn: the client sees one turn_end for both.
    assert.equal(ends(), 4, "the interrupted turn did not report its end before the held message's turn");
    assert.deepEqual(states(afterStop), ["queued", "delivered"]);
    assert.equal(messages.findLast((m) => m.type === "turn_end")?.type === "turn_end" && messages.findLast((m) => m.type === "turn_end")!.subtype, "success");
    assert.match(messages.filter((m) => m.type === "text_delta").map((m) => m.text).join(""), /会话侧栏/);

    // 5. Reconnecting names the last message the server received.
    const resumeFrom = messages.at(-1)!.seq!;
    socket.close();
    socket = connect({ resume: { sessionId: ready.sessionId, secret: ready.secret, lastSeq: resumeFrom } });
    await waitFor(() => messages.filter((m) => m.type === "ready").length === 2, "second ready");
    const again = messages.findLast((m) => m.type === "ready");
    assert.ok(again?.type === "ready");
    assert.equal(again.lastUserMessageId, afterStop);

    // 6. A question the CLI lets the user skip: the request says so, and a skipped answer reaches the model as such.
    send(socket, { type: "user_message", id: randomUUID(), text: "SCENARIO_ASK" });
    await waitFor(() => messages.some((m) => m.type === "permission_request" && m.tool === "AskUserQuestion"), "question");
    const ask = messages.findLast((m) => m.type === "permission_request" && m.tool === "AskUserQuestion");
    assert.ok(ask?.type === "permission_request");
    assert.equal(ask.skippable, true);
    send(socket, { type: "permission_response", id: ask.id, decision: "allow", updatedInput: {}, unanswered: { "你希望使用哪种部署方式？": "skipped" } });
    await waitFor(() => ends() === 5, "question turn end");
    assert.ok(seen.some((text) => text.includes("The user skipped this question")), "the model read that the question was skipped");
    assert.ok(!messages.some((m) => m.type === "error"));
    await workspace.close();
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
    if (proxy) { proxy.closeAllConnections(); await new Promise<void>((resolve) => proxy!.close(() => resolve())); }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
