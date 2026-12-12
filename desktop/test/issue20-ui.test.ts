// Issue #20: the renderer side (pure helpers and static renders; the real window is covered by ui.e2e.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatItem, SessionMeta, Settings, ToolItem } from "../src/shared/types";

Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
const fail = () => {};
const { sidebarGroups, sessionTree, workingLabel, canStopCommand, messageTime, shortWorkingLabel, STOP_AFTER_MS } = await import("../src/renderer/src/presentation");
const { inlineFileLine, Message } = await import("../src/renderer/src/Message");
const { findItems, FindContext } = await import("../src/renderer/src/find");
const { ToolCard } = await import("../src/renderer/src/ToolCard");
const { OperationGroup } = await import("../src/renderer/src/OperationGroup");
const { SettingsDialog } = await import("../src/renderer/src/SettingsDialog");
const { Sidebar } = await import("../src/renderer/src/Sidebar");
const { readStoredSettings } = await import("../src/main/settings-state");

const now = new Date("2026-11-17T12:00:00").getTime();
const session = (id: string, workspace: string, ago: number, extra: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id, title: `会话 ${id}`, workspace, model: "", createdAt: now - ago, updatedAt: now - ago, ...extra });

test("sidebar: pinned sessions first, then by date or by project with pinned projects on top", () => {
  const list = [session("a", "/w/alpha", 1000), session("b", "/w/beta", 2000), session("c", "/w/alpha", 3 * 86_400_000), session("d", "/x/beta", 4000, { needsInput: true })];
  const byDate = sidebarGroups(list, { groupBy: "date", pinnedSessions: ["c"], pinnedProjects: [] }, "", now);
  assert.deepEqual(byDate.map((g) => g.label), ["置顶", "今天"]);
  assert.deepEqual(byDate[0].sessions.map((s) => s.id), ["c"]);
  assert.deepEqual(byDate[1].sessions.map((s) => s.id), ["d", "a", "b"], "issue #92: waiting for you first, then most recently active");
  const byProject = sidebarGroups(list, { groupBy: "project", pinnedSessions: [], pinnedProjects: ["/w/beta"] }, "", now);
  assert.deepEqual(byProject.map((g) => [g.label, g.pinned, g.sessions.map((s) => s.id).join()]),
    [["beta", true, "b"], ["alpha", false, "a,c"], ["beta", false, "d"]], "same basename, independent workspace groups");
  assert.equal(byProject[0].title, "/w/beta");
  const searched = sidebarGroups(list, { groupBy: "project", pinnedSessions: ["a"], pinnedProjects: [] }, "ALPHA", now);
  assert.deepEqual(searched.map((g) => g.sessions.map((s) => s.id).join()), ["a", "c"]);
});

test("issue #92: in a group, working, waiting, starting and queued conversations come first; a fork tree moves up as a whole", () => {
  const list = [session("idle-new", "/w", 1000), session("idle-old", "/w", 5000), session("waiting-old", "/w", 9000, { needsInput: true }),
    session("parent", "/w", 8000), session("child", "/w", 7000, { forkedFrom: { id: "parent", title: "p" }, running: true }),
    session("queued", "/w", 6000, { queueAhead: 1 }), session("start:1", "/w", 500, { starting: true }), session("start:2", "/w", 400, { startError: "连不上" })];
  const prefs = { groupBy: "project" as const, pinnedSessions: [], pinnedProjects: [] };
  const ids = (active?: ReadonlySet<string>) => sidebarGroups(list, prefs, "", now, active)[0].sessions.map(s => s.id);
  assert.deepEqual(ids(), ["start:2", "start:1", "queued", "child", "parent", "waiting-old", "idle-new", "idle-old"]);
  assert.deepEqual(sessionTree(sidebarGroups(list, prefs, "", now)[0].sessions).map(r => r.session.id),
    ["start:2", "start:1", "queued", "parent", "child", "waiting-old", "idle-new", "idle-old"], "the child stays under its parent");
  // While the pointer is over the list the sidebar passes the set it saw when the pointer arrived.
  assert.deepEqual(ids(new Set(["waiting-old"])), ["waiting-old", "start:2", "start:1", "idle-new", "idle-old", "queued", "child", "parent"]);
  const searched = sidebarGroups(list, prefs, "waiting", now);
  assert.deepEqual(searched[0].sessions.map(s => s.id), ["waiting-old"]);
});

