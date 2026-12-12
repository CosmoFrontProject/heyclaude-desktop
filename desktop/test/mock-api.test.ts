import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

interface Message { role: "user" | "assistant"; content: string | Record<string, unknown>[] }

async function fixture() {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./mock-api.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, MOCK_PORT: "0", MOCK_STREAM_DELAY_MS: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  const cleanup = async () => { if (child.exitCode === null) child.kill(); await exited; };
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("mock did not start")), 5000);
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = /mock api on (\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`mock exited: ${errors}`)); });
    });
    return {
      cleanup,
      async reply(messages: Message[], all = false) {
        const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ stream: true, messages, tools: [{ name: "Agent" }, { name: "mcp__local__read_file" }] }),
        });
        assert.equal(response.status, 200);
        const events = (await response.text()).split("\n").filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)));
        const content = events.filter((event) => event.type === "content_block_start").map((event) => {
          const block = event.content_block;
          const deltas = events.filter((e) => e.type === "content_block_delta" && e.index === event.index).map((e) => e.delta);
          return block.type === "tool_use"
            ? { ...block, input: JSON.parse(deltas.map((delta) => delta.partial_json ?? "").join("")) }
            : { type: "text", text: deltas.map((delta) => delta.text ?? "").join("") };
        });
        return all ? content : content.find((block) => block.type === "tool_use") ?? content[0];
      },
    };
  } catch (error) { await cleanup(); throw error; }
}

test("container reviewer scenarios forward local reads and describe connection, recovery, mode switch and login", async () => {
  const f = await fixture();
  try {
    for (const scenario of ["SCENARIO_CONTAINER_CONNECTION", "SCENARIO_CONTAINER_RECONNECT", "SCENARIO_CONTAINER_MODE_SWITCH", "SCENARIO_CONTAINER_AUTH"]) {
      const messages: Message[] = [{ role: "user", content: scenario }];
      const read = await f.reply(messages);
      assert.equal(read.name, "mcp__local__read_file");
      messages.push({ role: "assistant", content: [read] }, { role: "user", content: [{ type: "tool_result", tool_use_id: read.id, content: "fixture read" }] });
      assert.equal((await f.reply(messages)).type, "text");
    }
  } finally { await f.cleanup(); }
});

test("SCENARIO_AGENT scripts separate SDK parent and subagent API conversations", async () => {
  const f = await fixture();
  try {
    const parent: Message[] = [{ role: "user", content: "请委派读取目录 SCENARIO_AGENT" }];
    const agent = await f.reply(parent);
    assert.equal(agent.name, "Agent");
    assert.equal(agent.input.subagent_type, "local-task");
    assert.equal(agent.input.run_in_background, false);
    assert.equal(agent.input.description, "读取项目目录");

    const child: Message[] = [{ role: "user", content: [{ type: "text", text: agent.input.prompt }] }];
    const read = await f.reply(child);
    assert.equal(read.name, "mcp__local__read_file");
    assert.deepEqual(read.input, { path: "." });
    child.push({ role: "assistant", content: [read] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: read.id, content: "README.md\nsrc/" }],
    });
    const result = await f.reply(child);
    assert.equal(result.type, "text");
    assert.match(result.text, /子任务已读取项目目录：README.md\nsrc\//);

    const framed = `<tools-used-before-summary>mcp__local__read_file</tools-used-before-summary>\n[Subagent hand-back] ${"Model output. ".repeat(30)}\n${result.text}`;
    parent.push({ role: "assistant", content: [agent] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: agent.id,
        content: [{ type: "text", text: `${framed}\n${agent.input.prompt}` }] }],
    });
    const final = await f.reply(parent);
    assert.equal(final.type, "text");
    assert.match(final.text, /^主任务收到子任务结果：/);
    assert.ok(final.text.includes(framed), "SDK framing must not push the child's report out of the quoted result");
  } finally { await f.cleanup(); }
});

