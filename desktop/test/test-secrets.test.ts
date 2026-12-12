import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { memorySecrets } from "../src/main/test-secrets";

test("memory-only secrets need both the test data directory and the explicit request (issue #23)", () => {
  assert.equal(memorySecrets({}), false);
  assert.equal(memorySecrets({ HEYCLAUDE_TEST_SECRETS: "memory" }), false, "a production launch cannot opt out of the keychain");
  assert.equal(memorySecrets({ HEYCLAUDE_USER_DATA: "/tmp/hc-test" }), false, "ordinary test runs keep using safeStorage");
  assert.equal(memorySecrets({ HEYCLAUDE_USER_DATA: "/tmp/hc-test", HEYCLAUDE_TEST_SECRETS: "plain" }), false);
  assert.equal(memorySecrets({ HEYCLAUDE_USER_DATA: "", HEYCLAUDE_TEST_SECRETS: "memory" }), false);
  assert.equal(memorySecrets({ HEYCLAUDE_USER_DATA: "/tmp/hc-test", HEYCLAUDE_TEST_SECRETS: "memory" }), true);
});

test("store.ts checks memory mode before any secrets.bin read, legacy import or write", () => {
  const source = readFileSync(new URL("../src/main/store.ts", import.meta.url), "utf8");
  const read = source.slice(source.indexOf("function readSecrets"), source.indexOf("export function secrets("));
  assert.ok(read.indexOf("memorySecrets()") >= 0 && read.indexOf("memorySecrets()") < read.indexOf("readStateFile"), "memory mode returns before secrets.bin or ~/.config/heyclaude");
  const save = source.slice(source.indexOf("function saveSecrets"), source.indexOf("export function getSettings"));
  assert.ok(save.indexOf("memorySecrets()") >= 0 && save.indexOf("memorySecrets()") < save.indexOf("writePrivate("), "memory mode never writes secrets.bin");
  assert.match(save, /if \(memorySecrets\(\)\) \{ secretsCache = s; return; \}/);
});
