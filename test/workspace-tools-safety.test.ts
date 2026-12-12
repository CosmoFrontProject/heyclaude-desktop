import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/client/tools.js";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-path-safety-")));
  const workspace = new Workspace(root);
  t.after(async () => { await workspace.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const put = (file: string, content = "original\n") => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  return { root, workspace, put };
}

async function refusesWrites(workspace: Workspace, file: string) {
  for (const [tool, input] of [
    ["write_file", { content: "changed" }],
    ["edit_file", { old_string: "original", new_string: "changed" }],
    ["notebook_edit", { cell: 0, new_source: "changed" }],
  ] as const) {
    const result = await workspace.run(tool, { path: file, ...input });
    assert.equal(result.isError, true, `${tool} ${file}`);
    assert.match(result.text, /Git|\.git/);
    assert.match(result.text, /git commands through bash.*approval/);
  }
}

test("all editing tools reject requested .git paths in every case, before following symlinks", async (t) => {
  const { root, workspace, put } = fixture(t);
  put(".git/config");
  put(".git/hooks/pre-commit");
  put("ordinary/config");
  mkdirSync(path.join(root, "checkout"));
  symlinkSync("../ordinary", path.join(root, "checkout/.git"));
  for (const file of [".git/config", ".git/hooks/pre-commit", ".GIT/config", ".git/new.ipynb", "checkout/.git/config"]) {
    await refusesWrites(workspace, file);
  }
  assert.equal(readFileSync(path.join(root, ".git/config"), "utf8"), "original\n");
  assert.equal(readFileSync(path.join(root, "ordinary/config"), "utf8"), "original\n");
});

test("editing follows real paths when rejecting aliases of .git and bare Git directories", async (t) => {
  const { root, workspace, put } = fixture(t);
  put(".git/config");
  symlinkSync(".git", path.join(root, "metadata"));
  for (const file of ["HEAD", "config", "objects/.keep", "refs/.keep", "hooks/pre-commit"]) put(`bare/${file}`);
  symlinkSync("bare", path.join(root, "renamed-metadata"));
  for (const file of ["metadata/config", "metadata/hooks/new", "bare/config", "bare/hooks/pre-commit", "renamed-metadata/config"]) {
    await refusesWrites(workspace, file);
  }
  const nested = new Workspace(path.join(root, "bare/hooks"));
  t.after(() => nested.close());
  await refusesWrites(nested, "pre-commit");
});

test("ordinary project and linked-worktree files stay writable, but their .git file does not", async (t) => {
  const { root, workspace, put } = fixture(t);
  put(".gitignore");
  put(".github/workflows/ci.yml");
  put(".heyclaude/worktrees/task/.git", "gitdir: ../../../.git/worktrees/task\n");
  put(".heyclaude/worktrees/task/code.ts");
  for (const file of [".gitignore", ".github/workflows/ci.yml", ".heyclaude/worktrees/task/code.ts"]) {
    const result = await workspace.run("edit_file", { path: file, old_string: "original", new_string: "changed" });
    assert.equal(result.isError, undefined, result.text);
  }
  await refusesWrites(workspace, ".heyclaude/worktrees/task/.git");
  assert.equal((await workspace.run("write_file", { path: ".heyclaude/worktrees/task/new.txt", content: "new" })).isError, undefined);
  assert.equal(readFileSync(path.join(root, ".heyclaude/worktrees/task/code.ts"), "utf8"), "changed\n");
});

test("a .git marker below a bare repository cannot hide its ancestor; partial Git lookalikes stay writable", async (t) => {
  const { workspace, put } = fixture(t);
  for (const file of ["HEAD", "config", "objects/.keep", "refs/.keep"]) put(`bare/${file}`);
  put("bare/main/.git", "gitdir: ../worktrees/main\n");
  put("half/HEAD");
  put("half/objects/.keep");
  const result = await workspace.run("write_file", { path: "half/new.txt", content: "ordinary" });
  assert.equal(result.isError, undefined, result.text);
  await refusesWrites(workspace, "bare/main/code.ts");
  await refusesWrites(workspace, "bare/config");
});

test("Git metadata stays readable via read_file but is excluded from search", async (t) => {
  const { workspace, put } = fixture(t);
  put(".git/config");
  for (const [tool, input] of [
    ["read_file", { path: ".git/config" }],
    ["grep", { path: ".git/config", pattern: "original" }],
    ["glob", { path: ".git", pattern: "*" }],
  ] as const) {
    const result = await workspace.run(tool, input);
    assert.equal(result.isError, undefined, result.text);
    assert.match(result.text, tool === "read_file" ? /original/ : /\.git directories are excluded/);
  }
});

test("resolve and every file-tool access reject application data, including symlinks and new files", async (t) => {
  const { root, put } = fixture(t);
  put("app-data/sessions/item.json", "synthetic private data");
  symlinkSync("app-data", path.join(root, "alias"));
  const workspace = new Workspace(root, { userData: path.join(root, "app-data") });
  t.after(() => workspace.close());
  for (const file of ["app-data/sessions/item.json", "app-data/new/path.txt", "alias/sessions/item.json"]) {
    assert.throws(() => workspace.resolve(file), /应用数据|配置目录/);
    for (const tool of ["read_file", "write_file", "edit_file", "notebook_edit", "grep", "glob"] as const) {
      const result = await workspace.run(tool, { path: file, content: "changed", pattern: "private" });
      assert.equal(result.isError, true, `${tool} ${file}`);
    }
  }
  const result = await workspace.run("grep", { pattern: "private" });
  assert.doesNotMatch(result.text, /synthetic private data/);
});

test("JS directory searches exclude credentials before matching and explain the skipped paths", async (t) => {
    const { root, workspace, put } = fixture(t);
    // These are synthetic fixtures in a new temporary directory, never the user's .env.
    put(".env", "private_fixture_marker\n");
    put(".env.production", "private_fixture_marker\n");
    put("nested/id_ed25519", "private_fixture_marker\n");
    put("public.txt", "public_fixture_marker\n");
    put(".env.example", "example_fixture_marker\n");
    symlinkSync(".env", path.join(root, "ordinary-name.txt"));
    const result = await workspace.run("grep", { pattern: "fixture_marker" });
    assert.equal(result.isError, undefined, result.text);
    assert.match(result.text, /^\[Skipped credential files:/);
    for (const name of [".env", ".env.production", "nested/id_ed25519"]) assert.ok(result.text.includes(name));
    assert.match(result.text, /read_file.*confirmation/);
    assert.match(result.text, /public_fixture_marker/);
    assert.doesNotMatch(result.text, /private_fixture_marker/);
    assert.match(result.text, /example_fixture_marker/);
    assert.doesNotMatch(result.text, /ordinary-name.txt/, "symlinks are no longer followed or listed");
    const explicit = await workspace.run("grep", { path: ".env", pattern: "private_fixture_marker" });
    assert.match(explicit.text, /private_fixture_marker/, "explicit file access is gated by the client approval policy");
    const glob = await workspace.run("glob", { pattern: ".env*" });
    assert.match(glob.text, /\.env\n|\.env$/);
    assert.match(glob.text, /\.env\.example/);
});

test("recursive grep never follows directory links or leaks content through out-of-workspace file links", async (t) => {
  const { root, workspace, put } = fixture(t);
  const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-search-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  writeFileSync(path.join(outside, "ordinary.txt"), "outside_fixture_marker\n");
  symlinkSync(outside, path.join(root, "directory-link"));
  symlinkSync(path.join(outside, "ordinary.txt"), path.join(root, "file-link"));
  put("safe.txt", "safe_fixture_marker\n");
  const result = await workspace.run("grep", { pattern: "fixture_marker" });
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /safe_fixture_marker/);
  assert.doesNotMatch(result.text, /outside_fixture_marker/);
});
