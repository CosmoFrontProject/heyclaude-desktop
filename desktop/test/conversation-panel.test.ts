// Exercise the desktop entry points with an in-memory bridge and the real React renderer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";
import { NEW_SSH_SETTINGS } from "../src/shared/connections";
import type { SessionView, Settings, SettingsPatch, ToolItem } from "../src/shared/types";
import { duration, recentFiles, stepCounts } from "../src/renderer/src/presentation";
import { backgroundAgents } from "../src/renderer/src/background-agents";

const view: SessionView = { meta: { id: "s", title: "项目", workspace: "/project", model: "", createdAt: 1, updatedAt: 1 },
  items: [], live: false, status: "closed" };
const reads: string[] = [];
let stops = 0;
let themeSaved: { theme?: string } = {};
const themeCalls: Array<{ theme?: string }> = [];
let themeFails = false;
const empty = async () => [];
const { document } = installFakeDom({
  taskOutput: async (_: string, id: string) => { reads.push(id); return `输出 ${id}`; },
  interrupt: async () => { stops++; }, listWorkspaceFiles: empty, listChanges: empty,
  getSettings: async () => ({ connections: [], model: "", mode: "ask", ...themeSaved }), onEvent: () => () => {},
  saveSettings: async (patch: { theme?: string }) => {
    themeCalls.push(patch);
    if (themeFails) throw new Error("写不进设置文件");
    if (patch.theme) themeSaved = patch.theme === "system" ? {} : { theme: patch.theme };
    return { connections: [], model: "", mode: "ask", ...themeSaved };
  },
  listSessions: empty, spaceActivity: empty, updateStatus: async () => null, takeStateWarnings: empty,
  getView: async () => view, getDraft: async () => "", remoteAliases: empty, sharedSshHosts: empty, mobileStatus: async () => undefined,
});
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, Conversation } = await import("../src/renderer/src/App");
const { SidePane } = await import("../src/renderer/src/SidePane");
const { OperationGroup } = await import("../src/renderer/src/OperationGroup");
const onError = (error: unknown) => { throw error; };
const noop = () => {};
const tool = (id: string, name: ToolItem["name"], input: ToolItem["input"], extra?: Partial<ToolItem>): ToolItem =>
  ({ kind: "tool", id, name, input, status: "done", ...extra });
const pane = (v: SessionView, tab: "files" | "background" = "background", files: string[] = []) =>
  h(SidePane, { tab, onTab: noop, onClose: noop, view: v, changes: [], files, filePath: null, onFile: noop, revision: "", onError });
const button = (el: FakeElement, text: string) => el.querySelectorAll("button").find(b => b.textContent.includes(text));
const click = async (el: FakeElement | null | undefined) => {
  assert.ok(el, "button exists");
  await act(async () => { el.dispatchEvent(new FakeEvent("click")); });
};
async function mount(element: React.ReactElement) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el as unknown as Element);
  const render = (next: React.ReactElement) => act(async () => root.render(next));
  await render(element);
  return { el, render, close: async () => { await act(async () => root.unmount()); document.body.removeChild(el); } };
}

const patch = "--- old\n+++ new\n@@ -1 +1,2 @@\n-old\n+new\n+other";
const agent = tool("a", "agent", { description: "核对文件", prompt: "逐个核对文件和行数", subagent_type: "local-task", run_in_background: true },
  { startedAt: 1000, endedAt: 1100 });