test("reconnect scenarios expose pending calls and native resume checks actual earlier messages", async () => {
  const f = await fixture();
  try {
    for (const [scenario, name] of [
      ["SCENARIO_RECONNECT", "mcp__local__read_file"],
      ["SCENARIO_RECONNECT_PERMISSION", "mcp__local__bash"],
      ["SCENARIO_RECONNECT_WRITE", "mcp__local__bash"],
    ]) assert.equal((await f.reply([{ role: "user", content: scenario }])).name, name);

    const history: Message[] = [{ role: "user", content: "SCENARIO_TRANSCRIPT_SEED" }];
    const seed = await f.reply(history);
    history.push({ role: "assistant", content: [seed] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: seed.id, content: "earlier workspace text" }],
    });
    const remembered = await f.reply(history);
    history.push({ role: "assistant", content: [remembered] }, { role: "user", content: "SCENARIO_TRANSCRIPT_RESUME" });
    const read = await f.reply(history);
    const suffix: Message[] = [{ role: "assistant", content: [read] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: read.id, content: "current text" }],
    }];
    assert.match((await f.reply([...history, ...suffix])).text, /已验证原生会话历史/);
    assert.match((await f.reply([{ role: "user", content: "SCENARIO_TRANSCRIPT_RESUME" }, ...suffix])).text, /历史验证失败/);
  } finally { await f.cleanup(); }
});

test("permission scenarios cover edits, repeated commands, native plan exit and subagent permissions", async () => {
  const f = await fixture();
  try {
    for (const [scenario, expected] of [
      ["SCENARIO_PERMISSION_EDIT", ["mcp__local__write_file"]],
      ["SCENARIO_PERMISSION_BASH", ["mcp__local__bash", "mcp__local__bash"]],
      ["SCENARIO_PERMISSION_PLAN", ["ExitPlanMode"]],
      ["SCENARIO_NATIVE_PROBE", ["mcp__local__read_file", "mcp__local__write_file", "mcp__local__edit_file", "mcp__local__notebook_edit", "mcp__local__bash", "AskUserQuestion", "ExitPlanMode"]],
    ] as const) {
      const messages: Message[] = [{ role: "user", content: scenario }];
      for (const name of expected) {
        const call = await f.reply(messages);
        assert.equal(call.name, name);
        messages.push({ role: "assistant", content: [call] }, { role: "user", content: [{
          type: "tool_result", tool_use_id: call.id, content: "mock result",
        }] });
      }
      assert.equal((await f.reply(messages)).type, "text");
    }
    const parent: Message[] = [{ role: "user", content: "SCENARIO_PERMISSION_AGENT" }];
    const agent = await f.reply(parent);
    assert.equal(agent.name, "Agent");
    const child: Message[] = [{ role: "user", content: agent.input.prompt }];
    const bash = await f.reply(child);
    assert.equal(bash.name, "mcp__local__bash");
    assert.match(bash.input.command, /subagent permission/);
    child.push({ role: "assistant", content: [bash] }, { role: "user", content: [{
      type: "tool_result", tool_use_id: bash.id, content: "denied", is_error: true,
    }] });
    assert.match((await f.reply(child)).text, /子任务命令结果：denied/);
    parent.push({ role: "assistant", content: [agent] }, { role: "user", content: [{
      type: "tool_result", tool_use_id: agent.id, content: `${agent.input.prompt}\nchild finished`,
    }] });
    assert.match((await f.reply(parent)).text, /^主任务收到子任务结果：/);
  } finally { await f.cleanup(); }
});

test("mock still handles questions, declined plans, and client events", async () => {
  const f = await fixture();
  try {
    const ask: Message[] = [{ role: "user", content: "SCENARIO_ASK" }];
    const question = await f.reply(ask);
    assert.equal(question.name, "AskUserQuestion");
    ask.push({ role: "assistant", content: [question] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: question.id, content: "Docker" }],
    });
    assert.equal((await f.reply(ask)).text, "收到你的回答：Docker");

    const plan: Message[] = [{ role: "user", content: "SCENARIO_PLAN" }];
    for (const content of ["directory", "denied", "The user declined the plan."]) {
      const step = await f.reply(plan);
      plan.push({ role: "assistant", content: [step] }, {
        role: "user", content: [{ type: "tool_result", tool_use_id: step.id, content, is_error: content !== "directory" }],
      });
    }
    assert.match((await f.reply(plan)).text, /^计划未获批准，已停止/);
    const event = await f.reply([{ role: "user", content: "SCENARIO_BG" }, {
      role: "user", content: "<event source=\"background-task\">\nfinished\n</event>",
    }]);
    assert.match(event.text, /^收到 1 个事件：\[background-task\] finished/);
  } finally { await f.cleanup(); }
});

