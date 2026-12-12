// Issue #72 D: daylight saving time. Node re-reads the zone when TZ is assigned; node --test runs each file in its own
// process, so this does not affect other test files.
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRun, countRuns } from "../src/main/cron";

const iso = (d: Date) => d.toISOString();

test("issue #72 D: a time inside the hour skipped when the clocks go forward runs right after the gap, not the next day", () => {
  // 2026-03-08 02:00 EST -> 03:00 EDT: 02:30 does not exist that day.
  assert.equal(iso(nextRun("30 2 * * *", new Date("2026-03-08T01:00:00-05:00"))), "2026-03-08T07:00:00.000Z"); // 03:00 EDT
  assert.equal(iso(nextRun("30 2 * * *", new Date("2026-03-08T03:00:00-04:00"))), "2026-03-09T06:30:00.000Z", "runs once that day");
  // A time outside the gap is unaffected.
  assert.equal(iso(nextRun("15 3 * * *", new Date("2026-03-08T01:00:00-05:00"))), "2026-03-08T07:15:00.000Z");
  assert.equal(iso(nextRun("0 9 * * *", new Date("2026-03-07T10:00:00-05:00"))), "2026-03-08T13:00:00.000Z");
});

test("issue #72 D: the hour repeated when the clocks go back keeps minute-interval runs, and a fixed time runs once", () => {
  // 2026-11-01 02:00 EDT -> 01:00 EST: 01:00-01:59 happens twice.
  const from = new Date("2026-11-01T00:50:00-04:00");
  // Every 30 minutes: 01:00, 01:30 (EDT), then 01:00, 01:30 (EST), then 02:00 EST = 1+2+2 runs before 02:00 EST.
  assert.equal(countRuns("*/30 * * * *", from, new Date("2026-11-01T02:00:00-05:00")), 5);
  assert.equal(iso(nextRun("*/30 * * * *", new Date("2026-11-01T01:30:00-04:00"))), "2026-11-01T06:00:00.000Z", "01:00 EST");
  // A fixed 01:30 runs in the first pass only.
  assert.equal(iso(nextRun("30 1 * * *", from)), "2026-11-01T05:30:00.000Z");
  assert.equal(iso(nextRun("30 1 * * *", new Date("2026-11-01T01:30:00-04:00"))), "2026-11-02T06:30:00.000Z");
});
