// Scenarios adapted from clouddev-base test/search.test.ts (MIT; see LICENSE.clouddev-base).
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/client/tools.js";
import { activeSearchWorkers, glob, grep, SEARCH_TIMEOUT_MS, MAX_LISTED_FILES } from "../src/client/search.js";
import { MAX_RESULT_BYTES, MAX_RESULT_CHARS } from "../src/client/result-budget.js";
import { credentialPathReason, credentialSearchRules } from "../src/client/credential-paths.js";

// Workers inherit only synthetic Git preferences. No developer config participates in these tests.
const gitHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-search-config-")));
const oldXdg = process.env.XDG_CONFIG_HOME, oldGlobal = process.env.GIT_CONFIG_GLOBAL;
process.env.XDG_CONFIG_HOME = path.join(gitHome, "xdg");
process.env.GIT_CONFIG_GLOBAL = path.join(gitHome, "gitconfig");
after(() => {
  if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
  if (oldGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGlobal;
  rmSync(gitHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function setup(t: TestContext, tree: Record<string, string | Buffer> = {}, options: { userData?: string } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-search-")));
  const workspace = new Workspace(root, { userData: options.userData && path.join(root, options.userData) });
  const put = (file: string, content: string | Buffer) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  for (const [file, content] of Object.entries(tree)) put(file, content);
  t.after(async () => { await workspace.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, workspace, put };
}

function gitIndex(names: string[]): Buffer {
  const header = Buffer.alloc(12);
  header.write("DIRC"); header.writeUInt32BE(2, 4); header.writeUInt32BE(names.length, 8);
  return Buffer.concat([header, ...names.sort().map((name) => {
    const bytes = Buffer.from(name), entry = Buffer.alloc((62 + bytes.length + 8) & ~7);
    entry.writeUInt32BE(0o100644, 24); entry.writeUInt16BE(bytes.length, 60); bytes.copy(entry, 62);
    return entry;
  }), Buffer.alloc(20)]);
}
function paths(text: string): string[] { return text.split("\n").filter((line) => line && !line.startsWith("[") && !line.startsWith("No files")); }

test("grep and glob share defaults outside Git, including hidden directories", async (t) => {
  const { workspace } = setup(t, {
    "app.ts": "needle\n", ".github/workflows/ci.yml": "needle\n", "src/deep/a.ts": "needle\n",
    "node_modules/dependency/index.ts": "hidden_marker\n", "dist/bundle.ts": "hidden_marker\n",
    ".venv/lib.py": "hidden_marker\n", ".gitkeep": "needle\n",
  });
  const all = await workspace.run("glob", { pattern: "*" });
  assert.deepEqual(paths(all.text), [".github/workflows/ci.yml", ".gitkeep", "app.ts", "src/deep/a.ts"]);
  assert.equal((await workspace.run("glob", { pattern: "**/*.yml" })).text, ".github/workflows/ci.yml");
  const found = await workspace.run("grep", { pattern: "needle", glob: "**/*.yml" });
  assert.equal(found.text, ".github/workflows/ci.yml:1:needle");
  assert.doesNotMatch((await workspace.run("grep", { pattern: "marker" })).text, /hidden_marker/);
});

test("Git ignore files, nested rules, negation and info/exclude apply to both tools", async (t) => {
  const { workspace } = setup(t, {
    ".git/HEAD": "ref: refs/heads/main\n", ".git/info/exclude": "info.txt\n",
    ".gitignore": "*.log\nignored/\n!keep.log\n",
    "drop.log": "needle", "keep.log": "needle", "ignored/other.txt": "needle", "info.txt": "needle",
    "src/.gitignore": "local.txt\n", "src/local.txt": "needle", "src/public.txt": "needle",
    ".github/workflows/ci.yml": "needle", "node_modules/not-ignored.txt": "needle",
  });
  const expected = [".github/workflows/ci.yml", "keep.log", "node_modules/not-ignored.txt", "src/public.txt"];
  const found = await workspace.run("grep", { pattern: "needle", files_only: true });
  assert.deepEqual(paths(found.text), expected);
  const listed = paths((await workspace.run("glob", { pattern: "*" })).text).filter((file) => !file.endsWith(".gitignore"));
  assert.deepEqual(listed, expected);
});

test("tracked files remain visible even under ignored directories, without invoking git", async (t) => {
  const { workspace } = setup(t, {
    ".git/HEAD": "ref: refs/heads/main\n", ".git/index": gitIndex(["ignored/tracked.txt", "tracked.log"]),
    ".gitignore": "ignored/\n*.log\n", "ignored/tracked.txt": "needle", "ignored/untracked.txt": "needle",
    "tracked.log": "needle", "untracked.log": "needle",
  });
  const oldPath = process.env.PATH;
  process.env.PATH = "/no-executables-here";
  try {
    assert.deepEqual(paths((await workspace.run("glob", { pattern: "*" })).text), [".gitignore", "ignored/tracked.txt", "tracked.log"]);
    assert.deepEqual(paths((await workspace.run("grep", { pattern: "needle", files_only: true })).text), ["ignored/tracked.txt", "tracked.log"]);
  } finally { process.env.PATH = oldPath; }
});

test("a path naming an ignored directory is searched, in and outside Git", async (t) => {
  for (const git of [false, true]) {
    const { workspace, put } = setup(t, { "node_modules/package/deep/file.txt": "needle" });
    if (git) { put(".git/HEAD", "ref: refs/heads/main\n"); put(".gitignore", "node_modules/\n"); }
    assert.equal((await workspace.run("glob", { pattern: "*", path: "node_modules" })).text, "node_modules/package/deep/file.txt");
    assert.equal((await workspace.run("grep", { pattern: "needle", path: "node_modules" })).text, "node_modules/package/deep/file.txt:1:needle");
  }
});

test("nested repositories start their own ignore rules", async (t) => {
  const { workspace } = setup(t, {
    ".git/HEAD": "ref: refs/heads/main\n", ".gitignore": "*.txt\n",
    "plain.txt": "needle", "nested/.git/HEAD": "ref: refs/heads/main\n", "nested/keep.txt": "needle",
    "nested/.gitignore": "drop.txt\n", "nested/drop.txt": "needle",
  });
  assert.equal((await workspace.run("grep", { pattern: "needle", files_only: true })).text, "nested/keep.txt");
});

test("linked worktrees load an in-workspace index and common info/exclude", async (t) => {
  const { workspace } = setup(t, {
    ".git/HEAD": "ref: refs/heads/main\n", ".git/info/exclude": "excluded.txt\n",
    ".git/worktrees/task/index": gitIndex(["tracked.log"]), ".git/worktrees/task/commondir": "../..\n",
    "task/.git": "gitdir: ../.git/worktrees/task\n", "task/.gitignore": "*.log\n",
    "task/tracked.log": "needle", "task/drop.log": "needle", "task/excluded.txt": "needle", "task/public.txt": "needle",
  });
  assert.deepEqual(paths((await workspace.run("grep", { path: "task", pattern: "needle", files_only: true })).text), ["task/public.txt", "task/tracked.log"]);
});

test("external or unusable Git metadata is not read and the incomplete tracked exception is reported", async (t) => {
  const outside = setup(t, { "index": gitIndex(["tracked.log"]) });
  const { workspace, put } = setup(t, {
    ".git": `gitdir: ${outside.root}\n`, ".gitignore": "*.log\n", "tracked.log": "needle", "public.txt": "needle",
  });
  const result = await workspace.run("grep", { pattern: "needle" });
  assert.match(result.text, /^\[Could not safely load the Git index/);
  assert.match(result.text, /tracked files matching ignore rules may be omitted/);
  assert.doesNotMatch(result.text, /tracked.log:1/);
  put(".git", "not a gitdir marker");
  assert.match((await workspace.run("glob", { pattern: "*" })).text, /Could not safely load/);
});

test("split, sparse and malformed indexes explicitly warn that ignored tracked files may be omitted", async (t) => {
  const { workspace, put } = setup(t, {
    ".git/HEAD": "ref: refs/heads/main\n", ".gitignore": "*.log\n",
    "tracked.log": "needle", "public.txt": "needle",
  });
  for (const signature of ["link", "sdir", "malformed"]) {
    const index = gitIndex(["tracked.log"]);
    const extension = Buffer.alloc(8);
    extension.write(signature);
    put(".git/index", Buffer.concat([index.subarray(0, -20), extension, index.subarray(-20)]));
    for (const [tool, input] of [["grep", { pattern: "needle" }], ["glob", { pattern: "*" }]] as const) {
      const result = await workspace.run(tool, input);
      assert.match(result.text, /^\[Could not read the Git index/);
      assert.match(result.text, /tracked files matching ignore rules may be omitted/);
      assert.doesNotMatch(result.text, /tracked.log/);
      assert.match(result.text, /public.txt/);
    }
  }
});

test("binary and files over 2MB are skipped and explained before matches and no-match results", async (t) => {
  const { workspace } = setup(t, {
    "a-binary.dat": Buffer.from([1, 0, 2]), "b-large.txt": "x".repeat(2 * 1024 * 1024 + 1),
    "c-public.txt": "needle\n", "d-large-binary.dat": Buffer.alloc(2 * 1024 * 1024 + 1),
  });
  for (const pattern of ["needle", "not-present"]) {
    const result = await workspace.run("grep", { pattern });
    assert.match(result.text, /^\[Not searched: 2 binary files/);
    assert.match(result.text, /1 files over 2MB.*b-large.txt/);
    assert.match(result.text, pattern === "needle" ? /c-public.txt:1:needle/ : /No matches/);
  }
  const listed = paths((await workspace.run("glob", { pattern: "*" })).text);
  assert.equal(listed.length, 4, "glob lists names without reading content");
  for (const file of ["a-binary.dat", "b-large.txt"]) {
    const result = await workspace.run("grep", { path: file, pattern: "x" });
    assert.equal(result.isError, true); assert.match(result.text, /Not searched/);
  }
});

test("unreadable files and folders are reported at the beginning", { skip: process.getuid?.() === 0 ? "root bypasses POSIX file permissions" : false }, async (t) => {
  const { root, workspace } = setup(t, { "private/file.txt": "needle", "locked.txt": "needle", "public.txt": "needle" });
  chmodSync(path.join(root, "private"), 0); chmodSync(path.join(root, "locked.txt"), 0);
  try {
    const found = await workspace.run("grep", { pattern: "needle" });
    assert.match(found.text, /^\[Not searched:/);
    assert.match(found.text, /unreadable files.*locked.txt/);
    assert.match(found.text, /unreadable folders.*private\//);
    assert.match((await workspace.run("glob", { pattern: "*" })).text, /^\[Not searched:.*unreadable folders/);
  } finally { chmodSync(path.join(root, "private"), 0o700); chmodSync(path.join(root, "locked.txt"), 0o600); }
});

test("symlinks are never followed or listed, including explicit paths with linked ancestors", async (t) => {
  const outside = setup(t, { "private.txt": "outside_marker" });
  const { root, workspace } = setup(t, { "real/nested/file.txt": "needle" });
  symlinkSync("real", path.join(root, "link"));
  symlinkSync("real/nested/file.txt", path.join(root, "file-link"));
  symlinkSync(outside.root, path.join(root, "outside-link"));
  assert.deepEqual(paths((await workspace.run("glob", { pattern: "*" })).text), ["real/nested/file.txt"]);
  assert.equal((await workspace.run("grep", { pattern: "needle", files_only: true })).text, "real/nested/file.txt");
  for (const file of ["link", "link/nested", "link/nested/file.txt", "file-link"]) {
    const result = await workspace.run("grep", { path: file, pattern: "." });
    assert.match(result.text, /symlink/); assert.equal(result.isError, true);
  }
});

test("neither tool searches .git even when explicitly selected; read_file still can", async (t) => {
  const { workspace } = setup(t, { ".git/config": "synthetic_metadata_marker", "safe.txt": "needle" });
  for (const [name, input] of [
    ["grep", { path: ".git/config", pattern: "marker" }],
    ["grep", { path: ".git", pattern: "marker" }],
    ["glob", { path: ".git", pattern: "*" }],
  ] as const) {
    const result = await workspace.run(name, input);
    assert.match(result.text, /\.git directories are excluded/);
    assert.doesNotMatch(result.text, /synthetic_metadata_marker/);
  }
  assert.match((await workspace.run("read_file", { path: ".git/config" })).text, /synthetic_metadata_marker/);
});

test("credential filtering happens before glob or regexp matching and preserves explicit approval boundary", async (t) => {
  const { workspace } = setup(t, {
    ".env": "synthetic_secret_marker", ".env.production": "synthetic_secret_marker",
    ".env.example": "public_marker", "id_ed25519": "synthetic_secret_marker", "safe.txt": "public_marker",
  });
  const result = await workspace.run("grep", { pattern: "not-present", glob: "*.txt" });
  assert.match(result.text, /^\[Skipped credential files:/);
  for (const file of [".env", ".env.production", "id_ed25519"]) assert.ok(result.text.includes(file));
  assert.doesNotMatch(result.text, /synthetic_secret_marker/);
  assert.match((await workspace.run("grep", { path: ".env", pattern: "marker" })).text, /synthetic_secret_marker/);
  assert.match((await workspace.run("grep", { pattern: "public_marker" })).text, /\.env.example:1/);
});

test("protected application data is neither traversed nor listed", async (t) => {
  const { root, workspace } = setup(t, { "app-data/private.txt": "private_marker", "safe.txt": "safe_marker" }, { userData: "app-data" });
  symlinkSync("app-data", path.join(root, "data-link"));
  assert.equal((await workspace.run("glob", { pattern: "*" })).text, "safe.txt");
  assert.equal((await workspace.run("grep", { pattern: "marker" })).text, "safe.txt:1:safe_marker");
});

test("ignore metadata never follows symlinks or reads protected directories", async (t) => {
  const outside = setup(t, { "ignore": "safe.txt\n" });
  const { root, workspace } = setup(t, {
    ".git/HEAD": "ref: refs/heads/main\n", ".git/info/exclude": "safe.txt\n", "safe.txt": "needle",
  }, { userData: ".git/info" });
  symlinkSync(path.join(outside.root, "ignore"), path.join(root, ".gitignore"));
  assert.match((await workspace.run("grep", { pattern: "needle" })).text, /safe.txt:1:needle/);
});

test("global excludes apply, but protected global excludes are never read", async (t) => {
  const { root, workspace, put } = setup(t, { ".git/HEAD": "ref: refs/heads/main\n", "safe.txt": "needle" });
  const config = process.env.GIT_CONFIG_GLOBAL!;
  const excludes = path.join(gitHome, "ignore");
  writeFileSync(excludes, "safe.txt\n");
  writeFileSync(config, `[core]\nexcludesFile = ${excludes}\n`);
  try { assert.equal((await workspace.run("grep", { pattern: "needle" })).text, "No matches"); }
  finally { rmSync(config); }
  put("protected/ignore", "safe.txt\n");
  writeFileSync(config, `[core]\nexcludesFile = ${path.join(root, "protected/ignore")}\n`);
  const restricted = new Workspace(root, { userData: path.join(root, "protected") });
  try { assert.equal((await restricted.run("grep", { pattern: "needle" })).text, "safe.txt:1:needle"); }
  finally { await restricted.close(); rmSync(config); }
});

test("Git metadata pointers and global excludes cannot read credential paths", async (t) => {
  const pointed = setup(t, {
    ".git": "gitdir: .env\n", ".gitignore": "*.log\n",
    ".env/index": gitIndex(["tracked.log"]), ".env/info/exclude": "safe.txt\n",
    "safe.txt": "needle", "tracked.log": "needle",
  });
  for (const [tool, input] of [["grep", { pattern: "needle" }], ["glob", { pattern: "*" }]] as const) {
    const result = await pointed.workspace.run(tool, input);
    assert.match(result.text, /Could not safely load the Git index/);
    assert.match(result.text, /safe.txt/);
    assert.doesNotMatch(result.text, /tracked.log/);
  }
  const global = setup(t, { ".git/HEAD": "ref: refs/heads/main\n", ".env": "safe.txt\n", "safe.txt": "needle" });
  const config = process.env.GIT_CONFIG_GLOBAL!;
  writeFileSync(config, `[core]\nexcludesFile = ${path.join(global.root, ".env")}\n`);
  try {
    assert.match((await global.workspace.run("grep", { pattern: "needle" })).text, /safe.txt:1:needle/);
    assert.match((await global.workspace.run("glob", { pattern: "*" })).text, /safe.txt/);
  } finally { rmSync(config); }
});

test("max_results and files_only are enforced, with cwd-relative paths and JS regex", async (t) => {
  const { workspace } = setup(t, { "dir/a.txt": "Needle one\nneedle two\n", "dir/b.txt": "needle three\n" });
  const grepResult = await workspace.run("grep", { pattern: "(?<=Needle )one", ignore_case: true, path: "dir", max_results: 1 });
  assert.match(grepResult.text, /^\[Stopped after 1 results/);
  assert.match(grepResult.text, /dir\/a.txt:1:Needle one$/);
  const files = await workspace.run("grep", { pattern: "needle", ignore_case: true, path: "dir", files_only: true });
  assert.deepEqual(paths(files.text), ["dir/a.txt", "dir/b.txt"]);
  const listed = await workspace.run("glob", { path: "dir", pattern: "*.txt", max_results: 1 });
  assert.match(listed.text, /^\[Stopped after 1 results/);
  assert.deepEqual(paths(listed.text), ["dir/a.txt"]);
});

test("invalid regex and invalid max_results fail clearly", async (t) => {
  const { workspace } = setup(t, { "a.txt": "needle" });
  assert.match((await workspace.run("grep", { pattern: "(" })).text, /Invalid JavaScript regular expression/);
  for (const max_results of [0, -1, 1.5, 100_001, "2"]) {
    for (const tool of ["grep", "glob"] as const) {
      const result = await workspace.run(tool, { pattern: "*", max_results });
      assert.equal(result.isError, true);
    }
  }
});

test("both tools report the file limit even with no matches; hard ceilings cannot be increased", async (t) => {
  const { root } = setup(t, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}.txt`, "needle"])));
  for (const run of [grep, glob]) {
    const result = await run(root, root, { pattern: "not-present", fileLimit: 3 });
    assert.match(result.text, /^\[Only the first 3 files were considered/);
    assert.match(result.text, /No matches|No files matched/);
    await assert.rejects(run(root, root, { pattern: "x", fileLimit: MAX_LISTED_FILES + 1 }), /fileLimit/);
    await assert.rejects(run(root, root, { pattern: "x", timeoutMs: SEARCH_TIMEOUT_MS + 1 }), /timeoutMs/);
  }
});

test("a runaway JS regexp is hard-terminated while the main thread keeps ticking", async (t) => {
  const { root } = setup(t, { "long.txt": "a".repeat(90) + "!" });
  let ticks = 0;
  const interval = setInterval(() => ticks++, 5);
  const start = Date.now();
  try {
    const result = await grep(root, root, { pattern: "(a+)+$", timeoutMs: 200 });
    assert.equal(result.isError, true); assert.match(result.text, /^\[Search stopped.*time limit/);
    assert.ok(ticks > 5, `main-thread ticks: ${ticks}`);
    assert.ok(Date.now() - start < 2000);
    assert.equal(activeSearchWorkers(), 0);
  } finally { clearInterval(interval); }
});

test("enumerating a large directory leaves the main event loop responsive", async (t) => {
  const { root, workspace, put } = setup(t);
  for (let i = 0; i < 5000; i++) put(`folder-${Math.floor(i / 100)}/${i}.txt`, "ordinary\n");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  try {
    const result = await workspace.run("grep", { pattern: "not-present" });
    assert.equal(result.text, "No matches");
    assert.ok(ticks >= 3, `${ticks} ticks while searching ${root}`);
  } finally { clearInterval(timer); }
});

test("cancellation terminates running and queued workers and Workspace.close waits for them", async (t) => {
  const { root, workspace } = setup(t, { "long.txt": "a".repeat(90) + "!" });
  const controller = new AbortController();
  const searches = Array.from({ length: 8 }, () => grep(root, root, { pattern: "(a+)+$", signal: controller.signal }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(activeSearchWorkers() <= 4);
  controller.abort();
  for (const result of await Promise.all(searches)) assert.match(result.text, /cancelled/);
  assert.equal(activeSearchWorkers(), 0);
  const pending = workspace.run("grep", { pattern: "(a+)+$" });
  await workspace.close();
  assert.match((await pending).text, /cancelled/);
  assert.equal(activeSearchWorkers(), 0);
});

test("search output including long lines, unicode and skipped paths fits the shared budget", async (t) => {
  // Each match line is clipped (MAX_GREP_LINE_CHARS), so many long lines are needed to reach the shared budget.
  const { workspace } = setup(t, { "long.txt": Array.from({ length: 400 }, () => "needle " + "中文😀".repeat(300)).join("\n") });
  const result = await workspace.run("grep", { pattern: "needle", max_results: 100_000 });
  assert.match(result.text, /^\[Result truncated:.*Narrow pattern/);
  assert.ok(result.text.length <= MAX_RESULT_CHARS);
  assert.ok(Buffer.byteLength(result.text) <= MAX_RESULT_BYTES);
  assert.equal(Buffer.from(result.text).toString("utf8"), result.text);
});

test("a final newline does not create a phantom empty line and UTF-8 BOM is omitted", async (t) => {
  const { workspace } = setup(t, { "a.txt": "\uFEFFneedle\n" });
  assert.equal((await workspace.run("grep", { pattern: "^$" })).text, "No matches");
  assert.equal((await workspace.run("grep", { pattern: "^needle$" })).text, "a.txt:1:needle");
});

test("UTF-16 byte-order marks are decoded without treating text as binary", async (t) => {
  const le = Buffer.from("\uFEFFneedle\r\n中文😀 needle\r\n", "utf16le");
  const { workspace } = setup(t, { "le.txt": le, "be.txt": Buffer.from(le).swap16() });
  const result = await workspace.run("grep", { pattern: "needle" });
  assert.equal(result.text, "be.txt:1:needle\nbe.txt:2:中文😀 needle\nle.txt:1:needle\nle.txt:2:中文😀 needle");
});

test("prepared credential rules agree with the existing inventory without per-file realpath", async (t) => {
  const { root } = setup(t);
  const home = path.join(root, "home");
  mkdirSync(home);
  const rules = credentialSearchRules(home);
  const patterns = rules.patterns.map(({ source, flags }) => new RegExp(source, flags));
  for (const file of [
    "src/.env", "src/.env.production", "src/.env.production/sub.txt", "src/.env.example", "src/.env.sample.dev",
    "id_rsa", "id_ed25519.pub", "id_rsa_backup", "ordinary.txt", "home/.aws/credentials", "home/.ssh/id_rsa",
    "home/.config/gh/hosts.yml", "home/.config/other/file", "Library/Keychains/login.keychain",
  ]) {
    const absolute = path.join(root, file);
    const fast = patterns.some((pattern) => pattern.test(absolute.split(path.sep).join("/")))
      || rules.directories.some((directory) => absolute === directory || absolute.startsWith(directory + path.sep));
    assert.equal(fast, !!credentialPathReason(absolute, home), file);
  }
});

test("issue #72 E: a worker that does not terminate does not hold the answer or the shared search slots", { timeout: 15_000 }, async (t) => {
  const { root } = setup(t, { "a.txt": "needle\n" });
  const { Worker } = await import("node:worker_threads");
  const original = Worker.prototype.terminate;
  // A worker stuck in a blocking system call: terminate() does not settle for a long time.
  Worker.prototype.terminate = function (this: InstanceType<typeof Worker>) { void original.call(this); return new Promise<number>(() => {}); };
  try {
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 4 }, () => grep(root, root, { pattern: "needle" })));
    for (const result of results) assert.match(result.text, /needle/);
    assert.ok(Date.now() - started < 2000, `answered after ${Date.now() - started} ms`);
    // All four slots are released after the grace, so later searches still run.
    await new Promise((resolve) => setTimeout(resolve, 2100));
    Worker.prototype.terminate = original;
    const later = await grep(root, root, { pattern: "needle", timeoutMs: 3000 });
    assert.match(later.text, /needle/);
  } finally { Worker.prototype.terminate = original; }
});
