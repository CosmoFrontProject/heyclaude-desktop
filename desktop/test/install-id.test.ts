import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadInstallId } from "../src/main/install-id";

test("issue #62: the installation ID is random, private, kept across launches, and replaced when damaged", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hc-install-id-"));
  try {
    const first = loadInstallId(dir);
    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(loadInstallId(dir), first, "the same after a restart");
    if (process.platform !== "win32") assert.equal((await stat(path.join(dir, "install-id"))).mode & 0o777, 0o600);
    await writeFile(path.join(dir, "install-id"), "not an id\n");
    const second = loadInstallId(dir);
    assert.notEqual(second, first);
    assert.equal((await readFile(path.join(dir, "install-id"), "utf8")).trim(), second);
    const other = await mkdtemp(path.join(os.tmpdir(), "hc-install-id-"));
    try { assert.notEqual(loadInstallId(other), second, "another data directory is another client"); }
    finally { await rm(other, { recursive: true, force: true }); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
