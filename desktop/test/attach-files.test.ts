// "添加文件…" (the composer's + menu), pasting files copied in Finder, and local skills in the / menu.
// The main-process part runs on real temporary folders; the composer runs on the fake DOM (no browser, no dialog).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../../src/client/tools";
import { MAX_IMAGE_BYTES, MAX_IMAGE_SOURCE_BYTES, MAX_USER_IMAGES } from "../../src/limits";
import { WorkspaceFiles } from "../src/main/workspace-files";
import { importIntoWorkspace } from "../src/main/workspace-import";
import { MAX_PICKED_FILES, sortPickedFiles } from "../src/main/attach-files";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";
import type { PickedFiles, SessionView } from "../src/shared/types";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

test("chosen files are sorted like dropped ones: workspace files referenced, outside images sent, other outside files copied", async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-pick-")));
  try {
    const root = path.join(base, "project"), outside = path.join(base, "Downloads"), userData = path.join(base, "AppData");
    for (const dir of [path.join(root, "src"), outside, userData]) await mkdir(dir, { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "export {};\n");
    await writeFile(path.join(root, "logo.png"), PNG);
    await writeFile(path.join(root, "report.pdf"), "existing");
    await writeFile(path.join(outside, "report.pdf"), "new pdf");
    await writeFile(path.join(outside, "数据 表.csv"), "a,b\n");
    await writeFile(path.join(outside, "shot.PNG"), PNG);
    await writeFile(path.join(outside, "fake.png"), "not an image");
    await writeFile(path.join(outside, "big.png"), Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]));
    await writeFile(path.join(outside, "huge.jpg"), Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_SOURCE_BYTES)]));
    await writeFile(path.join(outside, "drawing.svg"), "<svg/>");
    await writeFile(path.join(userData, "inside-app-data.png"), PNG);
    if (process.platform !== "win32") await symlink(path.join(outside, "shot.PNG"), path.join(outside, "link.png"));
    const files = new WorkspaceFiles(new Workspace(root, { userData }));
    const safety = { userData, home: base };
    const chosen = [path.join(root, "src", "a.ts"), path.join(root, "logo.png"), path.join(outside, "report.pdf"), path.join(outside, "数据 表.csv"),
      path.join(outside, "shot.PNG"), path.join(outside, "drawing.svg"), path.join(outside, "report.pdf")];
    const picked = await sortPickedFiles(chosen, files, safety);
    assert.deepEqual(picked.inside, ["src/a.ts", "logo.png"], "an image inside the workspace is referenced, as when it is dropped");
    assert.deepEqual(picked.outside, [path.join(outside, "report.pdf"), path.join(outside, "数据 表.csv"), path.join(outside, "drawing.svg")], "each file once; SVG is a file, not a message image");
    assert.deepEqual(picked.images.map((image) => [image.name, image.mimeType, Buffer.from(image.bytes).equals(PNG)]), [["shot.PNG", "image/png", true]]);
    assert.deepEqual(picked.problems, []);
    // The copies go through the existing import: its limits, its name-collision handling, never an overwrite.
    assert.deepEqual(await importIntoWorkspace(picked.outside, files.importTarget(), safety), ["report 2.pdf", "数据 表.csv", "drawing.svg"]);
    assert.equal(await readFile(path.join(root, "report.pdf"), "utf8"), "existing");
    assert.equal(await readFile(path.join(root, "report 2.pdf"), "utf8"), "new pdf");

    // Images that cannot go with a message are left out with a short sentence each; nothing is copied instead.
    const refused = await sortPickedFiles([path.join(outside, "fake.png"), path.join(outside, "huge.jpg"), path.join(userData, "inside-app-data.png"),
      ...(process.platform !== "win32" ? [path.join(outside, "link.png")] : []), path.join(outside, "missing.png")], files, safety);
    assert.deepEqual([refused.inside, refused.outside, refused.images], [[], [], []]);
    assert.match(refused.problems[0], /^fake\.png 没有添加：不是 PNG、JPEG、GIF 或 WebP 图片。$/);
    assert.match(refused.problems[1], /^huge\.jpg 没有添加：图片太大（.*MiB），超过 64 MiB。$/);
    assert.match(refused.problems[2], /^inside-app-data\.png 没有添加：在应用数据或 heyClaude 配置目录里。$/);
    if (process.platform !== "win32") assert.match(refused.problems[3], /^link\.png 没有添加：是符号链接。$/);
    assert.match(refused.problems.at(-1)!, /^missing\.png 没有添加：读不出来。$/);
    assert.ok(refused.problems.every((problem) => !problem.includes(base)), "no absolute path in a message");

    // Larger than Claude takes, but the composer shrinks it: passed on as it is.
    const big = await sortPickedFiles([path.join(outside, "big.png")], files, safety);
    assert.deepEqual([big.images.map((image) => [image.name, image.bytes.byteLength]), big.problems], [[["big.png", PNG.length + MAX_IMAGE_BYTES]], []]);

    // At most as many images as one message takes.
    const many: string[] = [];
    for (let i = 0; i <= MAX_USER_IMAGES; i++) { many.push(path.join(outside, `p${i}.png`)); await writeFile(many[i], PNG); }
    const capped = await sortPickedFiles(many, files, safety);
    assert.equal(capped.images.length, MAX_USER_IMAGES);
    assert.deepEqual(capped.problems, [`一条消息最多带 ${MAX_USER_IMAGES} 张图片，其余的图片没有添加。`]);

    for (const bad of [undefined, "one.txt", ["relative.txt"], [7], [path.join(outside, "a\0b")]]) await assert.rejects(sortPickedFiles(bad, files, safety), /选择的文件无效/);
    await assert.rejects(sortPickedFiles(Array.from({ length: MAX_PICKED_FILES + 1 }, (_, i) => path.join(outside, `f${i}`)), files, safety), /一次最多添加 100 个文件/);
  } finally { await rm(base, { recursive: true, force: true }); }
});

