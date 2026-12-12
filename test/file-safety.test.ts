// Scenarios adapted from clouddev-base test/files.test.ts and test/file-safety.test.ts (MIT license).
// Original MIT copyright and permission notice: ../src/client/shell.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { constants, promises as fs, mkdtempSync, writeFileSync, readFileSync, rmSync, truncateSync, symlinkSync, realpathSync, mkdirSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/client/tools.js";

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-file-safety-")));
  const ws = new Workspace(root);
  t.after(async () => { await ws.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, ws };
}

test("edit_file and notebook_edit refuse GBK, UTF-16 and binary files without changing bytes", async (t) => {
  const { root, ws } = setup(t);
  const cases = [
    { bytes: Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x61]), error: /not valid UTF-8.*iconv/ },
    { bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a", "utf16le")]), error: /UTF-16.*iconv/ },
    { bytes: Buffer.from([0xfe, 0xff, 0, 0x61]), error: /UTF-16.*iconv/ },
    { bytes: Buffer.from("before\0after"), error: /binary/ },
  ];
  for (const [i, sample] of cases.entries()) {
    const file = path.join(root, `${i}.ipynb`);
    writeFileSync(file, sample.bytes);
    for (const tool of ["edit_file", "notebook_edit"] as const) {
      const result = await ws.run(tool, { path: file, old_string: "a", new_string: "b", cell_index: 0, edit_mode: "replace", new_source: "b" });
      assert.equal(result.isError, true);
      assert.match(result.text, sample.error);
      assert.deepEqual(readFileSync(file), sample.bytes);
    }
  }
});

test("edit_file normalizes matching text and preserves CRLF and UTF-8 BOM", async (t) => {
  const { root, ws } = setup(t);
  for (const bom of ["", "\uFEFF"]) {
    for (const newline of ["\n", "\r\n"]) {
      const file = path.join(root, "text.txt");
      writeFileSync(file, bom + ["中文😀", "old", "end", ""].join(newline));
      const result = await ws.run("edit_file", { path: file, old_string: "中文😀\nold", new_string: "中文😀\r\nnew\r\nextra" });
      assert.equal(result.isError, undefined, result.text);
      assert.deepEqual(readFileSync(file), Buffer.from(bom + ["中文😀", "new", "extra", "end", ""].join(newline)));
    }
  }
});

test("notebook_edit preserves BOM and CRLF while normalizing supplied source", async (t) => {
  const { root, ws } = setup(t);
  const file = path.join(root, "book.ipynb");
  const source = { nbformat: 4, cells: [{ cell_type: "markdown", source: ["old\n"], metadata: {} }] };
  writeFileSync(file, "\uFEFF" + JSON.stringify(source, null, 2).replaceAll("\n", "\r\n") + "\r\n");
  const result = await ws.run("notebook_edit", { path: file, cell_index: 0, edit_mode: "replace", new_source: "new\r\nline\r\n" });
  assert.equal(result.isError, undefined, result.text);
  const raw = readFileSync(file, "utf8");
  assert.ok(raw.startsWith("\uFEFF"));
  assert.doesNotMatch(raw, /(?<!\r)\n/);
  assert.deepEqual(JSON.parse(raw.slice(1)).cells[0].source, ["new\n", "line\n"]);
});

test("edits reject files larger than 64MB before reading them", async (t) => {
  const { root, ws } = setup(t);
  const file = path.join(root, "huge.ipynb");
  writeFileSync(file, "old");
  truncateSync(file, 64 * 1024 * 1024 + 1);
  for (const tool of ["edit_file", "notebook_edit"] as const) {
    const result = await ws.run(tool, { path: file, old_string: "old", new_string: "new", cell_index: 0, edit_mode: "replace", new_source: "new" });
    assert.equal(result.isError, true);
    assert.match(result.text, /64MB/);
  }
  assert.equal((await fs.stat(file)).size, 64 * 1024 * 1024 + 1);
});

test("an outside change after reading cancels edit_file and notebook_edit", async (t) => {
  const { root, ws } = setup(t);
  for (const tool of ["edit_file", "notebook_edit"] as const) {
    const file = path.join(root, "race.ipynb");
    const before = tool === "edit_file" ? "old" : '{"nbformat":4,"cells":[{"cell_type":"markdown","source":"old"}]}';
    writeFileSync(file, before);
    const open = fs.open;
    const mocked = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === file && typeof args[1] === "number" && (args[1] & constants.O_WRONLY)) writeFileSync(file, "external edit");
      return open(...args);
    });
    try {
      const result = await ws.run(tool, { path: file, old_string: "old", new_string: "new", cell_index: 0, edit_mode: "replace", new_source: "new" });
      assert.equal(result.isError, true);
      assert.match(result.text, /changed while it was being edited/);
      assert.equal(readFileSync(file, "utf8"), "external edit");
    } finally { mocked.mock.restore(); }
  }
});

