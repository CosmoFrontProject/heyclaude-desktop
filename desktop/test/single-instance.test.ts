import { test } from "node:test";
import assert from "node:assert/strict";
import { claimSingleInstance, type SingleInstanceHost } from "../src/main/single-instance";

function fakeApp(granted: boolean) {
  const listeners: Array<() => void> = [];
  const calls = { lock: 0 };
  const app: SingleInstanceHost = {
    requestSingleInstanceLock() { calls.lock++; return granted; },
    on(_event, listener) { listeners.push(listener); return app; },
  };
  return { app, listeners, calls };
}

test("a second launch that cannot get the lock quits without registering a handover", () => {
  const { app, listeners, calls } = fakeApp(false);
  let raised = 0;
  assert.equal(claimSingleInstance(app, () => raised++, { testing: false }), false);
  assert.equal(calls.lock, 1);
  assert.equal(listeners.length, 0);
  assert.equal(raised, 0);
});

test("the first launch owns the lock, and a second launch raises the open window", () => {
  const { app, listeners } = fakeApp(true);
  let raised = 0;
  assert.equal(claimSingleInstance(app, () => raised++, { testing: false }), true);
  assert.equal(listeners.length, 1);
  assert.equal(raised, 0, "nothing is raised until another launch arrives");
  listeners[0]();
  assert.equal(raised, 1);
});

test("test runs never request the lock, so they cannot take focus or block a running client", () => {
  const { app, listeners, calls } = fakeApp(false);
  assert.equal(claimSingleInstance(app, () => assert.fail("must not raise"), { testing: true }), true);
  assert.equal(calls.lock, 0);
  assert.equal(listeners.length, 0);
});