// ---- the composer ----
const state: { picked: PickedFiles | null; pickCalls: unknown[][]; importCalls: unknown[][]; finishImport?: (paths: string[]) => void; failImport?: (error: Error) => void; inspected: number } =
  { picked: null, pickCalls: [], importCalls: [], inspected: 0 };
const api = {
  onEvent: () => () => {}, getDraft: async () => "", saveDraft: () => {},
  droppedFilePath: (file: { path?: string }) => file.path ?? "",
  resolveWorkspacePath: async (_id: string, file: string) => { if (!file.startsWith("/project/")) throw new Error("outside"); return file.slice("/project/".length); },
  pickFiles: async (...args: unknown[]) => { state.pickCalls.push(args); return state.picked; },
  importToWorkspace: (...args: unknown[]) => { state.importCalls.push(args); return new Promise<string[]>((resolve, reject) => { state.finishImport = resolve; state.failImport = reject; }); },
  inspectImage: async (bytes: Uint8Array) => { state.inspected++; return { mimeType: "image/png", width: 1, height: 1, bytes: bytes.byteLength }; },
};
const { document } = installFakeDom(api);
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("../src/renderer/src/Composer");
const { pastedFiles, slashMenu } = await import("../src/renderer/src/composer-extras");

const meta = { id: "s1", localId: "l1", title: "t", workspace: "/project", model: "m", createdAt: 1, updatedAt: 1 };
const live = (aux: Partial<NonNullable<SessionView["aux"]>> = {}, status: SessionView["status"] = "ready"): SessionView => ({ meta, items: [], status, live: true, aux: { tasks: [], images: true, ...aux } });
async function mount(view: SessionView, props: Record<string, unknown> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const errors: string[] = [];
  await React.act(() => root.render(React.createElement(Composer, { view, mode: "auto", onMode() {}, onError: (e: unknown) => errors.push(String((e as Error).message)), files: [], onSend: async () => {}, ...props } as never)));
  const menu = container.querySelector('[id="attachment-menu"]') as FakeElement;
  menu.hidePopover = () => {};
  const input = container.querySelector('[data-testid="composer-input"]') as FakeElement;
  const type = (value: string) => React.act(async () => { input.value = value; input.selectionStart = input.selectionEnd = value.length; input.dispatchEvent(new FakeEvent("input")); });
  const tick = () => React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  return { container, root, errors, input, type, tick, unmount: () => React.act(() => root.unmount()) };
}
const click = (el: FakeElement | null) => React.act(async () => { assert.ok(el, "element exists"); el!.dispatchEvent(new FakeEvent("click")); await Promise.resolve(); });
const file = (name: string, type = "", onDisk?: string) => ({ name, type, path: onDisk, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) });