test("working line describes the active calls and keeps thinking between them regardless of elapsed time", () => {
  const label = (active: ToolItem[]) => workingLabel({ active, pending: false, compacting: false });
  const bash: ToolItem = { kind: "tool", id: "t", name: "bash", input: { command: "npm test" }, status: "running", startedAt: now - STOP_AFTER_MS };
  const cases: Array<[ToolItem["name"], ToolItem["input"], string]> = [
    ["bash", bash.input, "正在运行 npm test…"], ["read_file", { path: "a.ts" }, "正在读取 a.ts…"],
    ["edit_file", { path: "a.ts" }, "正在编辑 a.ts…"], ["write_file", { path: "b.ts" }, "正在编辑 b.ts…"],
    ["notebook_edit", { path: "a.ipynb" }, "正在编辑 a.ipynb…"], ["grep", { pattern: "foo" }, "正在搜索 “foo”…"],
    ["glob", { pattern: "*.ts" }, "正在搜索 “*.ts”…"], ["web_search", { query: "foo" }, "正在搜索 “foo”…"],
    ["web_fetch", { url: "https://example.com/a?q=b" }, "正在抓取 example.com…"], ["agent", { description: "审查" }, "子任务：审查"],
    ["monitor", { command: "tail log" }, "正在运行 tail log…"], ["lsp", {}, "正在查询代码…"],
  ];
  for (const [name, input, expected] of cases) assert.equal(label([{ ...bash, name, input }]), expected);
  const reads = ["a", "b", "c"].map(path => ({ ...bash, name: "read_file" as const, input: { path } }));
  assert.equal(label(reads), "正在读取 3 个文件…");
  assert.equal(label([...reads, bash]), "正在读取 3 个文件，运行 1 条命令…");
  const command = "printf " + "x".repeat(100) + "\necho done";
  const full = label([{ ...bash, input: { command } }]);
  assert.ok(full.includes(command));
  assert.equal(shortWorkingLabel(full), full.slice(0, 63) + "…");
  assert.equal(shortWorkingLabel("正在运行 npm test\necho done…"), "正在运行 npm test…");
  assert.equal(label([]), "思考中");
  assert.equal(workingLabel({ pending: true, active: [bash], compacting: false }), "等待你确认");
  assert.equal(workingLabel({ pending: false, active: [], compacting: true }), "正在压缩上下文…");
  assert.equal(workingLabel({ pending: false, active: [], compacting: false, preparing: { name: "write_file", chars: 0 } }), "正在准备 write_file…");
  assert.equal(canStopCommand(bash, now), true);
  assert.equal(canStopCommand(bash, now - 1), false);
  assert.equal(canStopCommand({ ...bash, input: { command: "x", run_in_background: true } }, now), false);
  assert.equal(canStopCommand({ ...bash, name: "grep" }, now), false);
  assert.equal(canStopCommand({ ...bash, status: "awaiting" }, now), false);
});

test("message times: shown when recorded, nothing for older records", () => {
  assert.equal(messageTime(undefined), undefined);
  assert.equal(messageTime(new Date("2026-11-17T09:05:30").getTime())?.text, "09:05");
  const withTime = renderToStaticMarkup(createElement(Message, { text: "你好", role: "user", at: new Date("2026-11-17T09:05:30").getTime() }));
  assert.match(withTime, /<time class="message-time" data-testid="message-time" title="11月17日 周二 09:05">09:05<\/time>/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(Message, { text: "旧记录" })), /message-time/);
  const reply = (tools?: boolean) => renderToStaticMarkup(createElement(Message, { text: "中间的话", at: new Date("2026-11-17T09:05:30").getTime(), tools }));
  assert.match(reply(), /message-tools/);
  assert.doesNotMatch(reply(false), /message-tools|message-time|message-copy/, "text between tool calls has no time row and no empty line");
});

