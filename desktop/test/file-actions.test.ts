// Issue #20: the file-link menu. Injected system calls record what would happen; nothing of the user's is opened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../../src/client/tools";
import { WorkspaceFiles } from "../src/main/workspace-files";
import { runFileAction, runsWhenOpened, vscodeUrl, windowsEditorCommand } from "../src/main/file-actions";

async function fixture() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "heyclaude-file-actions-")));
  const root = path.join(base, "project");
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "app.ts"), "export const x = 1;\n");
  await writeFile(path.join(root, "run.sh"), "echo hi\n");
  await chmod(path.join(root, "run.sh"), 0o755);
  await writeFile(path.join(root, "notes.py"), "print(1)\n");
  await mkdir(path.join(root, "Tool.app", "Contents"), { recursive: true });
  await writeFile(path.join(root, "Tool.app", "Contents", "Info.plist"), "<plist/>");
  await writeFile(path.join(root, "setup.command"), "echo hi\n");
  await writeFile(path.join(base, "secret.txt"), "outside\n");
  await symlink(path.join(base, "secret.txt"), path.join(root, "escape.txt"));
  const files = new WorkspaceFiles(new Workspace(root));
  const calls: Array<[string, string, number?]> = [];
  const deps = {
    openInEditor: async (abs: string, line?: number) => { calls.push(["editor", abs, line]); },
    reveal: (abs: string) => { calls.push(["finder", abs]); },
    copy: (text: string) => { calls.push(["copy", text]); },
  };
  return { base, root, files, calls, deps, async cleanup() { await rm(base, { recursive: true, force: true }); } };
}

test("a source file opens in the editor at its line; Finder and copy use the confined absolute path", async () => {
  const f = await fixture();
  try {
    assert.equal(await runFileAction(f.files, "src/app.ts", "editor", 12, f.deps), undefined);
    assert.equal(await runFileAction(f.files, "notes.py", "editor", undefined, f.deps), undefined, "opened as text, never run");
    await runFileAction(f.files, "src/app.ts", "finder", undefined, f.deps);
    await runFileAction(f.files, "src/app.ts", "copy", undefined, f.deps);
    const abs = path.join(f.root, "src", "app.ts");
    assert.deepEqual(f.calls, [["editor", abs, 12], ["editor", path.join(f.root, "notes.py"), undefined], ["finder", abs], ["copy", abs]]);
    await runFileAction(f.files, "src/app.ts", "editor", -3, f.deps);
    assert.equal(f.calls.at(-1)![2], undefined, "a nonsense line is dropped");
  } finally { await f.cleanup(); }
});

test("files that would run are only shown in Finder, never opened", async () => {
  const f = await fixture();
  try {
    for (const file of ["run.sh", "setup.command", "Tool.app/Contents/Info.plist", "Tool.app"]) {
      const note = await runFileAction(f.files, file, "editor", 3, f.deps);
      assert.match(note ?? "", /访达/, file);
      assert.equal(f.calls.at(-1)![0], "finder", file);
    }
    assert.ok(!f.calls.some(([kind]) => kind === "editor"));
    assert.equal(runsWhenOpened("/p/a.pkg", { mode: 0o644, isFile: () => true, isDirectory: () => false }), true);
    assert.equal(runsWhenOpened("/p/a.txt", { mode: 0o644, isFile: () => true, isDirectory: () => false }), false);
    assert.equal(runsWhenOpened("/p/a.txt", { mode: 0o100, isFile: () => true, isDirectory: () => false }), true);
  } finally { await f.cleanup(); }
});

test("paths outside the workspace are refused before anything is called", async () => {
  const f = await fixture();
  try {
    for (const action of ["editor", "finder", "copy"] as const) {
      await assert.rejects(runFileAction(f.files, "../secret.txt", action, undefined, f.deps), /outside the workspace/);
      await assert.rejects(runFileAction(f.files, "escape.txt", action, undefined, f.deps), /outside the workspace/);
      await assert.rejects(runFileAction(f.files, path.join(f.base, "secret.txt"), action, undefined, f.deps), /outside the workspace/);
    }
    await assert.rejects(runFileAction(f.files, "src/app.ts", "run" as never, undefined, f.deps), /文件操作无效/);
    assert.deepEqual(f.calls, []);
  } finally { await f.cleanup(); }
});

test("VS Code's URL encodes each path part", () => {
  assert.equal(vscodeUrl("/Users/me/My Project/a#b?.ts", 7), "vscode://file/Users/me/My%20Project/a%23b%3F.ts:7");
  assert.equal(vscodeUrl("/tmp/x.ts"), "vscode://file/tmp/x.ts");
});

test("issue #72 G: Notepad starts in the file's folder, not in the portable app's folder it would inherit", () => {
  const c = windowsEditorCommand("D:\\项目 A\\src\\app.ts", "C:\\Windows");
  assert.equal(c.file, "C:\\Windows\\System32\\notepad.exe");
  assert.deepEqual(c.args, ["D:\\项目 A\\src\\app.ts"]);
  assert.equal(c.options.cwd, "D:\\项目 A\\src");
  assert.equal(c.options.detached, true);
});
