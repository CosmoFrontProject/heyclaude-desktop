// Issue #10: grep long lines, full disks, UTF-16 reads, a vanished workspace, error wording and multi-edit.
// Offline only: temporary folders, an optional temporary macOS disk image, and in-process fakes.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, promises as fsp, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/client/tools.js";
import { freeSpaceReserve } from "../src/client/file-safety.js";
import { describeEditRequest, planEdits } from "../src/client/edits.js";
import { MAX_EDITS_PER_CALL, MAX_GREP_LINE_CHARS } from "../src/limits.js";

function setup(t: TestContext, tree: Record<string, string | Buffer> = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-issue10-")));
  for (const [file, content] of Object.entries(tree)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  const ws = new Workspace(root);
  t.after(async () => { await ws.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, ws };
}

type Statfs = typeof fsp.statfs;
/** Replace fs.promises.statfs (the executor reads it from the same object) for one block. */
async function withStatfs<T>(fake: (dir: string) => object, run: () => Promise<T>): Promise<T> {
  const original = fsp.statfs;
  (fsp as { statfs: Statfs }).statfs = (async (dir: string) => fake(dir)) as unknown as Statfs;
  try { return await run(); } finally { (fsp as { statfs: Statfs }).statfs = original; }
}
const tinyDisk = () => ({ type: 0, bsize: 4096, blocks: 1024, bfree: 4, bavail: 4, files: 0, ffree: 0 });
const roomyDisk = () => ({ type: 0, bsize: 4096, blocks: 1 << 30, bfree: 1 << 29, bavail: 1 << 29, files: 0, ffree: 0 });

/** Make FileHandle#write fail with ENOSPC for the next `failures` calls, like a disk that fills mid-write. */
async function withFailingWrites<T>(scratch: string, failures: number, run: () => Promise<T>): Promise<T> {
  const probe = await fsp.open(scratch, "w");
  const proto = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  rmSync(scratch, { force: true });
  const original = proto.write;
  let remaining = failures;
  proto.write = function (this: unknown, ...args: unknown[]) {
    if (remaining-- > 0) return Promise.reject(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" }));
    return original.apply(this, args);
  };
  try { return await run(); } finally { proto.write = original; }
}

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// ---- 1. grep long lines ----

test("one 120,000-character match line no longer crowds out 30 other files (item 1)", async (t) => {
  const tree: Record<string, string> = { "public/vendor/lib.min.js": "x".repeat(60_000) + "needle" + "y".repeat(59_994) };
  for (let i = 0; i < 30; i++) tree[`src/file${String(i).padStart(2, "0")}.ts`] = `const a = 1;\nexport const needle${i} = ${i};\n`;
  const { ws } = setup(t, tree);
  const result = await ws.run("grep", { pattern: "needle" });
  assert.equal(result.isError, undefined);
  assert.doesNotMatch(result.text, /Result truncated/);
  for (let i = 0; i < 30; i++) assert.match(result.text, new RegExp(`src/file${String(i).padStart(2, "0")}\\.ts:2:export const needle${i} = ${i};`));
  const long = result.text.split("\n").find((line) => line.startsWith("public/vendor/lib.min.js:1:"));
  assert.ok(long, result.text.slice(0, 500));
  // The window is centered on the match, which sits far past the first 500 characters.
  assert.match(long, /^public\/vendor\/lib\.min\.js:1:…x+needley+… \[clipped: characters \d+-\d+ of 120000\]$/);
  assert.ok(long.length < MAX_GREP_LINE_CHARS + 100, `clipped line is ${long.length} characters`);
  assert.match(result.text, /^\[1 matching line was longer than 500 characters and clipped around the first match/);
});

test("clipped grep lines start at the line beginning when the match is early and never split surrogate pairs", async (t) => {
  const { ws } = setup(t, {
    "early.txt": "needle " + "z".repeat(2000) + "\n",
    "emoji.txt": "😀".repeat(1000) + "needle" + "😀".repeat(1000) + "\n",
    "short.txt": "a short needle line\n",
  });
  const lines = (await ws.run("grep", { pattern: "needle" })).text.split("\n");
  const early = lines.find((line) => line.startsWith("early.txt:1:"))!;
  assert.match(early, /^early\.txt:1:needle z+… \[clipped: characters 1-500 of 2007\]$/);
  const emoji = lines.find((line) => line.startsWith("emoji.txt:1:"))!;
  assert.match(emoji, /^emoji\.txt:1:…(😀)+needle(😀)+… \[clipped: characters \d+-\d+ of 4006\]$/);
  assert.doesNotMatch(emoji, loneSurrogate);
  assert.ok(lines.includes("short.txt:1:a short needle line"));
  assert.match(lines[0], /^\[2 matching lines were longer than 500/);
});

// ---- 2. full disks ----

test("free-space reserve scales with the volume and is clamped to 1–64 MiB", () => {
  const mib = 1024 * 1024;
  assert.equal(freeSpaceReserve(4 * mib), mib);
  assert.equal(freeSpaceReserve(2048 * mib), Math.floor(2048 * mib * 0.01));
  assert.equal(freeSpaceReserve(1024 * 1024 * mib), 64 * mib);
});

test("too little free space refuses edit_file and write_file before touching the file or creating folders (item 2)", async (t) => {
  const original = "original\n".repeat(200);
  const { root, ws } = setup(t, { "edit.txt": original, "write.txt": original });
  await ws.run("read_file", { path: "write.txt" }); // write_file overwrites only a file read in this session (issue #72 E)
  await withStatfs(tinyDisk, async () => {
    const edit = await ws.run("edit_file", { path: "edit.txt", old_string: "original\n", new_string: "x".repeat(20_000), replace_all: true });
    const write = await ws.run("write_file", { path: "write.txt", content: "y".repeat(20_000) });
    const created = await ws.run("write_file", { path: "new/folder/file.txt", content: "z" });
    for (const result of [edit, write, created]) {
      assert.equal(result.isError, true);
      assert.match(result.text, /^Not enough free disk space: .* only 0\.0 MiB is available\. Nothing was changed\./);
    }
  });
  assert.equal(readFileSync(path.join(root, "edit.txt"), "utf8"), original);
  assert.equal(readFileSync(path.join(root, "write.txt"), "utf8"), original);
  assert.equal(existsSync(path.join(root, "new")), false, "a refused write_file must not create parent folders");
  // With room, the same calls go through.
  await withStatfs(roomyDisk, async () => {
    assert.equal((await ws.run("write_file", { path: "write.txt", content: "fits" })).isError, undefined);
  });
  assert.equal(readFileSync(path.join(root, "write.txt"), "utf8"), "fits");
});

test("a write that fails after truncation puts the original back, or says the file may be empty (item 2)", async (t) => {
  const original = "line one\r\nline two\r\n";
  const { root, ws } = setup(t, { "edit.txt": original, "write.txt": original });
  const scratch = path.join(root, "probe.tmp");
  const edit = { path: "edit.txt", old_string: "one", new_string: "1".repeat(20_000) };

  // The disk fills during the new content, then the old bytes fit again: unchanged, and the result says so.
  const once = await withFailingWrites(scratch, 1, () => ws.run("edit_file", edit));
  assert.equal(once.isError, true);
  assert.match(once.text, /^Write failed \(ENOSPC: no space left on device, write\); the original content was written back, so the file is unchanged\. Ask the user to free up disk space/);
  assert.equal(readFileSync(path.join(root, "edit.txt"), "utf8"), original);
  await ws.run("read_file", { path: "write.txt" });
  const overwrite = await withFailingWrites(scratch, 1, () => ws.run("write_file", { path: "write.txt", content: "new" }));
  assert.match(overwrite.text, /written back, so the file is unchanged/);
  assert.equal(readFileSync(path.join(root, "write.txt"), "utf8"), original);

  // Nothing can be written: the file really is empty now, and the error must not hide it.
  const always = await withFailingWrites(scratch, Infinity, () => ws.run("edit_file", edit));
  assert.equal(always.isError, true);
  assert.match(always.text, /^Write failed after the file was truncated \(ENOSPC[^)]*\); the file may now be incomplete or empty, and writing the original content back also failed\. Check it with read_file/);
  assert.equal(readFileSync(path.join(root, "edit.txt"), "utf8"), "");

  // A file this call created is removed again instead of being left half-written.
  const created = await withFailingWrites(scratch, Infinity, () => ws.run("write_file", { path: "created.txt", content: "new file" }));
  assert.match(created.text, /the new file was removed again, so nothing was created/);
  assert.equal(existsSync(path.join(root, "created.txt")), false);
});

const hdiutil = "/usr/bin/hdiutil";
test("real full disk image: refusal keeps bytes; a real ENOSPC after truncation restores them (item 2)", {
  skip: process.platform !== "darwin" || !existsSync(hdiutil) ? "needs macOS hdiutil for a temporary disk image" : false,
  timeout: 60_000,
}, async (t) => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-issue10-disk-")));
  const image = path.join(base, "small.dmg"), mount = path.join(base, "mount");
  mkdirSync(mount);
  let attached = false;
  t.after(() => {
    if (attached) try { execFileSync(hdiutil, ["detach", mount, "-force", "-quiet"], { stdio: "ignore" }); } catch { /* best effort */ }
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  try {
    execFileSync(hdiutil, ["create", "-quiet", "-size", "4m", "-fs", "HFS+", "-volname", "hc-issue10", "-layout", "NONE", image], { stdio: "ignore", timeout: 30_000 });
    // -nobrowse keeps the volume out of Finder; nothing opens a window or takes focus.
    execFileSync(hdiutil, ["attach", "-quiet", "-nobrowse", "-noautoopen", "-mountpoint", mount, image], { stdio: "ignore", timeout: 30_000 });
    attached = true;
  } catch (error) {
    t.skip(`could not create or attach a disk image: ${(error as Error).message.split("\n")[0]}`);
    return;
  }
  const original = "original\n".repeat(200); // 1,800 bytes
  writeFileSync(path.join(mount, "edit.txt"), original);
  writeFileSync(path.join(mount, "write.txt"), original);
  // Fill the volume completely.
  const filler = await fsp.open(path.join(mount, "filler.bin"), "w");
  for (const size of [256 * 1024, 4096, 512, 1]) {
    const chunk = Buffer.alloc(size, 1);
    try { for (;;) await filler.write(chunk); } catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ENOSPC"); }
  }
  await filler.close();
  const ws = new Workspace(mount);
  t.after(() => ws.close());
  const edit = { path: "edit.txt", old_string: "original\n", new_string: "x".repeat(100), replace_all: true }; // 20,000 bytes
  const write = { path: "write.txt", content: "y".repeat(20_000) };
  await ws.run("read_file", { path: "write.txt" });
  for (const [name, input] of [["edit_file", edit], ["write_file", write]] as const) {
    const refused = await ws.run(name, input);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /^Not enough free disk space: .*Nothing was changed\./);
  }
  assert.equal(readFileSync(path.join(mount, "edit.txt"), "utf8"), original);
  assert.equal(readFileSync(path.join(mount, "write.txt"), "utf8"), original);
  // Pretend the check saw room (another process freed and refilled it): the real write hits ENOSPC.
  await withStatfs(roomyDisk, async () => {
    for (const [name, input, file] of [["edit_file", edit, "edit.txt"], ["write_file", write, "write.txt"]] as const) {
      const failed = await ws.run(name, input);
      assert.equal(failed.isError, true);
      assert.match(failed.text, /ENOSPC/);
      assert.match(failed.text, /original content was written back, so the file is unchanged/);
      assert.equal(readFileSync(path.join(mount, file), "utf8"), original);
    }
  });
});

// ---- 3. UTF-16 read_file ----

test("read_file decodes UTF-16 with a BOM, names the encoding and how to convert it (item 3)", async (t) => {
  const text = "\uFEFF/* 本地化 */\n\"title\" = \"标题\";\n\"needle_key\" = \"值\";\n";
  const le = Buffer.from(text, "utf16le");
  const { ws } = setup(t, { "Localizable.strings": le, "be.strings": Buffer.from(le).swap16() });
  for (const [file, order] of [["Localizable.strings", "UTF-16LE"], ["be.strings", "UTF-16BE"]] as const) {
    const read = await ws.run("read_file", { path: file });
    assert.equal(read.isError, undefined);
    assert.ok(read.text.startsWith(`[${order} text (byte-order mark ${order === "UTF-16LE" ? "FF FE" : "FE FF"}), decoded for display.`), read.text);
    assert.match(read.text, new RegExp(`iconv -f ${order} -t UTF-8`));
    assert.match(read.text, /\n {5}1\t\/\* 本地化 \*\/\n {5}2\t"title" = "标题";\n {5}3\t"needle_key" = "值";$/);
    assert.doesNotMatch(read.text, /Binary file|\uFEFF/);
    assert.match((await ws.run("grep", { pattern: "needle_key", path: file })).text, /:3:"needle_key" = "值";/);
    const edit = await ws.run("edit_file", { path: file, old_string: "值", new_string: "新值" });
    assert.match(edit.text, new RegExp(`UTF-16 files cannot be edited safely.*iconv -f ${order}`));
  }
});

// ---- 4. workspace folder moved ----

test("after the workspace folder is renamed, file tools refuse instead of recreating the old path (item 4)", async (t) => {
  const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-issue10-moved-")));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const project = path.join(parent, "project"), renamed = path.join(parent, "project-renamed");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "hello\n");
  const ws = new Workspace(project);
  t.after(() => ws.close());
  renameSync(project, renamed);
  const calls: Array<[Parameters<Workspace["run"]>[0], Record<string, unknown>]> = [
    ["write_file", { path: "new.txt", content: "lost" }], ["write_file", { path: "deep/new.txt", content: "lost" }],
    ["read_file", { path: "a.txt" }], ["edit_file", { path: "a.txt", old_string: "hello", new_string: "bye" }],
    ["notebook_edit", { path: "n.ipynb", edit_mode: "insert", new_source: "x" }],
    ["grep", { pattern: "hello" }], ["glob", { pattern: "*" }], ["bash", { command: "pwd" }],
  ];
  for (const [name, input] of calls) {
    const result = await ws.run(name, input);
    assert.equal(result.isError, true, name);
    assert.match(result.text, /^The workspace no longer exists \(工作区已不存在\): .*project was moved, renamed or deleted\. Nothing was read or written\./, name);
  }
  assert.equal(existsSync(project), false, "write_file must not recreate the old folder");
  assert.deepEqual(readdirSync(renamed), ["a.txt"]);
  assert.equal(readFileSync(path.join(renamed, "a.txt"), "utf8"), "hello\n");
  // A different folder created at the old path is not the project this session opened.
  mkdirSync(project);
  const replaced = await ws.run("write_file", { path: "new.txt", content: "lost" });
  assert.match(replaced.text, /工作区已不存在.*is now a different folder than the one this session opened/);
  assert.deepEqual(readdirSync(project), []);
});

// ---- 5. error wording ----

test("errors explain exact matching, use relative paths and point to the right tool (item 5)", async (t) => {
  const { root, ws } = setup(t, { "a.txt": "  indented\n", "sub/b.txt": "b\n" });
  const missingText = await ws.run("edit_file", { path: "a.txt", old_string: "indented\n  ", new_string: "x" });
  assert.equal(missingText.text, "old_string not found in a.txt. It must match the file exactly, including whitespace, indentation and line breaks (LF and CRLF count as the same). Read the file again with read_file and copy the text exactly.");
  const read = await ws.run("read_file", { path: "sub/missing.txt" });
  assert.equal(read.text, "File not found: sub/missing.txt. Check the path with glob or by listing its folder with read_file.");
  const absolute = await ws.run("read_file", { path: path.join(root, "nope", "x.txt") });
  assert.equal(absolute.text, "File not found: nope/x.txt. Check the path with glob or by listing its folder with read_file.");
  for (const name of ["edit_file", "notebook_edit"] as const) {
    const result = await ws.run(name, { path: name === "edit_file" ? "new.txt" : "new.ipynb", old_string: "a", new_string: "b", edit_mode: "insert", new_source: "x" });
    assert.equal(result.isError, true);
    assert.match(result.text, new RegExp(`^File not found: new\\.(txt|ipynb)\\. ${name} only changes an existing file; use write_file to create a new one\\.$`));
    assert.ok(!result.text.includes(root), "no local absolute path");
  }
});

test("other filesystem errors show cwd-relative paths", { skip: process.getuid?.() === 0 ? "root bypasses POSIX file permissions" : false }, async (t) => {
  const { root, ws } = setup(t, { "locked/secret.txt": "x\n" });
  chmodSync(path.join(root, "locked/secret.txt"), 0o000);
  const result = await ws.run("read_file", { path: "locked/secret.txt" });
  assert.equal(result.isError, true);
  assert.match(result.text, /^EACCES: permission denied, open 'locked\/secret\.txt'$/);
});

test("grep on one skipped file explains why and suggests bash grep, without a misleading No matches (item 5)", async (t) => {
  const { ws } = setup(t, { "big.log": "x".repeat(2 * 1024 * 1024 + 1), "blob.bin": Buffer.from([0x61, 0, 0x62]), "plain.txt": "nothing here\n" });
  const big = await ws.run("grep", { path: "big.log", pattern: "x" });
  assert.equal(big.isError, true);
  assert.equal(big.text, "[Not searched: \"big.log\" is over 2MB, grep's per-file limit. Use bash instead: grep -n -E '<pattern>' \"big.log\" (bash grep -E syntax differs slightly from JavaScript regular expressions).]");
  const blob = await ws.run("grep", { path: "blob.bin", pattern: "a" });
  assert.equal(blob.isError, true);
  assert.match(blob.text, /^\[Not searched: "blob\.bin" looks binary \(NUL in its first 8000 bytes\)\. To search it anyway, use bash: grep -a -n -E '<pattern>' "blob\.bin"/);
  for (const result of [big, blob]) assert.doesNotMatch(result.text, /No matches/);
  // An ordinary searched file with no match still says so.
  assert.equal((await ws.run("grep", { path: "plain.txt", pattern: "needle" })).text, "No matches");
});

// ---- 6. several edits in one call ----

test("edit_file applies several non-overlapping edits at once and preserves CRLF (item 6)", async (t) => {
  const { root, ws } = setup(t, { "m.txt": "alpha\r\nbeta\r\ngamma\r\ndelta\r\ndelta\r\n" });
  const result = await ws.run("edit_file", { path: "m.txt", edits: [
    { old_string: "gamma", new_string: "GAMMA\nextra" },
    { old_string: "alpha\nbeta", new_string: "ALPHA\r\nbeta" },
    { old_string: "delta", new_string: "D", replace_all: true },
  ] });
  assert.equal(result.isError, undefined, result.text);
  assert.equal(result.text, "Edited m.txt (3 edits, 4 replacements)");
  assert.equal(readFileSync(path.join(root, "m.txt"), "utf8"), "ALPHA\r\nbeta\r\nGAMMA\r\nextra\r\nD\r\nD\r\n");
});

test("edit_file with edits changes nothing unless every edit matches once and none overlap (item 6)", async (t) => {
  const original = "one two three two\n";
  const { root, ws } = setup(t, { "f.txt": original });
  const cases: Array<[unknown, RegExp]> = [
    [[{ old_string: "one", new_string: "1" }, { old_string: "four", new_string: "4" }], /^edits\[1\]\.old_string not found in f\.txt\. It must match the file exactly.*No edits were applied\.$/],
    [[{ old_string: "one", new_string: "1" }, { old_string: "two", new_string: "2" }], /^edits\[1\]\.old_string appears 2 times in f\.txt; add surrounding context.*No edits were applied\.$/],
    [[{ old_string: "one two", new_string: "x" }, { old_string: "two three", new_string: "y" }], /^edits\[0\] and edits\[1\] overlap in f\.txt;.*No edits were applied\.$/],
    [[{ old_string: "three", new_string: "3" }, { old_string: "three", new_string: "III" }], /^edits\[0\] and edits\[1\] overlap/],
    [[{ old_string: "one", new_string: "one" }], /^edits\[0\]\.old_string and its new_string are identical/],
    [[{ old_string: "", new_string: "x" }], /^edits\[0\]\.old_string must be a non-empty string/],
    [[], /^edits must be a non-empty array/],
    [Array.from({ length: MAX_EDITS_PER_CALL + 1 }, (_, i) => ({ old_string: `k${i}`, new_string: "v" })), /at most 100 are allowed/],
  ];
  for (const [edits, error] of cases) {
    const result = await ws.run("edit_file", { path: "f.txt", edits });
    assert.equal(result.isError, true, JSON.stringify(edits).slice(0, 100));
    assert.match(result.text, error);
    assert.equal(readFileSync(path.join(root, "f.txt"), "utf8"), original);
  }
  const mixed = await ws.run("edit_file", { path: "f.txt", old_string: "one", new_string: "1", edits: [{ old_string: "three", new_string: "3" }] });
  assert.match(mixed.text, /^Use either old_string\/new_string \(one replacement\) or edits \(several\), not both\./);
  // Adjacent matches are fine, replace_all works per edit, and the old single form is unchanged.
  assert.equal((await ws.run("edit_file", { path: "f.txt", edits: [{ old_string: "one ", new_string: "1 " }, { old_string: "two", new_string: "2", replace_all: true }] })).text,
    "Edited f.txt (2 edits, 3 replacements)");
  assert.equal(readFileSync(path.join(root, "f.txt"), "utf8"), "1 2 three 2\n");
  assert.equal((await ws.run("edit_file", { path: "f.txt", old_string: "three", new_string: "3" })).text, "Edited f.txt (1 replacement)");
});

test("every edit is matched against the original text, not the result of earlier edits", () => {
  const plan = planEdits("ab", { edits: [{ old_string: "a", new_string: "b" }, { old_string: "b", new_string: "c" }] }, "x");
  assert.deepEqual(plan, { ok: true, content: "bc", replacements: 2, edits: 2, ranges: [{ start: 0, end: 1, text: "b" }, { start: 1, end: 2, text: "c" }] });
  assert.deepEqual(planEdits("a\nb", { old_string: "a\r\nb", new_string: "c\r\nd" }, "x"), { ok: true, content: "c\nd", replacements: 1, edits: 1, ranges: [{ start: 0, end: 3, text: "c\nd" }] });
});

test("terminal approval text numbers several edits and stays short", () => {
  const edits = Array.from({ length: 12 }, (_, i) => ({ old_string: `old${i}`, new_string: `new${i}`, ...(i === 0 ? { replace_all: true } : {}) }));
  const text = describeEditRequest({ path: "src/a.ts", edits });
  assert.match(text, /^src\/a\.ts（12 处修改，全部匹配才写入）\n\[1\/12\]\n- old0\n\+ new0\n（全部替换）\n\[2\/12\]\n- old1\n\+ new1\n/);
  assert.match(text, /\[10\/12\]\n- old9\n\+ new9\n…另有 2 处修改未显示$/);
  assert.equal(describeEditRequest({ path: "a.ts", old_string: "x", new_string: "y" }), "a.ts\n- x\n+ y");
});
