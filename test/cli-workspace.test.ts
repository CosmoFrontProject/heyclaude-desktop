import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

test("CLI rejects broad/protected roots before credentials or network, even with the override", (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "hc-cli-root-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = path.join(base, "home");
  mkdirSync(path.join(home, "project"), { recursive: true });
  const launch = (root: string, flags: string[] = []) => spawnSync(process.execPath,
    ["--import", "tsx", "src/client/cli.ts", "--workspace", root, ...flags],
    { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", timeout: 5000 });
  for (const root of ["/", home, base]) {
    for (const flags of [[], ["--allow-broad-workspace"]]) {
      const result = launch(root, flags);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /不能使用工作区.*配置目录/);
      assert.doesNotMatch(result.stderr, /No API key/);
    }
  }
  // An ordinary project passes the path gate, reaching the existing missing-key error without connecting.
  assert.match(launch(path.join(home, "project")).stderr, /No API key/);
  const moved = path.join(base, "config-outside-home");
  mkdirSync(moved);
  mkdirSync(path.join(home, ".config"));
  symlinkSync(moved, path.join(home, ".config", "heyclaude"));
  assert.match(launch(home).stderr, /--allow-broad-workspace/);
  assert.match(launch(home, ["--allow-broad-workspace"]).stderr, /No API key/);
});
