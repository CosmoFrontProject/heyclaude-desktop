import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TranscriptStore } from "../src/main/transcript-store";
import type { SavedSession } from "../src/shared/types";

test("session rename preserves transcript, workspace and dates; deletion is confined and idempotent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-transcripts-"));
  const directory = path.join(root, "sessions");
  const store = new TranscriptStore(directory);
  const session: SavedSession = {
    meta: { id: "saved-session", title: "旧标题", workspace: "/project", model: "test", createdAt: 1, updatedAt: 2 },
    items: [{ kind: "user", id: "message", text: "原始消息" }],
    changes: [{ path: "a.txt", absolutePath: "/project/a.txt", diff: "+new" }],
    resume: { sessionId: "saved-session", secret: "test-only-secret", serverUrl: "ws://127.0.0.1:8789" },
  };
  try {
    store.save(session);
    store.rename("saved-session", "  新标题  ");
    assert.deepEqual(store.load("saved-session"), { ...session, meta: { ...session.meta, title: "新标题", titleByUser: true } }, "a user rename keeps Claude Code's titles from replacing it");
    assert.equal((await stat(path.join(directory, "saved-session.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal(JSON.stringify(store.list()).includes("test-only-secret"), false);
    assert.throws(() => store.rename("saved-session", " "), /1–120/);
    assert.throws(() => store.rename("saved-session", "x".repeat(121)), /1–120/);
    assert.throws(() => store.rename("missing-session", "新标题"), /找不到/);
    await writeFile(path.join(root, "outside.json"), "keep");
    assert.equal(store.load("../outside"), null);
    assert.throws(() => store.delete("../outside"), /编号无效/);
    assert.ok(await stat(path.join(root, "outside.json")));
    store.delete("saved-session");
    store.delete("saved-session");
    assert.deepEqual(store.list(), []);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("issue #19: the session list reads a 0600 index, not the conversations, and rebuilds it when it is damaged", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-transcripts-"));
  const directory = path.join(root, "sessions");
  const realRead = fs.readFileSync;
  let reads = 0;
  // Count reads of conversation files only (the index is one small file).
  (fs as any).readFileSync = (file: any, ...rest: any[]) => {
    if (typeof file === "string" && file.startsWith(directory) && /[\\/][\w-]{8,64}\.json$/.test(file)) reads++;
    return (realRead as any)(file, ...rest);
  };
  const session = (n: number): SavedSession => ({
    meta: { id: `session-${String(n).padStart(4, "0")}`, title: `会话 ${n}`, workspace: "/project", model: "test", createdAt: n, updatedAt: 1000 + n },
    items: Array.from({ length: 50 }, (_, i) => ({ kind: "user" as const, id: `m${i}`, text: `正文-${n}-${i} `.repeat(40) })),
    resume: { sessionId: `remote-${n}`, secret: "test-only-secret", serverUrl: "ws://127.0.0.1:8789" },
  });
  try {
    const store = new TranscriptStore(directory, { indexDelayMs: 0 });
    for (let n = 0; n < 30; n++) store.save(session(n));
    reads = 0;
    const first = store.list();
    store.list();
    assert.equal(reads, 0, "a store that saved the sessions lists them without reading any of them");
    assert.equal(first.length, 30);
    assert.equal(first[0].id, "session-0029", "most recently used first");
    await new Promise((r) => setTimeout(r, 20));
    const index = path.join(directory, "index.json");
    assert.equal((await stat(index)).mode & 0o777, 0o600);
    const text = await readFile(index, "utf8");
    assert.doesNotMatch(text, /test-only-secret|正文-/, "the index holds metadata only");

    // A restart lists from the index alone.
    reads = 0;
    const restarted = new TranscriptStore(directory, { indexDelayMs: 0 });
    assert.deepEqual(restarted.list(), first);
    assert.equal(reads, 0, "after a restart the list comes from the index");

    // A file written behind the index's back (an older version, another copy) is read again, and only that one.
    const changed = session(3);
    changed.meta.title = "外部改过";
    await writeFile(path.join(directory, "session-0003.json"), JSON.stringify(changed), { mode: 0o600 });
    reads = 0;
    assert.equal(restarted.list().find((m) => m.id === "session-0003")?.title, "外部改过");
    assert.equal(reads, 1);

    // A damaged index is rebuilt from the session files, without a warning about lost state.
    // Write the re-read entry now: a pending 0 ms index write could otherwise land after the damage and undo it.
    restarted.flushIndex();
    await writeFile(index, "{not json", { mode: 0o600 });
    reads = 0;
    const rebuilt = new TranscriptStore(directory, { indexDelayMs: 0 });
    assert.equal(rebuilt.list().length, 30);
    assert.equal(reads, 30);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(JSON.parse(await readFile(index, "utf8")).version, 2);
    assert.equal(readdirSync(directory).some((name) => name.includes("corrupt")), false);
    reads = 0;
    assert.equal(new TranscriptStore(directory).list().length, 30);
    assert.equal(reads, 0);

    rebuilt.rename("session-0005", "新名字");
    rebuilt.delete("session-0006");
    assert.equal(rebuilt.list().find((m) => m.id === "session-0005")?.title, "新名字");
    assert.equal(rebuilt.list().some((m) => m.id === "session-0006"), false);
    rebuilt.flushIndex();
    const after = new TranscriptStore(directory).list();
    assert.equal(after.length, 29);
    assert.equal(after.find((m) => m.id === "session-0005")?.title, "新名字");
  } finally {
    (fs as any).readFileSync = realRead;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