test("background agent steps, live elapsed time, pagination, stop, and an offline end notice", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 12_000 });
  const steps = Array.from({ length: 40 }, (_, n) => tool("r" + n, "read_file", { path: `f${n}` }, { parentId: "a" }));
  const edit = tool("e", "edit_file", { path: "last.ts", edits: [] }, { parentId: "a", diff: patch, result: "已写入", startedAt: 10_000, endedAt: 10_800 });
  const v = { ...view, live: true, items: [agent, ...steps, edit], aux: { tasks: [], backgroundAgents: [{ id: "a" }] } };
  const ui = await mount(pane(v));
  try {
    const row = ui.el.querySelector(".agent-overview")!;
    assert.match(row.textContent, /11 秒.*核对文件.*编辑 last.ts.*读 40 · 改 1/);
    await act(async () => t.mock.timers.tick(1000));
    assert.match(row.textContent, /12 秒/);
    await click(button(ui.el, "停止"));
    assert.equal(stops, 1);
    assert.equal(ui.el.querySelector(".agent-detail"), null);
    await click(row);
    assert.match(ui.el.textContent, /local-task.*逐个核对文件和行数/);
    assert.equal(ui.el.querySelectorAll(".tool-head").length, 40);
    await click(button(ui.el, "显示更早的 1 步"));
    assert.equal(ui.el.querySelectorAll(".tool-head").length, 41);
    const last = button(ui.el, "last.ts")!;
    assert.match(last.textContent, /\+2−1.*0.8 秒/);
    await click(last);
    assert.match(ui.el.textContent, /输入参数.*"path": "last.ts".*已写入/s);
    assert.ok(ui.el.querySelectorAll(".add").some(line => line.textContent === "+new"));
    await ui.render(pane({ ...view, items: [...v.items, { kind: "notice", id: "end", message: "后台子任务完成了", at: 18_000,
      backgroundAgent: { id: "a", state: "completed" } }] }));
    assert.match(ui.el.textContent, /已完成17 秒/);
    await click(button(ui.el, "‹ 后台"));
    assert.equal(ui.el.querySelector(".agent-overview"), null);
    await click(button(ui.el, "1 个已结束"));
    await click(button(ui.el, "核对文件"));
    assert.equal(ui.el.querySelectorAll(".tool-head").length, 40);
    assert.match(ui.el.textContent, /结束/);
    assert.doesNotMatch(ui.el.textContent, /停止|未记录/);
  } finally { await ui.close(); }
});

test("old agent results, late parents, foreground exclusion and zero steps", async () => {
  const items = [tool("early", "bash", { command: "pwd" }, { parentId: "old", endedAt: 3000 }),
    tool("old", "agent", { prompt: "早期说明\n第二行" }, { result: "Async agent launched successfully.", startedAt: 1000 }),
    tool("front", "agent", { description: "前台" })];
  const found = backgroundAgents(items, [{ id: "missing", description: "还没有调用" }]);
  assert.deepEqual(found.map(a => [a.description, a.running, a.steps.length]), [["还没有调用", true, 0], ["早期说明", false, 1]]);
  assert.equal(found[1].endedAt, undefined);
  assert.equal(found[1].lastActivity, 3000);
  assert.equal(backgroundAgents([agent], undefined)[0].lastActivity, undefined, "a launch alone cannot estimate the worker duration");
  assert.equal(stepCounts([...items.slice(0, 1), tool("g", "grep", {})]), "命令 1 · 其他 1");
  const ui = await mount(pane({ ...view, live: true, items, aux: { tasks: [], backgroundAgents: [{ id: "missing" }] } }));
  try {
    await click(button(ui.el, "还没有步骤"));
    assert.match(ui.el.textContent, /开始未记录.*还没有步骤/);
    assert.equal(ui.el.querySelectorAll(".tool-head").length, 0);
  } finally { await ui.close(); }
});

test("archived history opens the background tab without offering workspace or stop actions", async () => {
  const archived = { ...view, archive: true, items: [agent, tool("s1", "read_file", { path: "saved.ts" }, { parentId: "a", result: "历史结果" })] };
  const ui = await mount(h(Conversation, { view: archived, mode: "ask", pane: "background", setPane: noop, onMode: noop, onError, onRestart: noop }));
  try {
    assert.ok(ui.el.querySelector('[data-testid="background-toggle"]'));
    assert.equal(ui.el.querySelector('[data-testid="side-pane-tab-files"]'), null);
    const panel = ui.el.querySelector(".background-pane")!;
    await click(button(panel, "1 个已结束"));
    await click(panel.querySelector(".finished-row"));
    await click(ui.el.querySelector(".agent-steps")?.querySelector(".tool-head"));
    assert.match(ui.el.querySelector(".agent-detail")!.textContent, /saved.ts.*历史结果/s);
    assert.equal(ui.el.querySelector('[data-testid="background-agent-stop"]'), null);
  } finally { await ui.close(); }
});

