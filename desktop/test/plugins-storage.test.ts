import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginStorage } from "../src/main/plugins/storage";

test("插件存储隔离、私有权限、字节配额和符号链接拒绝", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hc-plugin-data-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  pluginStorage(root, "a", "__proto__", { value: "数据" });
  assert.equal(pluginStorage(root, "a", "__proto__"), "数据");
  assert.equal(pluginStorage(root, "b", "__proto__"), null);
  assert.throws(() => pluginStorage(root, "a", "__proto__", { value: "字".repeat(22000) }));
  assert.equal(pluginStorage(root, "a", "__proto__"), "数据");
  const file = path.join(root, "plugins-data", "a.json");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  symlinkSync(file, path.join(root, "plugins-data", "b.json"));
  assert.throws(() => pluginStorage(root, "b", "test"));
});
