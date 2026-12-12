// Additional scenarios from clouddev-base's file-safety, shell-output, shell and search test names.
// MIT attribution: ../LICENSE.clouddev-base. These assertions follow heyClaude's in-place write contract.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { Workspace } from "../src/client/tools.js";
import { runCommand } from "../src/client/shell.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-reference-")));
  const workspace = new Workspace(root);
  t.after(async () => { await workspace.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, workspace };
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const node = (source: string) => `${quote(process.execPath)} -e ${quote(source)}`;

test("in-place writes and edits preserve mode, group, inode and hard-link identity", async (t) => {
  const { root, workspace } = fixture(t);
  const file = path.join(root, "executable"), alias = path.join(root, "hard-link");
  fs.writeFileSync(file, "before", { mode: 0o751 });
  fs.linkSync(file, alias);
  const before = fs.statSync(file);
  await workspace.run("read_file", { path: file }); // write_file overwrites only a file read in this session (issue #72 E)
  for (const [tool, input, expected] of [
    ["write_file", { content: "new body" }, "new body"],
    ["edit_file", { old_string: "body", new_string: "text" }, "new text"],
    ["write_file", { content: "" }, ""],
  ] as const) {
    const result = await workspace.run(tool, { path: file, ...input });
    assert.ok(!result.isError, result.text);
    const after = fs.statSync(file);
    assert.equal(after.ino, before.ino);
    assert.equal(after.gid, before.gid);
    assert.equal(after.mode & 0o777, before.mode & 0o777);
    assert.equal(fs.readFileSync(alias, "utf8"), expected);
    assert.equal(fs.statSync(alias).ino, before.ino);
  }
  const plain = path.join(root, "plain"), created = path.join(root, "created");
  fs.writeFileSync(plain, "same umask");
  assert.ok(!(await workspace.run("write_file", { path: created, content: "same umask" })).isError);
  assert.equal(fs.statSync(created).mode & 0o777, fs.statSync(plain).mode & 0o777);
});

test("file tools preserve an internal symlink and accept a near-limit filename", async (t) => {
  const { root, workspace } = fixture(t);
  const name = "x".repeat(250), target = path.join(root, name), link = path.join(root, "alias");
  fs.writeFileSync(target, "before"); fs.symlinkSync(name, link);
  await workspace.run("read_file", { path: "alias" });
  assert.ok(!(await workspace.run("write_file", { path: "alias", content: "after" })).isError);
  assert.ok(!(await workspace.run("edit_file", { path: name, old_string: "after", new_string: "edited" })).isError);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(link, "utf8"), "edited");
});

test("read-only files stay refused while an existing writable file needs no directory write permission", {
  skip: process.getuid?.() === 0 ? "root bypasses POSIX file permissions" : false,
}, async (t) => {
  const { root, workspace } = fixture(t);
  const dir = path.join(root, "locked"), file = path.join(dir, "file");
  fs.mkdirSync(dir); fs.writeFileSync(file, "old");
  try {
    fs.chmodSync(dir, 0o555);
    await workspace.run("read_file", { path: file });
    assert.ok(!(await workspace.run("write_file", { path: file, content: "new" })).isError);
    assert.ok(!(await workspace.run("edit_file", { path: file, old_string: "new", new_string: "edited" })).isError);
    fs.chmodSync(file, 0o444);
    for (const tool of ["write_file", "edit_file"] as const) {
      const result = await workspace.run(tool, { path: file, content: "bad", old_string: "edited", new_string: "bad" });
      assert.equal(result.isError, true);
      assert.equal(fs.readFileSync(file, "utf8"), "edited");
    }
  } finally { fs.chmodSync(dir, 0o755); fs.chmodSync(file, 0o644); }
});

