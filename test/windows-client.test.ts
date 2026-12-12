import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Workspace } from "../src/client/tools.js";
import { windowsGitTool } from "../src/client/windows.js";
import { judgeBash } from "../desktop/src/main/policy.js";
import { assertLocalNetworkPolicy } from "../src/client/claude-network.js";

test("Windows 桌面执行器使用本地工作区、Git Bash 和 NTFS 目录边界", { skip: process.platform !== "win32" }, async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "heyClaude 空格-"));
  const root = path.join(base, "项目");
  const outside = path.join(base, "另一个文件夹");
  await fs.mkdir(root); await fs.mkdir(outside);
  const workspace = new Workspace(root);
  try {
    const run = async (tool: Parameters<Workspace["run"]>[0], input: object) => {
      const result = await workspace.run(tool, input);
      assert.ok(!result.isError, result.text);
      return result.text;
    };
    await run("write_file", { path: "说明.txt", content: "hello\r\n" });
    assert.match(await run("read_file", { path: "." }), /说明.txt/);
    assert.match(await run("read_file", { path: "说明.txt" }), /hello/);
    assert.match(await run("bash", { command: "cat 说明.txt" }), /hello/);
    assert.equal(await run("glob", { pattern: "*.txt" }), "说明.txt");
    await fs.symlink(outside, path.join(root, "目录链接"), "junction");
    assert.throws(() => workspace.resolve("目录链接/child"), /outside/);
    for (const name of ["NUL", "note.txt:stream", ".git./config"]) assert.throws(() => workspace.resolve(name));
    assert.equal(judgeBash('cmd.exe /c echo ok', root, base).verdict, "ask");
    assert.throws(() => assertLocalNetworkPolicy("bash", { command: "CLAUDE.EXE --version" }));
    const git = (args: string[]) => execFileSync(windowsGitTool("git"), ["-C", root, ...args], { windowsHide: true });
    git(["init", "--quiet"]); git(["add", "说明.txt"]);
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "--quiet", "-m", "fixture"]);
    await run("enter_worktree", { name: "demo" });
    assert.match(await run("read_file", { path: "说明.txt" }), /hello/);
    await run("exit_worktree", { keep: false });
    assert.equal(workspace.cwd, workspace.root);
  } finally { await workspace.close(); await fs.rm(base, { recursive: true, force: true, maxRetries: 3 }); }
});