test("path links keep their line: the link carries it and the side pane gets it", () => {
  assert.equal(inlineFileLine("src/App.tsx:12:3"), 12);
  assert.equal(inlineFileLine("src/App.tsx#L40-L44"), 40);
  assert.equal(inlineFileLine("src/App.tsx"), undefined);
  assert.equal(inlineFileLine("src/App.tsx:0"), undefined);
  const html = renderToStaticMarkup(createElement(Message, { text: "看 `src/App.tsx:12` 和 src/App.tsx#L7", files: ["src/App.tsx"], onOpenFile() {}, onFileMenu() {} }));
  assert.match(html, /data-line="12" title="src\/App.tsx 第 12 行">src\/App.tsx:12<\/button>/);
  assert.match(html, /data-line="7"/);
});

test("find: rows holding the query, with their subagent cards, case-insensitive", () => {
  const items: ChatItem[] = [
    { kind: "user", id: "u", text: "Find the BUG" },
    { kind: "tool", id: "agent", name: "agent", input: { description: "检查" }, status: "done" },
    { kind: "tool", id: "child", parentId: "agent", name: "bash", input: { command: "grep -r todo" }, status: "done", result: "src/a.ts: TODO bug here" },
    { kind: "thinking", id: "th", text: "nothing" },
    { kind: "event", id: "ev", source: "monitor", text: "line\nanother bug" },
  ];
  assert.deepEqual([...findItems(items, "bug")].sort(), ["agent", "child", "ev", "u"]);
  assert.deepEqual([...findItems(items, "  ")], []);
  assert.deepEqual([...findItems(items, "GREP -R")].sort(), ["agent", "child"]);
});

test("find opens a folded group only while it holds a match; folded rows read nothing otherwise", () => {
  const tool: ToolItem = { kind: "tool", id: "r1", name: "read_file", input: { path: "a.txt" }, status: "done", result: "needle here", decidedBy: "readonly" };
  const group = createElement(OperationGroup, { tools: [{ item: tool, children: [] }], live: false, onError: fail });
  assert.match(renderToStaticMarkup(group), /operation-group single/);
  assert.doesNotMatch(renderToStaticMarkup(group), /needle here/);
  const opened = renderToStaticMarkup(createElement(FindContext.Provider, { value: { query: "needle", reveal: new Set(["r1"]) } }, group));
  assert.match(opened, /operation-list/);
  assert.match(opened, /needle here/, "the call inside is open too");
});

test("终止 on a long-running foreground command, never on an approval card; a stopped call says so", () => {
  const running: ToolItem = { kind: "tool", id: "c", name: "bash", input: { command: "sleep 100" }, status: "running", startedAt: Date.now() - 10_000 };
  const render = (item: ToolItem, live = true) => renderToStaticMarkup(createElement(ToolCard, { item, live, onError: fail }));
  assert.match(render(running), /data-testid="stop-command"[^>]*>终止</);
  assert.doesNotMatch(render(running, false), /stop-command/);
  assert.doesNotMatch(render({ ...running, startedAt: Date.now() }), /stop-command/, "not in the first seconds");
  const awaiting = render({ ...running, status: "awaiting" });
  assert.doesNotMatch(awaiting, /stop-command|autofocus/i);
  assert.match(render({ ...running, status: "error", stoppedByUser: true, result: "stopped" }), /data-testid="stopped-badge">已终止/);
});

