import assert from "node:assert/strict";
import { test } from "node:test";
import { IDLE_DISCONNECT_MS, idleSessionsToDisconnect, type IdleCandidate } from "../src/main/idle-sessions";

interface Fake extends IdleCandidate { name: string; at?: number }
const fake = (name: string, at: number | undefined, over: Partial<IdleCandidate> = {}): Fake =>
  ({ name, at, status: "ready", needsInput: false, hasPendingWork: false, ...over });
const names = (list: Fake[]) => list.map(s => s.name).sort();
const now = 10 * 60 * 60_000;
const old = now - IDLE_DISCONNECT_MS;

test("idle sessions: fixed at 5 minutes", () => {
  assert.equal(IDLE_DISCONNECT_MS, 5 * 60_000);
});

test("idle sessions: only ready, quiet, off-screen sessions idle for 5 minutes are disconnected", () => {
  const onScreen = fake("on-screen", old - 60_000);
  const phone = fake("手机正在看", old);
  const sessions = [
    onScreen, phone,
    fake("idle", old),
    fake("long-idle", old - 60 * 60_000),
    fake("recent", old + 1),
    fake("never-seen", undefined),
    fake("working", old, { status: "busy" }),
    fake("connecting", old, { status: "connecting" }),
    fake("closed", old, { status: "closed" }),
    fake("asking", old, { needsInput: true }),
    fake("waiting for linked conversation", old, { hasActivePeer: true }),
    fake("background", old, { hasPendingWork: true }),
  ];
  assert.deepEqual(names(idleSessionsToDisconnect(sessions, new Set([onScreen, phone]), s => s.at, now)), ["idle", "long-idle"]);
});

test("idle sessions: nothing on screen still only takes idle ones", () => {
  const sessions = [fake("a", old), fake("b", now)];
  assert.deepEqual(names(idleSessionsToDisconnect(new Set(sessions), null, s => s.at, now)), ["a"]);
});