test("notebook mock reads before editing and stops if the notebook cannot be read", async () => {
  const f = await fixture();
  try {
    const messages: Message[] = [{ role: "user", content: "SCENARIO_NOTEBOOK" }];
    const read = await f.reply(messages);
    assert.equal(read.name, "mcp__local__read_file");
    assert.deepEqual(read.input, { path: "demo.ipynb" });
    const missing: Message[] = [...messages, { role: "assistant", content: [read] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: read.id, is_error: true, content: "File not found" }],
    }];
    const stopped = await f.reply(missing);
    assert.equal(stopped.type, "text");
    assert.match(stopped.text, /已停止编辑/);
    messages.push({ role: "assistant", content: [read] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: read.id, content: "Cell 0 | id=demo-code | code\nx = 1" }],
    });
    const edit = await f.reply(messages);
    assert.equal(edit.name, "mcp__local__notebook_edit");
    assert.deepEqual(edit.input, { path: "demo.ipynb", cell_id: "demo-code", edit_mode: "replace", new_source: "x = 2\nprint(x)\n" });
    messages.push({ role: "assistant", content: [edit] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: edit.id, content: "Edited demo.ipynb: Cell 0 (demo-code)" }],
    });
    assert.match((await f.reply(messages)).text, /笔记本编辑结果：Edited demo.ipynb/);
  } finally { await f.cleanup(); }
});

test("LSP mock requests a 1-based definition and preserves missing-server installation help", async () => {
  const f = await fixture();
  try {
    const messages: Message[] = [{ role: "user", content: "SCENARIO_LSP" }];
    const lsp = await f.reply(messages);
    assert.equal(lsp.name, "mcp__local__lsp");
    assert.deepEqual(lsp.input, { operation: "definition", path: "demo.ts", line: 2, character: 1 });
    const help = "No TypeScript language server installed. " + "Checked local executables. ".repeat(9) + "Install: npm install -g typescript typescript-language-server";
    messages.push({ role: "assistant", content: [lsp] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: lsp.id, is_error: true, content: help }],
    });
    const result = await f.reply(messages);
    assert.equal(result.type, "text");
    assert.ok(result.text.includes(help));
  } finally { await f.cleanup(); }
});

test("worktree mock enters, reads, and exits while keeping the worktree, or stops on enter failure", async () => {
  const f = await fixture();
  try {
    const messages: Message[] = [{ role: "user", content: "SCENARIO_WORKTREE" }];
    const enter = await f.reply(messages);
    assert.equal(enter.name, "mcp__local__enter_worktree");
    assert.deepEqual(enter.input, { name: "mock-worktree" });
    const denied: Message[] = [...messages, { role: "assistant", content: [enter] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: enter.id, is_error: true, content: "Not a Git repository" }],
    }];
    assert.match((await f.reply(denied)).text, /未进入工作树，已停止/);
    messages.push({ role: "assistant", content: [enter] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: enter.id, content: "Entered mock-worktree" }],
    });
    const read = await f.reply(messages);
    assert.equal(read.name, "mcp__local__read_file");
    assert.deepEqual(read.input, { path: "." });
    messages.push({ role: "assistant", content: [read] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: read.id, content: "demo.ts" }],
    });
    const leave = await f.reply(messages);
    assert.equal(leave.name, "mcp__local__exit_worktree");
    assert.deepEqual(leave.input, { keep: true });
    messages.push({ role: "assistant", content: [leave] }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: leave.id, content: "Returned to workspace; kept mock-worktree" }],
    });
    assert.match((await f.reply(messages)).text, /工作树退出结果：Returned to workspace/);
  } finally { await f.cleanup(); }
});

test("polish mock emits separate simultaneous requests and advances after all results", async () => {
  const f = await fixture();
  try {
    for (const [scenario, name] of [["SCENARIO_APPROVAL_DOCK", "mcp__local__bash"], ["SCENARIO_QUESTION_DOCK", "AskUserQuestion"]]) {
      const messages: Message[] = [{ role: "user", content: scenario }];
      const calls = await f.reply(messages, true);
      assert.equal(calls.length, 3);
      assert.equal(new Set(calls.map((call: any) => call.id)).size, 3);
      assert.ok(calls.every((call: any) => call.name === name));
      messages.push({ role: "assistant", content: calls }, { role: "user", content: calls.map((call: any, i: number) => ({
        type: "tool_result", tool_use_id: call.id, content: i ? "完成" : "用户拒绝", is_error: i === 0,
      })) });
      assert.equal((await f.reply(messages)).type, "text", "a batch must consume all three results, not skip to another tool");
    }
  } finally { await f.cleanup(); }
});

