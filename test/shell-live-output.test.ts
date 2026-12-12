import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand } from "../src/client/shell.js";
import { SHELL_LIVE_MAX_BYTES, SHELL_LIVE_MAX_LINES } from "../src/limits.js";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const node = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`;
async function setup(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-shell-live-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

test("live command snapshots arrive before completion and clean split escapes, redraws and Unicode", async (t) => {
  const root = await setup(t);
  const updates: string[] = [];
  let finished = false;
  const command = node(`
    process.stdout.write("start\\n\\x1b[3");
    setTimeout(() => process.stdout.write("1mold\\rnew\\x1b[0m\\n"), 150);
    const bytes = Buffer.from("中文😀\\n");
    setTimeout(() => process.stdout.write(bytes.subarray(0, 1)), 250);
    setTimeout(() => { process.stderr.write("stderr\\n"); process.stdout.write(bytes.subarray(1)); }, 350);
    setTimeout(() => process.stdout.write("done\\n"), 600);
  `);
  const running = runCommand(command, root, 5000, undefined, { onOutput: (text) => updates.push(text) }).finally(() => { finished = true; });
  for (let i = 0; i < 200 && !updates.some((text) => text.includes("new")); i++) await delay(5);
  assert.equal(finished, false, "streaming must not wait for the process to exit");
  assert.ok(updates.some((text) => text.includes("new")));
  const result = await running;
  assert.equal(result.isError, undefined);
  assert.match(updates.at(-1)!, /中文😀\ndone$/);
  assert.match(updates.at(-1)!, /stderr/);
  for (const text of updates) assert.doesNotMatch(text, /\x1b|\r|\uFFFD|\[3|old/);
  const count = updates.length;
  await delay(100);
  assert.equal(updates.length, count, "no stale throttled updates after completion");
});

test("live command snapshots retain recent bounded output even with very long Unicode lines", async (t) => {
  const root = await setup(t);
  const updates: string[] = [];
  const result = await runCommand(node('for(let i=0;i<500;i++)console.log("line-"+i);process.stdout.write("中😀".repeat(50000)+"TAIL\\n")'), root, 5000, undefined, { onOutput: (text) => updates.push(text) });
  assert.equal(result.isError, undefined);
  assert.match(updates.at(-1)!, /TAIL$/);
  assert.doesNotMatch(updates.at(-1)!, /line-0\n/);
  for (const text of updates) {
    assert.ok(text.split("\n").length <= SHELL_LIVE_MAX_LINES);
    assert.ok(Buffer.byteLength(text) <= SHELL_LIVE_MAX_BYTES);
    assert.doesNotMatch(text, /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  }
});

test("live output callbacks are throttled and display errors do not affect the command", async (t) => {
  const root = await setup(t);
  let calls = 0;
  const result = await runCommand(node('let i=0;const t=setInterval(()=>{console.log(i++);if(i===100)clearInterval(t)},2)'), root, 5000, undefined, {
    onOutput() { calls++; throw new Error("display unavailable"); },
  });
  assert.equal(result.isError, undefined);
  assert.match(result.text, /99\n\[exit 0\]$/);
  assert.ok(calls > 0 && calls < 20, `expected throttled output, got ${calls}`);
});
