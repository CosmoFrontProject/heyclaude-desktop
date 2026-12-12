// Issue #11: background output and monitor input are bounded. The limits are passed in small, so these scenarios
// (hundreds of MB in the report) run with a few MB and no real large files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync, ftruncateSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BackgroundManager, type BackgroundEvent, type BackgroundOptions } from "../src/client/background.js";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const node = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`;

function setup(t: { after(fn: () => void | Promise<void>): void }, options: BackgroundOptions = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), "hc-bglimits-"));
  const root = path.join(base, "root"), tmpDir = path.join(base, "tmp");
  mkdirSync(root); mkdirSync(tmpDir);
  const events: BackgroundEvent[] = [];
  const mgr = new BackgroundManager(root, (e) => events.push(e), () => {}, { tmpDir, ...options });
  t.after(async () => { await mgr.dispose(); rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { base, root, tmpDir, events, mgr };
}

async function until(check: () => boolean, timeout = 10_000) {
  const end = Date.now() + timeout;
  while (!check()) { assert.ok(Date.now() < end, "condition was reached before the deadline"); await delay(20); }
}

function budget(text: string) {
  assert.ok(text.length <= 45_000);
  assert.ok(Buffer.byteLength(text) <= 50 * 1024);
}

const SMALL = { headBytes: 4096, tailBytes: 64 * 1024, readBytes: 16 * 1024, highWater: 4096 };

test("a background command's output file keeps its head and tail, and the exit event still arrives", async (t) => {
  const { events, mgr } = setup(t, SMALL);
  const count = 300_000;
  let total = 0;
  for (let i = 1; i <= count; i++) total += String(i).length + 1;
  const task = mgr.startBash(`seq 1 ${count}`);
  await until(() => events.some((e) => e.kind === "task_exit"));
  const exit = events.find((e) => e.kind === "task_exit")!;
  assert.equal(exit.kind === "task_exit" && exit.code, 0);
  // The last 20 lines, in order: nothing lost or reordered while the pipes were paused for the file.
  assert.equal(exit.kind === "task_exit" && exit.tail, Array.from({ length: 20 }, (_, i) => String(count - 19 + i)).join("\n"));

  const file = readFileSync(task.outputFile, "utf8");
  assert.ok(statSync(task.outputFile).size <= SMALL.headBytes + 300 + 2 * SMALL.tailBytes, "the file stays within its cap");
  assert.ok(file.startsWith("1\n2\n3\n"), "the head is kept");
  const marker = file.match(/\n\[heyClaude: (\d+) bytes of output omitted here\.[^\n]*\]\n/);
  assert.ok(marker, "the file says where and how much was dropped");
  const omitted = Number(marker[1]);
  assert.equal(omitted, total - (Buffer.byteLength(file) - Buffer.byteLength(marker[0])), "kept + omitted = everything written");

  const output = await mgr.output(task.id);
  budget(output);
  assert.match(output, new RegExp(`The output file is capped: ${omitted} bytes from the middle`));
  assert.match(output, /^\[Earlier output truncated: \d+ UTF-8 bytes omitted\./, "only the end was read");
  assert.match(output, new RegExp(`\n${count}\n$`));
  const tail = await mgr.output(task.id, 3);
  assert.match(tail, new RegExp(`\n${count - 2}\n${count - 1}\n${count}$`));
  assert.doesNotMatch(tail, /Earlier output truncated/);
});

test("the cut keeps UTF-8 characters whole at the head and the tail", async (t) => {
  const { events, mgr } = setup(t, { headBytes: 4097, tailBytes: 20_001, readBytes: 8191, highWater: 1000 });
  const task = mgr.startBash(node('for (let i = 0; i < 4000; i++) process.stdout.write("中文😀" + i + "\\n")'));
  await until(() => events.some((e) => e.kind === "task_exit"));
  const file = readFileSync(task.outputFile, "utf8");
  assert.match(file, /bytes of output omitted here/);
  assert.doesNotMatch(file, /�/);
  const output = await mgr.output(task.id);
  assert.doesNotMatch(output, /�/);
  assert.match(output, /中文😀3999\n$/);
});

test("task_output reads the end of a file larger than 2 GiB instead of reporting no output", async (t) => {
  const { events, mgr } = setup(t);
  const task = mgr.startBash("echo start");
  await until(() => events.some((e) => e.kind === "task_exit"));
  // Sparse: no real 2.5 GiB written. fs.readFile of the whole file used to fail and read as "(no output yet)".
  const fd = openSync(task.outputFile, "r+");
  try { ftruncateSync(fd, 2.5 * 1024 ** 3); writeSync(fd, "\nLAST_LINE\n", 2.5 * 1024 ** 3); } finally { closeSync(fd); }
  const output = await mgr.output(task.id);
  budget(output);
  assert.doesNotMatch(output, /no output yet/);
  assert.match(output, /LAST_LINE\n$/);
  assert.match(await mgr.output(task.id, 1), /\nLAST_LINE$/);
});

test("an unreadable output file is an error, not '(no output yet)'", async (t) => {
  const { events, mgr } = setup(t);
  const task = mgr.startBash("echo start");
  await until(() => events.some((e) => e.kind === "task_exit"));
  rmSync(task.outputFile);
  mkdirSync(task.outputFile);
  await assert.rejects(mgr.output(task.id), /EISDIR|illegal operation on a directory/);
});

test("a monitor cuts a line that never ends instead of buffering it", async (t) => {
  const { events, mgr } = setup(t);
  // 300 KB without a newline, in many chunks, then a normal line.
  mgr.startMonitor(node('let n=0;const w=()=>{if(n++<30){process.stdout.write("a".repeat(10000));setImmediate(w)}else process.stdout.write("\\nnext\\n")};w()'), "long line");
  await until(() => events.some((e) => e.kind === "monitor_end"));
  const lines = events.flatMap((e) => e.kind === "monitor_lines" ? e.lines : []);
  assert.deepEqual(lines, ["a".repeat(2000) + "…", "next"]);
  assert.equal((events.at(-1) as any).reason, "exit");
});

test("a monitor writing bytes without newlines is stopped as a flood, with no events after its end", async (t) => {
  const { events, mgr } = setup(t, { floodBytes: 200_000 });
  const started = Date.now();
  mgr.startMonitor("head -c 3000000 /dev/zero | tr '\\0' a; sleep 20", "no newlines");
  await until(() => events.some((e) => e.kind === "monitor_end"));
  assert.ok(Date.now() - started < 8000, "stopped long before the command would have ended");
  const end = events.findIndex((e) => e.kind === "monitor_end");
  assert.equal((events[end] as any).reason, "flood");
  await delay(400);
  assert.equal(events.length, end + 1, "nothing is reported after monitor_end");
});

test("dispose stops tasks, removes the session's output directory and refuses new tasks", async (t) => {
  const { events, mgr } = setup(t);
  const done = mgr.startBash("echo kept-until-close");
  await until(() => events.some((e) => e.kind === "task_exit"));
  mgr.startBash("sleep 30");
  const dir = mgr.outputDir;
  assert.ok(path.basename(dir).startsWith("heyclaude-tasks-"));
  assert.ok(existsSync(path.join(dir, `${done.id}.output`)));
  await mgr.dispose();
  assert.equal(existsSync(dir), false);
  assert.equal(mgr.running(), 0);
  assert.throws(() => mgr.startBash("echo late"), /session has ended/);
  assert.match(await mgr.output(done.id), /output file was removed when the session ended/);
});

test("dispose leaves a directory that is no longer the one it made", async (t) => {
  for (const replace of ["symlink", "new directory"] as const) {
    const { base, mgr } = setup(t);
    const dir = mgr.outputDir, elsewhere = path.join(base, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, "keep.txt"), "keep");
    // The replacement is made while the original still exists, so it cannot reuse the original's inode.
    const replacement = path.join(base, "replacement");
    mkdirSync(replacement);
    writeFileSync(path.join(replacement, "keep.txt"), "keep");
    rmSync(dir, { recursive: true });
    if (replace === "symlink") symlinkSync(elsewhere, dir);
    else renameSync(replacement, dir);
    await mgr.dispose();
    assert.ok(existsSync(path.join(dir, "keep.txt")), `${replace}: left alone`);
    assert.equal(readFileSync(path.join(elsewhere, "keep.txt"), "utf8"), "keep", `${replace}: its target is untouched`);
    rmSync(dir, { recursive: true, force: true });
  }
});
