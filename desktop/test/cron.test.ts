import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCron, nextRun, countRuns, describeCron } from "../src/main/cron";

const at = (s: string) => new Date(s); // local time
const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

test("next run for common schedules", () => {
  assert.equal(fmt(nextRun("0 9 * * *", at("2026-11-12T08:30:00"))), "2026-11-12 09:00");
  assert.equal(fmt(nextRun("0 9 * * *", at("2026-11-12T09:00:00"))), "2026-11-13 09:00"); // strictly after
  assert.equal(fmt(nextRun("*/15 * * * *", at("2026-11-12T10:07:30"))), "2026-11-12 10:15");
  assert.equal(fmt(nextRun("30 18 * * 1-5", at("2026-11-14T12:00:00"))), "2026-11-16 18:30"); // Sat -> Mon
  assert.equal(fmt(nextRun("0 0 1 * *", at("2026-11-12T00:00:00"))), "2026-12-01 00:00");
  assert.equal(fmt(nextRun("0 12 29 2 *", at("2026-03-01T00:00:00"))), "2028-02-29 12:00");
  assert.equal(fmt(nextRun("0 8 * * 7", at("2026-11-12T00:00:00"))), "2026-11-15 08:00"); // 7 = Sunday
  assert.equal(fmt(nextRun("0 8 13 * 5", at("2026-11-12T09:00:00"))), "2026-11-13 08:00"); // dom OR dow
});

test("missed runs are counted", () => {
  assert.equal(countRuns("0 9 * * *", at("2026-11-09T10:00:00"), at("2026-11-12T10:00:00")), 3);
  assert.equal(countRuns("0 * * * *", at("2026-11-12T10:30:00"), at("2026-11-12T10:59:00")), 0);
});

test("bad expressions are rejected", () => {
  for (const e of ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "*/0 * * * *", "a * * * *", "5-1 * * * *"])
    assert.throws(() => parseCron(e), e);
});

test("descriptions", () => {
  assert.equal(describeCron("0 9 * * *"), "每天 09:00");
  assert.equal(describeCron("30 18 * * 1-5"), "工作日 18:30");
  assert.equal(describeCron("0 10 * * 1,3"), "每周一、三 10:00");
  assert.equal(describeCron("*/30 * * * *"), "每 30 分钟");
  assert.equal(describeCron("0 3 1 1 *"), "每年 1 月 1 日 03:00");
  assert.equal(describeCron("5 4 3 2 1"), "5 4 3 2 1");
});