test("添加文件…: copies outside files at once with progress, inserts every path at the caret, attaches images, reports what was left out", async () => {
  const c = await mount(live());
  try {
    const labels = (c.container.querySelector('[id="attachment-menu"]') as FakeElement).querySelectorAll("button").map((b: FakeElement) => b.textContent);
    assert.deepEqual(labels, ["引用工作区文件", "附加图片…", "添加文件…"]);
    const entry = () => c.container.querySelector('[data-testid="attach-files"]') as FakeElement;

    // Cancelled dialog: nothing happens.
    state.picked = null;
    await click(entry());
    assert.deepEqual(state.pickCalls, [["s1"]]);
    assert.deepEqual([state.importCalls, c.errors, c.input.value ?? ""], [[], [], ""]);

    state.picked = { inside: ["src/a.ts"], outside: ["/Users/me/Downloads/数据 表.csv", "/Users/me/Downloads/slides.key"], images: [{ name: "shot.png", mimeType: "image/png", bytes: new Uint8Array(PNG) }], problems: ["huge.jpg 没有添加：图片太大。"] };
    await click(entry());
    await c.tick();
    assert.deepEqual(state.importCalls, [["s1", ["/Users/me/Downloads/数据 表.csv", "/Users/me/Downloads/slides.key"]]], "copied without a second click");
    assert.equal(c.container.querySelector('[data-testid="import-bar"]'), null, "no confirmation bar: the dialog was the user's choice");
    assert.match(c.container.querySelector('[data-testid="import-progress"]')!.textContent, /正在复制/);
    assert.ok(entry().hasAttribute("disabled"), "not started twice while copying");
    assert.equal(c.input.value ?? "", "", "nothing is inserted before the copies exist");
    await React.act(async () => { state.finishImport!(["数据 表.csv", "slides 2.key"]); await new Promise((resolve) => setTimeout(resolve, 5)); });
    assert.equal(c.container.querySelector('[data-testid="import-progress"]'), null);
    assert.ok(!entry().hasAttribute("disabled"));
    assert.equal(c.input.value, "src/a.ts `数据 表.csv` `slides 2.key` ");
    assert.equal(c.container.querySelectorAll(".attachment").length, 1, "the image from outside goes with the message");
    assert.equal(state.inspected, 1);
    assert.deepEqual(c.errors, ["huge.jpg 没有添加：图片太大。"]);

    // A failed copy says why; the files already inside are still referenced.
    state.picked = { inside: ["README.md"], outside: ["/Users/me/Downloads/big.bin"], images: [], problems: [] };
    await click(entry());
    await c.tick();
    await React.act(async () => { state.failImport!(new Error("文件太大（合计超过 1 GB），没有复制。")); await new Promise((resolve) => setTimeout(resolve, 5)); });
    assert.equal(c.errors.at(-1), "文件太大（合计超过 1 GB），没有复制。");
    assert.equal(c.container.querySelector('[data-testid="import-progress"]'), null);
    assert.match(c.input.value, /README\.md $/);
  } finally { await c.unmount(); }
});

test("添加文件… is unavailable while reconnecting and on the start page", async () => {
  const offline = await mount(live({}, "reconnecting"));
  try { assert.ok((offline.container.querySelector(".attach-button") as FakeElement).hasAttribute("disabled")); }
  finally { await offline.unmount(); }
  const calls = state.pickCalls.length;
  let environment = 0;
  const welcome = await mount({ ...live(), meta: null }, { welcome: true, onEnvironment: () => { environment++; } });
  try {
    await click(welcome.container.querySelector(".attach-button") as FakeElement);
    assert.equal(environment, 1, "the + button chooses the workspace there; there is no session to add files to");
    assert.equal(state.pickCalls.length, calls);
  } finally { await welcome.unmount(); }
});

