import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../../src/client/tools";
import { WorkspaceFiles } from "../src/main/workspace-files";

test("file pane and picker resolve only existing files within the workspace, including symlinks", async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "heyclaude-files-")));
  const root = path.join(base, "project");
  await mkdir(path.join(root, "src"), { recursive: true });
  await mkdir(path.join(root, "node_modules"));
  await writeFile(path.join(root, "src", "main.ts"), "const value = 1;\n");
  await writeFile(path.join(root, "node_modules", "ignored.ts"), "ignored");
  await writeFile(path.join(base, "outside.txt"), "outside");
  await symlink(path.join(root, "src", "main.ts"), path.join(root, "alias.ts"));
  await symlink(path.join(base, "outside.txt"), path.join(root, "escape.txt"));
  await symlink(base, path.join(root, "escape-dir"));
  const workspace = new Workspace(root);
  const files = new WorkspaceFiles(workspace);
  try {
    assert.deepEqual(await files.list(), ["src/main.ts"]);
    assert.equal(await files.relative(path.join(root, "alias.ts")), "src/main.ts");
    assert.equal((await files.read("alias.ts")).content, "const value = 1;\n");
    assert.equal((await files.read("src/main.ts")).absolutePath, path.join(root, "src", "main.ts"));
    for (const file of ["../outside.txt", "escape.txt", "escape-dir/outside.txt", path.join(base, "outside.txt")]) {
      await assert.rejects(files.read(file), /outside the workspace/);
      await assert.rejects(files.relative(file), /outside the workspace/);
    }
    await assert.rejects(files.read("src"), /普通文件/);
    await assert.rejects(files.relative("src"), /文件/);
    await assert.rejects(files.read("missing"), /ENOENT/);
    await unlink(path.join(root, "alias.ts"));
    await symlink(path.join(base, "outside.txt"), path.join(root, "alias.ts"));
    await assert.rejects(files.read("alias.ts"), /outside the workspace/);
  } finally { await workspace.close(); await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("file preview caps large files and refuses binary data and invalid paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-preview-"));
  const workspace = new Workspace(root);
  const files = new WorkspaceFiles(workspace);
  try {
    await writeFile(path.join(root, "large.txt"), "x".repeat(600_000));
    await writeFile(path.join(root, "binary.bin"), Buffer.from([0, 1, 2]));
    const preview = await files.read("large.txt");
    assert.equal(preview.truncated, true);
    assert.equal(preview.content.length, 512 * 1024);
    await assert.rejects(files.read("binary.bin"), /二进制/);
    for (const input of ["", "x\0y", "x".repeat(4097), undefined]) {
      await assert.rejects(files.read(input as string), /路径无效/);
    }
  } finally { await workspace.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
