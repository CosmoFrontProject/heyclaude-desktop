// Issue #15 item 6: a release build's managed-server version starts with its release number (r<YYYYMMDDNN>-), which
// the desktop client compares to move servers only forward; builds without HEYCLAUDE_RELEASE keep the old format.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

test("server bundle version carries the release number only for release builds", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-server-release-"));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "HEYCLAUDE_RELEASE"));
    await run(process.execPath, ["scripts/build-server.mjs", path.join(root, "plain")], { env });
    await run(process.execPath, ["scripts/build-server.mjs", path.join(root, "release")], { env: { ...env, HEYCLAUDE_RELEASE: "2026111702" } });
    const plain = JSON.parse(await readFile(path.join(root, "plain", "manifest.json"), "utf8"));
    const release = JSON.parse(await readFile(path.join(root, "release", "manifest.json"), "utf8"));
    assert.match(plain.version, /^\d+\.\d+\.\d+-[0-9a-f]{12}$/);
    assert.equal(release.version, `r2026111702-${plain.version}`, "same content, same hash, release prefix added");
    assert.match(await readFile(path.join(root, "release", "server.mjs"), "utf8"), /r2026111702-/);
    await assert.rejects(run(process.execPath, ["scripts/build-server.mjs", path.join(root, "bad")], { env: { ...env, HEYCLAUDE_RELEASE: "0" } }));
  } finally { await rm(root, { recursive: true, force: true }); }
});
