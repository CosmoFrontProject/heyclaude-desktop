import test from "node:test";
import assert from "node:assert/strict";
import { KeepWarm, KEEP_WARM_LEAD_MS, KEEP_WARM_QUESTION, type KeepWarmReadiness } from "../src/main/plugins/official/keep-warm";

const HOUR = 60 * 60_000;

const MIN = 60_000;
function setup(ttlMs = 5 * MIN, readiness: KeepWarmReadiness = "ok") {
  let now = 1_000_000;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const sent: { id: string; text: string }[] = [];
  const state = { readiness, sendOk: true, changes: 0 };
  const warm = new KeepWarm({
    ttlMs, readiness: () => state.readiness, changed: () => { state.changes++; },
    send: (m) => { if (state.sendOk) sent.push({ id: m.id, text: m.text }); return state.sendOk; },
    now: () => now,
    setTimer: (fn, ms) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
  });
  /** Moves the clock, running due timers in order. */
  function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
  }
  const answer = (id: string, error?: string) => warm.receive({ type: "side_answer", id, done: true, ...(error ? { error } : { text: "好" }) } as never);
  return { warm, sent, state, advance, answer, now: () => now };
}

test("开启后在缓存过期前 1 分钟续热，回答到了再从发出时刻排下一次", () => {
  const t = setup();
  t.warm.enable(t.now(), 2 * HOUR);
  assert.equal(t.warm.view(true).nextAt, t.now() + 5 * MIN - KEEP_WARM_LEAD_MS);
  t.advance(4 * MIN - 1);
  assert.equal(t.sent.length, 0);
  t.advance(1);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].text, KEEP_WARM_QUESTION);
  assert.equal(t.warm.view(true).refreshing, true);
  const sentAt = t.now();
  t.advance(3000);
  assert.ok(t.warm.owns(t.sent[0].id));
  t.answer(t.sent[0].id);
  assert.equal(t.warm.view(true).count, 1);
  assert.equal(t.warm.view(true).nextAt, sentAt + 4 * MIN);
  t.advance(4 * MIN);
  assert.equal(t.sent.length, 2);
});

test("一轮结束算一次用缓存；正在跑的时候不发，稍后再试", () => {
  const t = setup();
  t.warm.enable(t.now(), 2 * HOUR);
  t.advance(2 * MIN);
  t.warm.warmed(t.now());
  assert.equal(t.warm.view(true).nextAt, t.now() + 4 * MIN);
  t.state.readiness = "busy";
  t.advance(4 * MIN);
  assert.equal(t.sent.length, 0);
  t.state.readiness = "ok";
  t.advance(15_000);
  assert.equal(t.sent.length, 1);
});

test("还没有缓存或缓存已过期时不续热（那只会重写整份缓存），等下一轮", () => {
  const t = setup();
  t.warm.enable(undefined, 2 * HOUR);
  assert.equal(t.warm.view(true).waiting, true);
  t.advance(30 * MIN);
  assert.equal(t.sent.length, 0);
  const expired = setup();
  expired.warm.enable(expired.now() - 6 * MIN, 2 * HOUR);
  expired.advance(10 * MIN);
  assert.equal(expired.sent.length, 0);
  assert.equal(expired.warm.view(true).waiting, true);
  expired.warm.warmed(expired.now());
  expired.advance(4 * MIN);
  assert.equal(expired.sent.length, 1);
});

test("续热失败或没有回应时稍后重试，但不会在缓存过期后再发", () => {
  const t = setup();
  t.warm.enable(t.now(), 2 * HOUR);
  t.advance(4 * MIN);
  t.answer(t.sent[0].id, "failed");
  assert.match(t.warm.view(true).note!, /没有成功/);
  t.advance(30_000);
  assert.equal(t.sent.length, 2);
  t.advance(100_000); // no answer: gives up on it, and the next retry would land past the cache's end
  t.advance(10 * MIN);
  assert.equal(t.sent.length, 2);
});

test("按用户选的时长自动停止（从最后一条消息算起）；发消息会重新计时；最长 24 小时", () => {
  const answerAll = (t: ReturnType<typeof setup>) => { for (const x of t.sent) if (t.warm.owns(x.id)) t.answer(x.id); };
  const t = setup(5 * MIN);
  t.warm.enable(t.now(), HOUR);
  assert.equal(t.warm.view(true).stopsAt, t.now() + HOUR);
  for (let i = 0; i < 20; i++) { t.advance(4 * MIN); answerAll(t); }
  assert.equal(t.warm.enabled, false);
  assert.match(t.warm.view(true).note!, /1 小时/);
  assert.ok(t.sent.length <= 15);

  const reset = setup(5 * MIN);
  reset.warm.enable(reset.now(), HOUR);
  for (let i = 0; i < 10; i++) { reset.advance(4 * MIN); answerAll(reset); }
  reset.warm.active(); // the user wrote again at 40 minutes
  for (let i = 0; i < 10; i++) { reset.advance(4 * MIN); answerAll(reset); }
  assert.equal(reset.warm.enabled, true);

  // At most 24 hours (owner, 2026-12-01): there is no "keep it on" any more.
  const day = setup(5 * MIN);
  day.warm.enable(day.now(), 24 * HOUR);
  assert.equal(day.warm.view(true).stopsAt, day.now() + 24 * HOUR);
  for (let i = 0; i < 400; i++) { day.advance(4 * MIN); answerAll(day); }
  assert.equal(day.warm.enabled, false);
  assert.match(day.warm.view(true).note!, /24 小时/);
  assert.ok(day.sent.length >= 355 && day.sent.length <= 361, String(day.sent.length));
  assert.throws(() => day.warm.enable(day.now(), null as never));
  assert.throws(() => day.warm.enable(day.now(), 48 * HOUR));
});

test("开着时再选一次时长：改成新的时长，不重新计次", () => {
  const t = setup();
  t.warm.enable(t.now(), HOUR);
  t.advance(4 * MIN); t.answer(t.sent[0].id);
  t.warm.enable(undefined, 8 * HOUR);
  assert.equal(t.warm.view(true).count, 1);
  assert.equal(t.warm.view(true).limitMs, 8 * HOUR);
  assert.throws(() => t.warm.enable(undefined, 3 * HOUR));
});

test("服务器不支持旁路问题时自动关闭；关闭后不再发；只认自己的回答", () => {
  const t = setup(5 * MIN, "unsupported");
  t.warm.enable(t.now(), 2 * HOUR);
  t.advance(4 * MIN);
  assert.equal(t.warm.enabled, false);
  assert.equal(t.sent.length, 0);
  const u = setup();
  u.warm.enable(u.now(), 2 * HOUR);
  u.advance(4 * MIN);
  assert.equal(u.warm.owns("someone-else"), false);
  u.warm.disable();
  u.advance(30 * MIN);
  assert.equal(u.sent.length, 1);
  assert.equal(u.warm.takeSent(), 1);
  assert.equal(u.warm.takeSent(), 0);
});

test("订阅登录的一小时缓存：59 分钟续一次", () => {
  const t = setup(60 * MIN);
  t.warm.enable(t.now(), 2 * HOUR);
  t.advance(59 * MIN - 1);
  assert.equal(t.sent.length, 0);
  t.advance(1);
  assert.equal(t.sent.length, 1);
});
