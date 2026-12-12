import { test } from "node:test";
import assert from "node:assert/strict";
import { PeerInbox } from "../src/main/peer-inbox";
import { bypassTier, type HeldPeerItem } from "../src/shared/peer-messages";
import { PeerDirectory, peerEvent, peerText, peerTitle, type PeerSession } from "../src/main/session-peers";
import type { SessionMeta } from "../src/shared/types";

function directory() {
  let now = 0, quitting = false, fail = false;
  const live: PeerSession[] = [], records: SessionMeta[] = [];
  const events: string[] = [];
  const held: HeldPeerItem[] = [];
  function add(id: string, owner = "one"): PeerSession {
    const meta = { id, localId: id + "-local", title: id, connectionId: owner, workspace: "/root", model: "model", createdAt: 0, updatedAt: now };
    const inbox = new PeerInbox();
    const s: PeerSession = { meta, holdPeer: (from, body) => held.push(inbox.hold(from, body)), workspaceRoot: "/root", cwd: "/root/worktree", peerMode: "ask", peerStartOptions: { mode: "ask", model: "model", effort: null },
      status: "ready", needsInput: false, peerWaiting: false, hasPendingWork: false, receivePeer: text => events.push(text),
      close: async () => { s.status = "closed"; peers.closed(s); } };
    live.push(s); records.push(meta); return s;
  }
  const peers = new PeerDirectory({ live: () => live, records: () => records, quitting: () => quitting,
    open: async (owner, workspace, options) => {
      assert.equal(workspace, "/root");
      assert.deepEqual(options, { mode: "ask", model: "model", effort: null });
      if (fail) throw new Error("服务器内存不足");
      return add("child-" + live.length, owner);
    } }, () => now);
  return { peers, add, events, held, live, tick: (ms: number) => now += ms, quit: () => quitting = true, failure: (value: boolean) => fail = value };
}
const signal = new AbortController().signal;
test("peer text preserves the body, bounds length and cleans the title on all three event types", () => {
  const title = 'quoted"\n\u202ehere\x01' + "甲".repeat(100);
  assert.equal([...peerTitle(title)].length, 80);
  for (const kind of ["message", "start", "end"] as const) {
    const text = peerEvent(kind, { title, id: "abc" }, "  first\nsecond ");
    assert.ok(!/[\x01\u202e]/.test(text));
    assert.ok(text.split("\n")[0].includes("abc"));
    if (kind !== "end") assert.ok(text.endsWith("\n\n  first\nsecond ") && text.includes("no approval") && text.includes("send_to_session"));
  }
  assert.equal(peerText("a".repeat(8000)).length, 8000);
  for (const bad of ["x".repeat(8001), null, " \n"]) assert.throws(() => peerText(bad));
});

test("peer list is scoped, bounded, sorted and metadata only; send limits are per sender and expire", () => {
  const d = directory(), a = d.add("a"), b = d.add("b");
  for (let i = 0; i < 32; i++) { d.tick(1); d.add("older-" + i); }
  d.tick(1); b.meta.updatedAt = 35;
  d.add("foreign", "two"); d.add("task").meta.taskId = "unattended";
  const list = () => JSON.parse(String(d.peers.prepare(a, "list_sessions", {}).execute(signal)));
  const rows = list();
  assert.equal(rows.length, 30);
  assert.ok(rows.every((m: { id: string }) => !["a-local", "foreign-local", "task-local"].includes(m.id)));
  assert.deepEqual(Object.keys(rows[0]).sort(), ["connected", "id", "startedByMe", "status", "title", "updatedAt", "workspace"].sort());
  const send = (from: PeerSession, id: string) => d.peers.prepare(from, "send_to_session", { session_id: id, message: "fixture" });
  const first = send(a, rows[0].id);
  assert.ok(first.hardReason);
  first.execute(signal);
  assert.equal(send(b, a.meta.id).hardReason, undefined);
  for (let i = 1; i < 10; i++) send(a, b.meta.id).execute(signal);
  assert.throws(() => send(a, b.meta.id), /10/);
  send(b, a.meta.id).execute(signal);
  d.tick(60_000); send(a, b.meta.id).execute(signal);
  b.hasPendingWork = true; assert.ok(d.peers.hasActivePeer(a));
  d.peers.closed(b);
  assert.ok(!d.peers.hasActivePeer(a) && !list()[0].connected);
  assert.ok(d.events.at(-1)?.includes("has ended"));
  assert.ok(send(a, b.meta.id).hardReason);
  // An idle session closing (idle disconnect) unlinks without waking its peer.
  b.hasPendingWork = false; send(a, b.meta.id).execute(signal);
  const before = d.events.length;
  d.peers.closed(b, true);
  assert.equal(d.events.length, before);
  assert.ok(!list()[0].connected && send(a, b.meta.id).hardReason);
  assert.throws(() => send(a, "foreign"), /找不到/);
  assert.throws(() => send(a, "task"), /无人值守/);
});

