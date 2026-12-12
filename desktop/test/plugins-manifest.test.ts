import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { manifest, matches, scanPlugin } from "../src/main/plugins/manifest";

const raw = { id: "counter", name: "计数", version: "0.1.0", api: 0, permissions: ["ui.statusBar", "net:example.com"],
  background: "bg.js" };
const files = new Map(["bg.js", "ui.html"].map(key => [key, Buffer.alloc(0)]));
test("插件标识、入口、接口版本与权限必须整份有效", () => {
  assert.equal(manifest(raw, "counter", files).background, "bg.js");
  for (const id of ["../escape", "", "A", "a".repeat(41)]) assert.throws(() => manifest({ ...raw, id }, id, files));
  for (const p of ["session.read", "session.inject", "net:http://example.com", "net:127.0.0.1", "net:[::1]",
    "net:localhost", "net:a.localhost", "net:*.example.com", "net:example.com:81", {}, null])
    assert.throws(() => manifest({ ...raw, permissions: [...raw.permissions, p] }, "counter", files));
  for (const extra of [{ id: "other" }, { background: "../bg.js" }, { ui: { statusBar: "/ui.html" } },
    { background: "absent.js" }, { api: 1 }, { ui: { statusBar: "ui.html" } }]) assert.throws(() => manifest({ ...raw, ...extra }, "counter", files));
});

test("插件描述压成一行、去掉控制和格式字符、最多 200 字；太长或不是文字的整份拒绝", () => {
  assert.equal(manifest(raw, "counter", files).description, undefined);
  assert.equal(manifest({ ...raw, description: "  第一行\n第二行‮\u0007  " }, "counter", files).description, "第一行 第二行");
  assert.equal([...manifest({ ...raw, description: "字".repeat(500) }, "counter", files).description!].length, 200);
  assert.equal(manifest({ ...raw, description: " \n " }, "counter", files).description, undefined);
  for (const description of ["字".repeat(1001), 5, {}]) assert.throws(() => manifest({ ...raw, description }, "counter", files));
});

test("目录哈希覆盖排序后的文件名、字节、增删，批准绑定权限与哈希", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-plugin-scan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "counter");
  await mkdir(dir);
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(raw));
  for (const name of files.keys()) await writeFile(path.join(dir, name), "a");
  const scan = () => scanPlugin(root, "counter");
  const initial = await scan();
  assert.ok(matches(initial, { hash: initial.hash, permissions: [...initial.permissions].reverse() }));
  assert.ok(!matches(initial) && !matches(initial, { hash: initial.hash, permissions: [] }));
  await writeFile(path.join(dir, "bg.js"), "b");
  assert.ok(!matches(await scan(), initial));
  await writeFile(path.join(dir, "bg.js"), "a");
  assert.equal((await scan()).hash, initial.hash);
  await writeFile(path.join(dir, "笔记"), "");
  assert.notEqual((await scan()).hash, initial.hash);
  await unlink(path.join(dir, "笔记"));
  assert.equal((await scan()).hash, initial.hash);
  const link = path.join(dir, "别名");
  await symlink(path.join(dir, "bg.js"), link);
  await assert.rejects(scan);
  await unlink(link);
  await unlink(path.join(dir, "ui.html"));
  await symlink(path.join(dir, "bg.js"), path.join(dir, "ui.html"));
  await assert.rejects(scan);
  await symlink(dir, path.join(root, "second"), "dir");
  await assert.rejects(scanPlugin(root, "second"));
});
