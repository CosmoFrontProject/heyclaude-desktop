import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, truncate } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace, READ_ONLY } from "../src/client/tools.js";
import { imageInfo } from "../src/client/images.js";
import { MAX_READ_IMAGE_BYTES } from "../src/limits.js";
import { READ_ONLY_TOOL_NAMES, localToolAnnotations, toolResultForServer, type ToolResult } from "../src/protocol.js";
import { READ_ONLY_MCP_TOOLS } from "../src/server/subagents.js";
import { toMcpToolResult } from "../src/server/tool-results.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlK3z8AAAAASUVORK5CYII=", "base64");
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 3, 0, 2, 1, 1, 0x11, 0, 0xff, 0xd9]);
const webp = Buffer.alloc(30); webp.write("RIFF"); webp.writeUInt32LE(22, 4); webp.write("WEBPVP8X", 8); webp.writeUInt32LE(10, 16); webp.writeUIntLE(6, 24, 3); webp.writeUIntLE(8, 27, 3);

test("read_file identifies PNG/JPEG/GIF/WebP by header and preserves exact image bytes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-images-"));
  const workspace = new Workspace(root);
  t.after(async () => { await workspace.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (const [name, bytes, mimeType, width, height] of [
    ["png.txt", png, "image/png", 1, 1], ["jpeg", jpeg, "image/jpeg", 2, 3],
    ["gif.dat", gif, "image/gif", 1, 1], ["webp.jpg", webp, "image/webp", 7, 9],
  ] as const) {
    await writeFile(path.join(root, name), bytes);
    const result = await workspace.run("read_file", { path: name, offset: 999, limit: 1 });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.content?.[1], { type: "image", mimeType, data: bytes.toString("base64"), width, height });
    assert.deepEqual(toMcpToolResult(result).content[1], { type: "image", mimeType, data: bytes.toString("base64") });
  }
  await writeFile(path.join(root, "fake.png"), "plain text\n");
  const text = await workspace.run("read_file", { path: "fake.png" });
  assert.equal(text.content, undefined);
  assert.match(text.text, /plain text/);
});

test("image boundary is inclusive at MAX_READ_IMAGE_BYTES (10 MiB) and oversized images stay bounded descriptions", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-image-limit-"));
  const workspace = new Workspace(root);
  t.after(async () => { await workspace.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const file = path.join(root, "image");
  await writeFile(file, png); await truncate(file, MAX_READ_IMAGE_BYTES);
  const result = await workspace.run("read_file", { path: "image" });
  assert.equal(result.content?.[1]?.type, "image");
  // Exercise the complete large wire conversion, including base64 validation, not just a tiny header.
  const converted = toMcpToolResult(result);
  assert.equal(converted.isError, undefined);
  assert.equal(converted.content[1].type, "image");
  assert.equal(converted.content[1].type === "image" && Buffer.from(converted.content[1].data, "base64").length, MAX_READ_IMAGE_BYTES);
  for (const size of [MAX_READ_IMAGE_BYTES + 1, 2 * MAX_READ_IMAGE_BYTES]) {
    await truncate(file, size);
    const oversized = await workspace.run("read_file", { path: "image" });
    assert.equal(oversized.content, undefined);
    assert.match(oversized.text, /above the 10MB read_file image limit.*smaller copy/);
    assert.ok(oversized.text.length < 500);
  }
  await writeFile(path.join(root, "other.bin"), Buffer.from([0, 1, 2]));
  const binary = await workspace.run("read_file", { path: "other.bin" });
  assert.equal(binary.content, undefined);
  assert.match(binary.text, /Binary file/);
});

test("header parser bounds-checks truncated input and handles WebP lossless/lossy dimensions", () => {
  for (const bytes of [png, jpeg, gif, webp]) for (let end = 0; end < bytes.length; end++) assert.doesNotThrow(() => imageInfo(bytes.subarray(0, end)));
  const lossless = Buffer.alloc(26); lossless.write("RIFF"); lossless.write("WEBPVP8L", 8); lossless.writeUInt32LE(5, 16); lossless[20] = 0x2f; lossless.writeUInt32LE(4 | (5 << 14), 21);
  assert.deepEqual(imageInfo(lossless), { mimeType: "image/webp", width: 5, height: 6 });
  const lossy = Buffer.alloc(30); lossy.write("RIFF"); lossy.write("WEBPVP8 ", 8); lossy.writeUInt32LE(10, 16); lossy.set([0x9d, 1, 0x2a], 23); lossy.writeUInt16LE(8, 26); lossy.writeUInt16LE(9, 28);
  assert.deepEqual(imageInfo(lossy), { mimeType: "image/webp", width: 8, height: 9 });
});

test("tool result content negotiates down to text for old servers and keeps old-client text working", () => {
  const result: ToolResult = { text: "Image 1×1", content: [{ type: "text", text: "Image 1×1" }, { type: "image", mimeType: "image/png", data: png.toString("base64"), width: 1, height: 1 }] };
  assert.equal(toolResultForServer(result, true), result);
  const old = toolResultForServer(result, false);
  assert.equal(old.content, undefined);
  assert.match(old.text, /Image content was not sent.*did not declare/);
  assert.equal(result.content?.length, 2, "downgrade must not mutate the replay cache");
  assert.deepEqual(toMcpToolResult({ text: "old client", isError: true }), { content: [{ type: "text", text: "old client" }], isError: true });
  for (const invalid of ["?", "a===", "AAAA=", "AAA", "A".repeat(Math.ceil(MAX_READ_IMAGE_BYTES / 3) * 4 + 4)]) {
    assert.equal(toMcpToolResult({ text: "x", content: [{ type: "image", mimeType: "image/png", data: invalid }] }).isError, true);
  }
  assert.equal(toMcpToolResult({ text: "x", content: [{ type: "image", mimeType: "image/jpeg", data: png.toString("base64") }] }).isError, true);
});

test("executor, delegated agents and MCP annotations share the same safe read-only list", () => {
  assert.deepEqual([...READ_ONLY].sort(), [...READ_ONLY_TOOL_NAMES].sort());
  assert.deepEqual(READ_ONLY_MCP_TOOLS, READ_ONLY_TOOL_NAMES.map((name) => `mcp__local__${name}`));
  for (const name of READ_ONLY_TOOL_NAMES) assert.deepEqual(localToolAnnotations(name), { readOnlyHint: true, destructiveHint: false });
  assert.deepEqual(localToolAnnotations("bash"), { readOnlyHint: false, destructiveHint: true });
  assert.equal(READ_ONLY.has("web_fetch"), false, "open-world reads still need the client approval gate");
  assert.deepEqual(localToolAnnotations("web_fetch"), { readOnlyHint: true, destructiveHint: false, openWorldHint: true });
});
