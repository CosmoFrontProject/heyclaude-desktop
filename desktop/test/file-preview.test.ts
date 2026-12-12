import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HTML_PREVIEW_CSP, MAX_PREVIEW_BYTES, PREVIEW_SCHEME, PreviewServer, previewType, subframeMayNavigate } from "../src/main/file-preview";
import { CsvTable, JsonTree, formatForPath, hasSource, parseDelimited, viaProtocol } from "../src/renderer/src/FilePreviews";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

test("a preview token serves exactly one checked file, with its type, and nothing else", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-preview-")));
  try {
    const image = path.join(root, "a.png"), page = path.join(root, "page.html"), secret = path.join(root, "secret.txt");
    await writeFile(image, PNG);
    await writeFile(page, "<p>hi</p><script>document.body.dataset.ran = '1'</script>");
    await writeFile(secret, "not for preview");
    let now = 1_000;
    const server = new PreviewServer(() => now);
    const { url, kind, mime } = server.register(image, PNG.length);
    assert.equal(kind, "image");
    assert.equal(mime, "image/png");
    assert.match(url, new RegExp(`^${PREVIEW_SCHEME}://file/[0-9a-f-]{36}$`));
    const response = await server.respond(new Request(url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
    // The token is the only way in: other names, paths and methods get nothing.
    for (const other of [`${PREVIEW_SCHEME}://file/${"0".repeat(8)}-0000-0000-0000-000000000000`, `${PREVIEW_SCHEME}://file/../secret.txt`, `${PREVIEW_SCHEME}://other/${url.split("/").pop()}`])
      assert.equal((await server.respond(new Request(other))).status, 404, other);
    assert.equal((await server.respond(new Request(url, { method: "POST", body: "x" }))).status, 404);
    // An HTML page is served with a policy that blocks scripts and every request.
    const html = server.register(page, 60);
    const served = await server.respond(new Request(html.url));
    assert.equal(served.headers.get("content-security-policy"), HTML_PREVIEW_CSP);
    assert.match(HTML_PREVIEW_CSP, /default-src 'none'/);
    assert.doesNotMatch(HTML_PREVIEW_CSP, /script-src/);
    assert.ok((await served.text()).startsWith('<base target="_blank"><p>hi</p>'), "links open nothing instead of navigating the frame");
    // Swapping the file for a symlink after the check gets nothing (O_NOFOLLOW).
    await unlink(image);
    await symlink(secret, image);
    assert.equal((await server.respond(new Request(url))).status, 404);
    // Tokens expire, and a file of a kind the preview does not show, or too large, is refused up front.
    now += 61 * 60 * 1000;
    assert.equal((await server.respond(new Request(html.url))).status, 404);
    assert.throws(() => server.register(secret, 10), /不能预览/);
    assert.throws(() => server.register(path.join(root, "big.pdf"), MAX_PREVIEW_BYTES.pdf + 1), /太大/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("only preview frames and the PDF viewer may navigate inside the app", () => {
  assert.equal(subframeMayNavigate(`${PREVIEW_SCHEME}://file/x`), true);
  assert.equal(subframeMayNavigate("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html"), true, "Chromium's PDF viewer");
  for (const url of ["https://example.com/", "http://127.0.0.1:8080/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi"]) assert.equal(subframeMayNavigate(url), false, url);
  assert.deepEqual(previewType("docs/A.PDF"), { kind: "pdf", mime: "application/pdf" });
  assert.equal(previewType("notes.md"), undefined);
});

test("formats, CSV parsing and the table and tree views", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const React = await import("react");
  assert.equal(formatForPath("a/b/photo.JPG"), "image");
  assert.equal(formatForPath("README.md"), "markdown");
  assert.equal(formatForPath("data.tsv"), "tsv");
  assert.equal(formatForPath("Makefile"), "text");
  assert.ok(hasSource("json") && !hasSource("image") && viaProtocol("html") && !viaProtocol("markdown"));
  assert.deepEqual(parseDelimited('name,note\nA,"x, y"\nB,"line\nbreak ""q"""\r\n', ","), [["name", "note"], ["A", "x, y"], ["B", 'line\nbreak "q"']]);
  const table = renderToStaticMarkup(React.createElement(CsvTable, { text: "h1,h2\n<b>1</b>,2\n", delimiter: ",", truncated: false }));
  assert.match(table, /<th>h1<\/th><th>h2<\/th>/);
  assert.match(table, /&lt;b&gt;1&lt;\/b&gt;/, "cells are text, never markup");
  const tree = renderToStaticMarkup(React.createElement(JsonTree, { text: '{"a":[1,true,null],"b":{"c":"<x>"}}', truncated: false }));
  assert.match(tree, /2 个键/);
  assert.match(tree, /&quot;&lt;x&gt;&quot;/);
  assert.match(renderToStaticMarkup(React.createElement(JsonTree, { text: "{oops", truncated: false })), /不是有效的 JSON/);
});