test("peer starts reserve capacity during handshakes, release failed slots and forget grants on close", async () => {
  const d = directory(), a = d.add("source");
  const start = () => d.peers.prepare(a, "start_session", { prompt: "Title\nassignment" }).execute(signal);
  d.failure(true); await assert.rejects(async () => start(), /服务器内存不足/);
  d.failure(false);
  const opening = Array.from({ length: 4 }, start);
  assert.throws(start, /4/);
  await Promise.all(opening);
  assert.throws(start, /4/);
  const rows = JSON.parse(String(d.peers.prepare(a, "list_sessions", {}).execute(signal)));
  assert.ok(rows.length === 4 && rows.every((m: { startedByMe: boolean; connected: boolean }) => m.startedByMe && m.connected));
  const child = d.live[1];
  assert.equal(d.peers.prepare(child, "send_to_session", { session_id: a.meta.id, message: "report" }).hardReason, undefined);
  await child.close(); await start();
  d.quit(); const before = d.events.length; await a.close();
  assert.equal(d.events.length, before);
});

test("an interrupted start closes the newly opened session without delivering an assignment or creating a link", async () => {
  const d = directory(), a = d.add("source");
  const stop = new AbortController();
  const pending = d.peers.prepare(a, "start_session", { prompt: "fixture" }).execute(stop.signal);
  stop.abort();
  await assert.rejects(Promise.resolve(pending));
  assert.equal(d.live[1].status, "closed");
  assert.equal(d.events.length, 0);
  assert.ok(!d.peers.hasActivePeer(a));
});

test("delivery samples both permission classes at execution, including the plan return mode", () => {
  const d = directory(), a = d.add("A"), b = d.add("B");
  for (const mode of ["ask", "acceptEdits", "auto", "bypass", "plan"] as const) {
    assert.equal(bypassTier(mode, "ask"), mode === "bypass");
    assert.equal(bypassTier(mode, "bypass"), mode === "bypass" || mode === "plan");
  }
  const send = () => d.peers.prepare(a, "send_to_session", { session_id: b.meta.id, message: "fixture" });
  const first = send();
  b.peerMode = "plan"; b.meta.modeChoice = { mode: "plan", afterPlan: "bypass" };
  first.execute(signal);
  assert.equal(d.held.length, 1); assert.equal(d.events.length, 0);
  a.peerMode = "plan"; a.meta.modeChoice = { mode: "plan", afterPlan: "bypass" };
  send().execute(signal);
  assert.equal(d.events.length, 1);
  // Same class (both Bypass) goes straight through; there is no setting that holds it.
  assert.ok(d.held.length === 1);
  const inbox = new PeerInbox(), from = d.held[0].from;
  const waiting = Array.from({ length: 20 }, () => inbox.hold(from, "fixture"));
  assert.throws(() => inbox.hold(from, "fixture"), /20/);
  const released = inbox.decide(waiting[6].id, "release", text => assert.ok(text === peerEvent("message", from, "fixture")));
  assert.equal(released.held, "released");
  assert.throws(() => inbox.decide(released.id, "release", () => assert.fail()), /已处理/);
  inbox.hold(from, "fixture");
  d.peers.declined(b, a.meta.localId!);
  assert.ok(d.events.at(-1) === peerEvent("declined", { id: b.meta.localId!, title: b.meta.title }));
  // The cap is shared across senders. A full inbox neither links a stranger nor consumes their rate limit.
  let sender = a;
  for (let i = 1; i < 20; i++) {
    if (i === 1 || i === 11) sender = d.add("sender-" + i);
    d.peers.prepare(sender, "send_to_session", { session_id: b.meta.id, message: "fixture" }).execute(signal);
  }
  const stranger = d.add("stranger");
  const full = () => d.peers.prepare(stranger, "send_to_session", { session_id: b.meta.id, message: "fixture" });
  for (let i = 0; i < 11; i++) assert.throws(() => full().execute(signal), /20/);
  assert.ok(full().hardReason);
  assert.equal(d.held.length as number, 20);
  const before = d.events.length;
  d.peers.closed(a, true); d.peers.declined(b, a.meta.localId!);
  assert.equal(d.events.length, before);
});
