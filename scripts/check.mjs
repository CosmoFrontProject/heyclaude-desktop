#!/usr/bin/env node
// Pre-commit / CI check (issue #23). Looks only at what is in the git index (staged content, not the working tree):
//   1. forbidden paths: .env files, secrets.bin, saved credentials, session records and transcripts, private keys;
//   2. content: Anthropic keys (sk-ant-...) and private key headers;
//   3. every *.json parses;
//   4. local links in Markdown point at files or folders that are in the index.
// Findings print as `path:line: rule` only. Matched text is never printed, so a leaked key does not reach a CI log.
// Usage: npm run check            (exit 1 when anything is found)
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();

// ---- rules ----

/** Path rules: `test` receives the index path (forward slashes) and its basename. */
const PATH_RULES = [
  { rule: "env file", test: (p, base) => (base === ".env" || /^\.env\./.test(base) || /\.env$/.test(base)) && !/\.(example|sample|template)$/.test(base) },
  { rule: "secrets.bin (app secrets)", test: (p, base) => base === "secrets.bin" },
  { rule: "saved credential file", test: (p, base) => ["apikey", "token", ".credentials.json", "credentials.json"].includes(base) },
  { rule: "Claude config directory", test: (p) => /(^|\/)(claude-config|\.claude\/projects)\//.test(p) },
  { rule: "session record", test: (p, base) => /\.jsonl$/.test(base) || /(^|\/)\.heyclaude\//.test(p) || /(^|\/)(userData|sessions)\/[^/]+\.json$/.test(p) || ["drafts.json", "processes.json"].includes(base) },
  { rule: "private key file", test: (p, base) => /^id_(rsa|dsa|ecdsa|ed25519)$/.test(base) || /\.(pem|p12|pfx|key)$/.test(base) },
];

// Built from parts so this file does not match itself. A real key has far more than 20 characters after the prefix;
// test fixtures in this repository use short placeholders on purpose.
const CONTENT_RULES = [
  { rule: "Anthropic key", pattern: new RegExp(["sk", "ant", "[A-Za-z0-9_-]{20,}"].join("-")) },
  { rule: "private key header", pattern: new RegExp(["-----BEGIN", "(?:[A-Z0-9]+ )*PRIVATE", "KEY(?: BLOCK)?-----"].join(" ")) },
];

// ---- index access ----

function indexEntries() {
  const out = execFileSync("git", ["ls-files", "-s", "-z"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const entries = [];
  for (const record of out.toString("utf8").split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [mode, oid, stage] = record.slice(0, tab).split(" ");
    entries.push({ mode, oid, stage, path: record.slice(tab + 1) });
  }
  return entries;
}

/** Reads every blob in one `git cat-file --batch` run; returns path -> Buffer. */
function readBlobs(entries) {
  const blobs = entries.filter((e) => e.mode !== "160000");
  const result = spawnSync("git", ["cat-file", "--batch"], { cwd: root, input: blobs.map((e) => e.oid).join("\n") + "\n", maxBuffer: 1024 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("git cat-file failed");
  const out = result.stdout;
  const contents = new Map();
  let offset = 0;
  for (const entry of blobs) {
    const headerEnd = out.indexOf(0x0a, offset);
    const [, type, size] = out.subarray(offset, headerEnd).toString("utf8").split(" ");
    if (type !== "blob") throw new Error(`unexpected object for ${entry.path}`);
    const start = headerEnd + 1;
    contents.set(entry.path, out.subarray(start, start + Number(size)));
    offset = start + Number(size) + 1;
  }
  return contents;
}

// ---- checks ----

const findings = [];
const report = (file, line, rule) => findings.push(`${file}:${line}: ${rule}`);
const lineAt = (text, index) => { let line = 1; for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line++; return line; };

function checkContent(file, bytes) {
  // latin1 keeps byte positions, so binary files are scanned as well (their "lines" count raw newlines).
  const text = bytes.toString("latin1");
  for (const { rule, pattern } of CONTENT_RULES) {
    const global = new RegExp(pattern.source, "g");
    for (const match of text.matchAll(global)) report(file, lineAt(text, match.index), rule);
  }
}

function checkJson(file, bytes) {
  try { JSON.parse(bytes.toString("utf8")); }
  catch (error) {
    // Only a position, never the message (it can quote the file's text).
    const message = String(error?.message);
    const line = /\(line (\d+) column/.exec(message)?.[1];
    const position = /position (\d+)/.exec(message)?.[1];
    report(file, line ? Number(line) : position === undefined ? 1 : lineAt(bytes.toString("utf8"), Number(position)), "JSON does not parse");
  }
}

/** Local link targets of a Markdown file, outside fenced code blocks and inline code. */
function markdownLinks(text) {
  const links = [];
  let fence = null;
  text.split("\n").forEach((raw, index) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (marker) {
      if (!fence) fence = marker[1][0].repeat(marker[1].length);
      else if (raw.trim().startsWith(fence)) fence = null;
      return;
    }
    if (fence) return;
    const line = raw.replace(/(`+)[^`]*?\1/g, (code) => " ".repeat(code.length));
    for (const match of line.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+["'(][^)]*)?\)/g)) links.push({ target: match[1].replace(/^<|>$/g, ""), line: index + 1 });
    const reference = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(line);
    if (reference) links.push({ target: reference[1].replace(/^<|>$/g, ""), line: index + 1 });
  });
  return links;
}

function checkMarkdown(file, bytes, paths, directories) {
  for (const { target, line } of markdownLinks(bytes.toString("utf8"))) {
    if (!target || target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
    let local = target.split("#")[0].split("?")[0];
    try { local = decodeURIComponent(local); } catch { /* keep as written */ }
    if (!local) continue;
    const resolved = local.startsWith("/") ? local.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(file), local));
    const clean = resolved.replace(/\/$/, "");
    if (clean.startsWith("..") || (!paths.has(clean) && !directories.has(clean))) report(file, line, "local link target is not in the index");
  }
}

const entries = indexEntries();
const paths = new Set(entries.map((e) => e.path));
const directories = new Set([""]);
for (const p of paths) for (let d = path.posix.dirname(p); d !== "."; d = path.posix.dirname(d)) directories.add(d);
const contents = readBlobs(entries);

for (const entry of entries) {
  const base = path.posix.basename(entry.path);
  for (const { rule, test } of PATH_RULES) if (test(entry.path, base)) report(entry.path, 1, `forbidden path (${rule})`);
  if (entry.stage !== "0") report(entry.path, 1, "unresolved merge conflict in the index");
  const bytes = contents.get(entry.path);
  if (!bytes) continue;
  checkContent(entry.path, bytes);
  if (entry.mode === "120000") continue; // a symlink's blob is its target path
  if (/\.json$/i.test(base)) checkJson(entry.path, bytes);
  if (/\.md$/i.test(base)) checkMarkdown(entry.path, bytes, paths, directories);
}

if (findings.length) {
  console.error(`check: ${findings.length} problem(s) in the git index (matched text is not shown):`);
  for (const finding of [...new Set(findings)]) console.error(`  ${finding}`);
  process.exitCode = 1;
} else {
  console.log(`check: ${entries.length} indexed files clean (paths, keys, JSON, Markdown links).`);
}
