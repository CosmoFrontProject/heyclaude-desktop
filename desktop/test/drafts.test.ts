// Issue #20: per-session composer drafts, kept in one owner-only file on this computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DRAFT_MAX_CHARS, DRAFT_MAX_SESSIONS, DraftStore } from "../src/main/drafts";

async function folder() { return mkdtemp(path.join(os.tmpdir(), "heyclaude-drafts-")); }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("drafts are written once per burst of typing, owner-only, and read back after a restart", async () => {
  const dir = await folder();
  try {
    const file = path.join(dir, "drafts.json");
    const store = new DraftStore({ file, delayMs: 30 });
    store.set("session-a", "第一");
    store.set("session-a", "第一句");
    store.set("session-b", "另一个会话");
    assert.equal(store.get("session-a"), "第一句");
    await assert.rejects(stat(file), /ENOENT/, "nothing is written before the delay");
    await wait(80);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    const again = new DraftStore({ file });
    assert.equal(again.get("session-a"), "第一句");
    assert.equal(again.get("session-b"), "另一个会话");
    assert.equal(again.get("missing"), "");
    // No temporary files are left beside it (atomic replace).
    assert.deepEqual((await readdir(dir)).sort(), ["drafts.json"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sending (an empty draft), deleting and flushing; a new session's draft follows its server ID", async () => {
  const writes: string[] = [];
  const dir = await folder();
  try {
    const store = new DraftStore({ file: path.join(dir, "drafts.json"), delayMs: 10_000, write: (_file, data) => { writes.push(data); } });
    store.set("local-1", "还没连上时输入的");
    store.rename("local-1", "server-1");
    assert.equal(store.get("local-1"), "");
    assert.equal(store.get("server-1"), "还没连上时输入的");
    store.flush();
    assert.equal(writes.length, 1, "flush writes at once (window hidden or closed, quitting)");
    store.flush();
    assert.equal(writes.length, 1, "nothing changed, nothing written");
    store.set("server-1", "   ");
    assert.equal(store.get("server-1"), "", "a blank box removes the draft");
    store.set("other", "保留");
    store.delete("other");
    store.flush();
    assert.deepEqual(JSON.parse(writes.at(-1)!), { drafts: {} });
    store.set("", "ignored"); store.set("x", 42 as unknown as string);
    store.flush();
    assert.equal(writes.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("draft size and count are capped; a failed write keeps the drafts and tries again", async () => {
  const dir = await folder();
  try {
    let fail = true;
    const writes: string[] = [];
    const store = new DraftStore({ file: path.join(dir, "drafts.json"), delayMs: 10_000, write: (_f, data) => { if (fail) throw new Error("ENOSPC"); writes.push(data); } });
    store.set("big", "字".repeat(DRAFT_MAX_CHARS + 50));
    assert.equal(store.get("big").length, DRAFT_MAX_CHARS);
    for (let i = 0; i < DRAFT_MAX_SESSIONS + 5; i++) store.set(`s${i}`, `草稿 ${i}`);
    assert.equal(store.get("s0"), "", "the oldest are dropped");
    assert.equal(store.get(`s${DRAFT_MAX_SESSIONS + 4}`), `草稿 ${DRAFT_MAX_SESSIONS + 4}`);
    store.flush();
    assert.equal(writes.length, 0);
    fail = false;
    store.flush();
    assert.equal(writes.length, 1, "retried after the failure");
    assert.equal(Object.keys(JSON.parse(writes[0]).drafts).length, DRAFT_MAX_SESSIONS);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an unreadable drafts file is set aside, not overwritten silently", async () => {
  const dir = await folder();
  try {
    const file = path.join(dir, "drafts.json");
    await writeFile(file, "{ not json", { mode: 0o600 });
    const store = new DraftStore({ file, delayMs: 10 });
    assert.equal(store.get("any"), "");
    const names = await readdir(dir);
    assert.ok(names.some((n) => n.startsWith("drafts.json.corrupt-")), names.join(","));
    store.set("a", "新草稿");
    store.flush();
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).drafts.a.text, "新草稿");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("issue #83: a draft keeps its images in an owner-only file; sending or removing them deletes it; the oldest sets go first", async () => {
  const dir = await folder();
  try {
    const file = path.join(dir, "drafts.json");
    const store = new DraftStore({ file, delayMs: 10_000 });
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    store.setImages("start", [png]);
    assert.equal(store.get("start"), "", "images alone make a draft");
    store.set("start", "看这张图");
    store.flush();
    const images = path.join(dir, "draft-images");
    const [name] = await readdir(images);
    assert.equal((await stat(path.join(images, name))).mode & 0o777, 0o600);
    const again = new DraftStore({ file });
    assert.equal(again.get("start"), "看这张图");
    assert.deepEqual(again.getImages("start").map(b => [...b]), [[...png]]);
    // Clearing the text keeps the images; removing them then removes the draft and the file.
    again.set("start", "");
    assert.equal(again.getImages("start").length, 1);
    again.setImages("start", []);
    again.flush();
    assert.deepEqual(await readdir(images), []);
    assert.equal(new DraftStore({ file }).getImages("start").length, 0);
    // A new session's draft moves to its server ID with its images.
    again.setImages("local-1", [png]);
    again.rename("local-1", "server-1");
    assert.equal(again.getImages("server-1").length, 1);
    assert.throws(() => again.setImages("x", [png, png, png, png, png]), /上限/);
    // Only the latest sets of images are kept.
    for (let i = 0; i < 25; i++) again.setImages(`s-${i}`, [png]);
    assert.equal(again.getImages("server-1").length, 0);
    assert.equal(again.getImages("s-24").length, 1);
    assert.equal((await readdir(images)).length, 20);
    // A file the list never recorded is removed on the next start.
    await writeFile(path.join(images, "0".repeat(32) + ".json"), "{}");
    again.flush();
    new DraftStore({ file });
    assert.equal((await readdir(images)).length, 20);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
