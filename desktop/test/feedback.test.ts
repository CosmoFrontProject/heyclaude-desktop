import test from "node:test";
import assert from "node:assert/strict";
import { feedbackBody, feedbackUrl, parseFeedback, sanitizeDiagnostics } from "../src/main/feedback";
import type { FeedbackDraft } from "../src/shared/types";
import { isClaudeUrl } from "../../src/client/claude-network";

const runtime = { version: "v1.2.3", release: 2026111901, packaged: true, macOS: "15.7.2",
  arch: "arm64", electron: "45.3.2", protocol: 2, updateResult: "ok" as const };
const connection = { kind: "ssh" as const, id: "private-id", name: "私人服务器", host: "private-user@private.example",
  apiBaseUrl: "https://192.0.2.17", hasApiKey: true, hasToken: true,
  isolation: "container" as const, egress: "relay" as const, authMode: "api-key" as const, stripBetas: true, nativeAuto: false,
  relay: { client: "/Users/private-user/bin/client", config: "/private/config" },
  lastWorkspace: "/private/project", egressIp: "2001:db8::2", sessionId: "private-session", apiKey: "private-value", token: "private-value" };
const draft: FeedbackDraft = { type: "bug", title: "反馈 & #?", description: "第一行\n&labels=其他 # ? %", includeDiagnostics: true };
const preview = sanitizeDiagnostics({ ...runtime, connection, serverVersion: "r2026111901-1.0.0-abc012345678" });

test("public diagnostics project only approved fields from a private profile", () => {
  assert.deepEqual(preview.split("\n"), [
    "应用版本：v1.2.3（发布序号 2026111901）", "构建：打包版", "macOS：15.7.2", "CPU 架构：arm64", "Electron：45.3.2", "协议版本：2",
    "运行方式：container", "出口：relay", "网关兼容：是", "认证：api-key", "托管服务器版本：r2026111901-1.0.0-abc012345678", "最近更新结果码：ok",
  ]);
  for (const secret of ["private", "私人服务器", "/Users", "192.0.2.17", "2001:db8::2"]) assert.equal(preview.includes(secret), false);
  // Even known fields from a damaged profile, update state or remote server cannot carry arbitrary text.
  const bad = "host.private.example";
  const unsafe = { ...runtime, updateResult: bad, serverVersion: bad, connection: { ...connection, isolation: bad, egress: bad, authMode: bad } };
  assert.doesNotMatch(sanitizeDiagnostics(unsafe as unknown as Parameters<typeof sanitizeDiagnostics>[0]), /private/);
  assert.doesNotMatch(sanitizeDiagnostics({ ...runtime, serverVersion: "192.0.2.17" }), /托管服务器版本|认证/);
  assert.match(sanitizeDiagnostics({ ...runtime, connection: { ...connection, egress: undefined } }), /出口：direct/);
});

test("feedback IPC parser rejects extra fields, invalid types and out-of-range titles", () => {
  const valid = { ...draft, title: "𠮷".repeat(120) };
  assert.deepEqual(parseFeedback(valid), valid);
  for (const input of [null, [], { ...draft, url: "https://example.org" }, { ...draft, diagnostics: preview },
    { ...valid, title: valid.title + "字" }, { ...draft, title: "  " }, { ...draft, title: "a\nb" },
    { ...draft, description: null }, { ...draft, type: "other" }, { ...draft, includeDiagnostics: 1 }, { title: "缺字段" }])
    assert.throws(() => parseFeedback(input));
});

test("feedback URL fixes the destination, encodes Markdown and maps both issue labels", () => {
  for (const type of ["bug", "suggestion"] as const) {
    const url = new URL(feedbackUrl({ ...draft, type }, preview));
    assert.equal(url.origin + url.pathname, "https://github.com/CosmoFrontProject/heyclaude-releases/issues/new");
    assert.equal(isClaudeUrl(url), false);
    assert.deepEqual([...url.searchParams.keys()], ["title", "body", "labels"]);
    assert.equal(url.searchParams.get("title"), draft.title);
    assert.equal(url.searchParams.get("labels"), type === "bug" ? "bug" : "建议");
    assert.equal(url.searchParams.get("body"), `类型：${type === "bug" ? "Bug" : "建议"}\n\n## 描述\n\n${draft.description}\n\n<details>\n<summary>诊断信息</summary>\n\n\`\`\`text\n${preview}\n\`\`\`\n\n</details>`);
  }
  const noDiagnostics = new URL(feedbackUrl({ ...draft, includeDiagnostics: false }, preview));
  assert.doesNotMatch(noDiagnostics.searchParams.get("body")!, /<details>|macOS/);
  assert.throws(() => feedbackUrl(draft), /预览/);
});

test("encoded URL budget truncates only the description on Unicode boundaries and preserves the full copy", () => {
  for (const char of ["a", "字", "𠮷"]) {
    const long = { ...draft, title: "𠮷".repeat(120), description: char.repeat(10_000) };
    const url = feedbackUrl(long, preview);
    const body = new URL(url).searchParams.get("body")!;
    assert.ok(url.length <= 7500 && url.length > 7488);
    assert.ok(body.includes("（内容过长已截断，请在页面上补充）"));
    assert.ok(body.includes(preview) && !body.includes("�"));
    assert.ok(feedbackBody(long, preview).includes(long.description));
  }
  const atLimit = { ...draft, description: "", includeDiagnostics: false };
  atLimit.description = "a".repeat(7500 - feedbackUrl(atLimit).length);
  assert.equal(feedbackUrl(atLimit).length, 7500);
  assert.ok(!new URL(feedbackUrl(atLimit)).searchParams.get("body")!.includes("已截断"));
  assert.ok(new URL(feedbackUrl({ ...atLimit, description: atLimit.description + "a" })).searchParams.get("body")!.includes("已截断"));
});
