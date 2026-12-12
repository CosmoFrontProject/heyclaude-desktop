// Issue #23: scripts/check.mjs looks only at the git index and never prints what it matched.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check.mjs", import.meta.url));

function repo(t: { after(fn: () => void): void }, files: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-check-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
  git("init", "-q");
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  git("add", "-A");
  const run = () => spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root } });
  return { root, git, run };
}

// Fake values, assembled at runtime so this file itself stays clean.
const fakeKey = ["sk", "ant", "api03"].join("-") + "-" + "Q".repeat(48);
const keyHeader = ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ");

test("check reports forbidden paths, keys, private key headers, bad JSON and broken links by path and line only", (t) => {
  const r = repo(t, {
    ".env": "X=1\n", ".env.example": "X=\n", "secrets.bin": "x", "deploy/server.env": "x", "home/.config/heyclaude/token": "x",
    "data/.heyclaude/sessions/s.json": "{}", "transcript.jsonl": "{}\n", "keys/id_ed25519": "x",
    "notes.txt": `one\ntwo ${fakeKey}\n`, "deep/key.txt": `\n\n${keyHeader}\n`, "bad.json": "{\"a\": 1,\n}\n", "good.json": "{}\n",
    "docs/x.md": "# x\n", "README.md": "[ok](docs/x.md) [dir](docs/) [web](https://example.com) [here](#top)\n[gone](missing.md)\n```\n[fenced](nope.md)\n```\n`[code](nope.md)`\n[ref]: ./also-missing.md\n",
  });
  const result = r.run();
  assert.equal(result.status, 1);
  const lines = result.stderr.split("\n").map((l) => l.trim()).filter((l) => /^[^ ]+:\d+: /.test(l)).sort();
  assert.deepEqual(lines, [
    ".env:1: forbidden path (env file)",
    "README.md:2: local link target is not in the index",
    "README.md:7: local link target is not in the index",
    "bad.json:2: JSON does not parse",
    "data/.heyclaude/sessions/s.json:1: forbidden path (session record)",
    "deep/key.txt:3: private key header",
    "deploy/server.env:1: forbidden path (env file)",
    "home/.config/heyclaude/token:1: forbidden path (saved credential file)",
    "keys/id_ed25519:1: forbidden path (private key file)",
    "notes.txt:2: Anthropic key",
    "secrets.bin:1: forbidden path (secrets.bin (app secrets))",
    "transcript.jsonl:1: forbidden path (session record)",
  ]);
  assert.ok(!result.stderr.includes(fakeKey.slice(10)) && !result.stdout.includes(fakeKey.slice(10)), "the matched key is never printed");
  assert.ok(!result.stderr.includes("PRIVATE KEY-----"));
});

test("check reads the index, not the working tree", (t) => {
  const r = repo(t, { "notes.txt": "clean\n" });
  assert.equal(r.run().status, 0);
  // An unstaged change is not checked; staging it is.
  fs.writeFileSync(path.join(r.root, "notes.txt"), `dirty ${fakeKey}\n`);
  assert.equal(r.run().status, 0);
  r.git("add", "notes.txt");
  const staged = r.run();
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /notes\.txt:1: Anthropic key/);
  // An untracked secret file is not in the index; once added it is.
  fs.writeFileSync(path.join(r.root, "secrets.bin"), "x");
  r.git("reset", "-q", "notes.txt");
  fs.writeFileSync(path.join(r.root, "notes.txt"), "clean\n");
  assert.equal(r.run().status, 0);
  r.git("add", "secrets.bin");
  assert.match(r.run().stderr, /secrets\.bin:1: forbidden path/);
});

test("check passes on this repository's index", () => {
  const result = spawnSync(process.execPath, [script], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