test("write and edit reject FIFOs and Unix sockets without blocking or replacing them", {
  skip: process.platform === "win32" ? "requires POSIX FIFO and filesystem Unix sockets" : false,
  timeout: 5000,
}, async (t) => {
  const { root, workspace } = fixture(t);
  const fifo = path.join(root, "fifo"), socket = path.join(root, "socket");
  execFileSync("mkfifo", [fifo]);
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  try {
    for (const file of [fifo, socket]) for (const tool of ["write_file", "edit_file"] as const) {
      const result = await workspace.run(tool, { path: file, content: "bad", old_string: "old", new_string: "bad" });
      assert.equal(result.isError, true);
      assert.match(result.text, /pipe|socket/);
    }
    assert.ok(fs.lstatSync(fifo).isFIFO()); assert.ok(fs.lstatSync(socket).isSocket());
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("macOS extended attributes survive in-place write and edit", {
  skip: process.platform !== "darwin" ? "macOS xattr preservation requires the macOS filesystem and xattr command" : false,
}, async (t) => {
  const { root, workspace } = fixture(t);
  const file = path.join(root, "metadata.txt"), attribute = "com.heyclaude.offline-test";
  fs.writeFileSync(file, "before");
  execFileSync("/usr/bin/xattr", ["-w", attribute, "fixture-metadata", file]);
  await workspace.run("read_file", { path: file });
  assert.ok(!(await workspace.run("write_file", { path: file, content: "after" })).isError);
  assert.ok(!(await workspace.run("edit_file", { path: file, old_string: "after", new_string: "edited" })).isError);
  assert.equal(execFileSync("/usr/bin/xattr", ["-p", attribute, file], { encoding: "utf8" }).trim(), "fixture-metadata");
});

test("whole one-line JSON remains parseable and a long file can be recovered with a byte window", async (t) => {
  const { root, workspace } = fixture(t);
  const json = JSON.stringify({ data: "中😀".repeat(1000), done: true });
  fs.writeFileSync(path.join(root, "response.json"), json);
  const result = await runCommand("cat response.json", root);
  assert.deepEqual(JSON.parse(result.text.replace(/\n\[exit 0\]$/, "")), JSON.parse(json));
  const line = Array.from({ length: 10000 }, (_, i) => String(i).padStart(10, "0")).join("");
  fs.writeFileSync(path.join(root, "bundle.txt"), line + "\n");
  const read = await workspace.run("read_file", { path: "bundle.txt" });
  assert.match(read.text, /only its beginning.*Use bash:/);
  const part = await workspace.run("bash", { command: "sed -n '1p' bundle.txt | cut -b 20001-40000" });
  assert.equal(part.text, line.slice(20000, 40000) + "\n[exit 0]");
});

test("short failed lines still account for every omitted line when the line cap is reached", async (t) => {
  const { root } = fixture(t);
  const result = await runCommand(node('for(let i=0;i<2500;i++)console.log(i%10);process.exitCode=1'), root);
  const match = /showing the first (\d+) and the last (\d+) of 2500 lines; the (\d+) lines in between/.exec(result.text);
  assert.ok(match, result.text.slice(0, 250));
  const [first, last, omitted] = match.slice(1).map(Number);
  assert.equal(first + last + omitted, 2500);
  assert.ok(first + last <= 2000 && omitted > 0);
  assert.match(result.text, /\[exit 1\]$/);
});

test("timeout lets a runner terminate and reap its detached helper", async (t) => {
  const { root } = fixture(t);
  const pidFile = path.join(root, "helper.pid");
  const script = `
    const fs = require('node:fs');
    const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {detached:true,stdio:'ignore'});
    fs.writeFileSync('helper.pid', String(helper.pid));
    process.on('SIGTERM', () => {
      helper.once('exit', () => { console.log('helper reaped'); process.exit(0); });
      process.kill(-helper.pid, 'SIGTERM');
    });
    console.log('runner ready'); setInterval(()=>{},1000);
  `;
  let helperPid: number | undefined;
  try {
    const result = await runCommand(`exec ${node(script)}`, root, 1500);
    helperPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.match(result.text, /runner ready/);
    assert.match(result.text, /helper reaped/);
    assert.match(result.text, /sent SIGTERM and its process group exited \(a process that started its own group is not tracked/);
    assert.doesNotMatch(result.text, /SIGKILL/);
    assert.throws(() => process.kill(helperPid!, 0), /ESRCH/);
  } finally {
    if (!helperPid && fs.existsSync(pidFile)) helperPid = Number(fs.readFileSync(pidFile, "utf8"));
    if (helperPid) try { process.kill(-helperPid, "SIGKILL"); } catch { /* already reaped */ }
  }
});

test("real Git SHA-1 and SHA-256 index v4 files retain ignored tracked files without git at search time", async (t) => {
  for (const format of ["sha1", "sha256"]) {
    const { root, workspace } = fixture(t);
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe", env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0",
    } });
    git("init", "-q", `--object-format=${format}`);
    fs.mkdirSync(path.join(root, "tracked"));
    for (const name of ["前缀-1.log", "前缀-2.log"]) fs.writeFileSync(path.join(root, "tracked", name), "needle\n");
    git("add", "tracked"); git("update-index", "--index-version=4");
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
    fs.writeFileSync(path.join(root, "tracked", "untracked.log"), "needle\n");
    const previous = process.env.PATH;
    try {
      process.env.PATH = "/no-search-executables";
      const result = await workspace.run("grep", { pattern: "needle", files_only: true });
      assert.equal(result.text, "tracked/前缀-1.log\ntracked/前缀-2.log");
    } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
  }
});

test("queued parallel searches all finish with their own results", async (t) => {
  const { root, workspace } = fixture(t);
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(root, `file-${i}.txt`), `marker-${i}-end\n`);
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => workspace.run("grep", { pattern: `marker-${i}-end` })));
  for (let i = 0; i < results.length; i++) assert.equal(results[i].text, `file-${i}.txt:1:marker-${i}-end`);
});
