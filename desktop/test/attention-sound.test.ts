// 提示音: which notices play which sound, the switches, and bursts. play() is a fake: nothing is heard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_GAP_MS, SoundCue, type SoundKind } from "../src/main/attention-sound";
import type { NotificationPrefs } from "../src/shared/types";
import { normalizeNotificationPrefs, soundEnabled } from "../src/shared/ui-prefs";

function cue(state: { prefs?: NotificationPrefs; now: number; fail?: boolean } = { now: 0 }) {
  const played: SoundKind[] = [];
  const c = new SoundCue({ prefs: () => state.prefs, now: () => state.now, play: (k) => { if (state.fail) throw new Error("no audio"); played.push(k); } });
  return { c, played, state };
}

test("completion and waiting-on-you sound different; connection notices are silent", () => {
  const f = cue();
  assert.equal(f.c.cue("done"), true);
  assert.equal(f.c.cue("approval"), true);
  assert.equal(f.c.cue("connection"), false);
  f.state.now += MIN_GAP_MS;
  f.c.cue("failed"); f.c.cue("question");
  f.state.now += MIN_GAP_MS;
  f.c.cue("scheduled");
  assert.deepEqual(f.played, ["done", "input", "done", "input", "done"]);
});

test("the sound switch and each kind's notification switch both silence it", () => {
  const f = cue({ now: 0, prefs: { sound: false } });
  assert.equal(f.c.cue("done"), false);
  f.state.prefs = { approval: false };
  assert.equal(f.c.cue("approval"), false);
  assert.equal(f.c.cue("question"), true);
  assert.equal(soundEnabled(undefined), true);
  assert.equal(soundEnabled({ sound: false }), false);
  assert.deepEqual(normalizeNotificationPrefs({ sound: false, done: true, bogus: false }), { sound: false, done: true });
});

test("a burst plays once per kind; a failing player does not throw", () => {
  const f = cue();
  f.c.cue("done"); f.c.cue("done"); f.c.cue("failed");
  assert.deepEqual(f.played, ["done"]);
  f.state.now += MIN_GAP_MS - 1;
  assert.equal(f.c.cue("done"), false);
  f.state.now += 1;
  assert.equal(f.c.cue("done"), true);
  f.state.fail = true; f.state.now += MIN_GAP_MS;
  assert.equal(f.c.cue("question"), false);
});
