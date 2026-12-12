import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NotificationLimiter, parseNotification, recordNotification } from "../src/main/notifications";

test("notification interval permits exactly the 30-second boundary", () => {
  let now = 0, delivered = 0;
  const limiter = new NotificationLimiter(() => now);
  const deliver = () => { delivered++; };
  limiter.send(deliver);
  now = 29_999;
  assert.throws(() => limiter.send(deliver), /30 秒/);
  assert.equal(delivered, 1);
  now = 30_000;
  limiter.send(deliver);
  assert.equal(delivered, 2);
});

test("a session can deliver 20 notifications and cannot regain quota by waiting", () => {
  let now = 0, delivered = 0;
  const limiter = new NotificationLimiter(() => now);
  const deliver = () => { delivered++; };
  for (let i = 0; i < 20; i++) {
    now = i * 30_000;
    limiter.send(deliver);
  }
  now += 86400_000;
  assert.throws(() => limiter.send(deliver), /20 条上限/);
  assert.equal(delivered, 20);
});

test("rejected bursts consume no quota and do not restart the interval", () => {
  let now = 0, delivered = 0;
  const limiter = new NotificationLimiter(() => now);
  const deliver = () => { delivered++; };
  limiter.send(deliver);
  for (let i = 1; i <= 30; i++) {
    now = i * 999;
    assert.throws(() => limiter.send(deliver), /30 秒/);
  }
  for (let i = 1; i < 20; i++) {
    now = i * 30_000;
    limiter.send(deliver);
  }
  assert.equal(delivered, 20);
  now += 30_000;
  assert.throws(() => limiter.send(deliver), /20 条上限/);
});

test("notification limits belong to independent session instances", () => {
  let now = 0;
  const first = new NotificationLimiter(() => now);
  const second = new NotificationLimiter(() => now);
  first.send(() => {});
  second.send(() => {});
  assert.throws(() => first.send(() => {}), /30 秒/);
  assert.throws(() => second.send(() => {}), /30 秒/);
  for (let i = 1; i < 20; i++) {
    now = i * 30_000;
    first.send(() => {});
  }
  now += 30_000;
  assert.throws(() => first.send(() => {}), /20 条上限/);
  assert.doesNotThrow(() => second.send(() => {}));
});

test("failed delivery is not charged and does not postpone a retry", () => {
  let now = 0, delivered = 0;
  const limiter = new NotificationLimiter(() => now);
  const deliver = () => { delivered++; };
  assert.throws(() => limiter.send(() => { throw new Error("delivery failed"); }), /delivery failed/);
  limiter.send(deliver);
  now = 30_000;
  assert.throws(() => limiter.send(() => { throw new Error("delivery failed again"); }), /delivery failed again/);
  limiter.send(deliver);
  for (let i = 2; i < 20; i++) {
    now = i * 30_000;
    limiter.send(deliver);
  }
  assert.equal(delivered, 20);
  now += 30_000;
  assert.throws(() => limiter.send(deliver), /20 条上限/);
});

test("notification input requires non-empty strings and trims surrounding whitespace", () => {
  for (const input of [
    {}, { title: "title" }, { body: "body" },
    { title: " \n", body: "body" }, { title: "title", body: "\t" },
    { title: 1, body: "body" }, { title: "title", body: false },
    { title: null, body: "body" }, { title: "title", body: [] },
  ]) assert.throws(() => parseNotification(input), /标题和内容不能为空/);
  assert.deepEqual(parseNotification({ title: " 完成 ", body: "\n第一行\n第二行\t" }), {
    title: "完成", body: "第一行\n第二行",
  });
});

test("test notifications append private JSONL records without breaking on embedded newlines", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-notifications-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(dir, "nested", "notifications.jsonl");
  const first = { sessionId: "session-1", title: "检查完成", body: "第一行\n第二行\n{\"title\":\"embedded\"}" };
  const second = { sessionId: "session-2", title: "另一个会话", body: "包含引号 \" 和反斜线 \\" };
  recordNotification(file, first, 1234);
  recordNotification(file, second, 5678);
  const contents = readFileSync(file, "utf8");
  assert.ok(contents.endsWith("\n"));
  const lines = contents.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ ...first, at: 1234 }, { ...second, at: 5678 }]);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
});
