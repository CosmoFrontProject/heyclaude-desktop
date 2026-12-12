#!/usr/bin/env node
// Summarise the server's usage log (src/server/usage-log.ts): one line per Claude Code result in usage-YYYY-MM-DD.jsonl
// (the server keeps the last 30 days).
// Usage: node scripts/usage-report.mjs [--by day|month|session] [--models] [--since YYYY-MM-DD] [file or dir ...]
//   Default input: ~/.heyclaude/logs (direct run). Container: ~/.heyclaude/container-home/server/.heyclaude/logs;
//   preinstalled slot: <data root>/logs. Copy the files off the server first, or run this there.
//   Times are grouped by UTC. costUsd is Claude Code's estimate, not a bill; results marked mainOnly (the first after a
//   resume) count only the main loop and no cost.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
let by = "day", models = false, since = "";
const inputs = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--by") by = args[++i];
  else if (a === "--models") models = true;
  else if (a === "--since") since = args[++i] ?? "";
  else if (a === "-h" || a === "--help") { console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 8).join("\n")); process.exit(0); }
  else inputs.push(a);
}
if (!["day", "month", "session"].includes(by)) { console.error("--by must be day, month or session"); process.exit(2); }
if (!inputs.length) inputs.push(path.join(os.homedir(), ".heyclaude", "logs"));

const files = [];
for (const input of inputs) {
  const info = fs.statSync(input, { throwIfNoEntry: false });
  if (!info) { console.error(`not found: ${input}`); continue; }
  if (info.isDirectory()) for (const name of fs.readdirSync(input).sort()) { if (/^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) files.push(path.join(input, name)); }
  else files.push(input);
}
if (!files.length) { console.error("no usage-YYYY-MM-DD.jsonl files found"); process.exit(1); }

const n = (v) => typeof v === "number" && Number.isFinite(v) ? v : 0;
const groups = new Map();
let bad = 0;
for (const file of files) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { bad++; continue; }
    if (typeof e.time !== "string" || e.time.slice(0, 10) < since) continue;
    const period = by === "day" ? e.time.slice(0, 10) : by === "month" ? e.time.slice(0, 7) : `${e.session} ${e.time.slice(0, 10)}`;
    const rows = models && e.models ? Object.entries(e.models) : [[models ? (e.model ?? "?") + (e.mainOnly ? " (main only)" : "") : "", e]];
    for (const [model, u] of rows) {
      const key = `${period}\t${model}`;
      const g = groups.get(key) ?? { results: 0, failed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, apiMs: 0 };
      g.results++;
      if (e.reason) g.failed++;
      g.input += n(u.inputTokens); g.output += n(u.outputTokens); g.cacheRead += n(u.cacheReadTokens); g.cacheWrite += n(u.cacheWriteTokens);
      g.cost += n(u.costUsd);
      if (u === e) g.apiMs += n(e.apiDurationMs);
      groups.set(key, g);
    }
  }
}

const human = (v) => v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(v);
const header = [by, ...(models ? ["model"] : []), "results", "failed", "input", "output", "cache_read", "cache_write", "cost_usd", ...(models ? [] : ["api_min"])];
const table = [header];
const total = { results: 0, failed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, apiMs: 0 };
for (const key of [...groups.keys()].sort()) {
  const g = groups.get(key);
  const [period, model] = key.split("\t");
  for (const k of Object.keys(total)) total[k] += g[k];
  table.push([period, ...(models ? [model] : []), String(g.results), String(g.failed), human(g.input), human(g.output), human(g.cacheRead), human(g.cacheWrite),
    g.cost.toFixed(2), ...(models ? [] : [(g.apiMs / 60000).toFixed(1)])]);
}
table.push(["total", ...(models ? [""] : []), String(total.results), String(total.failed), human(total.input), human(total.output), human(total.cacheRead),
  human(total.cacheWrite), total.cost.toFixed(2), ...(models ? [] : [(total.apiMs / 60000).toFixed(1)])]);
const widths = header.map((_, i) => Math.max(...table.map((r) => r[i].length)));
for (const r of table) console.log(r.map((c, i) => i < (models ? 2 : 1) ? c.padEnd(widths[i]) : c.padStart(widths[i])).join("  "));
if (bad) console.error(`${bad} unreadable line(s) skipped`);
