import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/client/tools.js";
import { WorktreeManager } from "../src/client/worktrees.js";
import { BackgroundManager, type BackgroundEvent } from "../src/client/background.js";

function git(root: string, args: string[], input?: string) {
  return execFileSync("git", ["-C", root, ...args], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim();
}

function fixture(t: TestContext, initialize = true) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-worktree-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  if (initialize) {
    git(root, ["init", "-q"]);
    const blob = git(root, ["hash-object", "-w", "--stdin"], "original\n");
    const tree = git(root, ["mktree"], `100644 blob ${blob}\tfile.txt\n`);
    const commit = git(root, ["commit-tree", tree, "-m", "fixture"]);
    git(root, ["update-ref", "refs/heads/main", commit]);
    git(root, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    git(root, ["read-tree", "--reset", "-u", "HEAD"]);
  }
  const workspace = new Workspace(root);
  const manager = new WorktreeManager(root, (p) => workspace.resolve(p));
  return { root, manager };
}

test("enter creates an isolated branch and exit removes the clean tree while retaining commits", async (t) => {
  const { root, manager } = fixture(t);
  writeFileSync(path.join(root, "file.txt"), "original workspace is dirty\n");
  const original = git(root, ["symbolic-ref", "HEAD"]);
  const entered = await manager.enter({ name: "feature-one" });
  assert.equal(entered.isError, undefined, entered.text);
  assert.equal(manager.cwd, path.join(root, ".heyclaude/worktrees/feature-one"));
  assert.deepEqual(manager.current, { name: "feature-one", path: manager.cwd, branch: "heyclaude/feature-one" });
  assert.equal(readFileSync(path.join(manager.cwd, "file.txt"), "utf8"), "original\n");
  assert.equal(git(root, ["symbolic-ref", "HEAD"]), original);
  assert.equal(readFileSync(path.join(root, "file.txt"), "utf8"), "original workspace is dirty\n");
  assert.equal(existsSync(path.join(root, ".gitignore")), false);
  const exclude = path.resolve(manager.cwd, git(manager.cwd, ["rev-parse", "--git-path", "info/exclude"]));
  assert.match(readFileSync(exclude, "utf8"), /^\.heyclaude\/$/m);
  const tree = manager.cwd;
  const exited = await manager.exit({ keep: false });
  assert.equal(exited.isError, undefined, exited.text);
  assert.equal(manager.cwd, root);
  assert.equal(manager.current, undefined);
  assert.equal(existsSync(tree), false);
  assert.match(git(root, ["show-ref", "--verify", "refs/heads/heyclaude/feature-one"]), /refs\/heads\/heyclaude\/feature-one$/);
});

test("keep preserves dirty worktree and branch and returns to the original directory", async (t) => {
  const { root, manager } = fixture(t);
  assert.equal((await manager.enter({ name: "keep" })).isError, undefined);
  const tree = manager.cwd;
  writeFileSync(path.join(tree, "file.txt"), "work in progress");
  assert.equal((await manager.exit({ keep: true })).isError, undefined);
  assert.equal(manager.cwd, root);
  assert.equal(readFileSync(path.join(tree, "file.txt"), "utf8"), "work in progress");
  // Issue #64: a kept worktree this manager created is entered again, with its work, instead of refused.
  const again = await manager.enter({ name: "keep" });
  assert.equal(again.isError, undefined, again.text);
  assert.match(again.text, /Entered existing worktree keep/);
  assert.equal(manager.cwd, tree);
  assert.equal(readFileSync(path.join(manager.cwd, "file.txt"), "utf8"), "work in progress");
});

test("issue #64: restore re-enters only a worktree this manager would create, whose Git metadata checks out", async (t) => {
  const { root, manager } = fixture(t);
  assert.equal((await manager.enter({ name: "saved" })).isError, undefined);
  const saved = manager.current!;
  assert.equal((await manager.exit({ keep: true })).isError, undefined);
  const workspace = new Workspace(root);
  const fresh = new WorktreeManager(root, (p) => workspace.resolve(p));
  await assert.rejects(fresh.restore({ ...saved, path: root }), /not one this session would create/);
  await assert.rejects(fresh.restore({ ...saved, branch: "main" }), /not one this session would create/);
  await assert.rejects(fresh.restore({ ...saved, name: "../escape" }), /Invalid worktree name/);
  assert.equal(fresh.cwd, root);
  assert.deepEqual(await fresh.restore(saved), saved);
  assert.equal(fresh.cwd, saved.path);
  // The branch was switched inside the worktree since: the metadata no longer matches, so it is not re-entered.
  const other = new WorktreeManager(root, (p) => workspace.resolve(p));
  git(saved.path, ["checkout", "-q", "-b", "elsewhere"]);
  await assert.rejects(other.restore(saved), /metadata changed/);
  assert.equal(other.cwd, root);
  git(saved.path, ["worktree", "remove", "--force", saved.path]);
  await assert.rejects(other.restore(saved), /no longer exists/);
});

test("removal refuses tracked, untracked and ignored work until discard is explicit", async (t) => {
  for (const kind of ["tracked", "untracked", "ignored"]) {
    const { root, manager } = fixture(t);
    assert.equal((await manager.enter({ name: kind })).isError, undefined);
    const tree = manager.cwd;
    const filename = kind === "tracked" ? "file.txt" : "new.txt";
    writeFileSync(path.join(tree, filename), kind);
    if (kind === "ignored") {
      const exclude = path.resolve(tree, git(tree, ["rev-parse", "--git-path", "info/exclude"]));
      writeFileSync(exclude, readFileSync(exclude, "utf8") + "new.txt\n");
    }
    const refused = await manager.exit({ keep: false });
    assert.equal(refused.isError, true, kind);
    assert.match(refused.text, /uncommitted changes/);
    assert.equal(manager.cwd, tree);
    assert.equal(readFileSync(path.join(tree, filename), "utf8"), kind);
    assert.equal((await manager.exit({ keep: false, discard: true })).isError, undefined);
    assert.equal(manager.cwd, root);
    assert.equal(existsSync(tree), false);
  }
});

test("invalid names, missing input and non-repositories fail without creating files", async (t) => {
  const { root, manager } = fixture(t, false);
  for (const name of ["../escape", "/absolute", "a/b", "--option", ".hidden", "a b", "", "a".repeat(65), undefined]) {
    const r = await manager.enter({ name });
    assert.equal(r.isError, true);
    assert.match(r.text, /Worktree name/);
  }
  const r = await manager.enter({ name: "valid" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Git repository/);
  assert.equal(existsSync(path.join(root, ".heyclaude")), false);
  assert.equal((await manager.exit({ keep: false })).isError, true);
});

test("nested enter and malformed exit inputs cannot alter the active worktree", async (t) => {
  const { manager } = fixture(t);
  assert.equal((await manager.enter({ name: "first" })).isError, undefined);
  const tree = manager.cwd;
  assert.match((await manager.enter({ name: "second" })).text, /Already in a worktree/);
  assert.equal((await manager.exit({})).isError, true);
  assert.equal((await manager.exit({ keep: "false" })).isError, true);
  assert.equal((await manager.exit({ keep: false, discard: "true" })).isError, true);
  assert.equal(manager.cwd, tree);
});

test("worktree creation refuses symlink destinations and external Git metadata", async (t) => {
  const { root, manager } = fixture(t);
  const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-worktree-out-")));
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  symlinkSync(outside, path.join(root, ".heyclaude"));
  assert.equal((await manager.enter({ name: "outside" })).isError, true);
  assert.equal(existsSync(path.join(outside, "worktrees")), false);
  unlinkSync(path.join(root, ".heyclaude"));
  rmSync(path.join(root, ".git/info"), { recursive: true });
  symlinkSync(outside, path.join(root, ".git/info"));
  const unsafe = await manager.enter({ name: "metadata" });
  assert.equal(unsafe.isError, true);
  assert.match(unsafe.text, /symlink in Git metadata/);
  assert.equal(existsSync(path.join(outside, "exclude")), false);
});

test("existing branches and paths are never overwritten", async (t) => {
  const { root, manager } = fixture(t);
  git(root, ["update-ref", "refs/heads/heyclaude/existing", "HEAD"]);
  assert.match((await manager.enter({ name: "existing" })).text, /Branch already exists/);
  mkdirSync(path.join(root, ".heyclaude/worktrees/occupied"), { recursive: true });
  writeFileSync(path.join(root, ".heyclaude/worktrees/occupied/precious"), "preserve");
  assert.match((await manager.enter({ name: "occupied" })).text, /path already exists/);
  assert.equal(readFileSync(path.join(root, ".heyclaude/worktrees/occupied/precious"), "utf8"), "preserve");
});

test("repository hooks and checkout filters cannot execute on routine creation", async (t) => {
  const { root, manager } = fixture(t);
  const hookMarker = path.join(root, "hook-ran");
  const filterMarker = path.join(root, "filter-ran");
  writeFileSync(path.join(root, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch '${hookMarker}'\n`, { mode: 0o755 });
  git(root, ["config", "filter.test.smudge", `touch '${filterMarker}'; cat`]);
  git(root, ["config", "filter.test.clean", "cat"]);
  writeFileSync(path.join(root, ".git/info/attributes"), "file.txt filter=test\n");
  const r = await manager.enter({ name: "safe" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(existsSync(hookMarker), false);
  assert.equal(existsSync(filterMarker), false);
  assert.equal(readFileSync(path.join(manager.cwd, "file.txt"), "utf8"), "original\n");
});

test("concurrent transitions serialize without orphaning a second worktree", async (t) => {
  const { root, manager } = fixture(t);
  const results = await Promise.all([manager.enter({ name: "one" }), manager.enter({ name: "two" })]);
  assert.equal(results[0].isError, undefined, results[0].text);
  assert.equal(results[1].isError, true);
  assert.equal(existsSync(path.join(root, ".heyclaude/worktrees/two")), false);
  const exits = await Promise.all([manager.exit({ keep: false }), manager.exit({ keep: false })]);
  assert.equal(exits[0].isError, undefined, exits[0].text);
  assert.equal(exits[1].isError, true);
  assert.equal(manager.cwd, root);
});

test("failed checkout rolls back only its newly created branch, directory and exclude entry", async (t) => {
  const { root, manager } = fixture(t);
  const before = readFileSync(path.join(root, ".git/info/exclude"), "utf8");
  const blob = git(root, ["hash-object", "-w", "--stdin"], "original\n");
  const tree = git(root, ["mktree"], `100644 blob ${blob}\t${"a".repeat(300)}.txt\n`);
  const commit = git(root, ["commit-tree", tree, "-m", "invalid checkout fixture"]);
  git(root, ["update-ref", "refs/heads/main", commit]);
  const result = await manager.enter({ name: "failure" });
  assert.equal(result.isError, true);
  assert.equal(manager.cwd, root);
  assert.equal(existsSync(path.join(root, ".heyclaude")), false);
  assert.equal(readFileSync(path.join(root, ".git/info/exclude"), "utf8"), before);
  assert.doesNotMatch(git(root, ["for-each-ref", "--format=%(refname)"]), /heyclaude\/failure/);
  assert.doesNotMatch(git(root, ["worktree", "list", "--porcelain"]), /heyclaude\/failure/);
});

test("Workspace redirects relative file tools and foreground bash while keeping the original grant", async (t) => {
  const { root } = fixture(t);
  const workspace = new Workspace(root);
  t.after(() => workspace.close());
  assert.equal((await workspace.run("enter_worktree", { name: "integration" })).isError, undefined);
  const tree = workspace.cwd;
  assert.equal(workspace.directoryVersion, 1);
  assert.match((await workspace.run("read_file", { path: "file.txt" })).text, /original/);
  assert.equal((await workspace.run("edit_file", { path: "file.txt", old_string: "original", new_string: "edited" })).isError, undefined);
  assert.equal((await workspace.run("write_file", { path: "new.txt", content: "only in worktree" })).isError, undefined);
  const notebook = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ id: "cell-a", cell_type: "code", metadata: {}, source: ["old\n"], execution_count: 1, outputs: [] }] });
  assert.equal((await workspace.run("write_file", { path: "notebook.ipynb", content: notebook })).isError, undefined);
  const edited = await workspace.run("notebook_edit", { path: "notebook.ipynb", cell_id: "cell-a", new_source: "new source\n", edit_mode: "replace" });
  assert.equal(edited.isError, undefined, edited.text);
  assert.match((await workspace.run("read_file", { path: "notebook.ipynb" })).text, /new source/);
  assert.ok((await workspace.run("glob", { pattern: "*.txt" })).text.split("\n").includes("new.txt"));
  assert.match((await workspace.run("grep", { pattern: "only in worktree" })).text, /new.txt:1:only in worktree/);
  assert.ok((await workspace.run("bash", { command: "pwd -P" })).text.includes(tree));
  assert.equal(readFileSync(path.join(root, "file.txt"), "utf8"), "original\n");
  assert.equal(existsSync(path.join(root, "new.txt")), false);
  assert.equal((await workspace.run("read_file", { path: "../../../../outside.txt" })).isError, true);
  assert.equal((await workspace.run("write_file", { path: "/outside.txt", content: "no" })).isError, true);
  const exited = await workspace.run("exit_worktree", { keep: false, discard: true });
  assert.equal(exited.isError, undefined, exited.text);
  assert.equal(workspace.cwd, root);
  assert.equal(workspace.directoryVersion, 2);
  assert.match((await workspace.run("read_file", { path: "file.txt" })).text, /original/);
  assert.ok((await workspace.run("bash", { command: "pwd -P" })).text.includes(root));
});

test("background bash and monitors inherit worktree cwd and block removal while running", async (t) => {
  const { root } = fixture(t);
  const workspace = new Workspace(root);
  const events: BackgroundEvent[] = [];
  let resolveEvent: (() => void) | undefined;
  const background = new BackgroundManager(root, (event) => { events.push(event); resolveEvent?.(); });
  workspace.background = background;
  t.after(() => { background.stopAll(); return workspace.close(); });
  async function waitFor(predicate: () => boolean) {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("Background event timed out");
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 20); resolveEvent = () => { clearTimeout(timer); resolve(); }; });
    }
  }
  assert.equal((await workspace.run("enter_worktree", { name: "background" })).isError, undefined);
  const tree = workspace.cwd;
  assert.equal((await workspace.run("bash", { command: "pwd -P; sleep 1", run_in_background: true })).isError, undefined);
  const refused = await workspace.run("exit_worktree", { keep: false, discard: true });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Stop running background tasks/);
  assert.equal(workspace.cwd, tree);
  await waitFor(() => events.some((e) => e.kind === "task_exit"));
  const bash = events.find((e) => e.kind === "task_exit");
  assert.ok(bash?.kind === "task_exit" && bash.tail.includes(tree));
  assert.equal((await workspace.run("monitor", { command: "pwd -P", description: "cwd", timeout_ms: 1000 })).isError, undefined);
  await waitFor(() => events.some((e) => e.kind === "monitor_end"));
  assert.ok(events.some((e) => e.kind === "monitor_lines" && e.lines.includes(tree)));
  assert.equal((await workspace.run("exit_worktree", { keep: false })).isError, undefined);
});

test("desktop connections can create the same name and re-enter a verified legacy tree", async t => {
  const { root, manager } = fixture(t);
  const workspace = new Workspace(root);
  const make = (id: string) => new WorktreeManager(root, p => workspace.resolve(p), id);
  assert.throws(() => make("../escape"));
  const a = make("first"), b = make("second");
  for (const [id, tree] of [["first", a], ["second", b]] as const) {
    assert.equal((await tree.enter({ name: "topic" })).isError, undefined);
    assert.equal(tree.cwd, path.join(root, ".heyclaude", "worktrees", id, "topic"));
  }
  assert.equal((await a.exit({ keep: false })).isError, undefined);
  assert.ok(existsSync(b.cwd));
  assert.equal((await manager.enter({ name: "old" })).isError, undefined);
  const old = manager.cwd;
  await manager.exit({ keep: true });
  assert.equal((await a.enter({ name: "old" })).isError, undefined);
  assert.equal(a.cwd, old);
  assert.equal((await a.exit({ keep: false })).isError, undefined);
  assert.equal(existsSync(old), false);
});