test("active commands poll, ended rows sort across task types and fetch final output once on demand", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 20_000 });
  reads.length = 0;
  const ui = await mount(pane({ ...view, live: true, items: [agent], aux: { wakeup: { at: 80_000, reason: "稍后检查" }, tasks: [
    { id: "live", kind: "monitor", command: "tail", description: "监视日志", status: "running", startedAt: 1000 },
    { id: "before", kind: "monitor", command: "monitor old", status: "stopped", startedAt: 2, endedAt: 90 },
    { id: "after", kind: "bash", command: "printf one\nprintf two", status: "exited", code: 7, startedAt: 1000, endedAt: 13_000 },
  ] } }));
  try {
    assert.match(ui.el.textContent, /预约唤醒.*监视日志.*输出 live.*3 个已结束/s);
    assert.deepEqual(reads, ["live"]);
    await click(button(ui.el, "3 个已结束"));
    const rows = ui.el.querySelectorAll(".finished-row");
    assert.match(rows[0].textContent, /printf one已退出 · 712 秒/);
    assert.match(rows[1].textContent, /核对文件已结束/);
    assert.match(rows[2].textContent, /monitor old已停止/);
    assert.deepEqual(reads, ["live"]);
    await click(rows[0]);
    assert.match(ui.el.textContent, /printf one\nprintf two输出 after/);
    await act(async () => { t.mock.timers.tick(1600); });
    await click(rows[0]); await click(rows[0]);
    assert.deepEqual(reads, ["live", "after", "live"]);
  } finally { await ui.close(); }
});

test("a stopped command waits for its output to close before reading the final tail", async () => {
  reads.length = 0;
  const task = { id: "stopping", kind: "bash" as const, command: "watch", status: "stopped" as const, startedAt: 0 };
  const ui = await mount(pane({ ...view, live: true, aux: { tasks: [task] } }));
  try {
    await click(button(ui.el, "1 个已结束"));
    await click(button(ui.el, "watch"));
    assert.match(ui.el.textContent, /正在收尾/);
    assert.deepEqual(reads, []);
    await ui.render(pane({ ...view, live: true, aux: { tasks: [{ ...task, endedAt: 1000 }] } }));
    assert.deepEqual(reads, ["stopping"]);
    assert.match(ui.el.textContent, /输出 stopping/);
  } finally { await ui.close(); }
});

test("tool duration formats and visibility for single, expanded, grouped, live and legacy calls", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 12_000 });
  assert.deepEqual([800, 12_000, 229_000, 3_720_000].map(duration), ["0.8 秒", "12 秒", "3 分 49 秒", "1 小时 2 分"]);
  const edit = tool("e", "edit_file", { path: "e.ts", edits: [{}] }, { diff: patch, startedAt: 0, endedAt: 800 });
  const group = (...items: ToolItem[]) => h(OperationGroup, { tools: items.map(item => ({ item, children: [] })), live: true, onError });
  const ui = await mount(group(edit));
  try {
    assert.equal(ui.el.querySelector(".diff-count")?.textContent, "+2−1");
    assert.doesNotMatch(ui.el.textContent, /处修改|秒/);
    await click(ui.el.querySelector(".tool-head"));
    assert.equal(ui.el.querySelector(".call-duration")?.textContent, "0.8 秒");
    await click(ui.el.querySelector(".tool-head"));
    await ui.render(group(edit, tool("w", "write_file", { path: "w.ts" }, { diff: patch, startedAt: 0, endedAt: 12_000 })));
    assert.equal(ui.el.querySelector(".tool-head"), null);
    assert.doesNotMatch(ui.el.textContent, /秒/);
    await click(ui.el.querySelector(".operation-summary"));
    assert.equal(ui.el.querySelectorAll(".diff-count").length, 2);
    assert.deepEqual(ui.el.querySelectorAll(".call-duration").map(s => s.textContent), ["0.8 秒", "12 秒"]);
    await ui.render(group({ ...edit, diff: undefined, endedAt: undefined, status: "running" }));
    assert.match(ui.el.textContent, /e.ts · 1 处修改12 秒/);
    await act(async () => t.mock.timers.tick(1000));
    assert.equal(ui.el.querySelector(".call-duration")?.textContent, "13 秒");
    await ui.render(group({ ...edit, startedAt: undefined }));
    await click(ui.el.querySelector(".tool-head"));
    assert.equal(ui.el.querySelector(".call-duration"), null);
  } finally { await ui.close(); }
});