test("settings show one switch per notification kind; the sidebar offers grouping, pins and export", t => {
  const settings = { serverUrl: "ws://x", apiBaseUrl: "https://api", model: "", mode: "ask", hasApiKey: false, hasToken: false,
    connections: [{ id: "c", kind: "direct", name: "直接", serverUrl: "ws://x", apiBaseUrl: "https://api", authMode: "api-key", hasApiKey: false, hasToken: false }],
    selectedConnectionId: "c", notifications: { done: false } } as Settings;
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: { getItem: () => "notifications" } });
  t.after(() => Reflect.deleteProperty(window, "sessionStorage"));
  const html = renderToStaticMarkup(createElement(SettingsDialog, { settings, onClose: fail, onSave: async () => {} }));
  for (const id of ["done", "failed", "approval", "question", "scheduled", "connection"]) assert.match(html, new RegExp(`data-testid="notify-${id}"`));
  assert.match(html, /<input[^>]*type="checkbox"[^>]*data-testid="notify-done"\/>/, "off as saved");
  assert.match(html, /<input[^>]*type="checkbox"[^>]*data-testid="notify-failed" checked=""\/>/);
  const sidebar = renderToStaticMarkup(createElement(Sidebar, { sessions: [session("a", "/w/alpha", 1000)], ready: true, searchRef: { current: null },
    onStart: fail, onSettings: fail, onTasks: fail, onError: fail, prefs: { groupBy: "project", pinnedSessions: [], pinnedProjects: ["/w/alpha"] }, onPrefs: fail }));
  assert.match(sidebar, /aria-label="分组方式"/);
  assert.match(sidebar, /aria-label="取消置顶项目：alpha"/);
});

test("notification switches and sidebar preferences are read back cleaned", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-settings-20-"));
  try {
    const file = path.join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ mode: "ask", notifications: { done: false, bogus: false, failed: "no" }, sidebar: { groupBy: "project", pinnedSessions: ["a", "a", 3], pinnedProjects: "x" } }));
    const stored = readStoredSettings(file);
    assert.deepEqual(stored.notifications, { done: false });
    assert.deepEqual(stored.sidebar, { groupBy: "project", pinnedSessions: ["a"], pinnedProjects: [] });
    assert.equal(stored.mode, "ask");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("nested branches follow their source, missing or cyclic ancestry cannot hide a session", async () => {
  const { sessionTree } = await import("../src/renderer/src/presentation");
  const branch = (id: string, parent: string) => session(id, "/p", 0, { forkedFrom: { id: parent, title: parent } });
  const rows = sessionTree([branch("newest", "child"), branch("child", "parent"), session("parent", "/p", 0),
    branch("orphan", "other-project"), branch("a", "b"), branch("b", "a")]);
  assert.deepEqual(rows.map(r => [r.session.id, r.depth]), [["parent", 0], ["child", 1], ["newest", 2], ["orphan", 0], ["a", 0], ["b", 1]]);
});

test("collapsed groups are read independently per server and the footer exposes the other server's pending count", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-group-"));
  try {
    const file = path.join(root, "settings.json");
    const prefs = { groupBy: "project", pinnedProjects: [], pinnedSessions: [], collapsedGroups: ["project:/folder"] } as const;
    writeFileSync(file, JSON.stringify({ mode: "ask", sidebarByConnection: { one: prefs, two: { ...prefs, collapsedGroups: [] } } }));
    const stored = readStoredSettings(file).sidebarByConnection!;
    const html = (id: string) => renderToStaticMarkup(createElement(Sidebar, { prefs: stored[id], sessions: [session("child", "/folder", 1)],
      ready: true, searchRef: { current: null }, selectedConnectionId: id, activity: [{ id: "two", waiting: 2, count: 3 }],
      onStart: fail, onSettings: fail, onTasks: fail, onError: fail }));
    assert.match(html("one"), /class="group-heading" aria-expanded="false"/);
    assert.doesNotMatch(html("one"), /管理会话：会话 child/);
    assert.match(html("one"), /aria-label="查看其他服务器待确认的会话">2</);
    assert.match(html("two"), /管理会话：会话 child/);
    assert.doesNotMatch(html("two"), /查看其他服务器待确认的会话/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
