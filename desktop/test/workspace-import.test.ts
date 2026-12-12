import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../../src/client/tools";
import { WorkspaceFiles } from "../src/main/workspace-files";
import { importIntoWorkspace } from "../src/main/workspace-import";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";

// "复制到工作区": files dragged in from outside the workspace are copied into it on the user's click.
test("dropped files and folders are copied into the workspace without overwriting, following no symlinks", async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-import-")));
  try {
    const root = path.join(base, "project"), outside = path.join(base, "Downloads"), userData = path.join(base, "AppData");
    for (const dir of [root, outside, userData, path.join(outside, "assets", "img")]) await mkdir(dir, { recursive: true });
    await writeFile(path.join(root, "report.pdf"), "existing");
    await writeFile(path.join(outside, "report.pdf"), "new pdf");
    await writeFile(path.join(outside, "assets", "a.txt"), "A");
    await writeFile(path.join(outside, "assets", "img", "b.txt"), "B");
    await writeFile(path.join(base, "secret"), "not copied");
    await symlink(path.join(base, "secret"), path.join(outside, "assets", "link"));
    await writeFile(path.join(userData, "secrets.bin"), "keys");
    const target = new WorkspaceFiles(new Workspace(root, { userData })).importTarget();
    const safety = { userData, home: base };

    const copied = await importIntoWorkspace([path.join(outside, "report.pdf"), path.join(outside, "assets")], target, safety);
    assert.deepEqual(copied, ["report 2.pdf", "assets"]);
    assert.equal(await readFile(path.join(root, "report.pdf"), "utf8"), "existing", "never overwritten");
    assert.equal(await readFile(path.join(root, "report 2.pdf"), "utf8"), "new pdf");
    assert.equal(await readFile(path.join(root, "assets", "img", "b.txt"), "utf8"), "B");
    assert.deepEqual((await readdir(path.join(root, "assets"))).sort(), ["a.txt", "img"], "the symlink inside is skipped, not followed");
    assert.deepEqual(await importIntoWorkspace([path.join(outside, "report.pdf")], target, safety), ["report 3.pdf"]);

    await assert.rejects(importIntoWorkspace([path.join(userData, "secrets.bin")], target, safety), /应用数据目录/);
    await assert.rejects(importIntoWorkspace([base], target, safety), /包含应用数据/, "a folder holding the app's data is refused");
    await assert.rejects(importIntoWorkspace([path.join(outside, "assets", "link")], target, safety), /符号链接/);
    await assert.rejects(importIntoWorkspace(["relative.txt"], target, safety), /无效/);
    await assert.rejects(importIntoWorkspace([], target, safety), /无效/);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("the composer offers 复制到工作区 for files from outside and inserts the copies' paths", async () => {
  const calls: unknown[][] = [];
  const errors: string[] = [];
  const api = {
    onEvent: () => () => {}, getDraft: async () => "", setDraft: async () => {}, saveDraft: () => {},
    droppedFilePath: (file: { name: string }) => file.name === "web.html" ? "" : `/Users/me/Downloads/${file.name}`,
    resolveWorkspacePath: async () => { throw new Error("outside"); },
    importToWorkspace: async (...args: unknown[]) => { calls.push(args); return ["数据 2.csv", "slides"]; },
  };
  const { document } = installFakeDom(api);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { Composer } = await import("../src/renderer/src/Composer");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const view = { meta: { id: "s1", localId: "l1", title: "t", workspace: "/project", model: "m", createdAt: 1, updatedAt: 1 }, items: [], status: "ready", live: true, aux: { tasks: [] } };
  try {
    await React.act(() => root.render(React.createElement(Composer, { view, mode: "auto", onMode() {}, onError: (e: unknown) => errors.push(String((e as Error).message)), files: [], onSend: async () => {} } as never)));
    const composer = container.querySelector(".composer") as FakeElement;
    const file = (name: string, type = "") => ({ name, type, arrayBuffer: async () => new ArrayBuffer(0) });
    await React.act(async () => { composer.dispatchEvent(new FakeEvent("drop", { dataTransfer: { types: ["Files"], files: [file("数据.csv", "text/csv"), file("slides"), file("web.html")] } })); });
    assert.match(container.querySelector('[data-testid="import-bar"]')!.textContent, /2 个文件不在工作区里/);
    assert.deepEqual(calls, [], "nothing is copied before the click");
    assert.match(errors.join(), /工作区外只能拖入图片/, "a dropped item with no path on this computer is still refused");
    await React.act(async () => { (container.querySelector('[data-testid="import-confirm"]') as FakeElement).dispatchEvent(new FakeEvent("click")); await Promise.resolve(); });
    assert.deepEqual(calls, [["s1", ["/Users/me/Downloads/数据.csv", "/Users/me/Downloads/slides"]]]);
    assert.equal(container.querySelector('[data-testid="import-bar"]'), null);
    assert.match((container.querySelector('[data-testid="composer-input"]') as FakeElement).value, /`数据 2.csv` slides/);
  } finally { await React.act(() => root.unmount()); }
});