test("start page: dropped and pasted files resolve against the chosen folder, pictures go with the first message", async () => {
  const sent: Array<[string, Uint8Array[]]> = [];
  const resolved: unknown[] = [];
  const resolve = api.resolveWorkspacePath;
  api.resolveWorkspacePath = async (target: unknown, file: string) => { resolved.push(target); return resolve("", file); };
  const welcome = { ...live(), meta: null };
  const c = await mount(welcome, { welcome: true, filesTarget: { workspace: "/project" }, onSend: async (text: string, images: Uint8Array[]) => { sent.push([text, images]); } });
  try {
    const composer = c.container.querySelector(".composer") as FakeElement;
    const drop = (files: unknown[]) => React.act(async () => { composer.dispatchEvent(new FakeEvent("drop", { dataTransfer: { types: ["Files"], files } })); await new Promise((r) => setTimeout(r, 5)); });
    await drop([file("a.ts", "", "/project/src/a.ts"), file("shot.png", "image/png", "/Users/me/Desktop/shot.png")]);
    assert.equal(c.input.value, "src/a.ts ", "a file of the chosen folder is referenced");
    assert.deepEqual(resolved[0], { workspace: "/project" });
    assert.equal(c.container.querySelectorAll(".attachment").length, 1, "a picture from outside is attached");
    // Another file from outside: the usual bar, copied into the chosen folder on its button.
    await drop([file("notes.docx", "", "/Users/me/Desktop/notes.docx")]);
    assert.match(c.container.querySelector('[data-testid="import-bar"]')!.textContent, /notes\.docx 不在工作区里/);
    const before = state.importCalls.length;
    await click(c.container.querySelector('[data-testid="import-confirm"]') as FakeElement);
    assert.deepEqual(state.importCalls.at(-1), [{ workspace: "/project" }, ["/Users/me/Desktop/notes.docx"]]);
    assert.equal(state.importCalls.length, before + 1);
    await React.act(async () => { state.finishImport!(["notes.docx"]); await new Promise((r) => setTimeout(r, 5)); });
    assert.equal(c.input.value, "src/a.ts notes.docx ");
    await c.type("看看这些");
    await React.act(async () => { (c.container.querySelector('[data-testid="composer-input"]') as FakeElement).dispatchEvent(new FakeEvent("keydown", { key: "Enter" })); await new Promise((r) => setTimeout(r, 5)); });
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], "看看这些");
    assert.equal(sent[0][1].length, 1, "the picture goes with the first message");
    assert.deepEqual(c.errors, []);
  } finally { await c.unmount(); api.resolveWorkspacePath = resolve; }

  // No folder chosen yet: say so instead of doing nothing.
  const none = await mount({ ...live(), meta: null }, { welcome: true });
  try {
    const composer = none.container.querySelector(".composer") as FakeElement;
    await React.act(async () => { composer.dispatchEvent(new FakeEvent("drop", { dataTransfer: { types: ["Files"], files: [file("a.ts", "", "/project/src/a.ts")] } })); await new Promise((r) => setTimeout(r, 5)); });
    assert.deepEqual(none.errors, ["先选择工作文件夹，再拖入文件"]);
    assert.equal(none.input.value ?? "", "");
  } finally { await none.unmount(); }
});

test("pasted files: Finder files behave like dropped ones, pictures are attached as before, text stays text", async () => {
  const pathOf = (f: { path?: string }) => f.path ?? "";
  const names = (r: { images: Array<{ name: string }>; files: Array<{ name: string }> }) => [r.images.map((f) => f.name), r.files.map((f) => f.name)];
  // Copied in Finder: files with a path. The clipboard usually also has their names as text, which is not pasted.
  assert.deepEqual(names(pastedFiles({ types: ["Files"], files: [file("a.csv", "text/csv", "/d/a.csv"), file("b.png", "image/png", "/d/b.png")] }, pathOf)), [["b.png"], ["a.csv"]]);
  assert.deepEqual(names(pastedFiles({ types: ["text/plain", "Files"], files: [file("a.csv", "text/csv", "/d/a.csv"), file("b.png", "image/png", "/d/b.png")] }, pathOf)), [["b.png"], ["a.csv"]]);
  // No path: a screenshot is attached, table cells (text and a picture of them) stay text, other data is ignored.
  assert.deepEqual(names(pastedFiles({ types: ["Files"], files: [file("截图.png", "image/png")] }, pathOf)), [["截图.png"], []]);
  assert.deepEqual(names(pastedFiles({ types: ["text/plain", "text/html", "Files"], files: [file("cells.png", "image/png")] }, pathOf)), [[], []]);
  assert.deepEqual(names(pastedFiles({ types: ["Files"], files: [file("blob.bin", "application/octet-stream")] }, pathOf)), [[], []]);
  assert.deepEqual(names(pastedFiles({ types: ["text/plain"], files: [] }, pathOf)), [[], []]);
  assert.deepEqual(names(pastedFiles({ types: ["Files"], files: [file("a.csv", "", "/d/a.csv")] }, () => { throw new Error("no bridge"); })), [[], []]);

  const c = await mount(live());
  try {
    const paste = async (types: string[], files: unknown[]) => {
      const event = new FakeEvent("paste", { clipboardData: { types, files } });
      await React.act(async () => { c.input.dispatchEvent(event); await new Promise((resolve) => setTimeout(resolve, 5)); });
      return event.defaultPrevented;
    };
    assert.equal(await paste(["text/plain"], []), false, "plain text is pasted by the browser");
    assert.equal(await paste(["text/plain", "Files"], [file("cells.png", "image/png")]), false);
    assert.equal(c.container.querySelectorAll(".attachment").length, 0);
    // A file from outside the workspace: the existing bar, and nothing is copied before its button is clicked.
    const before = state.importCalls.length;
    assert.equal(await paste(["text/plain", "Files"], [file("notes.docx", "", "/Users/me/Desktop/notes.docx"), file("photo.jpg", "image/jpeg", "/Users/me/Desktop/photo.jpg")]), true);
    assert.match(c.container.querySelector('[data-testid="import-bar"]')!.textContent, /notes\.docx 不在工作区里/);
    assert.equal(state.importCalls.length, before);
    assert.equal(c.container.querySelectorAll(".attachment").length, 1, "the picture is attached, as a pasted picture always was");
    await click(c.container.querySelector('[data-testid="import-cancel"]') as FakeElement);
    // A file of the workspace is referenced.
    assert.equal(await paste(["Files"], [file("a.ts", "", "/project/src/a.ts")]), true);
    assert.equal(c.input.value, "src/a.ts ");
    assert.equal(c.container.querySelector('[data-testid="import-bar"]'), null);
    assert.deepEqual(c.errors, []);
  } finally { await c.unmount(); }
  const offline = await mount(live({}, "reconnecting"));
  try {
    const event = new FakeEvent("paste", { clipboardData: { types: ["Files"], files: [file("notes.docx", "", "/Users/me/Desktop/notes.docx")] } });
    await React.act(async () => { offline.input.dispatchEvent(event); await Promise.resolve(); });
    assert.equal(offline.container.querySelector('[data-testid="import-bar"]'), null, "nothing while reconnecting");
  } finally { await offline.unmount(); }
});