test("parallel edits of the same canonical path queue across workspace instances", async (t) => {
  const { root, ws } = setup(t);
  const second = new Workspace(root);
  t.after(() => second.close());
  const file = path.join(root, "parallel.txt");
  writeFileSync(file, "item0 item1 item2 item3 item4");
  symlinkSync(file, path.join(root, "alias.txt"));
  const outcomes = await Promise.all(Array.from({ length: 5 }, (_, i) => (i % 2 ? second : ws).run("edit_file", {
    path: i % 2 ? "alias.txt" : file, old_string: `item${i}`, new_string: `done${i}`,
  })));
  for (const outcome of outcomes) assert.equal(outcome.isError, undefined, outcome.text);
  assert.equal(readFileSync(file, "utf8"), "done0 done1 done2 done3 done4");
});

test("read_file reports binary type and size, warns on non-UTF-8, and refuses >10MB files", async (t) => {
  const { root, ws } = setup(t);
  writeFileSync(path.join(root, "image.bin"), Buffer.from("do-not-show\0hidden"));
  const binary = await ws.run("read_file", { path: "image.bin" });
  assert.match(binary.text, /Binary file.*\.bin.*18 bytes/);
  assert.doesNotMatch(binary.text, /do-not-show|hidden/);
  writeFileSync(path.join(root, "gbk.txt"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 10, 0x61]));
  const text = await ws.run("read_file", { path: "gbk.txt" });
  assert.match(text.text, /^\[Not valid UTF-8:.*replacement characters.*edit_file/);
  assert.match(text.text, /2\ta/);
  writeFileSync(path.join(root, "large.txt"), "x");
  truncateSync(path.join(root, "large.txt"), 10 * 1024 * 1024 + 1);
  const large = await ws.run("read_file", { path: "large.txt" });
  assert.equal(large.isError, true);
  assert.match(large.text, /10MB.*bash/);
});

test("read_file refuses FIFO and socket promptly without waiting for a writer", { skip: process.platform === "win32" }, async (t) => {
  const { root, ws } = setup(t);
  const fifo = path.join(root, "pipe");
  execFileSync("mkfifo", [fifo]);
  const started = Date.now();
  const result = await ws.run("read_file", { path: fifo });
  assert.equal(result.isError, true);
  assert.match(result.text, /named pipe.*FIFO/);
  assert.ok(Date.now() - started < 1000);
  for (const tool of ["write_file", "edit_file"] as const) {
    const denied = await ws.run(tool, { path: fifo, content: "no", old_string: "old", new_string: "new" });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /named pipe.*FIFO/);
  }
  const socket = net.createServer();
  const address = path.join(root, "socket");
  await new Promise<void>((resolve) => socket.listen(address, resolve));
  try {
    const denied = await ws.run("read_file", { path: address });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /socket/);
  } finally { await new Promise<void>((resolve) => socket.close(() => resolve())); }
});

test("read_file refuses a symlink swapped in after Workspace.resolve", async (t) => {
  const { root, ws } = setup(t);
  const target = path.join(root, "target"), replacement = path.join(root, "replacement");
  writeFileSync(target, "original");
  writeFileSync(replacement, "must not read");
  const open = fs.open;
  const mocked = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    if (args[0] === target) { rmSync(target); symlinkSync(replacement, target); }
    return open(...args);
  });
  try {
    const result = await ws.run("read_file", { path: target });
    assert.equal(result.isError, true);
    assert.match(result.text, /symbolic link/);
    assert.doesNotMatch(result.text, /must not read/);
  } finally { mocked.mock.restore(); }
});

test("read_file rejects a directory replaced by a symlink while listing", async (t) => {
  const { root, ws } = setup(t);
  const directory = path.join(root, "directory"), outside = mkdtempSync(path.join(os.tmpdir(), "hc-outside-list-"));
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(directory);
  writeFileSync(path.join(outside, "must-not-leak"), "");
  const readdir = fs.readdir;
  const mocked = t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
    if (args[0] === directory) { renameSync(directory, directory + "-old"); symlinkSync(outside, directory); }
    return readdir(...args);
  });
  try {
    const result = await ws.run("read_file", { path: directory });
    assert.equal(result.isError, true);
    assert.match(result.text, /Directory changed/);
    assert.doesNotMatch(result.text, /must-not-leak/);
  } finally { mocked.mock.restore(); }
});