test("recent files use indexed relative paths, deduplicate, cap at 15 and keep full-list search and fallback", async () => {
  const files = Array.from({ length: 20 }, (_, i) => `src/${i}.ts`);
  const items = files.map(p => tool(p, "read_file", { path: p }));
  items.push(tool("outside", "read_file", { path: "/project-other/src/0.ts" }), tool("unknown", "write_file", { path: "missing" }),
    tool("changed", "notebook_edit", { path: "alias" }, { changedPath: "/project/src/6.ts" }));
  assert.deepEqual(recentFiles(items, files, "/project"), [files[6], ...files.slice(5).reverse().filter(p => p !== files[6]).slice(0, 14)]);
  assert.deepEqual(recentFiles([tool("w", "write_file", { path: "c:\\WORK\\Src\\File.ts" })], ["src/File.ts"], "C:\\work"), ["src/File.ts"]);
  assert.deepEqual(recentFiles([tool("nested", "read_file", { path: "./src/tmp/../6.ts" }),
    tool("escape", "read_file", { path: "../src/0.ts" })], files, "/project"), [files[6]]);
  const ui = await mount(pane({ ...view, items }, "files", files));
  try {
    const listing = () => ui.el.querySelector(".file-list")!.querySelectorAll("button").map(b => b.textContent);
    assert.equal(listing().length, 15);
    assert.equal(listing()[0], files[6]);
    const input = ui.el.querySelector("input")!;
    const search = (q: string) => act(async () => { input.type = "text"; input.value = q; input.dispatchEvent(new FakeEvent("input")); });
    await search("src/0.ts");
    assert.deepEqual(listing(), [files[0], files[10]]);
    await search("");
    await ui.render(pane(view, "files", files));
    assert.equal(listing().length, files.length);
  } finally { await ui.close(); }
});

test("compact chat is off by default, changes immediately in settings, and survives remount", async () => {
  const saved = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => saved.get(k), setItem: (k: string, v: string) => saved.set(k, v) } });
  try {
    for (const initial of [false, true]) {
      const ui = await mount(h(App));
      try {
        assert.equal(!!ui.el.querySelector(".compact-chat"), initial);
        await click(ui.el.querySelector('[aria-label="设置"]'));
        await click(button(ui.el, "外观"));
        const activeSample = () => ui.el.querySelector(".density-previews")!.querySelector(".selected")!;
        assert.ok(activeSample().querySelector(".density-label")!.textContent.startsWith(initial ? "紧凑" : "标准"));
        const toggle = ui.el.querySelector('[data-testid="compact-chat-toggle"]')!;
        assert.equal(toggle.checked, initial);
        toggle.type = "checkbox"; toggle.checked = !initial;
        await click(toggle);
        assert.ok(activeSample().querySelector(".density-label")!.textContent.startsWith(initial ? "标准" : "紧凑"));
        assert.equal(!!ui.el.querySelector(".compact-chat"), !initial);
        assert.equal(saved.get("heyclaude.compactChat"), String(!initial));
      } finally { await ui.close(); }
    }
  } finally { Reflect.deleteProperty(globalThis, "localStorage"); }
});

