import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttachedDeadline, ReplayLog, TranscriptStore } from "../src/server/session-state.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("replay evicts text first, detects every gap and keeps protected requests and turn ends", () => {
  const log = new ReplayLog(3, 2048);
  log.append({ type: "tool_call", id: "a", name: "read_file", input: {}, seq: 1 });
  log.append({ type: "text_delta", text: "first", seq: 2 });
  log.append({ type: "turn_end", subtype: "success", seq: 3 });
  log.append({ type: "text_delta", text: "second", seq: 4 });
  assert.equal(log.after(0), undefined);
  assert.equal(log.after(1), undefined);
  assert.deepEqual(log.after(2)?.map((message) => message.seq), [3, 4]);
  log.append({ type: "permission_request", id: "p", toolUseId: "b", tool: "Bash", input: {}, seq: 5 });
  assert.deepEqual(log.after(4)?.map((message) => message.seq), [5]);
  assert.throws(() => log.append({ type: "turn_end", subtype: "success", seq: 6 }), /protected/);
});

test("forward deadlines pause while detached and resume with only the remaining attached time", async () => {
  let expired = false;
  const deadline = new AttachedDeadline(500, () => { expired = true; });
  deadline.resume();
  await wait(25);
  deadline.pause();
  await wait(550);
  assert.equal(expired, false);
  deadline.resume();
  await wait(550);
  assert.equal(expired, true);
  deadline.cancel();
});