test("issue #72 E: an edit in a file with mixed line endings leaves the untouched lines' bytes alone", async (t) => {
  const { root, ws } = setup(t);
  const file = path.join(root, "mixed.txt");
  writeFileSync(file, "a\r\nb\nc\r\nd\ne\r\n");
  let result = await ws.run("edit_file", { path: file, old_string: "c", new_string: "C1\nC2" });
  assert.equal(result.isError, undefined, result.text);
  // Only the matched text changed; the inserted break follows the line it is on (CRLF), every other line is as it was.
  assert.equal(readFileSync(file, "utf8"), "a\r\nb\nC1\r\nC2\r\nd\ne\r\n");
  result = await ws.run("edit_file", { path: file, old_string: "b\nC1", new_string: "B\nX" });
  assert.equal(result.isError, undefined, result.text);
  assert.equal(readFileSync(file, "utf8"), "a\r\nB\nX\r\nC2\r\nd\ne\r\n");
  result = await ws.run("edit_file", { path: file, old_string: "d\ne", new_string: "D\nE", replace_all: true });
  assert.equal(readFileSync(file, "utf8"), "a\r\nB\nX\r\nC2\r\nD\nE\r\n");
  // A match spanning a CRLF replaces the pair, not half of it.
  result = await ws.run("edit_file", { path: file, old_string: "a\nB", new_string: "A" });
  assert.equal(readFileSync(file, "utf8"), "A\nX\r\nC2\r\nD\nE\r\n");
});

test("issue #72 E: write_file replaces an existing file only after this session read it, and not after it changed", async (t) => {
  const { root, ws } = setup(t);
  const file = path.join(root, "notes.txt");
  writeFileSync(file, "the user's notes\n");
  let result = await ws.run("write_file", { path: "notes.txt", content: "replaced\n" });
  assert.equal(result.isError, true);
  assert.match(result.text, /has not been read in this session.*read_file first.*Nothing was written/);
  assert.equal(readFileSync(file, "utf8"), "the user's notes\n");
  await ws.run("read_file", { path: "notes.txt" });
  // The user saves in their editor after Claude read the file.
  writeFileSync(file, "the user's notes, edited just now\n");
  result = await ws.run("write_file", { path: "notes.txt", content: "replaced\n" });
  assert.equal(result.isError, true);
  assert.match(result.text, /changed after you last read or wrote it.*Nothing was written/);
  assert.equal(readFileSync(file, "utf8"), "the user's notes, edited just now\n");
  await ws.run("read_file", { path: "notes.txt" });
  assert.equal((await ws.run("write_file", { path: "notes.txt", content: "replaced\n" })).isError, undefined);
  // Its own writes and edits count as seen.
  assert.equal((await ws.run("write_file", { path: "notes.txt", content: "again\n" })).isError, undefined);
  assert.equal((await ws.run("edit_file", { path: "notes.txt", old_string: "again", new_string: "edited" })).isError, undefined);
  assert.equal((await ws.run("write_file", { path: "notes.txt", content: "final\n" })).isError, undefined);
  assert.equal(readFileSync(file, "utf8"), "final\n");
  // New and empty files need no read.
  assert.equal((await ws.run("write_file", { path: "new.txt", content: "x" })).isError, undefined);
  writeFileSync(path.join(root, "empty.txt"), "");
  assert.equal((await ws.run("write_file", { path: "empty.txt", content: "x" })).isError, undefined);
});

test("issue #72 E: write_file over a file with a UTF-8 BOM and CRLF line endings keeps both", async (t) => {
  const { root, ws } = setup(t);
  const file = path.join(root, "win.txt");
  writeFileSync(file, "﻿old one\r\nold two\r\n");
  await ws.run("read_file", { path: "win.txt" });
  const result = await ws.run("write_file", { path: "win.txt", content: "new one\nnew two\n" });
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /kept the file's CRLF line endings and UTF-8 BOM/);
  assert.deepEqual(readFileSync(file), Buffer.from("﻿new one\r\nnew two\r\n"));
  // An LF file and a non-UTF-8 file are written as given.
  writeFileSync(path.join(root, "unix.txt"), "a\nb\n");
  writeFileSync(path.join(root, "gbk.txt"), Buffer.from([0xd6, 0xd0, 0x0d, 0x0a]));
  for (const name of ["unix.txt", "gbk.txt"]) {
    await ws.run("read_file", { path: name });
    assert.equal((await ws.run("write_file", { path: name, content: "x\ny\n" })).isError, undefined);
    assert.equal(readFileSync(path.join(root, name), "utf8"), "x\ny\n");
  }
});