test("外观: follow the system by default; light or dark is saved at once and applied by the main process; a failed save reverts", async () => {
  const ui = await mount(h(App));
  try {
    await click(ui.el.querySelector('[aria-label="设置"]'));
    await click(button(ui.el, "外观"));
    const cards = ui.el.querySelectorAll(".theme-card");
    assert.equal(cards.length, 3);
    for (const [index, schemes] of [["light", "dark"], ["light"], ["dark"]].entries()) {
      assert.deepEqual(cards[index].querySelectorAll(".theme-sample").map(el => el.getAttribute("class")!.split(" ").at(-1)), schemes.map(s => "scheme-" + s));
    }
    const radio = (choice: string) => ui.el.querySelector(`[data-testid="theme-${choice}"]`)!;
    assert.equal(radio("system").checked, true, "absent in the settings: 跟随系统");
    const choose = async (choice: string) => { radio(choice).type = "radio"; radio(choice).checked = true; await click(radio(choice)); await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
    await choose("dark");
    assert.deepEqual(themeCalls.at(-1), { theme: "dark" }, "saved on its own, without the dialog's 保存");
    assert.equal(radio("dark").checked, true);
    themeFails = true;
    await choose("light");
    assert.equal(radio("dark").checked, true, "back to the saved choice");
    assert.match(ui.el.textContent ?? "", /写不进设置文件/);
    themeFails = false;
    await choose("system");
    assert.deepEqual(themeCalls.at(-1), { theme: "system" });
    assert.deepEqual(themeSaved, {});
  } finally { await ui.close(); }
});

test("settings navigation remembers the page, keeps drafts for one save, and prioritizes server links", async t => {
  const { SettingsDialog } = await import("../src/renderer/src/SettingsDialog");
  const saved = new Map<string, string>();
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: {
    getItem: (k: string) => saved.get(k), setItem: (k: string, v: string) => saved.set(k, v),
  } });
  t.after(() => Reflect.deleteProperty(window, "sessionStorage"));
  const settings: Settings = { serverUrl: "", apiBaseUrl: "", model: "", mode: "ask", hasApiKey: false, hasToken: false,
    connections: [{ ...NEW_SSH_SETTINGS, id: "remote", name: "示例", kind: "ssh", host: "example.invalid", hasApiKey: false, hasToken: false }] };
  const patches: SettingsPatch[] = [];
  let closed = 0;
  let finish: (() => void) | undefined;
  const props = { settings, states: [{ connectionId: "remote", step: "ready" as const, message: "已连接" }], onClose: () => { closed++; }, onSave: (p: SettingsPatch) => {
    patches.push(p);
    return new Promise<void>(resolve => { finish = resolve; });
  } };
  const ui = await mount(h(SettingsDialog, props));
  const panel = () => ui.el.querySelector('[role="tabpanel"]')!;
  const title = () => panel().querySelector("h3")!.textContent;
  const go = (label: string) => click(button(ui.el.querySelector('[role="tablist"]')!, label));
  const form = ui.el.querySelector("form")!;
  const key = (el: FakeElement, key: string) => act(async () => { el.dispatchEvent(new FakeEvent("keydown", { key })); });
  try {
    assert.equal(title(), "通用");
    assert.equal(document.activeElement, form);
    assert.deepEqual(ui.el.querySelectorAll('[role="tab"]').map(b => b.textContent), ["通用", "外观", "服务器", "权限与文件", "通知", "手机访问", "关于"]);
    await key(button(ui.el, "通用")!, "ArrowDown");
    assert.equal(title(), "外观");
    assert.equal(document.activeElement, button(ui.el, "外观"));
    await go("通用");
    const model = panel().querySelector("input")!;
    await act(async () => { model.type = "text"; model.value = "draft-model"; model.dispatchEvent(new FakeEvent("input")); });
    await go("服务器");
    assert.ok(panel().querySelector('[data-testid="remote-progress"]'));
    const name = panel().querySelector(".connection-fields")!.querySelector("input")!;
    await act(async () => { name.type = "text"; name.value = "新名称"; name.dispatchEvent(new FakeEvent("input")); });
    await go("权限与文件");
    assert.equal(panel().querySelector('[data-testid="remote-progress"]'), null);
    const skills = panel().querySelector('[data-testid="local-skills-toggle"]')!;
    skills.type = "checkbox"; skills.checked = false;
    await click(skills);
    await go("通知");
    const done = panel().querySelector('[data-testid="notify-done"]')!;
    done.type = "checkbox"; done.checked = false;
    await click(done);
    await go("通用");
    assert.equal(panel().querySelector("input")!.value, "draft-model");
    await go("关于");
    assert.equal(patches.length, 0);
    await act(async () => { form.dispatchEvent(new FakeEvent("submit")); });
    assert.equal(patches.length, 1);
    assert.equal(patches[0].model, "draft-model");
    assert.equal(patches[0].connections?.[0].name, "新名称");
    assert.equal(patches[0].localSkills, false);
    assert.equal(patches[0].notifications?.done, false);
    assert.equal("theme" in patches[0], false);
    await key(form, "Escape");
    assert.equal(closed, 0);
    await act(async () => finish!());
    await key(form, "Escape");
    assert.equal(closed, 1);
  } finally { await ui.close(); }
  for (const [extra, expected] of [[{}, "关于"], [{ initialConnectionId: "remote" }, "服务器"]] as const) {
    const opened = await mount(h(SettingsDialog, { ...props, ...extra }));
    try { assert.equal(opened.el.querySelector("h3")!.textContent, expected); }
    finally { await opened.close(); }
  }
});

test("the welcome screen opens servers to add the first connection", async t => {
  t.mock.method(window.heyclaude, "getView", async () => ({ ...view, meta: null }));
  const ui = await mount(h(App));
  try {
    await click(button(ui.el, "添加服务器"));
    assert.equal(ui.el.querySelector('[role="tabpanel"]')!.querySelector("h3")!.textContent, "服务器");
    assert.ok(button(ui.el, "添加 SSH"));
  } finally { await ui.close(); }
});
