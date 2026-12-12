// Minimal 5-field cron (minute hour day-of-month month day-of-week), evaluated in local time.
// Supports *, lists (1,2), ranges (1-5), steps (*/15, 0-30/5) and 0 or 7 for Sunday.

interface Field { set: Set<number>; any: boolean }
export interface Cron { minute: Field; hour: Field; dom: Field; month: Field; dow: Field }

const RANGES: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function parseField(src: string, [lo, hi]: [number, number]): Field {
  const set = new Set<number>();
  for (const part of src.split(",")) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`无法识别 "${part}"`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`步长必须大于 0："${part}"`);
    let a = lo, b = hi;
    if (m[1] !== "*") {
      const [x, y] = m[1].split("-").map(Number);
      a = x; b = y ?? (m[2] ? hi : x);
    }
    if (a < lo || b > hi || a > b) throw new Error(`"${part}" 超出范围 ${lo}-${hi}`);
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return { set, any: src === "*" };
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("需要 5 个字段：分 时 日 月 周");
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, RANGES[i]));
  if (dow.set.has(7)) dow.set.add(0);
  return { minute, hour, dom, month, dow };
}

function dayMatches(c: Cron, d: Date) {
  const domOk = c.dom.set.has(d.getDate());
  const dowOk = c.dow.set.has(d.getDay());
  // Standard cron: if both day fields are restricted, either may match.
  if (!c.dom.any && !c.dow.any) return domOk || dowOk;
  return domOk && dowOk;
}

const MINUTE = 60_000;
const wallMinute = (d: Date) => d.getHours() * 60 + d.getMinutes();

/**
 * Issue #72 D: when the clocks go forward, `d` may be the first minute after the gap. A time the expression names
 * inside the gap does not exist that day; like cron, it runs at the first minute after the gap instead of being skipped.
 */
function missedInGap(c: Cron, d: Date): boolean {
  const before = new Date(d.getTime() - MINUTE);
  // One real minute normally moves the wall clock by one minute; a forward jump of a few hours is a gap.
  const jump = (wallMinute(d) - wallMinute(before) + 1440) % 1440;
  if (jump <= 1 || jump > 4 * 60) return false;
  const start = wallMinute(before) + 1;
  for (let m = start; m < start + jump - 1; m++) {
    const h = Math.floor(m / 60) % 24, mi = m % 60;
    const day = new Date(before.getFullYear(), before.getMonth(), before.getDate() + Math.floor(m / 1440), 12);
    if (c.month.set.has(day.getMonth() + 1) && dayMatches(c, day) && c.hour.set.has(h) && c.minute.set.has(mi)) return true;
  }
  return false;
}

/**
 * Issue #72 D: the second pass of a wall-clock hour repeated when the clocks go back. A task with fixed hours already
 * ran in the first pass; one that runs every N minutes (hour `*`) runs in both.
 */
function repeatedHour(c: Cron, d: Date): boolean {
  if (c.hour.any) return false;
  const earlier = new Date(d.getTime() - 60 * MINUTE);
  return earlier.getHours() === d.getHours() && earlier.getMinutes() === d.getMinutes() && earlier.getDate() === d.getDate();
}

/**
 * First matching minute strictly after `from`. Throws if none within ~5 years. Minutes and hours advance on the real
 * clock (issue #72 D), so the hour repeated when the clocks go back is not skipped, and a time that falls in the hour
 * skipped when they go forward runs at the first minute after it.
 */
export function nextRun(expr: string | Cron, from: Date): Date {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  // Round on the real clock: setSeconds() inside a repeated hour would move to its first pass.
  let d = new Date(Math.floor(from.getTime() / MINUTE) * MINUTE + MINUTE);
  const limit = from.getTime() + 5 * 366 * 86400_000;
  while (d.getTime() <= limit) {
    if (!c.month.set.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); if (missedInGap(c, d)) return d; continue; }
    if (!dayMatches(c, d)) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); if (missedInGap(c, d)) return d; continue; }
    if (missedInGap(c, d)) return d;
    if (!c.hour.set.has(d.getHours())) { d = new Date(d.getTime() + (60 - d.getMinutes()) * MINUTE); continue; }
    if (!c.minute.set.has(d.getMinutes())) { d = new Date(d.getTime() + MINUTE); continue; }
    if (repeatedHour(c, d)) { d = new Date(d.getTime() + MINUTE); continue; }
    return d;
  }
  throw new Error("这个时间表在 5 年内不会触发");
}

/** How many scheduled times fell in (from, to]; capped. Used to tell the user how many runs were missed. */
export function countRuns(expr: string, from: Date, to: Date, cap = 1000): number {
  const c = parseCron(expr);
  let n = 0, t = from;
  while (n < cap) {
    const next = nextRun(c, t);
    if (next > to) break;
    n++; t = next;
  }
  return n;
}

const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const pad = (n: number) => String(n).padStart(2, "0");

/** A short Chinese description for the common shapes; falls back to the expression. */
export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, h, dom, mon, dow] = p;
  const fixed = (s: string) => /^\d+$/.test(s);
  if (fixed(mi) && fixed(h) && dom === "*" && mon === "*") {
    const t = `${pad(+h)}:${pad(+mi)}`;
    if (dow === "*") return `每天 ${t}`;
    if (dow === "1-5") return `工作日 ${t}`;
    if (/^[0-7](,[0-7])*$/.test(dow)) return `每周${dow.split(",").map((d) => WEEK[+d % 7]).join("、")} ${t}`;
  }
  if (fixed(mi) && h === "*" && dom === "*" && mon === "*" && dow === "*") return `每小时第 ${+mi} 分`;
  const step = mi.match(/^\*\/(\d+)$/);
  if (step && h === "*" && dom === "*" && mon === "*" && dow === "*") return `每 ${step[1]} 分钟`;
  if (fixed(mi) && fixed(h) && fixed(dom) && mon === "*" && dow === "*") return `每月 ${+dom} 日 ${pad(+h)}:${pad(+mi)}`;
  if (fixed(mi) && fixed(h) && fixed(dom) && fixed(mon) && dow === "*") return `每年 ${+mon} 月 ${+dom} 日 ${pad(+h)}:${pad(+mi)}`;
  return expr;
}
