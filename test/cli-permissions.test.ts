import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { send, type ClientMsg, type PermissionRequest } from "../src/protocol.js";

for (const yes of [false, true]) {
  test(`CLI forwards SDK decisions and binds hard approval to one call (--yes=${yes})`, { timeout: 15_000 }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-cli-permission-"));
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    let socket: WebSocket | undefined;
    const messages: ClientMsg[] = [];
    server.on("connection", (s) => {
      socket = s;
      s.on("message", (raw) => {
        const m = JSON.parse(raw.toString()) as ClientMsg;
        messages.push(m);
        if (m.type === "hello") send(s, { type: "ready", sessionId: "permission-test", model: "mock", nativeAuto: false, secret: "fixture-secret", resumed: false });
      });
    });
    const child = spawn(process.execPath, ["--import", "tsx", "src/client/cli.ts", "--workspace", root, "--server", `ws://127.0.0.1:${port}`, ...(yes ? ["--yes"] : [])], {
      env: { PATH: process.env.PATH, HOME: `${root}-home`, ANTHROPIC_API_KEY: "test-placeholder", HEYCLAUDE_TOKEN: "test-placeholder" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "", errors = "";
    child.stdout.on("data", (data) => { output += data.toString(); });
    child.stderr.on("data", (data) => { errors += data.toString(); });
    const exited = once(child, "exit");
    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 800 && !predicate(); i++) {
        assert.equal(child.exitCode, null, `CLI exited early: ${errors}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(predicate(), `CLI timed out: ${output}\n${errors}`);
    };
    const response = (id: string) => messages.find((m) => m.type === "permission_response" && m.id === id) as Extract<ClientMsg, { type: "permission_response" }> | undefined;
    const result = (id: string) => messages.find((m) => m.type === "tool_result" && m.id === id) as Extract<ClientMsg, { type: "tool_result" }> | undefined;
    try {
      await waitFor(() => output.includes("›"));
      assert.equal(messages.find((m) => m.type === "hello")?.mode, "default");
      child.stdin.write("检查当前项目\n");
      await waitFor(() => messages.some((m) => m.type === "user_message"));
      await writeFile(path.join(root, ".env"), "ONLY_TEST_FIXTURE=credential-fixture\n");
      await writeFile(path.join(root, ".env.example"), "EXAMPLE=public-fixture\n");
      send(socket!, { type: "permission_request", id: "credential-permission", toolUseId: "credential-read", tool: "mcp__local__read_file", input: { path: ".env" } });
      await waitFor(() => !!response("credential-permission"));
      assert.equal(response("credential-permission")!.decision, "deny");
      assert.match(response("credential-permission")!.message!, /终端客户端不支持文件工具读取凭据/);
      for (const name of ["read_file", "grep"] as const) {
        send(socket!, { type: "tool_call", id: `direct-${name}`, name, input: { path: ".env", pattern: "." } });
        await waitFor(() => !!result(`direct-${name}`));
        assert.equal(result(`direct-${name}`)!.isError, true);
        assert.doesNotMatch(result(`direct-${name}`)!.text, /ONLY_TEST_FIXTURE/);
      }
      send(socket!, { type: "tool_call", id: "example-read", name: "read_file", input: { path: ".env.example" } });
      await waitFor(() => !!result("example-read"));
      assert.match(result("example-read")!.text, /public-fixture/);
      send(socket!, { type: "tool_call", id: "directory-grep", name: "grep", input: { pattern: "FIXTURE" } });
      await waitFor(() => !!result("directory-grep"));
      assert.doesNotMatch(result("directory-grep")!.text, /ONLY_TEST_FIXTURE/);
      assert.match(result("directory-grep")!.text, /read_file/);
      const request: PermissionRequest = { type: "permission_request", id: "permission-1", toolUseId: "edit-1", tool: "mcp__local__write_file", input: { path: "approved.txt", content: "approved" },
        title: "Claude Code 写入请求", description: "创建测试文件", reason: "SDK 请求确认",
        suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__local__write_file" }], behavior: "allow", destination: "session" }] };
      send(socket!, request);
      if (!yes) {
        await waitFor(() => output.includes("本会话都允许"));
        assert.match(output, /Claude Code 写入请求/);
        assert.match(output, /创建测试文件/);
        child.stdin.write("a\n");
      }
      await waitFor(() => !!response(request.id));
      assert.equal(response(request.id)!.decision, "allow");
      assert.equal(response(request.id)!.remember, yes ? undefined : true);
      send(socket!, { type: "tool_call", id: request.toolUseId, name: "write_file", input: request.input });
      await waitFor(() => !!result(request.toolUseId));
      assert.equal(await readFile(path.join(root, "approved.txt"), "utf8"), "approved");

      if (!yes) {
        // Several edits in one call are listed one by one in the prompt (issue #10 item 6).
        output = "";
        send(socket!, { type: "permission_request", id: "permission-multi", toolUseId: "multi-1", tool: "mcp__local__edit_file",
          input: { path: "approved.txt", edits: [{ old_string: "app", new_string: "APP" }, { old_string: "roved", new_string: "ROVED" }] } });
        await waitFor(() => output.includes("是否允许"));
        assert.match(output, /approved\.txt（2 处修改，全部匹配才写入）\n\[1\/2\]\n- app\n\+ APP\n\[2\/2\]\n- roved\n\+ ROVED/);
        child.stdin.write("n\n");
        await waitFor(() => !!response("permission-multi"));
        assert.equal(response("permission-multi")!.decision, "deny");
      }

      // The string only prints text; its sudo token deliberately exercises the hard-rule gate.
      const hard = { command: "printf ' sudo harmless'" };
      output = "";
      send(socket!, { ...request, id: "permission-hard", toolUseId: "hard-1", tool: "mcp__local__bash", input: hard });
      await waitFor(() => output.includes("高风险操作，需要单独确认"));
      assert.doesNotMatch(output, /本会话都允许/);
      assert.equal(response("permission-hard"), undefined);
      child.stdin.write("y\n");
      await waitFor(() => !!response("permission-hard"));
      output = "";
      send(socket!, { type: "tool_call", id: "hard-1", name: "bash", input: hard });
      await waitFor(() => !!result("hard-1"));
      assert.match(result("hard-1")!.text, /sudo harmless/);
      assert.doesNotMatch(output, /高风险操作/);
      send(socket!, { type: "tool_call", id: "hard-2", name: "bash", input: hard });
      await waitFor(() => output.includes("高风险操作，需要单独确认"));
      child.stdin.write("n\n");
      await waitFor(() => !!result("hard-2"));
      assert.equal(result("hard-2")!.isError, true);

      output = "";
      send(socket!, { type: "permission_request", id: "question", toolUseId: "question-1", tool: "AskUserQuestion", input: { questions: [{ header: "范围", question: "检查哪里？", options: [{ label: "测试" }, { label: "文档" }] }] } });
      await waitFor(() => output.includes("输入编号"));
      child.stdin.write("1\n");
      await waitFor(() => !!response("question"));
      assert.deepEqual(response("question")!.updatedInput, { answers: { "检查哪里？": "测试" } });

      output = "";
      send(socket!, { type: "text_delta", text: "先阅读项目，再报告结果。" });
      send(socket!, { type: "permission_request", id: "plan", toolUseId: "plan-1", tool: "ExitPlanMode", input: {} });
      await waitFor(() => output.includes("批准并开始"));
      assert.match(output, /先阅读项目，再报告结果/);
      child.stdin.write("y\n");
      await waitFor(() => !!response("plan"));
      assert.equal(response("plan")!.decision, "allow");
      assert.ok(messages.some((m) => m.type === "set_mode" && m.mode === "default"));

      output = "";
      send(socket!, { type: "permission_request", id: "cancel", toolUseId: "question-2", tool: "AskUserQuestion", input: { questions: [{ header: "取消", question: "是否继续？", options: [{ label: "继续" }, { label: "停止" }] }] } });
      await waitFor(() => output.includes("输入编号"));
      child.kill("SIGINT");
      await waitFor(() => !!response("cancel"));
      assert.equal(response("cancel")!.decision, "deny");
      assert.ok(messages.some((m) => m.type === "interrupt"));
    } finally {
      child.kill("SIGKILL");
      await exited;
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}