test("native transcript metadata binds a hashed secret and retention never removes live sessions", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heyclaude-retention-"));
  try {
    const store = new TranscriptStore(root, 60_000);
    const { record, secret } = store.create({ root: "/workspace", platform: "darwin", shell: "/bin/zsh" });
    const dir = store.directory(record.sessionId);
    assert.equal(statSync(root).mode & 0o777, 0o700);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, "work")).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, "state.json")).mode & 0o777, 0o600);
    assert.ok(!readFileSync(path.join(dir, "state.json"), "utf8").includes(secret));
    assert.equal(store.authenticate(record.sessionId, "wrong"), undefined);
    assert.equal(store.authenticate("../../escape", secret), undefined);
    assert.ok(store.authenticate(record.sessionId, secret));
    assert.equal(store.available(record), false);
    const project = path.join(dir, ".claude", "projects", "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, `${record.sessionId}.jsonl`), "{}\n");
    assert.equal(store.available(record), true);
    record.usedAt = Date.now() - 120_000;
    store.save(record);
    store.prune(new Set([record.sessionId]));
    assert.ok(store.authenticate(record.sessionId, secret));
    store.prune(new Set());
    assert.equal(store.authenticate(record.sessionId, secret), undefined);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("kept transcripts are never deleted unless a keep period is configured", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-keep-"));
  try {
    const store = new TranscriptStore(root);
    const { record, secret } = store.create({ root: "/tmp", platform: "darwin", shell: "/bin/zsh" });
    const project = path.join(store.directory(record.sessionId), ".claude", "projects", "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, `${record.sessionId}.jsonl`), "{}\n");
    // A record written by an older server with a 7-day expiry that has long passed.
    Object.assign(record, { createdAt: 0, usedAt: 0, expiresAt: 1 });
    store.save(record);
    store.prune(new Set());
    assert.ok(store.authenticate(record.sessionId, secret));
    assert.equal(store.available(record), true);
    assert.equal(store.expiresAt(record), undefined);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("sequence numbers are reserved in blocks: one state write per block, and a reload continues above every number sent", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-seq-"));
  try {
    const store = new TranscriptStore(root, undefined, 10);
    const { record, secret } = store.create({ root: "/tmp", platform: "darwin", shell: "/bin/zsh" });
    const file = path.join(store.directory(record.sessionId), "state.json");
    const stored = () => JSON.parse(readFileSync(file, "utf8")) as { seq: number; seqReserved?: number };
    const writesAfterCreate = store.writes;
    const sent = Array.from({ length: 25 }, () => store.nextSeq(record));
    assert.deepEqual(sent, Array.from({ length: 25 }, (_, i) => i + 1));
    // Created with 1-10 reserved, then 11-20 and 21-30: two more writes for 25 messages.
    assert.equal(store.writes - writesAfterCreate, 2);
    assert.equal(stored().seq, 30, "the file holds the reserved bound, which older servers also read as seq");
    assert.equal(stored().seqReserved, undefined, "the reservation itself is not a stored field");
    // A crash here loses nothing: the reloaded record continues above the bound.
    const reloaded = store.authenticate(record.sessionId, secret)!;
    assert.equal(reloaded.seq, 30);
    const writesBeforeReload = store.writes;
    assert.equal(store.nextSeq(reloaded), 31);
    assert.equal(store.writes - writesBeforeReload, 1, "the first number after a reload reserves a new block");
    assert.equal(stored().seq, 40);
    // A record written by an older server (seq = last number sent, no reservation) continues above its seq.
    writeFileSync(file, JSON.stringify({ ...stored(), seq: 7 }));
    const legacy = store.authenticate(record.sessionId, secret)!;
    assert.equal(store.nextSeq(legacy), 8);
    assert.equal(stored().seq, 17);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("issue #66: a failed block reservation leaves the record's bound unchanged, so no number goes above the file", { skip: process.getuid?.() === 0 ? "root ignores permissions" : false }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-seq-fail-"));
  try {
    const store = new TranscriptStore(root, undefined, 3);
    const { record, secret } = store.create({ root: "/tmp", platform: "darwin", shell: "/bin/zsh" });
    const dir = store.directory(record.sessionId);
    const stored = () => (JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")) as { seq: number }).seq;
    assert.deepEqual([1, 2, 3].map(() => store.nextSeq(record)), [1, 2, 3]);
    chmodSync(dir, 0o500); // the state file's temporary sibling cannot be created
    const before = { ...record };
    assert.throws(() => store.nextSeq(record), /EACCES|EPERM/);
    assert.equal(record.seq, 3);
    assert.equal(record.seqReserved, before.seqReserved, "the block that was not written is not counted as reserved");
    assert.equal(record.usedAt, before.usedAt);
    assert.throws(() => store.nextSeq(record), "the next number still needs a write first");
    chmodSync(dir, 0o700);
    assert.equal(store.nextSeq(record), 4);
    assert.ok(stored() >= 4, "the file's bound covers every number handed out");
    assert.equal(store.authenticate(record.sessionId, secret)!.seq, stored());
  } finally {
    try { chmodSync(root, 0o700); } catch { /* removed */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("issue #72 D: a temporary state file a crash left in a session folder is removed at startup; nothing else is", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-stale-tmp-"));
  try {
    const first = new TranscriptStore(root);
    const { record } = first.create({ root: "/w", platform: "linux", shell: "bash", home: "/h" } as never);
    const dir = first.directory(record.sessionId);
    const stale = path.join(dir, "state.json.4242.0f0e0d0c-0b0a-4908-8706-050403020100.tmp");
    const fresh = path.join(dir, "state.json.4243.1f0e0d0c-0b0a-4908-8706-050403020100.tmp");
    const other = path.join(dir, "notes.json.4242.0f0e0d0c-0b0a-4908-8706-050403020100.tmp");
    for (const file of [stale, fresh, other]) writeFileSync(file, "{}", { mode: 0o600 });
    const old = new Date(Date.now() - 3600_000);
    utimesSync(stale, old, old); utimesSync(other, old, old);
    new TranscriptStore(root);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(fresh), true, "a write that may still be in progress is left alone");
    assert.equal(existsSync(other), true);
    assert.equal(existsSync(path.join(dir, "state.json")), true, "the record itself stays");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("issue #72: a reattach cursor releases what the client already has, except requests still waiting", () => {
  const log = new ReplayLog(4, 1024 * 1024);
  log.append({ type: "tool_call", id: "waiting", name: "read_file", input: {}, seq: 1 });
  log.append({ type: "text_delta", text: "a", seq: 2 });
  log.append({ type: "tool_call", id: "answered", name: "read_file", input: {}, seq: 3 });
  log.append({ type: "turn_end", subtype: "success", seq: 4 });
  log.acknowledge(4, (message) => message.type === "tool_call" && message.id === "waiting");
  // Room again: four more messages fit without evicting anything a later reattach at 4 needs.
  for (let seq = 5; seq <= 7; seq++) log.append({ type: "text_delta", text: String(seq), seq });
  assert.deepEqual(log.after(4)?.map((message) => message.seq), [5, 6, 7]);
  assert.equal(log.after(3), undefined, "an older cursor is a gap now");
  // The waiting request is still kept: with it, three more protected messages fill the log and a fourth does not fit.
  for (let seq = 8; seq <= 10; seq++) log.append({ type: "turn_end", subtype: "success", seq });
  assert.throws(() => log.append({ type: "turn_end", subtype: "success", seq: 11 }), /protected/);
});