test("the / menu ranks local skills after Claude Code's commands, marks them 本机技能 and leaves out names a command already has", async () => {
  const commands = [{ name: "compact", description: "Free up context" }, { name: "review", description: "Review a pull request", aliases: ["pr"] }, { name: "usage", argumentHint: "[days]" }];
  const skills = [{ name: "pdf", description: "Fill in PDF forms" }, { name: "review", description: "my own review skill" }, { name: "pr", description: "named like an alias" },
    { name: "weekly-report", description: "Write the weekly report for review" }, { name: "compare", description: "" }];
  const shown = (query: string) => slashMenu(commands, skills, query).map((e) => `${e.local ? "local:" : ""}${e.name}`);
  assert.deepEqual(shown(""), ["compact", "review", "usage", "local:compare", "local:pdf", "local:weekly-report"], "a bare / lists the commands, then the skills");
  assert.deepEqual(shown("comp"), ["compact", "local:compare"], "the same ranking, commands first");
  assert.deepEqual(shown("pdf"), ["local:pdf"]);
  assert.deepEqual(shown("review"), ["review", "local:weekly-report"], "a skill named like a command is not offered; a description match is");
  assert.deepEqual(shown("pr"), ["review"], "nor one named like a command's alias");
  assert.deepEqual(shown("zzz"), []);
  assert.deepEqual(slashMenu(commands, undefined, "").map((e) => e.local), [undefined, undefined, undefined]);
  assert.deepEqual(slashMenu(undefined, skills, "week").map((e) => [e.name, e.local]), [["weekly-report", true]], "skills alone still make a menu");
  assert.deepEqual(slashMenu(undefined, undefined, ""), []);

  const c = await mount(live({ commands, localSkills: skills }));
  try {
    await c.type("/");
    const options = () => (c.container.querySelector('[data-testid="command-picker"]') as FakeElement).querySelectorAll('[role="option"]') as FakeElement[];
    assert.deepEqual(options().map((o) => o.textContent), ["/compactFree up context", "/reviewReview a pull request", "/usage[days]", "/compare本机技能", "/pdf本机技能Fill in PDF forms", "/weekly-report本机技能Write the weekly report for review"]);
    await c.type("/week");
    assert.equal(options().length, 1);
    await click(options()[0]);
    assert.equal(c.input.value, "/weekly-report ", "choosing one fills the box like any command; nothing is sent");
  } finally { await c.unmount(); }
  // A server that was not told about them (no aux.localSkills): only its commands.
  const plain = await mount(live({ commands }));
  try {
    await plain.type("/");
    assert.ok(!plain.container.textContent.includes("本机技能"));
    assert.equal((plain.container.querySelector('[data-testid="command-picker"]') as FakeElement).querySelectorAll('[role="option"]').length, 3);
  } finally { await plain.unmount(); }
});