test("polish tool group has six calls and change scenario stops when its fixture is missing", async () => {
  const f = await fixture();
  try {
    const messages: Message[] = [{ role: "user", content: "SCENARIO_TOOL_GROUP" }];
    const names = [];
    for (let i = 0; i < 6; i++) {
      const call = await f.reply(messages);
      names.push(call.name);
      messages.push({ role: "assistant", content: [call] }, { role: "user", content: [{
        type: "tool_result", tool_use_id: call.id, content: "完成",
      }] });
    }
    assert.deepEqual(names, ["mcp__local__read_file", "mcp__local__read_file", "mcp__local__read_file", "mcp__local__grep", "mcp__local__bash", "mcp__local__bash"]);
    assert.equal((await f.reply(messages)).type, "text");

    const changes: Message[] = [{ role: "user", content: "SCENARIO_CHANGES" }];
    const read = await f.reply(changes);
    assert.equal(read.input.path, "polish-demo.ts");
    changes.push({ role: "assistant", content: [read] }, { role: "user", content: [{
      type: "tool_result", tool_use_id: read.id, content: "not found", is_error: true,
    }] });
    assert.match((await f.reply(changes)).text, /已停止修改/);
  } finally { await f.cleanup(); }
});

test("polish content covers markdown, JSON summaries, read-only plans and background tails", async () => {
  const f = await fixture();
  try {
    const markdown: Message[] = [{ role: "user", content: "SCENARIO_MARKDOWN" }];
    const read = await f.reply(markdown);
    markdown.push({ role: "assistant", content: [read] }, { role: "user", content: [{
      type: "tool_result", tool_use_id: read.id, content: "# Demo",
    }] });
    const output = (await f.reply(markdown)).text;
    assert.match(output, /```typescript/);
    assert.match(output, /```python/);
    assert.match(output, /\[README.md\]\(README.md\)/);
    assert.match(output, /- \[x\]/);
    assert.match(output, /\| 检查 \| 结果 \|/);
    assert.equal((await f.reply([{ role: "user", content: "SCENARIO_JSON" }])).name, "mcp__local__list_scheduled_tasks");
    const plan = await f.reply([{ role: "user", content: "SCENARIO_PLAN_DOCK" }], true);
    assert.equal(plan[1].name, "ExitPlanMode");
    assert.deepEqual(plan[1].input, {});
    assert.match(plan[0].text, /```bash/);
    const background = await f.reply([{ role: "user", content: "SCENARIO_BACKGROUND_PANE" }]);
    assert.equal(background.input.run_in_background, true);
    assert.match(background.input.command, /sleep 2/);
    const scroll = await f.reply([{ role: "user", content: "SCENARIO_SCROLL" }]);
    assert.match(scroll.text, /阅读段落 80/);
    for (const scenario of ["SCENARIO_SIDEBAR", "SCENARIO_COMPOSER"]) {
      assert.ok(await f.reply([{ role: "user", content: scenario }]));
    }
  } finally { await f.cleanup(); }
});

test("SCENARIO_RICH streams a reply whose formulas and diagram blocks are what ui.e2e.ts expects", async () => {
  const f = await fixture();
  try {
    const reply = await f.reply([{ role: "user", content: "公式和图表 SCENARIO_RICH" }]);
    assert.equal(reply.type, "text");
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { Message } = await import("../src/renderer/src/Message");
    const { loadMath } = await import("../src/renderer/src/math-loader");
    await loadMath();
    const html = renderToStaticMarkup(createElement(Message, { text: reply.text, tools: false }));
    const count = (part: string) => html.split(part).length - 1;
    assert.equal(count('class="katex"'), 3, "one formula in a sentence, one $$ block, one ```math block");
    assert.equal(count('class="katex-display"'), 2);
    assert.equal(count('class="katex-error"'), 1);
    assert.ok(html.includes("价格 $5 和变量 $HOME 不是公式。"));
    // Without a browser both diagram blocks are still their source (mermaid draws them in ui.e2e.ts).
    assert.equal(count('<div class="code-toolbar"><span>mermaid</span>'), 2);
    assert.ok(html.includes("A[开始] --&gt; B{通过检查}") && html.includes("E[未闭合 --&gt; F"));
  } finally { await f.cleanup(); }
});
