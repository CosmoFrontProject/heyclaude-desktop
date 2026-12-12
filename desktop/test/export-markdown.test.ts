// Issue #20: exporting a conversation as Markdown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { exportFileName, fenced, sessionMarkdown, stripEncoded } from "../src/shared/export-markdown";
import type { SavedSession } from "../src/shared/types";

const saved: SavedSession = {
  meta: { id: "s1", title: "检查项目", workspace: "/project", model: "claude-test", createdAt: Date.UTC(2026, 10, 17, 1), updatedAt: Date.UTC(2026, 10, 17, 2) },
  items: [
    { kind: "user", id: "u1", text: "看看 README.md", at: Date.UTC(2026, 10, 17, 1, 0, 5) },
    { kind: "thinking", id: "t1", text: "先读文件" },
    { kind: "tool", id: "c1", name: "bash", input: { command: "cat README.md | head" }, status: "done", result: "# demo\n```inner fence```", startedAt: 1, endedAt: 2 },
    { kind: "tool", id: "agent", name: "agent", input: { description: "检查依赖", prompt: "列出依赖" }, status: "done", result: "两个依赖" },
    { kind: "tool", id: "child", parentId: "agent", name: "read_file", input: { path: "package.json" }, status: "done", result: "{}", resultImages: [{ mimeType: "image/png", width: 2, height: 3 }] },
    { kind: "tool", id: "stopped", name: "bash", input: { command: "sleep 100" }, status: "error", stoppedByUser: true, result: "stopped" },
    { kind: "assistant", id: "a1", text: `看完了。图：data:image/png;base64,${"iVBORw0KGgo".repeat(20)} 结束` },
    { kind: "turn", id: "e1", subtype: "success", durationMs: 12_000, costUsd: 0.0123 },
    { kind: "notice", id: "n1", message: "已重新连接" },
    { kind: "event", id: "v1", source: "background-task", text: "bg1 exited\nlast line" },
  ],
  resume: { sessionId: "server-session", secret: "resume-secret-must-not-leak", serverUrl: "ws://example.invalid" },
};

test("messages in order, tool calls folded into <details>, subagent calls inside their card", () => {
  const md = sessionMarkdown(saved.meta, saved.items, Date.UTC(2026, 10, 17, 3));
  assert.match(md, /^# 检查项目\n/);
  assert.match(md, /- 工作目录：`\/project`/);
  assert.match(md, /## 你 · \d\d:\d\d:\d\d\n\n看看 README.md/);
  assert.match(md, /<details>\n<summary>执行命令 · <code>cat README.md \| head<\/code> · 已完成/);
  assert.match(md, /````text\n# demo\n```inner fence```\n````/, "the fence is longer than any inside");
  const agent = md.indexOf("子任务：检查依赖"), child = md.indexOf("<code>package.json</code>"), agentEnd = md.indexOf("</details>", child);
  assert.ok(agent >= 0 && child > agent && agentEnd > child);
  assert.match(md, /（图片 2×3，image\/png，未导出）/);
  assert.match(md, /已终止/);
  assert.match(md, /\*本轮结束 · 12 秒 · \$0\.0123\*/);
  assert.match(md, /> 后台任务：bg1 exited/);
  assert.match(md, /<summary>思考<\/summary>/, "rows without a time still export");
  // Never the resume credentials, never image encodings.
  assert.doesNotMatch(md, /resume-secret-must-not-leak|server-session/);
  assert.doesNotMatch(md, /base64,iVBOR/);
  assert.match(md, /图：\[已省略编码数据\] 结束/);
  assert.doesNotMatch(md, /<summary>[^<]*<script/);
});

test("escaping, encoded-data stripping and file names", () => {
  const md = sessionMarkdown(saved.meta, [{ kind: "tool", id: "x", name: "bash", input: { command: "echo '<script>x</script>'" }, status: "done" }]);
  assert.match(md, /<code>echo &#39;|<code>echo '&lt;script&gt;x&lt;\/script&gt;'<\/code>/);
  assert.equal(stripEncoded(`a ${"A".repeat(900)} b`), "a [已省略编码数据] b");
  assert.equal(stripEncoded("short AAAA"), "short AAAA");
  assert.equal(fenced("x"), "```text\nx\n```");
  assert.equal(exportFileName("a/b: c?"), "a b c.md");
  assert.equal(exportFileName("..."), "heyClaude 会话.md");
});
